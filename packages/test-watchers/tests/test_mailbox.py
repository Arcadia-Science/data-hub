from __future__ import annotations
import os
import threading
import time
from pathlib import Path
from typing import Any

import pytest

from test_watchers import mailbox
from test_watchers.mailbox import ask, follow, look, patiently, write


def _status(**changes: Any) -> dict[str, Any]:
    return {"wanted": "online", "request": None, "needs": None, "answers": {}, **changes}


def test_a_status_is_written_although_someone_is_reading_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Windows refuses to replace a file that is open."""
    replace, tries = os.replace, []

    def refuse_twice(source: Path, target: Path) -> None:
        tries.append(source)
        if len(tries) < 3:
            raise PermissionError("another process has it open")
        replace(source, target)

    monkeypatch.setattr(mailbox.os, "replace", refuse_twice)
    write(tmp_path / "status.json", _status(wanted="stopped"))
    assert look(tmp_path)["wanted"] == "stopped"


def test_a_file_that_stays_locked_is_an_error() -> None:
    def refuse() -> None:
        raise PermissionError("no")

    with pytest.raises(PermissionError):
        patiently(refuse, seconds=0.1)


def test_follow_waits_for_the_answer_and_leaves_out_the_others(tmp_path: Path) -> None:
    name = ask(tmp_path, {"do": "set", "state": "stopped"})

    def answer() -> None:
        time.sleep(0.3)
        write(tmp_path / "status.json", _status(answers={"other": {}, name: {"runs": ["a"]}}))

    threading.Thread(target=answer).start()
    assert follow(tmp_path, name)["answers"] == {name: {"runs": ["a"]}}


@pytest.mark.parametrize(
    "news",
    [
        pytest.param({"request": "r", "needs": {"do": "deregister"}}, id="needs help"),
        # The PC was restarted.
        pytest.param({}, id="forgotten"),
    ],
)
def test_follow_returns_as_soon_as_the_command_has_something_to_do(
    tmp_path: Path, news: dict[str, Any]
) -> None:
    write(tmp_path / "status.json", _status(**news))
    started = time.monotonic()
    follow(tmp_path, "r")
    assert time.monotonic() - started < 5


def test_follow_gives_up(tmp_path: Path) -> None:
    write(tmp_path / "status.json", _status(request="r"))
    assert follow(tmp_path, "r", seconds=0.3)["request"] == "r"
