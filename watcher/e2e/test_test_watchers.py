"""The Windows test PC of `test-watchers` (packages/test-watchers), with the real service.

It runs what `test-watchers --env staging` runs on the Windows machine on AWS: the install script,
with the code of this commit from GitHub, and then the command itself, state by state. Only AWS is
replaced, by a stand-in for Systems Manager that runs each script here. The one state it can't
try is `restarting`, because that restarts Windows. It asks for a restart and takes that back.

It tests a developer tool and no transition of the watcher, so it isn't in the catalog. A release
of the watcher doesn't run it (see .github/workflows/watcher-e2e.yml).
"""

from __future__ import annotations
import contextlib
import os
import shutil
import subprocess
from collections.abc import Iterator
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest
from click.testing import CliRunner

from data_hub_shared.testing import IntegrationEnv, db_query, seed_instruments
from data_hub_watcher.constants import WATCHER_LOG_DIR
from e2e_support.admin import Admin
from e2e_support.artifacts import artifacts_root
from e2e_support.waiting import wait_until
from e2e_support.windows_scm import ServiceState, WindowsHost
from test_watchers import staging, windows
from test_watchers.aws import Aws
from test_watchers.cli import cli
from test_watchers.pcs import WINDOWS_PC
from test_watchers.states import State

pytestmark = pytest.mark.e2e

PC = WINDOWS_PC.instrument_id
INSTALL_SECONDS = 15 * 60


def powershell(script: str, folder: Path, **variables: str) -> subprocess.CompletedProcess[str]:
    """Run *script* as Systems Manager does: from a file, with Windows PowerShell."""
    file = folder / "script.ps1"
    file.write_text(script, encoding="utf-8")
    # The runner's own points at the modules of another PowerShell.
    env = {name: value for name, value in os.environ.items() if name.upper() != "PSMODULEPATH"}
    return subprocess.run(
        ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(file)],
        env={**env, **variables},
        capture_output=True,
        text=True,
        timeout=INSTALL_SECONDS,
    )


class ThisMachine(Aws):
    """AWS, with this computer as the Windows machine, and it is on."""

    def __init__(self, folder: Path) -> None:
        self._folder = folder
        self._result: dict[str, str] = {}

    def call(self, service: str, operation: str, **parameters: Any) -> dict[str, Any]:
        now = datetime.now(timezone.utc)
        match operation:
            case "describe_stacks":
                outputs = {"LinuxInstanceId": "i-linux", "WindowsInstanceId": "i-windows"}
                listed = [{"OutputKey": key, "OutputValue": outputs[key]} for key in outputs]
                return {"Stacks": [{"Outputs": listed}]}
            case "describe_instances":
                instance = {"State": {"Name": "running"}, "LaunchTime": now - timedelta(hours=1)}
                return {"Reservations": [{"Instances": [instance]}]}
            case "send_command":
                assert parameters["InstanceIds"] == ["i-windows"]
                done = powershell(parameters["Parameters"]["commands"][0], self._folder)
                self._result = {
                    "Status": "Success" if done.returncode == 0 else "Failed",
                    "StatusDetails": "Success" if done.returncode == 0 else "Failed",
                    "StandardOutputContent": done.stdout,
                    "StandardErrorContent": done.stderr,
                }
                return {"Command": {"CommandId": "command"}}
            case "get_command_invocation":
                return dict(self._result)
        raise AssertionError(f"{service}:{operation} isn't expected here")


