"""The two machines on AWS, with a stand-in for AWS that has its rules, and no wait in it."""

from __future__ import annotations
import base64
import json
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, cast

import click
import pytest
import yaml
from botocore.exceptions import (
    ClientError,
    EndpointConnectionError,
    NoCredentialsError,
    SSOTokenLoadError,
    TokenRetrievalError,
    UnauthorizedSSOTokenError,
)
from click.testing import CliRunner

from test_watchers import aws, staging
from test_watchers.aws import (
    Aws,
    CommandFailed,
    Machine,
    MachineState,
    NoAnswer,
    check_token_parameter,
    explain,
    machine_state,
    machines_of_the_stack,
)
from test_watchers.cli import cli
from test_watchers.containers import PcOff
from test_watchers.machine import TOKEN_PARAMETER
from test_watchers.pc import encoded, main
from test_watchers.pcs import PCS, WINDOWS_PC
from test_watchers.staging import Staging, bring_up, install_script, looks_script, talk_script

TEMPLATE = Path(__file__).resolve().parents[3] / "infra/test-watchers.yaml"
COMMIT = "0123456789abcdef0123456789abcdef01234567"
URL = "https://datahub.example.org"


def refused(code: str, message: str = "no") -> ClientError:
    return ClientError({"Error": {"Code": code, "Message": message}}, "Something")


class FakeAws(Aws):
    """One stack with two machines. Time passes when someone sleeps."""

    def __init__(self, power: str = "running") -> None:
        self.now = datetime(2026, 1, 1, tzinfo=timezone.utc)
        self.power = {"i-linux": power, "i-windows": power}
        # When each machine was last turned on, and when it does what it was last told.
        self.launched = dict.fromkeys(self.power, self.now - timedelta(hours=1))
        self.due = dict.fromkeys(self.power, self.now)
        self.agent_seen = dict.fromkeys(self.power, self.now - timedelta(hours=2))
        if power == "running":
            self.agent_seen = dict.fromkeys(self.power, self.now)
        self.log: list[tuple[str, str]] = []
        self.sent: list[dict[str, Any]] = []
        self.parameter_type: str | None = "SecureString"
        self.results: dict[str, dict[str, Any]] = {}
        self.on_sleep = lambda: None

    def sleep(self, seconds: float) -> None:
        self.now += timedelta(seconds=seconds)
        self.on_sleep()

    def _settle(self, name: str) -> None:
        if self.now >= self.due[name]:
            if self.power[name] == "pending":
                self.power[name] = "running"
            elif self.power[name] == "stopping":
                self.power[name] = "stopped"
        # The agent reports a minute after the machine is on.
        if self.power[name] == "running" and self.now >= self.due[name] + timedelta(minutes=1):
            self.agent_seen[name] = self.now

    def call(self, service: str, operation: str, **parameters: Any) -> dict[str, Any]:
        try:
            return getattr(self, f"_{operation}")(**parameters)
        except ClientError as exc:
            raise explain(f"{service}:{operation}", exc) from exc

    def _describe_stacks(self, StackName: str) -> dict[str, Any]:
        outputs = {"LinuxInstanceId": "i-linux", "WindowsInstanceId": "i-windows"}
        listed = [{"OutputKey": key, "OutputValue": value} for key, value in outputs.items()]
        return {"Stacks": [{"StackStatus": "CREATE_COMPLETE", "Outputs": listed}]}

    def _describe_parameters(self, ParameterFilters: Any, NextToken: str = "") -> dict[str, Any]:
        assert ParameterFilters[0]["Values"] == [TOKEN_PARAMETER]
        if not NextToken:
            return {"Parameters": [], "NextToken": "more"}
        return {"Parameters": [{"Type": self.parameter_type}] if self.parameter_type else []}

    def _describe_instances(self, InstanceIds: list[str]) -> dict[str, Any]:
        name = InstanceIds[0]
        self._settle(name)
        instance = {"State": {"Name": self.power[name]}, "LaunchTime": self.launched[name]}
        return {"Reservations": [{"Instances": [instance]}]}

    def _describe_instance_information(self, Filters: Any) -> dict[str, Any]:
        seen = self.agent_seen[Filters[0]["Values"][0]]
        # AWS takes a while to notice that a machine is gone, so it goes on saying `Online`.
        return {"InstanceInformationList": [{"PingStatus": "Online", "LastPingDateTime": seen}]}

    def _start_instances(self, InstanceIds: list[str]) -> dict[str, Any]:
        name = InstanceIds[0]
        self.log.append(("start", name))
        if self.power[name] == "stopping":
            raise refused("IncorrectInstanceState")
        if self.power[name] == "stopped":
            self.power[name], self.launched[name] = "pending", self.now
            self.due[name] = self.now + timedelta(seconds=30)
        return {}

    def _stop_instances(self, InstanceIds: list[str]) -> dict[str, Any]:
        name = InstanceIds[0]
        self._settle(name)
        if self.power[name] == "pending":
            raise refused("IncorrectInstanceState")
        self.log.append(("stop", name))
        if self.power[name] == "running":
            self.power[name] = "stopping"
            self.due[name] = self.now + timedelta(minutes=2)
        return {}

    def _send_command(self, **command: Any) -> dict[str, Any]:
        self.sent.append(command)
        name = command["InstanceIds"][0]
        assert self.power[name] == "running"
        self.log.append(("command", name))
        return {"Command": {"CommandId": f"command-{len(self.sent)}"}}

    def _get_command_invocation(self, CommandId: str, InstanceId: str) -> dict[str, Any]:
        done = {"Status": "Success", "StandardOutputContent": "{}", "StandardErrorContent": ""}
        return self.results.get(CommandId, done)


