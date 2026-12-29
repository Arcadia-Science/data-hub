"""Staging, and the test watchers that report to it from two machines on AWS."""

from __future__ import annotations
import json
import os
import re
import shlex
import subprocess
import time
from collections.abc import Callable, Iterable
from functools import cached_property, partial
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import click
from dotenv import dotenv_values

from test_watchers import containers
from test_watchers.api import Api
from test_watchers.aws import (
    DOCS,
    Aws,
    CommandFailed,
    Machine,
    MachineState,
    NoAnswer,
    check_token_parameter,
    machines_of_the_stack,
)
from test_watchers.containers import PcOff
from test_watchers.pc import encoded
from test_watchers.pcs import PCS, WINDOWS_PC
from test_watchers.windows import CURRENT

# This file is in packages/test-watchers/src/test_watchers/.
_PACKAGE = Path(__file__).resolve().parents[2]
SETTINGS_FILE = _PACKAGE / ".env.staging"
_URL_VARIABLE = "TEST_WATCHERS_STAGING_URL"
_TOKEN_VARIABLE = "TEST_WATCHERS_STAGING_TOKEN"

REPOSITORY = "https://github.com/Arcadia-Science/data-hub.git"
DEFAULT_REF = "staging"

# A start and, before it, a shutdown that Windows takes its time for.
_POWER_SECONDS = 20 * 60
# The first install also installs Docker or Python, on a slow disk.
_INSTALL_SECONDS = 40 * 60

_IF_INSTALLED = f"if (-not (Test-Path '{CURRENT}')) {{ throw 'Nothing is installed' }}"
_WINDOWS_PYTHON = f"& (Get-Content '{CURRENT}')"
# What a machine answers that was never installed or, on Linux, whose containers `down` deleted.
_NOTHING_THERE = re.compile(r"Nothing is installed|No such container|docker: (command )?not found")


def app_url(text: str) -> str:
    """The origin of *text*, an https address. Only what a host name can have is let through,
    because it goes into a script that runs on the machines."""
    parts = urlsplit(text.strip())
    if (
        parts.scheme != "https"
        or not re.fullmatch(r"[A-Za-z0-9.-]+(:[0-9]+)?", parts.netloc)
        or parts.path not in ("", "/")
        or parts.query
        or parts.fragment
    ):
        raise click.ClickException(f"{_URL_VARIABLE} has to look like https://datahub.example.org.")
    return f"https://{parts.netloc}"


def commit_of(branch: str) -> str:
    """The commit that *branch* of this repository is at, on GitHub.

    The machines run that code with a staging token, so only a branch that someone could push
    here will do: no pull request from a fork, no tag, no bare commit.
    """
    name = f"refs/heads/{branch}"
    result = subprocess.run(["git", "ls-remote", REPOSITORY, name], capture_output=True, text=True)
    if result.returncode != 0:
        raise click.ClickException(f"GitHub didn't list the branches: {result.stderr.strip()}")
    # Git also takes a pattern, and matches the end of a longer name.
    for line in result.stdout.splitlines():
        commit, _, found = line.partition("\t")
        if found == name and re.fullmatch(r"[0-9a-f]{40}", commit):
            return commit
    raise click.ClickException(f"There is no branch {branch} on GitHub. Push it first.")


def install_script(machine: str, commit: str, url: str) -> str:
    """What `up` runs on a machine. *commit* and *url* have been checked by the two above."""
    folder = Path(__file__).parent
    if machine == "Windows":
        script = (folder / "install.ps1").read_text(encoding="utf-8")
        return f"$Commit = '{commit}'\n$AppUrl = '{url}'\n{script}"
    script = (folder / "install.sh").read_text(encoding="utf-8")
    return f"COMMIT={shlex.quote(commit)}\nAPP_URL={shlex.quote(url)}\n{script}"


def talk_script(instrument_id: str, *command: str) -> str:
    """Runs one of the commands of `test_watchers.pc` on a PC."""
    if instrument_id == WINDOWS_PC.instrument_id:
        arguments = " ".join(encoded(*command))
        return (
            f"$ErrorActionPreference = 'Stop'\n{_IF_INSTALLED}\n"
            f"{_WINDOWS_PYTHON} -m test_watchers.pc {arguments}\nexit $LASTEXITCODE"
        )
    return shlex.join(containers.talk_command(instrument_id, *encoded(*command)))


def looks_script(instrument_ids: Iterable[str]) -> str:
    """Prints a line for each container that is running: its instrument, a tab, and its `look`."""
    one = "\n".join(
        f"(look=$({talk_script(name, 'look-without-answers')} 2>/dev/null) && "
        f'printf \'%s\\t%s\\n\' {shlex.quote(name)} "$look" >"$folder"/{shlex.quote(name)}) &'
        for name in instrument_ids
    )
    # Into files, so that two lines don't end up in each other.
    return f'folder=$(mktemp -d)\n{one}\nwait\ncat /dev/null "$folder"/*\nrm -r "$folder"'