@pytest.fixture
def install(
    integration_env: IntegrationEnv,
    admin: Admin,
    watcher_token: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> Iterator[Any]:
    """Runs the install script, and points `test-watchers --env staging` at this machine and the
    test server. Everything it installed is removed afterwards."""
    seed_instruments(integration_env.db_dsn, {PC: "Windows Test PC"})
    command_token = admin.new_token(["instruments:read", "watchers:read", "watchers:admin"])
    monkeypatch.setenv("TEST_WATCHERS_STAGING_URL", integration_env.base_url)
    monkeypatch.setenv("TEST_WATCHERS_STAGING_TOKEN", command_token)
    # The test server is plain http.
    monkeypatch.setattr(staging, "app_url", lambda url: url)
    monkeypatch.setattr(staging, "Aws", lambda: ThisMachine(tmp_path))
    commit = os.environ.get("GITHUB_SHA") or subprocess.check_output(
        ["git", "rev-parse", "HEAD"], text=True, cwd=Path(__file__).parent
    )
    script = staging.install_script("Windows", commit.strip(), integration_env.base_url)

    def run() -> None:
        done = powershell(script, tmp_path, TEST_WATCHERS_TOKEN=watcher_token)
        assert done.returncode == 0, f"{done.stdout}\n{done.stderr}"

    yield run
    remove = f"Unregister-ScheduledTask -TaskName {windows._TASK} -Confirm:$false"
    # The next test of the suite removes the service, with the watcher's own command.
    for cleanup in (staging.stop_script("Windows"), remove):
        with contextlib.suppress(subprocess.TimeoutExpired):
            powershell(cleanup, tmp_path)
    artifacts_root().mkdir(parents=True, exist_ok=True)
    for log in (windows.ROOT / "program.log", WATCHER_LOG_DIR / "watcher.log"):
        with contextlib.suppress(OSError):
            shutil.copy(log, artifacts_root() / f"test-watchers-{log.name}")
    shutil.rmtree(windows.ROOT, ignore_errors=True)


def run(*arguments: str) -> str:
    result = CliRunner().invoke(cli, [*arguments, "--env", "staging"])
    assert result.exit_code == 0, result.output
    return result.output


def look() -> dict[str, Any]:
    return staging.Staging().look(PC)


def is_online() -> bool:
    status = look()
    return status["wanted"] == State.ONLINE and status["reached_at"] is not None


@pytest.mark.platforms("service")
def test_a_restart_can_be_asked_for_twice_and_taken_back(monkeypatch: pytest.MonkeyPatch) -> None:
    """The codes that `shutdown.exe` ends with. An hour is enough to take it back."""
    monkeypatch.setattr(windows, "_RESTART_DELAY_SECONDS", 3600)
    try:
        windows.restart_pc()
        windows.restart_pc()
    finally:
        windows.cancel_restart()
    windows.cancel_restart()


@pytest.mark.platforms("service")
def test_the_windows_test_pc(install: Any, integration_env: IntegrationEnv, tmp_path: Path) -> None:
    host = WindowsHost()
    install()
    wait_until(is_online, 240, what="the PC to come online after the install")

    for state, recipe in WINDOWS_PC.recipes.items():
        if recipe.restarts_pc:
            continue
        # The command waits until Data Hub shows the state, unless that takes minutes.
        output = run("set", PC, state.value)
        assert f"Asked for {state}" in output
        assert "something else" not in output
        status = host.status()
        assert status is not None
        assert (status.state is ServiceState.RUNNING) == recipe.watcher_runs, state
        # Windows doesn't bring back a watcher that was killed on purpose.
        assert not any(kind == "restart" for kind, _ in host.failure_action_list() or ())

    refused = CliRunner().invoke(cli, ["set", PC, "settings-unavailable", "--env", "staging"])
    assert "has no settings-unavailable" in refused.output

    run("set", PC, "online")
    run("drop-files", PC)
    uploaded = "SELECT count(*) FROM files WHERE status = 'uploaded'"
    wait_until(
        lambda: db_query(integration_env.db_dsn, uploaded) == [(2,)],
        90,
        what="the two files of the run to be uploaded",
    )

    # A program that dies is started again within a minute, and keeps the state.
    run("set", PC, "stopped")
    assert powershell(windows._END_PROGRAM, tmp_path).returncode == 0
    run("set", PC, "change-pending")

    # As after a restart of Windows, which empties the part of the registry that is in memory.
    forget = rf"Remove-Item 'HKLM:\{windows._BOOT_KEY}'; Start-ScheduledTask {windows._TASK}"
    assert powershell(windows._END_PROGRAM + forget, tmp_path).returncode == 0
    wait_until(is_online, 180, what="the PC to come online after a restart")

    # A second install replaces the first, and the service with it.
    before = host.config()
    install()
    wait_until(is_online, 240, what="the PC to come online after the second install")
    after = host.config()
    assert before is not None and after is not None
    assert before.binary_path != after.binary_path

    # What `down` does before it turns the machine off.
    stopped = powershell(staging.stop_script("Windows"), tmp_path)
    assert stopped.returncode == 0, stopped.stderr
    status = host.status()
    assert status is not None and status.state is ServiceState.STOPPED
    assert look()["wanted"] == State.ONLINE