@pytest.fixture
def fake(monkeypatch: pytest.MonkeyPatch) -> FakeAws:
    fake = FakeAws()
    _install(monkeypatch, fake)
    return fake


def _install(monkeypatch: pytest.MonkeyPatch, fake: FakeAws) -> None:
    clock = type(
        "Clock",
        (),
        {"sleep": fake.sleep, "monotonic": staticmethod(lambda: fake.now.timestamp())},
    )
    monkeypatch.setattr(staging, "time", clock)
    monkeypatch.setattr(aws, "time", clock)


# -- the machines' states ------------------------------------------------------


@pytest.mark.parametrize(
    ("power", "answers", "expected"),
    [
        ("stopped", False, MachineState.OFF),
        ("stopping", False, MachineState.STOPPING),
        ("pending", False, MachineState.STARTING),
        ("running", False, MachineState.STARTING),
        ("running", True, MachineState.READY),
        ("shutting-down", False, MachineState.GONE),
        ("terminated", False, MachineState.GONE),
    ],
)
def test_the_state_of_a_machine(power: str, answers: bool, expected: MachineState) -> None:
    assert machine_state(power, answers=answers) is expected


@pytest.mark.parametrize("power", ["stopped", "stopping", "pending", "running"])
def test_up_works_from_every_power_state(monkeypatch: pytest.MonkeyPatch, power: str) -> None:
    fake = FakeAws(power)
    _install(monkeypatch, fake)
    if power == "stopping":
        fake.due = dict.fromkeys(fake.power, fake.now + timedelta(minutes=2))
    bring_up({machine: "install" for machine in machines_of_the_stack(fake)})
    for name in fake.power:
        steps = [step for step, machine in fake.log if machine == name]
        assert steps == (["command"] if power in ("pending", "running") else ["start", "command"])


def test_a_machine_that_answered_before_it_was_turned_off_is_not_ready(fake: FakeAws) -> None:
    """Systems Manager says `Online` for a while after a machine is gone."""
    linux, _ = machines_of_the_stack(fake)
    assert linux.state() is MachineState.READY
    fake.launched["i-linux"] = fake.now + timedelta(seconds=1)
    assert linux.state() is MachineState.STARTING


def test_up_turns_a_machine_on_again_that_someone_else_turned_off(fake: FakeAws) -> None:
    fake.power["i-linux"], fake.agent_seen["i-linux"] = "stopped", fake.now - timedelta(days=1)
    turned_off = []

    def someone_else() -> None:
        if fake.power["i-linux"] == "running" and not turned_off:
            turned_off.append(True)
            fake.call("ec2", "stop_instances", InstanceIds=["i-linux"])

    fake.on_sleep = someone_else
    bring_up({machine: "install" for machine in machines_of_the_stack(fake)})
    assert turned_off
    assert [step for step, name in fake.log if name == "i-linux"][-2:] == ["start", "command"]


def test_a_start_that_comes_too_early_is_tried_again(fake: FakeAws) -> None:
    linux, _ = machines_of_the_stack(fake)
    fake.power["i-linux"] = "stopping"
    fake.due["i-linux"] = fake.now + timedelta(minutes=1)
    linux.turn_on()
    assert linux.state() is MachineState.STOPPING


def test_up_says_that_a_machine_was_turned_off_during_the_install(fake: FakeAws) -> None:
    fake.results["command-1"] = {"Status": "InProgress"}
    fake.on_sleep = lambda: fake.power.update({"i-linux": "stopping"})
    with pytest.raises(click.ClickException, match="Linux machine was turned off.*Run `up` again"):
        bring_up({machine: "install" for machine in machines_of_the_stack(fake)})


def test_up_gives_up_on_an_install_that_never_ends(fake: FakeAws) -> None:
    fake.results["command-1"] = {"Status": "InProgress"}
    with pytest.raises(click.ClickException, match="Linux machine doesn't end"):
        bring_up({machine: "install" for machine in machines_of_the_stack(fake)})


