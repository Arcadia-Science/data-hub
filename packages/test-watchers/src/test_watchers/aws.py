"""The two machines on AWS, as the `test-watchers` command sees them.

It uses the person's own AWS sign-in. AWS owns the power state, and nothing here remembers it:
`Machine.state` works it out from what is true now, so a command that was cut off can be run
again, and two people's commands can overlap.

==============  =====================================================  =====================
State           `up`                                                   `down`
==============  =====================================================  =====================
`OFF`           Turns it on, and it is `STARTING`                      Nothing
`STOPPING`      Waits until it is `OFF`                                Nothing
`STARTING`      Waits until it is `READY`                              Turns it off
`READY`         Installs next to the version that runs, then switches  Stops the watchers,
                over. Cut off before that, the old version stays, and  then turns it off
                `up` does it again
`GONE`          An error: only a new deploy brings it back             Nothing
==============  =====================================================  =====================

`resume` does what `up` does, except that it leaves a machine that is `READY` alone.

The nightly schedule turns both machines off too (infra/test-watchers.yaml).
"""

from __future__ import annotations
import time
from dataclasses import dataclass
from enum import StrEnum
from functools import cached_property
from typing import Any

import click

from test_watchers.machine import REGION, TOKEN_PARAMETER

STACK = "data-hub-test-watchers"
DOCS = "docs/developer/test-watchers-on-aws.md"

# Longer than EC2 takes to start a machine, which it doesn't turn off before that.
_START_SECONDS = 120

# The shortest that Systems Manager takes. A command that isn't delivered by then never runs, so it
# can't arrive after a restart and undo what someone did since.
_DELIVERY_SECONDS = 30

_NOT_SIGNED_IN = {
    "AuthFailure",
    "ExpiredToken",
    "ExpiredTokenException",
    "InvalidClientTokenId",
    "RequestExpired",
    "UnrecognizedClientException",
}
_NOT_ALLOWED = {"AccessDenied", "AccessDeniedException", "UnauthorizedOperation"}


class AwsError(click.ClickException):
    def __init__(self, message: str, code: str = "") -> None:
        super().__init__(message)
        self.code = code


class NoAnswer(click.ClickException):
    """The machine is on, and didn't take or finish a command."""


class CommandFailed(Exception):
    """A command ran on the machine and failed. The message is what it wrote."""


def explain(operation: str, exc: Exception) -> AwsError:
    """What went wrong with a call to AWS, and what to do about it."""
    from botocore.exceptions import (
        ClientError,
        CredentialRetrievalError,
        NoCredentialsError,
        PartialCredentialsError,
        ProfileNotFound,
        SSOError,
        TokenRetrievalError,
    )

    if isinstance(exc, ClientError):
        code = exc.response.get("Error", {}).get("Code", "")
        if code in _NOT_ALLOWED:
            return AwsError(
                f"Your AWS sign-in isn't allowed to call {operation}. {DOCS} lists what it needs.",
                code,
            )
        signed_out = code in _NOT_SIGNED_IN
    else:
        code = ""
        signed_out = isinstance(
            exc,
            CredentialRetrievalError
            | NoCredentialsError
            | PartialCredentialsError
            | ProfileNotFound
            | SSOError
            | TokenRetrievalError,
        )
    if signed_out:
        return AwsError(
            "You aren't signed in to AWS. Sign in (such as with `aws sso login`), and set "
            f"AWS_PROFILE if you use a profile. ({exc})",
            code,
        )
    return AwsError(f"AWS refused {operation}: {exc}", code)


class Aws:
    """Every call to AWS goes through `call`."""

    @cached_property
    def _clients(self) -> dict[str, Any]:
        import boto3

        session = boto3.Session(region_name=REGION)
        return {name: session.client(name) for name in ("cloudformation", "ec2", "ssm")}

    def call(self, service: str, operation: str, **parameters: Any) -> dict[str, Any]:
        from botocore.exceptions import BotoCoreError, ClientError

        try:
            return getattr(self._clients[service], operation)(**parameters)
        except (BotoCoreError, ClientError) as exc:
            raise explain(f"{service}:{operation}", exc) from exc


class MachineState(StrEnum):
    OFF = "off"
    STOPPING = "shutting down"
    STARTING = "starting"
    READY = "on"
    GONE = "gone"


def machine_state(power: str, *, answers: bool) -> MachineState:
    """*power* is the state in the words of EC2, and *answers* whether Systems Manager has heard
    from the machine since it was last turned on."""
    match power:
        case "stopped":
            return MachineState.OFF
        case "stopping":
            return MachineState.STOPPING
        case "pending":
            return MachineState.STARTING
        case "running":
            return MachineState.READY if answers else MachineState.STARTING
        case _:
            return MachineState.GONE