def stop_script(machine: str) -> str:
    """Stops the watchers on a machine, if there are any."""
    if machine == "Windows":
        return (
            f"if (Test-Path '{CURRENT}') {{ {_WINDOWS_PYTHON} -m test_watchers.machine stop }}\n"
            "exit $LASTEXITCODE"
        )
    return f"if command -v docker >/dev/null; then {shlex.join(containers.DOWN)}; fi"


def _warn(what: str) -> None:
    click.echo(what, err=True)


class Staging:
    """`--env staging`. `local.Local` is the other one.

    It has no `skip_wait`: that changes the database, which staging never allows. So a state that
    takes minutes to show takes them here.
    """

    pcs = {**PCS, WINDOWS_PC.instrument_id: WINDOWS_PC}
    # Each look is a command through Systems Manager.
    pause = 3.0

    def __init__(self) -> None:
        settings = {**dotenv_values(SETTINGS_FILE, interpolate=False), **os.environ}
        url, token = settings.get(_URL_VARIABLE), settings.get(_TOKEN_VARIABLE)
        if not (url and token):
            raise click.ClickException(
                f"Copy packages/test-watchers/.env.example to {SETTINGS_FILE.name} in the same "
                f"folder, and fill in {_URL_VARIABLE} and {_TOKEN_VARIABLE}. See {DOCS}."
            )
        self.url = app_url(url)
        self.api = Api(
            self.url,
            token.strip(),
            hints={
                401: f"Is {_TOKEN_VARIABLE} a token of staging that still works?",
                403: f"{DOCS} lists the scopes that {_TOKEN_VARIABLE} needs.",
                None: f"Is {_URL_VARIABLE} the address of staging?",
            },
        )
        self._aws = Aws()

    @cached_property
    def _machines(self) -> list[Machine]:
        return machines_of_the_stack(self._aws)

    # -- the machines -------------------------------------------------------

    def up(self, ref: str | None) -> None:
        # Everything that can be wrong is checked before a machine is turned on.
        in_data_hub = {each["id"] for each in self.api.instruments()}
        if missing := [name for name in self.pcs if name not in in_data_hub]:
            # Only a reseeded staging has them all, so this also refuses production.
            raise click.ClickException(
                f"{self.url} has no {', '.join(missing)}. Run the Reseed staging workflow first."
            )
        branch = ref or DEFAULT_REF
        commit = commit_of(branch)
        machines = self._machines
        check_token_parameter(self._aws)
        click.echo(f"Installing {branch} at {commit[:12]}. The first time takes several minutes.")
        scripts = {machine: install_script(machine.name, commit, self.url) for machine in machines}
        bring_up(scripts)

    def resume(self) -> None:
        """Turn the machines on. What is installed on them starts by itself, with its files."""
        turn_on(self._machines)

    def check_still_on(self) -> None:
        """An error if a machine was turned off since `resume` turned it on. It isn't turned on
        again, because that could undo someone's `down`."""
        for machine in self._machines:
            if machine.state() not in (MachineState.READY, MachineState.STARTING):
                raise click.ClickException(
                    f"The {machine.name} machine was turned off while its PCs were coming back. "
                    "Run `resume` again."
                )

    def down(self) -> None:
        for machine in self._machines:
            state = machine.state()
            if state is MachineState.READY:
                click.echo(f"{machine.name}: stopping the watchers")
                try:
                    machine.run(stop_script(machine.name), seconds=180)
                except (CommandFailed, NoAnswer) as exc:
                    # Turning it off stops them as well, only less tidily.
                    click.echo(f"{machine.name}: they didn't stop by themselves: {exc}")
            if state in (MachineState.READY, MachineState.STARTING):
                machine.turn_off()
                state = MachineState.STOPPING
            click.echo(f"{machine.name} machine: {state}")

    # -- the PCs ------------------------------------------------------------

    def ask(self, instrument_id: str, request: dict[str, Any]) -> str:
        return self._talk(instrument_id, "ask", json.dumps(request)).strip()

    def look(self, instrument_id: str) -> dict[str, Any]:
        return json.loads(self._talk(instrument_id, "look-without-answers"))

    def follow(self, instrument_id: str, request: str) -> dict[str, Any]:
        """`look`, once there is news of *request*. The PC waits for that and not the command."""
        return json.loads(self._talk(instrument_id, "follow", request))

    def looks(self, warn: Callable[[str], None] = _warn) -> dict[str, dict[str, Any] | None]:
        """What `look` returns for each PC, or None for one that is off. The PCs of a machine that
        is on and didn't answer are left out. *warn* gets what is wrong with a machine."""
        looks: dict[str, dict[str, Any] | None] = dict.fromkeys(self.pcs)
        for machine in self._machines:
            if (state := machine.state()) is not MachineState.READY:
                warn(f"The {machine.name} machine is {state}.")
                continue
            # What can still be found out about the other machine is worth showing.
            try:
                if machine.name == "Windows":
                    looks[WINDOWS_PC.instrument_id] = self.look(WINDOWS_PC.instrument_id)
                    continue
                for line in machine.run(looks_script(PCS)).splitlines():
                    name, _, look = line.partition("\t")
                    looks[name] = json.loads(look)
            except (CommandFailed, NoAnswer, PcOff) as exc:
                warn(f"{machine.name} machine: {exc}")
                if isinstance(exc, NoAnswer):
                    for name, pc in self.pcs.items():
                        if pc.windows == (machine.name == "Windows"):
                            del looks[name]
        return looks

    def _talk(self, instrument_id: str, *command: str) -> str:
        linux, windows = self._machines
        machine = windows if self.pcs[instrument_id].windows else linux
        if not machine.is_on():
            state = machine.state()
            start_with = "up" if state is MachineState.GONE else "resume"
            raise PcOff(f"the {machine.name} machine is {state}", start_with)
        try:
            return machine.run(talk_script(instrument_id, *command))
        except CommandFailed as exc:
            # The PC can still be starting. `up` would empty its watch folder, and `resume` waits
            # for it, and says so if only `up` helps.
            start_with = "up" if _NOTHING_THERE.search(str(exc)) else "resume"
            raise PcOff(str(exc), start_with) from exc