def test_up_says_why_an_install_failed(fake: FakeAws) -> None:
    fake.results["command-2"] = {
        "Status": "Failed",
        "StatusDetails": "Failed",
        "StandardOutputContent": "",
        "StandardErrorContent": "the disk is full",
    }
    with pytest.raises(click.ClickException, match="Windows machine failed: the disk is full"):
        bring_up({machine: "install" for machine in machines_of_the_stack(fake)})


def test_up_gives_up_on_a_machine_that_never_answers(fake: FakeAws) -> None:
    fake.launched["i-windows"] = fake.now + timedelta(days=1)
    with pytest.raises(click.ClickException, match="Windows machine is still starting"):
        bring_up({machine: "install" for machine in machines_of_the_stack(fake)})


def test_up_does_not_wait_for_a_machine_that_was_deleted(fake: FakeAws) -> None:
    fake.power["i-linux"] = "terminated"
    with pytest.raises(click.ClickException, match="was deleted"):
        bring_up({machine: "install" for machine in machines_of_the_stack(fake)})


# -- commands -----------------------------------------------------------------


def test_a_command_is_dropped_if_it_is_not_delivered_soon(fake: FakeAws) -> None:
    linux, windows = machines_of_the_stack(fake)
    linux.run("one", seconds=70)
    windows.run("two")
    assert [each["TimeoutSeconds"] for each in fake.sent] == [30, 30]
    assert [each["DocumentName"] for each in fake.sent] == [
        "AWS-RunShellScript",
        "AWS-RunPowerShellScript",
    ]
    assert fake.sent[0]["Parameters"] == {"commands": ["one"], "executionTimeout": ["70"]}


@pytest.mark.parametrize("details", ["DeliveryTimedOut", "Delivery Timed Out", "Undeliverable"])
def test_a_command_that_never_arrived_is_no_answer(fake: FakeAws, details: str) -> None:
    fake.results["command-1"] = {"Status": "TimedOut", "StatusDetails": details}
    with pytest.raises(NoAnswer, match="Linux machine is on but didn't answer"):
        machines_of_the_stack(fake)[0].run("one")


def test_a_command_that_hangs_ends(fake: FakeAws) -> None:
    fake.results["command-1"] = {"Status": "InProgress"}
    with pytest.raises(NoAnswer):
        machines_of_the_stack(fake)[0].run("one")
    assert fake.now < datetime(2026, 1, 1, 0, 2, tzinfo=timezone.utc)


NASTY = "'; rm -rf / #`$(reboot)\n{{ ssm:/some/parameter }}\"&|"


@pytest.mark.parametrize("instrument", ["jolene-fplc", WINDOWS_PC.instrument_id])
def test_nothing_in_a_request_reaches_the_shell(instrument: str) -> None:
    script = talk_script(instrument, "ask", json.dumps({"do": NASTY}))
    *_, argument = [line for line in script.splitlines() if "encoded" in line][0].split(" ")
    assert re.fullmatch(r"[A-Za-z0-9_=-]+", argument)
    assert json.loads(base64.urlsafe_b64decode(argument)) == ["ask", json.dumps({"do": NASTY})]
    # What is left is the same for every request.
    plain = talk_script(instrument, "look")
    assert script.replace(argument, "") == plain.replace(encoded("look")[1], "")


