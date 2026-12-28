"""The Windows test PC on AWS: the real Windows service, and the program that drives it.

Everything runs as LocalSystem, which is the account of Run Command, of the scheduled task that
keeps the program running, and of the service. `install.ps1` puts each version of the code in a
folder of its own, and `current.txt` names the Python of the one in use. That file is all that
decides which version runs, so an install that is cut off changes nothing before it is written.
"""

from __future__ import annotations
import base64
import logging
import os
import shutil
import subprocess
import sys
import time
from collections.abc import Callable
from logging.handlers import RotatingFileHandler
from pathlib import Path

from dotenv import dotenv_values

from test_watchers.mailbox import write_text

ROOT = Path(r"C:\test-watcher")
# Holds the path of the Python that runs the program. Text, because the command puts it in a script
# on a computer that doesn't have Windows paths.
CURRENT = r"C:\test-watcher\current.txt"
# Has a folder for each time Windows has started since the last install.
_RUN_FOLDER = ROOT / "run"
_FILES_FOLDER = ROOT / "files"
_CONFIG_FOLDER = ROOT / ".data-hub"
# The service and the program both read it. It holds the token, and `install.ps1` leaves ROOT to
# administrators.
_ENV_FILE = _CONFIG_FOLDER / ".env.staging"
_TASK = "DataHubTestWatcher"
# A key that Windows keeps in memory, so it is gone after a restart.
_BOOT_KEY = r"SOFTWARE\DataHubTestWatcher"
# Long enough for the answer to a command to get back to AWS first.
_RESTART_DELAY_SECONDS = 15
# These mean that a restart is on its way already.
_ERROR_SHUTDOWN_IN_PROGRESS = 1115
_ERROR_SHUTDOWN_IS_SCHEDULED = 1190
# This one means that there is no restart to cancel.
_ERROR_NO_SHUTDOWN_IN_PROGRESS = 1116
# Longer than the watcher's own limit for a stop (`STOP_BUDGET_SECONDS`).
_STOP_SECONDS = 60

_END_PROGRAM = f"""
Get-ScheduledTask -TaskName {_TASK} -ErrorAction SilentlyContinue | Stop-ScheduledTask
Get-CimInstance Win32_Process -Filter "Name = 'python.exe'" |
  Where-Object {{ $_.CommandLine -like '*test_watchers.pc run*' }} |
  ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }}
"""

# The second trigger starts the program again within a minute if it died.
_START_PROGRAM = f"""
$run = '-NoProfile -ExecutionPolicy Bypass -Command "& (Get-Content {CURRENT}) ' +
  '-m test_watchers.pc run"'
$minute = New-TimeSpan -Minutes 1
Register-ScheduledTask -Force -TaskName {_TASK} `
  -Action (New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $run) `
  -Trigger @(
    (New-ScheduledTaskTrigger -AtStartup),
    (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval $minute)
  ) `
  -Settings (New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit ([TimeSpan]::Zero)) `
  -Principal (New-ScheduledTaskPrincipal -UserId 'SYSTEM' -RunLevel Highest) | Out-Null
Start-ScheduledTask -TaskName {_TASK}
"""

_DISABLE_PROGRAM = f"Disable-ScheduledTask -TaskName {_TASK} | Out-Null"


# -- the commands of `machine` ------------------------------------------------


def switch(app_url: str, variables: dict[str, str]) -> None:
    """Run this version of the code from now on, with *variables* for the watcher."""
    _CONFIG_FOLDER.mkdir(parents=True, exist_ok=True)
    lines = {**variables, "TEST_WATCHER_APP_URL": app_url}
    write_text(_ENV_FILE, "".join(f"{name}='{value}'\n" for name, value in lines.items()))
    write_text(Path(CURRENT), sys.executable)
    # The one that runs is from the version before. The new one starts at `online`, with no files,
    # as a new container does.
    _powershell(_END_PROGRAM)
    shutil.rmtree(_RUN_FOLDER, ignore_errors=True)
    shutil.rmtree(_FILES_FOLDER, ignore_errors=True)
    _powershell(_START_PROGRAM)


def stop() -> None:
    """Stop the program and the watcher until the next `switch`."""
    _powershell(_DISABLE_PROGRAM + _END_PROGRAM)
    WindowsWatcher().stop()


