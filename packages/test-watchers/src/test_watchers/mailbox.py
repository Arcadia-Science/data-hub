"""How commands and the program on a PC talk: files in one folder.

A command leaves a request and reads the status, and only the program writes the status. The
folder is empty after the PC was switched off, so a PC that is switched on again has forgotten
what it was asked for and goes to `online`.
"""

from __future__ import annotations
import json
import os
import time
import uuid
from collections.abc import Callable
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from test_watchers.states import State


@dataclass
class Status:
    """What the program is doing, as `look` prints it."""

    wanted: State = State.ONLINE
    # The request that asked for `wanted`, until it is answered.
    request: str | None = None
    # When the last step of the recipe was done, or null while it isn't.
    reached_at: str | None = None
    problem: str | None = None
    # Something only the command may do, for the command to read and do.
    needs: dict[str, Any] | None = None
    answers: dict[str, dict[str, Any]] = field(default_factory=dict)


def ask(run_folder: Path, request: dict[str, Any]) -> str:
    """Leave *request* for the program, and return the name its answer will have."""
    name = f"{time.time_ns()}-{uuid.uuid4().hex[:8]}"
    folder = run_folder / "requests"
    folder.mkdir(exist_ok=True)
    write(folder / f"{name}.json", request)
    return name


def look(run_folder: Path) -> dict[str, Any]:
    """The program's status, and the names of the requests it hasn't taken yet."""
    # In this order, a request that is taken in between is in one place or the other.
    waiting = [path.stem for path in (run_folder / "requests").glob("*.json")]
    try:
        text = patiently(lambda: (run_folder / "status.json").read_text(encoding="utf-8"))
        status = json.loads(text)
    except FileNotFoundError:
        status = asdict(Status(problem="The PC is starting"))
    return {**status, "waiting": waiting}


def follow(run_folder: Path, name: str, seconds: float = 20) -> dict[str, Any]:
    """`look`, once the request *name* is answered or forgotten or needs the command's help.

    It gives up after *seconds*. The answers to other requests are left out. For a command that
    pays for each look with a round trip through AWS.
    """
    deadline = time.monotonic() + seconds
    while True:
        status = look(run_folder)
        in_progress = name in (status["request"], *status["waiting"])
        needs_help = status["request"] == name and status["needs"]
        if name in status["answers"] or not in_progress or needs_help:
            break
        if time.monotonic() >= deadline:
            break
        time.sleep(0.2)
    return {**status, "answers": {k: v for k, v in status["answers"].items() if k == name}}


def write(path: Path, content: dict[str, Any]) -> None:
    write_text(path, json.dumps(content))


def write_text(path: Path, text: str) -> None:
    # In one step, so nobody reads half a file.
    unfinished = path.with_suffix(".tmp")
    unfinished.write_text(text, encoding="utf-8")
    patiently(lambda: os.replace(unfinished, path))


def patiently[T](action: Callable[[], T], seconds: float = 5) -> T:
    """Do *action*, again while Windows refuses it because another process has the file open."""
    deadline = time.monotonic() + seconds
    while True:
        try:
            return action()
        except PermissionError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.05)