def bring_up(scripts: dict[Machine, str]) -> None:
    """Turn each machine on and run its script on it, both at the same time.

    `aws` has the table. A machine that fails ends the command. The other one finishes what it
    was sent by itself.
    """
    installing: dict[Machine, str] = {}
    started = time.monotonic()

    def step(machine: Machine, say: Callable[[str], None]) -> bool:
        if machine not in installing:
            if _is_ready(machine, say, started):
                say("installing")
                installing[machine] = machine.send(scripts[machine], _INSTALL_SECONDS)
            return False
        if _is_installed(machine, installing[machine]):
            say("installed")
            return True
        if time.monotonic() - started > _POWER_SECONDS + _INSTALL_SECONDS:
            raise click.ClickException(
                f"The install on the {machine.name} machine doesn't end. {DOCS} says how "
                "to look at it."
            )
        return False

    _repeat(step, scripts)


def turn_on(machines: Iterable[Machine]) -> None:
    """Turn each machine on that isn't, and wait until both take commands. It sends none."""
    started = time.monotonic()

    def step(machine: Machine, say: Callable[[str], None]) -> bool:
        if not _is_ready(machine, say, started):
            return False
        say(MachineState.READY)
        return True

    _repeat(step, machines)


def _repeat(
    step: Callable[[Machine, Callable[[str], None]], bool], machines: Iterable[Machine]
) -> None:
    """Take *step* for each machine again and again, until it returns True for all of them. What
    it says about a machine is printed when that is news."""
    said: dict[Machine, str] = {}

    def say(machine: Machine, what: str) -> None:
        if said.get(machine) != what:
            said[machine] = what
            click.echo(f"{machine.name} machine: {what}")

    left = list(machines)
    while left:
        left = [machine for machine in left if not step(machine, partial(say, machine))]
        if left:
            time.sleep(5)


def _is_ready(machine: Machine, say: Callable[[str], None], started: float) -> bool:
    """Whether *machine* takes commands. If it is off, this turns it on. *started* is when the
    wait for it began."""
    state = machine.state()
    if state is MachineState.READY:
        return True
    say(state)
    if state is MachineState.OFF:
        machine.turn_on()
    if state is MachineState.GONE:
        raise click.ClickException(
            f"The {machine.name} machine was deleted. An admin has to run "
            "`make test-watchers-teardown` and `make test-watchers-deploy`."
        )
    if time.monotonic() - started > _POWER_SECONDS:
        raise click.ClickException(
            f"The {machine.name} machine is still {state} after "
            f"{_POWER_SECONDS // 60} minutes. {DOCS} says how to look at it."
        )
    return False


def _is_installed(machine: Machine, command_id: str) -> bool:
    try:
        output = machine.output(command_id)
    except CommandFailed as exc:
        raise click.ClickException(
            f"The install on the {machine.name} machine failed: {exc}\n"
            "The version before still runs, if there was one."
        ) from exc
    if output is None and not machine.is_on():
        raise click.ClickException(
            f"The {machine.name} machine was turned off during the install. Run `up` again."
        )
    return output is not None