def _powershell(script: str) -> None:
    script = f"$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'\n{script}"
    encoded = base64.b64encode(script.encode("utf-16-le")).decode()
    _run("powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded)


# -- the program --------------------------------------------------------------


def run_folder() -> Path:
    """The folder of `mailbox`: a new, empty one each time Windows has started.

    Everyone who opens it comes through here, so a command that is faster than the program after
    a restart doesn't see what was there before.
    """
    import winreg

    import win32api

    # The first one to come here after a restart creates the key, and the others open that one.
    # Nothing changes it after that, so the time of its last change names one start of Windows.
    # The constants are from `winreg`, because `win32con` doesn't have the last one.
    key, _ = win32api.RegCreateKeyEx(
        winreg.HKEY_LOCAL_MACHINE,
        _BOOT_KEY,
        winreg.KEY_READ,
        Options=winreg.REG_OPTION_VOLATILE,
    )
    _keys, _values, changed_at = win32api.RegQueryInfoKey(key)
    folder = _RUN_FOLDER / str(changed_at)
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def run_program() -> None:
    from test_watchers.api import Api
    from test_watchers.pcs import WINDOWS_PC
    from test_watchers.program import Program

    log = RotatingFileHandler(ROOT / "program.log", maxBytes=5_000_000, backupCount=1)
    log.setFormatter(logging.Formatter("%(asctime)s %(message)s"))
    logging.getLogger().addHandler(log)
    try:
        variables = dotenv_values(_ENV_FILE)
        token, app_url = variables["DATA_HUB_API_KEY"], variables["TEST_WATCHER_APP_URL"]
        assert token and app_url
        # `service install` looks for uv, for updates that are turned off here.
        os.environ["PATH"] = f"{ROOT / 'uv'}{os.pathsep}{os.environ['PATH']}"
        register_service()
        Program(
            WINDOWS_PC,
            api=Api(app_url, token),
            app_url=app_url,
            environment="staging",
            process=WindowsWatcher(),
            config_folder=_CONFIG_FOLDER,
            watch_folder=_FILES_FOLDER / "Data",
            run_folder=run_folder(),
            restart_pc=restart_pc,
            cancel_restart=cancel_restart,
        ).run()
    except Exception:
        # Nobody sees what a scheduled task prints.
        logging.exception("The program ended")
        raise


def restart_pc() -> None:
    """Restart Windows in a few seconds. Asking again before then changes nothing."""
    result = subprocess.run(
        ["shutdown.exe", "/r", "/t", str(_RESTART_DELAY_SECONDS)], capture_output=True, text=True
    )
    if result.returncode not in (0, _ERROR_SHUTDOWN_IN_PROGRESS, _ERROR_SHUTDOWN_IS_SCHEDULED):
        raise RuntimeError(f"Windows refused to restart: {result.stderr.strip()}")


def cancel_restart() -> None:
    """Take back what `restart_pc` asked for, if anything, while Windows is still up."""
    result = subprocess.run(["shutdown.exe", "/a"], capture_output=True, text=True)
    if result.returncode not in (0, _ERROR_NO_SHUTDOWN_IN_PROGRESS):
        raise RuntimeError(f"Windows is restarting already: {result.stderr.strip()}")


# -- the service --------------------------------------------------------------


def register_service() -> None:
    """Register the watcher of this version as the Windows service, unless it is already."""
    from data_hub_watcher.service import (
        install_service,
        uninstall_service,
        wait_for_service_removed,
    )

    if (registered := _registered()) == sys.executable:
        return
    if registered is not None:
        uninstall_service()
        if not wait_for_service_removed(timeout_seconds=_STOP_SECONDS):
            raise TimeoutError("Windows still has the service of the version before")
    install_service(_CONFIG_FOLDER / "config.yaml", _ENV_FILE)


def _registered() -> str | None:
    """The Python that the service runs, "" if it was cut off as it was registered, or None if
    there is no service."""
    import winreg

    from data_hub_watcher.constants import SERVICE_NAME

    key_name = rf"SYSTEM\CurrentControlSet\Services\{SERVICE_NAME}"
    try:
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, key_name) as key:
            command = winreg.QueryValueEx(key, "ImagePath")[0]
            try:
                winreg.QueryValueEx(key, "EnvPath")
            except FileNotFoundError:
                return ""
    except FileNotFoundError:
        return None
    # `"C:\...\python.exe" -m data_hub_watcher.service`
    return command.split('"')[1] if command.startswith('"') else command.split(" ")[0]


class WindowsWatcher:
    """The watcher as the real Windows service, for `Program`. It outlives the program."""

    def running(self) -> bool:
        return self._state() != "stopped"

    def start(self) -> None:
        from data_hub_watcher.constants import SERVICE_NAME
        from data_hub_watcher.service import start_service

        # Windows restarts a service that failed after 60 and then 120 seconds. That could undo a
        # later state, and the program starts a dead watcher sooner itself.
        _run("sc.exe", "failure", SERVICE_NAME, "reset=", "0", "actions=", "")
        # `service install` also has Windows start it about two minutes after a restart. Someone can
        # have asked for a state without a running watcher by then. The program starts it at boot.
        _run("sc.exe", "config", SERVICE_NAME, "start=", "demand")
        start_service()
        self._wait_while("start_pending")

    def stop(self) -> None:
        from data_hub_watcher.service import stop_service

        self._wait_while("start_pending")
        # Not if it is stopping already, because Windows refuses that.
        if self._state() == "running":
            stop_service()
        try:
            self._wait_while("running", "stop_pending")
        except TimeoutError:
            self.kill()
            raise

    def kill(self) -> None:
        from data_hub_watcher.constants import SERVICE_NAME

        def killed() -> bool:
            # `/T` for what it started: the Python of a virtual environment starts another one.
            service = f"SERVICES eq {SERVICE_NAME}"
            subprocess.run(["taskkill.exe", "/F", "/T", "/FI", service], capture_output=True)
            return not self.running()

        _wait_until(killed, "end")

    def _wait_while(self, *states: str) -> None:
        _wait_until(lambda: self._state() not in states, "leave " + " and ".join(states))

    def _state(self) -> str:
        from data_hub_watcher.service import query_service_status

        return query_service_status()["state"]


def _wait_until(done: Callable[[], bool], what: str) -> None:
    deadline = time.monotonic() + _STOP_SECONDS
    while not done():
        if time.monotonic() >= deadline:
            raise TimeoutError(f"The service didn't {what}")
        time.sleep(0.25)


def _run(*command: str) -> None:
    result = subprocess.run(command, capture_output=True, text=True)
    if result.returncode != 0:
        output = (result.stdout + result.stderr).strip()
        raise RuntimeError(f"{command[0]} {command[1]} failed: {output}")
