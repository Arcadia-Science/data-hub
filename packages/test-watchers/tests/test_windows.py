"""The parts of the Windows PC, against a small stand-in for Windows.

`watcher/e2e/test_test_watchers.py` runs the same code on a real one.
"""

from __future__ import annotations
import itertools
import subprocess
import sys
from collections.abc import Sequence
from dataclasses import replace
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest
from dotenv import dotenv_values

from data_hub_watcher import service
from test_watchers import windows
from test_watchers.machine import main as run_on_the_machine
from test_watchers.pcs import WINDOWS_PC
from test_watchers.process import watcher_variables
from test_watchers.windows import WindowsWatcher


class FakeWindows:
    """One service, and a Service Control Manager that restarts it if that is turned on."""

    def __init__(self) -> None:
        self.state = "stopped"
        self.restarts_failed_service = True
        self.starts_service_at_boot = True
        self.stops_when_asked = True
        self.commands: list[list[str]] = []
        self.returncode = 0

    def run(self, argv: Sequence[str], **_: Any) -> subprocess.CompletedProcess[str]:
        command = list(argv)
        self.commands.append(command)
        if command[:2] == ["sc.exe", "failure"]:
            self.restarts_failed_service = command[-1] != ""
        if command[:2] == ["sc.exe", "config"]:
            self.starts_service_at_boot = command[-1] != "demand"
        if command[0] == "taskkill.exe" and self.state != "stopped":
            self.state = "running" if self.restarts_failed_service else "stopped"
        return subprocess.CompletedProcess(command, self.returncode, "", "it said no")

    def start(self) -> None:
        assert self.state == "stopped"
        self.state = "start_pending"

    def stop(self) -> None:
        assert self.state == "running", "a service that is starting takes no stop"
        self.state = "stop_pending"

    def pass_time(self, _seconds: float) -> None:
        if self.state == "start_pending":
            self.state = "running"
        elif self.state == "stop_pending" and self.stops_when_asked:
            self.state = "stopped"


