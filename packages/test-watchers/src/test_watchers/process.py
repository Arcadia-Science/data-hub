"""Starting and stopping the watcher on a PC. `windows` has the one for Windows."""

from __future__ import annotations
import contextlib
import os
import queue
import signal
import subprocess
import threading
from collections.abc import Mapping
from pathlib import Path
from typing import Literal, Protocol

from data_hub_watcher import testing_overrides

# What `data-hub-watcher watch` prints once it has started, or has started to wait.
_READY_LINE = "Press Ctrl+C to stop."
_START_SECONDS = 90
# Longer than the watcher's own limit for a stop (`STOP_BUDGET_SECONDS`).
_STOP_SECONDS = 60


# How often a watcher talks to Data Hub, in seconds. Less often on staging, where each call is paid
# for and stored.
_INTERVALS = {"preview": "5", "staging": "15"}

# The watcher's own word for the Data Hub it reports to. Both keep it from deleting files, unless
# `watcher_variables` allows it.
type WatcherEnvironment = Literal["preview", "staging"]


def watcher_variables(
    environment: WatcherEnvironment, token: str, *, may_delete_files: bool
) -> dict[str, str]:
    """The environment variables of the watcher on a test PC."""
    variables = {
        "DATA_HUB_API_KEY": token,
        testing_overrides.HEARTBEAT_INTERVAL_ENV_VAR: _INTERVALS[environment],
        testing_overrides.UPLOAD_POLL_INTERVAL_ENV_VAR: _INTERVALS[environment],
    }
    if environment != "preview":
        # Never idle for long enough to update itself. A `preview` watcher doesn't anyway.
        variables[testing_overrides.UPDATE_IDLE_TICKS_ENV_VAR] = "999999999"
    if may_delete_files:
        variables[testing_overrides.ALLOW_LOCAL_DELETION_ENV_VAR] = "1"
    return variables


class WatcherProcess(Protocol):
    """All that `Program` needs to know about how a watcher runs on its kind of PC."""

    def running(self) -> bool: ...

    def start(self) -> None:
        """Start the watcher, and return once it watches or waits."""
        ...

    def stop(self) -> None:
        """Stop it the way a person would, so that it tells Data Hub. Nothing if stopped."""
        ...

    def kill(self) -> None:
        """End it so that it can't tell anyone, and make sure it stays down."""
        ...


class LinuxWatcher:
    """`data-hub-watcher watch` as a child process. Its output goes to ours."""

    def __init__(self, env: Mapping[str, str]) -> None:
        self._env = dict(env)
        self._process: subprocess.Popen[str] | None = None

    def running(self) -> bool:
        return self._process is not None and self._process.poll() is None

    def start(self) -> None:
        self._process = process = subprocess.Popen(
            ["data-hub-watcher", "watch"],
            env={**os.environ, "PYTHONUNBUFFERED": "1", **self._env},
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            errors="replace",
        )
        started: queue.Queue[bool] = queue.Queue()

        def copy_output() -> None:
            assert process.stdout is not None
            for line in process.stdout:
                print(line, end="", flush=True)
                if _READY_LINE in line:
                    started.put(True)
            started.put(False)

        threading.Thread(target=copy_output, daemon=True).start()
        try:
            if started.get(timeout=_START_SECONDS):
                return
        except queue.Empty:
            self.kill()
            raise TimeoutError("The watcher took too long to start") from None
        raise RuntimeError(f"The watcher ended with code {process.wait()} as it started")

    def stop(self) -> None:
        if self._process is None:
            return
        self._process.terminate()
        try:
            self._process.wait(_STOP_SECONDS)
        except subprocess.TimeoutExpired:
            self.kill()
            raise TimeoutError("The watcher took too long to stop") from None

    def kill(self) -> None:
        if self._process is not None:
            self._process.kill()
            self._process.wait()


def kill_leftovers() -> None:
    """End a watcher that outlived the program that started it.

    It ends every watcher on the computer, so only call it on a pretend PC.
    """
    for command in Path("/proc").glob("[0-9]*/cmdline"):
        with contextlib.suppress(OSError):
            if b"data-hub-watcher\0watch\0" in command.read_bytes():
                os.kill(int(command.parent.name), signal.SIGKILL)