def test_the_pc_understands_an_encoded_command(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr("test_watchers.pc.RUN_FOLDER", tmp_path)
    main(encoded("ask", json.dumps({"do": NASTY})))
    name = capsys.readouterr().out.strip()
    assert json.loads((tmp_path / "requests" / f"{name}.json").read_text()) == {"do": NASTY}
    main(encoded("look-without-answers"))
    assert json.loads(capsys.readouterr().out)["waiting"] == [name]


@pytest.mark.parametrize("machine", ["Linux", "Windows"])
def test_an_install_script_starts_with_what_to_install(machine: str) -> None:
    script = install_script(machine, COMMIT, URL)
    first, second, *_ = script.splitlines()
    assert COMMIT in first and URL in second
    # Systems Manager would put the value of a parameter in place of these.
    assert "{{" not in script


@pytest.mark.parametrize(
    "url",
    [
        "http://datahub.example.org",
        "https://datahub.example.org/base",
        "https://datahub.example.org?x=1",
        "https://me:secret@datahub.example.org",
        "https://datahub.example.org';reboot;'",
        "https://$(reboot)",
        "https://",
    ],
)
def test_an_address_that_could_be_more_than_that_is_refused(url: str) -> None:
    with pytest.raises(click.ClickException, match="has to look like") as error:
        staging.app_url(url)
    assert "secret" not in error.value.message


def test_an_address_is_taken_without_its_slash() -> None:
    assert staging.app_url(f"{URL}/ ") == URL


def _git_lists(monkeypatch: pytest.MonkeyPatch, *lines: str) -> None:
    answer = type("Result", (), {"returncode": 0, "stdout": "\n".join(lines), "stderr": ""})
    monkeypatch.setattr(staging.subprocess, "run", lambda *_, **__: answer)


def test_a_ref_is_a_branch_of_this_repository(monkeypatch: pytest.MonkeyPatch) -> None:
    _git_lists(monkeypatch, f"{COMMIT}\trefs/heads/fix/a-thing")
    assert staging.commit_of("fix/a-thing") == COMMIT


@pytest.mark.parametrize("ref", ["a-thing", "fix/*", COMMIT, "refs/heads/fix/a-thing", ""])
def test_any_other_ref_is_refused(monkeypatch: pytest.MonkeyPatch, ref: str) -> None:
    """`git ls-remote` also lists branches that end in the name, or match it as a pattern."""
    _git_lists(monkeypatch, f"{COMMIT}\trefs/heads/fix/a-thing")
    with pytest.raises(click.ClickException, match="no branch"):
        staging.commit_of(ref)


def test_the_looks_of_all_containers_take_one_command() -> None:
    script = looks_script(PCS)
    for instrument in PCS:
        assert f"docker exec test-watcher-{instrument} " in script


# -- what can be wrong --------------------------------------------------------


@pytest.mark.parametrize(
    "exc",
    [
        NoCredentialsError(),
        SSOTokenLoadError(error_msg="no token"),
        UnauthorizedSSOTokenError(),
        TokenRetrievalError(provider="sso", error_msg="expired"),
        refused("ExpiredToken"),
        refused("ExpiredTokenException"),
        refused("UnrecognizedClientException"),
        refused("AuthFailure"),
    ],
)
def test_not_signed_in(exc: Exception) -> None:
    assert "You aren't signed in to AWS" in explain("ssm:send_command", exc).message


def test_not_allowed() -> None:
    message = explain("ssm:send_command", refused("AccessDeniedException")).message
    assert "isn't allowed to call ssm:send_command" in message


def test_another_problem_is_shown_as_it_is() -> None:
    exc = EndpointConnectionError(endpoint_url="https://ssm.example.org")
    message = explain("ssm:send_command", exc).message
    assert "Could not connect" in message and "signed in" not in message


def test_the_stack_is_not_deployed() -> None:
    class NoStack(FakeAws):
        def _describe_stacks(self, StackName: str) -> dict[str, Any]:
            raise refused("ValidationError", f"Stack with id {StackName} does not exist")

    with pytest.raises(click.ClickException, match="make test-watchers-deploy"):
        machines_of_the_stack(NoStack())


def test_the_stack_is_not_finished() -> None:
    class Unfinished(FakeAws):
        def _describe_stacks(self, StackName: str) -> dict[str, Any]:
            return {"Stacks": [{"StackStatus": "CREATE_IN_PROGRESS"}]}

    with pytest.raises(click.ClickException, match="CREATE_IN_PROGRESS"):
        machines_of_the_stack(Unfinished())


def test_the_token_parameter(fake: FakeAws) -> None:
    check_token_parameter(fake)
    fake.parameter_type = None
    with pytest.raises(click.ClickException, match="token isn't stored in AWS"):
        check_token_parameter(fake)
    fake.parameter_type = "String"
    with pytest.raises(click.ClickException, match="isn't encrypted"):
        check_token_parameter(fake)


# -- the command --------------------------------------------------------------


class FakeApi:
    def __init__(self, *_: Any, **__: Any) -> None: ...

    def instruments(self) -> list[dict[str, Any]]:
        connection = {"state": "online", "reason": None}
        watcher = {"id": "w", "config_state": "applied"}
        return [{"id": name, "connection": connection, "watcher": watcher} for name in Staging.pcs]

    def instrument(self, instrument_id: str) -> dict[str, Any]:
        return next(each for each in self.instruments() if each["id"] == instrument_id)


@pytest.fixture
def command(fake: FakeAws, monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Any:
    """Runs the command against staging, and returns what it did."""
    monkeypatch.setattr(staging, "SETTINGS_FILE", tmp_path / ".env.staging")
    monkeypatch.setattr(staging, "Api", FakeApi)
    monkeypatch.setattr(staging, "Aws", lambda: fake)
    monkeypatch.setenv("TEST_WATCHERS_STAGING_URL", URL)
    monkeypatch.setenv("TEST_WATCHERS_STAGING_TOKEN", "dhub_secret")
    _git_lists(monkeypatch, f"{COMMIT}\trefs/heads/staging")
    return lambda *arguments: CliRunner().invoke(cli, [*arguments, "--env", "staging"])


def test_no_settings_file(command: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TEST_WATCHERS_STAGING_TOKEN")
    result = command("status")
    assert result.exit_code == 1
    assert "Copy packages/test-watchers/.env.example to .env.staging" in result.output


def test_up_checks_everything_before_it_turns_a_machine_on(
    command: Any, fake: FakeAws, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake.power = dict.fromkeys(fake.power, "stopped")
    assert "no branch nope" in command("up", "--ref", "nope").output
    fake.parameter_type = None
    assert "isn't stored in AWS" in command("up").output
    # Production has no Windows Test PC.
    monkeypatch.setattr(FakeApi, "instruments", lambda _: [{"id": name} for name in PCS])
    assert "has no windows-test-pc" in command("up").output
    assert fake.log == []


@pytest.mark.parametrize("arguments", [("set", "stopped"), ("drop-files",)])
@pytest.mark.parametrize(
    ("power", "expected"),
    [
        ("stopped", "Start it with `resume`. (the Windows machine is off)"),
        ("stopping", "Start it with `resume`. (the Windows machine is shutting down)"),
        ("pending", "Start it with `resume`. (the Windows machine is starting)"),
        ("terminated", "Start it with `up`. (the Windows machine is gone)"),
    ],
)
def test_a_machine_that_is_not_on(
    command: Any, fake: FakeAws, arguments: tuple[str, ...], power: str, expected: str
) -> None:
    """`up` would empty the watch folders, so it is only named where nothing is left to keep."""
    fake.power["i-windows"] = power
    fake.due["i-windows"] = fake.now + timedelta(minutes=1)
    name, *rest = arguments
    result = command(name, WINDOWS_PC.instrument_id, *rest)
    assert result.exit_code == 1
    assert expected in result.output
    assert fake.sent == []


@pytest.mark.parametrize(
    ("instrument", "wrote", "expected"),
    [
        (WINDOWS_PC.instrument_id, "Nothing is installed\nAt C:\\script.ps1:2 char:1", "up"),
        ("jolene-fplc", "Error response from daemon: No such container: test-watcher-x", "up"),
        ("jolene-fplc", "/script.sh: 1: docker: not found", "up"),
        ("jolene-fplc", "/script.sh: line 1: docker: command not found", "up"),
        # The machine has just been turned on.
        ("jolene-fplc", "Error response from daemon: container 0a1b is not running", "resume"),
        ("jolene-fplc", "Cannot connect to the Docker daemon", "resume"),
    ],
)
def test_a_pc_that_is_off_on_a_machine_that_is_on(
    command: Any, fake: FakeAws, instrument: str, wrote: str, expected: str
) -> None:
    fake.results["command-1"] = {
        "Status": "Failed",
        "StatusDetails": "Failed",
        "StandardOutputContent": "",
        "StandardErrorContent": wrote,
    }
    result = command("drop-files", instrument)
    assert result.exit_code == 1
    assert f"Start it with `{expected}`. ({wrote}" in result.output


def test_status_says_which_machine_is_off(command: Any, fake: FakeAws) -> None:
    fake.power = {"i-linux": "stopped", "i-windows": "stopping"}
    fake.due["i-windows"] = fake.now + timedelta(minutes=1)
    result = command("status")
    assert result.exit_code == 0
    assert "The Linux machine is off." in result.output
    assert "The Windows machine is shutting down." in result.output
    assert result.output.count("No test watcher is running for it") == 11


def test_status_shows_the_rest_while_windows_restarts(command: Any, fake: FakeAws) -> None:
    look = {"wanted": "online", "reached_at": "2026-01-01T00:00:00+00:00", "problem": None}
    fake.results["command-1"] = {
        "Status": "Success",
        "StandardOutputContent": f"jolene-fplc\t{json.dumps(look)}\n",
    }
    fake.results["command-2"] = {"Status": "TimedOut", "StatusDetails": "DeliveryTimedOut"}
    result = command("status")
    assert result.exit_code == 0, result.output
    assert "Windows machine is on but didn't answer" in result.output
    assert re.search(r"jolene-fplc +online, settings applied. Asked for online\n", result.output)


def test_a_state_that_windows_does_not_have(command: Any, fake: FakeAws) -> None:
    result = command("set", WINDOWS_PC.instrument_id, "settings-unavailable")
    assert result.exit_code == 1
    assert "Windows PC, which has no settings-unavailable" in result.output
    assert fake.sent == []


def _answers(fake: FakeAws, look: dict[str, Any]) -> None:
    """The PC takes the request `r` and then answers with *look*."""
    status = {"request": None, "needs": None, "problem": None, "waiting": [], "answers": {"r": {}}}
    for number, output in enumerate(["r\n", *[json.dumps({**status, **look})] * 9], start=1):
        fake.results[f"command-{number}"] = {"Status": "Success", "StandardOutputContent": output}


def test_a_windows_restart_does_not_ask_the_pc_again(command: Any, fake: FakeAws) -> None:
    _answers(fake, {"wanted": "restarting", "reached_at": fake.now.isoformat()})
    result = command("set", WINDOWS_PC.instrument_id, "restarting")
    assert result.exit_code == 0, result.output
    assert "Windows restarts in a few seconds" in result.output
    assert len(fake.sent) == 2


def test_staging_waits_for_a_slow_state_and_never_changes_a_time(
    command: Any, fake: FakeAws, monkeypatch: pytest.MonkeyPatch
) -> None:
    def no_database(**_: Any) -> None:
        raise AssertionError("staging's database was opened")

    monkeypatch.setattr("psycopg2.connect", no_database)
    _answers(fake, {"wanted": "unresponsive", "reached_at": "2999-01-01T00:00:00+00:00"})
    result = command("set", "jolene-fplc", "unresponsive")
    assert result.exit_code == 0, result.output
    assert "Asked for unresponsive, which shows at" in result.output
    assert not hasattr(Staging, "skip_wait")


def test_a_pc_without_its_container_is_off(fake: FakeAws, command: Any) -> None:
    fake.results["command-1"] = {
        "Status": "Failed",
        "StatusDetails": "Failed",
        "StandardOutputContent": "",
        "StandardErrorContent": "No such container",
    }
    with pytest.raises(PcOff, match="No such container"):
        Staging().look("jolene-fplc")


def test_down_stops_the_watchers_and_then_the_machines(command: Any, fake: FakeAws) -> None:
    fake.power["i-windows"] = "stopped"
    result = command("down")
    assert result.exit_code == 0, result.output
    assert fake.log == [("command", "i-linux"), ("stop", "i-linux")]


def test_down_turns_off_a_machine_whose_watchers_will_not_stop(command: Any, fake: FakeAws) -> None:
    fake.results["command-1"] = {"Status": "TimedOut", "StatusDetails": "DeliveryTimedOut"}
    assert command("down").exit_code == 0
    assert ("stop", "i-linux") in fake.log and ("stop", "i-windows") in fake.log


def test_down_turns_off_machines_that_were_turned_on_a_moment_ago(
    command: Any, fake: FakeAws
) -> None:
    """EC2 refuses that until they are on."""
    fake.power = dict.fromkeys(fake.power, "pending")
    fake.due = dict.fromkeys(fake.power, fake.now + timedelta(seconds=30))
    result = command("down")
    assert result.exit_code == 0, result.output
    assert [name for step, name in fake.log if step == "stop"] == ["i-linux", "i-windows"]


def test_up_goes_on_when_a_machine_misses_a_look(
    command: Any, fake: FakeAws, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(Staging, "pause", 0)
    online = {"wanted": "online", "reached_at": "2026-01-01T00:00:00+00:00", "problem": None}
    linux = "\n".join(f"{name}\t{json.dumps(online)}" for name in PCS)
    missed = {"Status": "TimedOut", "StatusDetails": "DeliveryTimedOut"}
    # The first two install. Then come a look at each machine, twice, and the two of the status.
    fake.results["command-3"] = missed
    for number, output in enumerate([json.dumps(online), linux] * 3, start=4):
        fake.results[f"command-{number}"] = {"Status": "Success", "StandardOutputContent": output}
    result = command("up")
    assert result.exit_code == 0, result.output
    assert "Linux machine is on but didn't answer" in result.output
    assert result.output.count("online, settings applied. Asked for online") == 11
    # It looked again before it said that all are online.
    assert len(fake.sent) == 8


class Pcs:
    """What each PC answers to a look, in place of the containers and of Windows. A PC that isn't
    in it is off."""

    def __init__(self, fake: FakeAws) -> None:
        online = {"wanted": "online", "reached_at": "2026-01-01T00:00:00+00:00", "problem": None}
        self.looks: dict[str, dict[str, Any]] = {name: dict(online) for name in Staging.pcs}
        self._fake = fake
        fake.results = cast("Any", self)

    def get(self, command_id: str, _done: dict[str, Any]) -> dict[str, Any]:
        """What the command printed that was sent last."""
        script = self._fake.sent[int(command_id.removeprefix("command-")) - 1]
        windows = self.looks.get(WINDOWS_PC.instrument_id)
        lines = [f"{name}\t{json.dumps(self.looks[name])}" for name in PCS if name in self.looks]
        output = "\n".join(lines)
        if script["InstanceIds"] == ["i-windows"]:
            if windows is None:
                return {
                    "Status": "Failed",
                    "StatusDetails": "Failed",
                    "StandardOutputContent": "",
                    "StandardErrorContent": "Nothing is installed",
                }
            output = json.dumps(windows)
        return {"Status": "Success", "StandardOutputContent": output}


@pytest.fixture
def pcs(command: Any, fake: FakeAws, monkeypatch: pytest.MonkeyPatch) -> Any:
    """All 11 PCs, online. The command waits for them in the time of the stand-in too."""
    monkeypatch.setattr("test_watchers.cli.time", staging.time)
    yield Pcs(fake)
    # Whatever it finds, `resume` only ever looks at the PCs.
    looks = {looks_script(PCS), talk_script(WINDOWS_PC.instrument_id, "look-without-answers")}
    assert {script for each in fake.sent for script in each["Parameters"]["commands"]} <= looks
    assert "stop" not in [step for step, _ in fake.log]


def _starts(fake: FakeAws) -> list[str]:
    return [name for step, name in fake.log if step == "start"]


def test_resume_turns_on_machines_that_are_off(command: Any, fake: FakeAws, pcs: Pcs) -> None:
    fake.power = dict.fromkeys(fake.power, "stopped")
    result = command("resume")
    assert result.exit_code == 0, result.output
    assert _starts(fake) == ["i-linux", "i-windows"]
    assert result.output.count("online, settings applied. Asked for online") == 11


def test_resume_waits_for_a_shutdown_and_then_turns_the_machine_on(
    command: Any, fake: FakeAws, pcs: Pcs
) -> None:
    fake.power["i-linux"] = "stopping"
    fake.due["i-linux"] = off_at = fake.now + timedelta(minutes=2)
    result = command("resume")
    assert result.exit_code == 0, result.output
    assert _starts(fake) == ["i-linux"]
    assert fake.launched["i-linux"] >= off_at


def test_resume_waits_for_a_machine_that_is_starting(command: Any, fake: FakeAws, pcs: Pcs) -> None:
    fake.power["i-windows"], fake.launched["i-windows"] = "pending", fake.now
    fake.due["i-windows"] = on_at = fake.now + timedelta(seconds=30)
    result = command("resume")
    assert result.exit_code == 0, result.output
    assert "Windows machine: starting" in result.output
    assert _starts(fake) == []
    assert fake.now > on_at


def test_resume_leaves_machines_and_parked_pcs_alone(command: Any, fake: FakeAws, pcs: Pcs) -> None:
    pcs.looks["jolene-fplc"]["wanted"] = "stopped"
    # Someone is putting this one into a state right now.
    pcs.looks[WINDOWS_PC.instrument_id] |= {"wanted": "unresponsive", "reached_at": None}
    started = fake.now
    result = command("resume")
    assert result.exit_code == 0, result.output
    assert _starts(fake) == []
    assert "Asked for stopped" in result.output and "Asked for unresponsive" in result.output
    assert fake.now == started


def test_resume_gives_the_pcs_their_time_once_the_machines_are_on(
    command: Any, fake: FakeAws, pcs: Pcs
) -> None:
    """However long a machine took to turn off and on before."""
    fake.power["i-linux"] = "stopping"
    fake.due["i-linux"] = fake.now + timedelta(minutes=10)
    back = pcs.looks.pop("jolene-fplc")

    def come_back() -> None:
        if fake.now >= fake.launched["i-linux"] + timedelta(minutes=5) and _starts(fake):
            pcs.looks["jolene-fplc"] = back

    fake.on_sleep = come_back
    result = command("resume")
    assert result.exit_code == 0, result.output


def test_resume_says_that_a_machine_was_deleted(command: Any, fake: FakeAws, pcs: Pcs) -> None:
    fake.power["i-linux"] = "terminated"
    result = command("resume")
    assert result.exit_code == 1
    assert "The Linux machine was deleted. An admin has to run" in result.output
    assert fake.sent == []


def test_resume_waits_for_pcs_that_do_not_answer_yet(command: Any, fake: FakeAws, pcs: Pcs) -> None:
    """One container isn't up, the program in another has just started, and Windows isn't ready."""
    back = {name: pcs.looks.pop(name) for name in ("jolene-fplc", WINDOWS_PC.instrument_id)}
    starting = {"wanted": "online", "reached_at": None, "problem": "The PC is starting"}
    back["hina-microscope"] = pcs.looks["hina-microscope"]
    pcs.looks["hina-microscope"] = starting
    started = fake.now

    def come_back() -> None:
        # One after the other, a minute apart.
        for minutes, name in enumerate(back, start=1):
            if fake.now >= started + timedelta(minutes=minutes):
                pcs.looks[name] = back[name]

    fake.on_sleep = come_back
    result = command("resume")
    assert result.exit_code == 0, result.output
    assert timedelta(minutes=3) <= fake.now - started < timedelta(minutes=4)
    assert result.output.count("online, settings applied. Asked for online") == 11
    # Not once for each look.
    assert result.output.count("Nothing is installed") == 1


def test_resume_gives_up_on_a_pc_that_does_not_come_back(
    command: Any, fake: FakeAws, pcs: Pcs
) -> None:
    del pcs.looks["jolene-fplc"]
    started = fake.now
    result = command("resume")
    assert result.exit_code == 1
    assert "Not back after 5 minutes: jolene-fplc: no answer. If nothing is" in result.output
    assert "`down` was run, run `up`, which starts with empty watch folders" in result.output
    assert timedelta(minutes=5) <= fake.now - started < timedelta(minutes=6)


@pytest.mark.parametrize("minutes", [0, 3])
def test_resume_stops_when_a_machine_is_turned_off_while_it_waits(
    command: Any, fake: FakeAws, pcs: Pcs, minutes: int
) -> None:
    """At 8 pm, or with someone's `down`. `up` would empty the folders, so it isn't named. The
    first time, Linux goes off while Windows is still starting."""
    fake.power["i-windows"], fake.launched["i-windows"] = "pending", fake.now
    fake.due["i-windows"] = fake.now + timedelta(seconds=30)
    del pcs.looks["jolene-fplc"]
    off_at = fake.now + timedelta(minutes=minutes)

    def power_off() -> None:
        if fake.now >= off_at and fake.power["i-linux"] == "running":
            fake.power["i-linux"] = "stopping"
            fake.due["i-linux"] = fake.now + timedelta(minutes=2)

    fake.on_sleep = power_off
    result = command("resume")
    assert result.exit_code == 1
    assert "The Linux machine was turned off while its PCs were coming back" in result.output
    assert "Run `resume` again." in result.output and "`up`" not in result.output
    assert _starts(fake) == []
    assert fake.now - off_at < timedelta(minutes=2)


def test_a_command_that_failed_says_what_it_wrote() -> None:
    fake = FakeAws()
    fake.results["c"] = {
        "Status": "Failed",
        "StatusDetails": "Failed",
        "StandardOutputContent": "out",
        "StandardErrorContent": "",
    }
    with pytest.raises(CommandFailed, match=r"out \(Failed\)"):
        Machine(cast("Aws", fake), "Linux", "i-linux").output("c")


# -- the template ---------------------------------------------------------------


class _Loader(yaml.SafeLoader):
    """Reads CloudFormation's own tags (`!Ref`, `!Sub`) as what they hold."""


def _tag(loader: yaml.SafeLoader, _suffix: str, node: yaml.Node) -> Any:
    if isinstance(node, yaml.ScalarNode):
        return loader.construct_scalar(node)
    assert isinstance(node, yaml.SequenceNode)
    return loader.construct_sequence(node)


_Loader.add_multi_constructor("!", _tag)
RESOURCES = yaml.load(TEMPLATE.read_text(encoding="utf-8"), _Loader)["Resources"]


def test_the_machines_may_be_managed_and_read_one_parameter() -> None:
    role = RESOURCES["MachineRole"]["Properties"]
    assert "ManagedPolicyArns" not in role
    # The staging deploy role may change the policies of roles named like its own.
    assert "RoleName" not in role
    allowed = {}
    for policy in role["Policies"]:
        for statement in policy["PolicyDocument"]["Statement"]:
            actions = statement["Action"]
            for action in [actions] if isinstance(actions, str) else actions:
                allowed[action] = statement["Resource"]
    assert {name for name in allowed if not name.startswith("ssmmessages:")} == {
        "ssm:UpdateInstanceInformation",
        "ssm:GetParameter",
        "kms:Decrypt",
    }
    assert allowed["ssm:GetParameter"].endswith(f":parameter{TOKEN_PARAMETER}")


def test_nothing_can_connect_to_the_machines_and_their_disks_are_encrypted() -> None:
    kinds = [each["Type"] for each in RESOURCES.values()]
    assert "AWS::EC2::SecurityGroupIngress" not in kinds
    assert "SecurityGroupIngress" not in RESOURCES["SecurityGroup"]["Properties"]
    for name in ("LinuxMachine", "WindowsMachine"):
        machine = RESOURCES[name]["Properties"]
        assert "KeyName" not in machine
        assert machine["MetadataOptions"] == {
            "HttpTokens": "required",
            "HttpPutResponseHopLimit": 1,
        }
        assert [disk["Ebs"]["Encrypted"] for disk in machine["BlockDeviceMappings"]] == [True]


def test_both_machines_are_turned_off_every_night() -> None:
    target = RESOURCES["NightlyStop"]["Properties"]["Target"]
    assert target["Arn"].endswith(":aws-sdk:ec2:stopInstances")
    assert json.loads(target["Input"]) == {"InstanceIds": ["${LinuxMachine}", "${WindowsMachine}"]}