@pytest.fixture
def machine(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> FakeWindows:
    machine = FakeWindows()
    monkeypatch.setattr(service, "start_service", machine.start)
    monkeypatch.setattr(service, "stop_service", machine.stop)
    monkeypatch.setattr(service, "query_service_status", lambda: {"state": machine.state})
    monkeypatch.setattr(windows.subprocess, "run", machine.run)
    seconds = iter(range(10_000))
    clock = {"sleep": machine.pass_time, "monotonic": lambda: next(seconds)}
    monkeypatch.setattr(
        windows, "time", type("Clock", (), {k: staticmethod(v) for k, v in clock.items()})
    )
    monkeypatch.setattr(windows, "ROOT", tmp_path)
    monkeypatch.setattr(windows, "CURRENT", str(tmp_path / "current.txt"))
    monkeypatch.setattr(windows, "_RUN_FOLDER", tmp_path / "run")
    monkeypatch.setattr(windows, "_FILES_FOLDER", tmp_path / "files")
    monkeypatch.setattr(windows, "_CONFIG_FOLDER", tmp_path / ".data-hub")
    monkeypatch.setattr(windows, "_ENV_FILE", tmp_path / ".data-hub/.env.staging")
    return machine


def test_a_killed_service_stays_down(machine: FakeWindows) -> None:
    watcher = WindowsWatcher()
    watcher.start()
    assert watcher.running()
    watcher.kill()
    assert not watcher.running()


def test_only_the_program_starts_the_service_after_a_restart(machine: FakeWindows) -> None:
    """Windows does it two minutes later, and could undo a state that was asked for by then."""
    WindowsWatcher().start()
    assert not machine.starts_service_at_boot


def test_a_service_that_is_starting_is_stopped_once_it_runs(machine: FakeWindows) -> None:
    machine.start()
    WindowsWatcher().stop()
    assert machine.state == "stopped"
    # Nothing to do now.
    WindowsWatcher().stop()


def test_a_service_that_is_stopping_already_is_waited_for(machine: FakeWindows) -> None:
    """Windows refuses a second stop. A program that was killed can have asked for the first."""
    WindowsWatcher().start()
    machine.stop()
    WindowsWatcher().stop()
    assert machine.state == "stopped"


def test_a_service_that_does_not_stop_is_killed(machine: FakeWindows) -> None:
    WindowsWatcher().start()
    machine.stops_when_asked = False
    with pytest.raises(TimeoutError):
        WindowsWatcher().stop()
    assert machine.state == "stopped"


@pytest.mark.parametrize("returncode", [0, 1115, 1190])
def test_a_restart_that_is_on_its_way_can_be_asked_for_again(
    machine: FakeWindows, returncode: int
) -> None:
    machine.returncode = returncode
    windows.restart_pc()
    command = machine.commands[-1]
    assert command[:2] == ["shutdown.exe", "/r"]
    # The answer to the command has to get back to AWS before this.
    assert int(command[3]) >= 10


def test_a_restart_that_windows_refuses_is_an_error(machine: FakeWindows) -> None:
    machine.returncode = 5
    with pytest.raises(RuntimeError, match="it said no"):
        windows.restart_pc()


@pytest.mark.parametrize("returncode", [0, 1116])
def test_a_restart_is_cancelled_if_there_is_one(machine: FakeWindows, returncode: int) -> None:
    machine.returncode = returncode
    windows.cancel_restart()
    assert machine.commands == [["shutdown.exe", "/a"]]


def test_a_restart_that_has_begun_cannot_be_cancelled(machine: FakeWindows) -> None:
    machine.returncode = 1115
    with pytest.raises(RuntimeError, match="it said no"):
        windows.cancel_restart()


class FakeRegistry:
    """The part of the registry that is in memory. `winreg` is Python's own, and has nothing to
    create such a key with. `win32api` does, and `ty` knows the names in `winreg` only."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.keys: dict[str, int] = {}
        # Each change in the registry comes later than the one before.
        times = itertools.count(1)

        def create_key(_root: int, name: str, _access: int, *, Options: int) -> tuple[str, int]:
            assert Options == 1, "the key would still be there after a restart"
            if name not in self.keys:
                self.keys[name] = next(times)
            return name, 1

        winreg, win32api = ModuleType("winreg"), ModuleType("win32api")
        vars(winreg).update(HKEY_LOCAL_MACHINE=0, KEY_READ=0, REG_OPTION_VOLATILE=1)
        vars(win32api).update(
            RegCreateKeyEx=create_key, RegQueryInfoKey=lambda key: (0, 0, self.keys[key])
        )
        for module in (winreg, win32api):
            monkeypatch.setitem(sys.modules, module.__name__, module)


def test_the_mailbox_is_empty_after_windows_restarted_and_only_then(
    machine: FakeWindows, monkeypatch: pytest.MonkeyPatch
) -> None:
    registry = FakeRegistry(monkeypatch)
    (windows.run_folder() / "status.json").write_text("{}")
    assert (windows.run_folder() / "status.json").exists()
    registry.keys.clear()
    assert list(windows.run_folder().iterdir()) == []


def test_switching_names_the_new_version_before_it_ends_the_old_one(
    machine: FakeWindows, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Cut off in between, the program that the task starts next is the new one."""
    (tmp_path / "run").mkdir()
    (tmp_path / "files/Data").mkdir(parents=True)
    done: list[str] = []

    def powershell(script: str) -> None:
        assert Path(windows.CURRENT).read_text() == sys.executable
        done.append(script)

    monkeypatch.setattr(windows, "_powershell", powershell)
    variables = watcher_variables("staging", "dhub_secret", may_delete_files=False)
    windows.switch("https://datahub.example.org", variables)
    assert done == [windows._END_PROGRAM, windows._START_PROGRAM]
    # The new version starts at `online`, with no files.
    assert not (tmp_path / "run").exists() and not (tmp_path / "files").exists()
    variables = dotenv_values(windows._ENV_FILE)
    assert variables["DATA_HUB_API_KEY"] == "dhub_secret"
    assert variables["TEST_WATCHER_APP_URL"] == "https://datahub.example.org"
    # The setting that keeps the watcher from updating itself.
    assert variables["DATA_HUB_WATCHER_UPDATE_IDLE_TICKS"] == "999999999"


@pytest.mark.parametrize("may_delete", [True, False])
def test_the_windows_service_may_delete_files_only_if_its_pc_may(
    machine: FakeWindows, monkeypatch: pytest.MonkeyPatch, may_delete: bool
) -> None:
    monkeypatch.setattr(windows, "_powershell", lambda _: None)
    monkeypatch.setenv("TEST_WATCHERS_TOKEN", "dhub_secret")
    pc = replace(WINDOWS_PC, may_delete_files=may_delete)
    monkeypatch.setattr("test_watchers.machine.WINDOWS_PC", pc)
    run_on_the_machine(["switch", "https://datahub.example.org"])
    variables = dotenv_values(windows._ENV_FILE)
    allowed = "1" if may_delete else None
    assert variables.get("DATA_HUB_WATCHER_ALLOW_LOCAL_DELETION") == allowed


@pytest.mark.parametrize(
    ("registered", "expected"),
    [
        (sys.executable, []),
        (None, ["install"]),
        # Cut off as it was registered, or from the version before.
        ("", ["uninstall", "wait", "install"]),
        (r"C:\test-watcher\versions\old\python.exe", ["uninstall", "wait", "install"]),
    ],
)
def test_the_service_runs_from_the_version_of_the_program(
    machine: FakeWindows,
    monkeypatch: pytest.MonkeyPatch,
    registered: str | None,
    expected: list[str],
) -> None:
    done: list[str] = []
    monkeypatch.setattr(windows, "_registered", lambda: registered)
    monkeypatch.setattr(service, "uninstall_service", lambda: done.append("uninstall"))
    monkeypatch.setattr(
        service, "wait_for_service_removed", lambda **_: done.append("wait") or True
    )
    monkeypatch.setattr(service, "install_service", lambda *_: done.append("install"))
    windows.register_service()
    assert done == expected