@dataclass(frozen=True)
class Machine:
    aws: Aws
    # "Linux" or "Windows".
    name: str
    instance_id: str

    def _instance(self) -> dict[str, Any] | None:
        try:
            answer = self.aws.call("ec2", "describe_instances", InstanceIds=[self.instance_id])
        except AwsError as exc:
            # EC2 forgets a deleted machine after a while.
            if exc.code == "InvalidInstanceID.NotFound":
                return None
            raise
        return answer["Reservations"][0]["Instances"][0]

    def is_on(self) -> bool:
        instance = self._instance()
        return instance is not None and instance["State"]["Name"] == "running"

    def state(self) -> MachineState:
        instance = self._instance()
        if instance is None:
            return MachineState.GONE
        power = instance["State"]["Name"]
        answers = False
        if power == "running":
            known = self.aws.call(
                "ssm",
                "describe_instance_information",
                Filters=[{"Key": "InstanceIds", "Values": [self.instance_id]}],
            )["InstanceInformationList"]
            # Right after a start it can still say `Online` from before.
            answers = any(
                each["PingStatus"] == "Online" and each["LastPingDateTime"] > instance["LaunchTime"]
                for each in known
            )
        return machine_state(power, answers=answers)

    def turn_on(self) -> None:
        try:
            self.aws.call("ec2", "start_instances", InstanceIds=[self.instance_id])
        except AwsError as exc:
            # Someone turned it off since we looked.
            if exc.code != "IncorrectInstanceState":
                raise

    def turn_off(self) -> None:
        deadline = time.monotonic() + _START_SECONDS
        while True:
            try:
                self.aws.call("ec2", "stop_instances", InstanceIds=[self.instance_id])
                return
            except AwsError as exc:
                # It was turned on only seconds ago.
                if exc.code != "IncorrectInstanceState" or time.monotonic() >= deadline:
                    raise
            time.sleep(3)

    def send(self, script: str, seconds: int) -> str:
        """Run *script* on the machine for at most *seconds*, and return the ID of the command.

        Systems Manager keeps the script in its history, so it must not hold a secret.
        """
        shell = "AWS-RunPowerShellScript" if self.name == "Windows" else "AWS-RunShellScript"
        try:
            answer = self.aws.call(
                "ssm",
                "send_command",
                InstanceIds=[self.instance_id],
                DocumentName=shell,
                TimeoutSeconds=_DELIVERY_SECONDS,
                Parameters={"commands": [script], "executionTimeout": [str(seconds)]},
            )
        except AwsError as exc:
            if exc.code == "InvalidInstanceId":
                raise self._no_answer() from exc
            raise
        return answer["Command"]["CommandId"]

    def output(self, command_id: str) -> str | None:
        """What a command printed, or None while it runs."""
        try:
            result = self.aws.call(
                "ssm",
                "get_command_invocation",
                CommandId=command_id,
                InstanceId=self.instance_id,
            )
        except AwsError as exc:
            # The command isn't known everywhere the moment it is sent.
            if exc.code == "InvocationDoesNotExist":
                return None
            raise
        if result["Status"] in ("Pending", "InProgress", "Delayed", "Cancelling"):
            return None
        if result["Status"] == "Success":
            return result["StandardOutputContent"]
        details = result["StatusDetails"].replace(" ", "")
        if details in ("DeliveryTimedOut", "Undeliverable"):
            raise self._no_answer()
        wrote = result["StandardErrorContent"].strip() or result["StandardOutputContent"].strip()
        raise CommandFailed(f"{wrote or 'It said nothing'} ({details})")

    def run(self, script: str, seconds: int = 60) -> str:
        """Run a short *script* on the machine, and return what it prints."""
        command_id = self.send(script, seconds)
        deadline = time.monotonic() + _DELIVERY_SECONDS + seconds
        while (output := self.output(command_id)) is None:
            if time.monotonic() >= deadline:
                raise self._no_answer()
            time.sleep(0.5)
        return output

    def _no_answer(self) -> NoAnswer:
        return NoAnswer(
            f"The {self.name} machine is on but didn't answer. If it is restarting, try again in "
            "a few minutes."
        )


def machines_of_the_stack(aws: Aws) -> list[Machine]:
    """The Linux and the Windows machine, in this order."""
    try:
        stack = aws.call("cloudformation", "describe_stacks", StackName=STACK)["Stacks"][0]
    except AwsError as exc:
        if exc.code == "ValidationError" and "does not exist" in exc.message:
            raise AwsError(
                "The machines aren't on AWS yet, or your sign-in is for another AWS account. An "
                f"admin creates them with `make test-watchers-deploy`. See {DOCS}."
            ) from exc
        raise
    outputs = {each["OutputKey"]: each["OutputValue"] for each in stack.get("Outputs", [])}
    try:
        return [
            Machine(aws, "Linux", outputs["LinuxInstanceId"]),
            Machine(aws, "Windows", outputs["WindowsInstanceId"]),
        ]
    except KeyError as exc:
        raise AwsError(
            f"The stack {STACK} isn't finished. Its status is {stack['StackStatus']}."
        ) from exc


def check_token_parameter(aws: Aws) -> None:
    """Whether the token of the watchers is stored, without reading it."""
    filters = [{"Key": "Name", "Option": "Equals", "Values": [TOKEN_PARAMETER]}]
    answer = aws.call("ssm", "describe_parameters", ParameterFilters=filters)
    # A page can be empty and still not be the last.
    while not (found := answer["Parameters"]) and (more := answer.get("NextToken")):
        answer = aws.call("ssm", "describe_parameters", ParameterFilters=filters, NextToken=more)
    if not found:
        raise AwsError(
            f"The watchers' token isn't stored in AWS. Someone has to put it in the parameter "
            f"{TOKEN_PARAMETER} once. See {DOCS}."
        )
    if found[0]["Type"] != "SecureString":
        raise AwsError(
            f"The parameter {TOKEN_PARAMETER} isn't encrypted. Revoke the token in it, delete "
            f"the parameter, and create it again as a SecureString. See {DOCS}."
        )
