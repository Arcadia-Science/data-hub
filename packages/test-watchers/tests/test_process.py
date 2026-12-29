from __future__ import annotations
import os
import sys
from pathlib import Path
from typing import Any

import pytest

from test_watchers import pc, process, program
from test_watchers.pcs import PCS
from test_watchers.process import LinuxWatcher

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="the stand-in is a shell script")


@pytest.fixture
def stand_in(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A `data-hub-watcher` that says it is ready, and writes down that it was stopped."""
    script = tmp_path / "data-hub-watcher"
    script.write_text(
        '#!/bin/sh\n[ -z "$BROKEN" ] || exit 7\n'
        f"trap 'echo stopped > {tmp_path}/said; exit 0' TERM\n"
        'echo "Press Ctrl+C to stop."\nwhile true; do sleep 0.05; done\n'
    )
    script.chmod(0o755)
    monkeypatch.setenv("PATH", f"{tmp_path}{os.pathsep}{os.environ['PATH']}")
    return tmp_path


def test_a_stop_lets_the_watcher_say_goodbye_and_a_kill_does_not(stand_in: Path) -> None:
    watcher = LinuxWatcher({})
    watcher.start()
    assert watcher.running()
    watcher.kill()
    assert not watcher.running()
    assert not (stand_in / "said").exists()
    watcher.start()
    watcher.stop()
    assert not watcher.running()
    assert (stand_in / "said").exists()


def test_another_watcher_on_the_computer_is_left_alone(stand_in: Path) -> None:
    """It could be the developer's own. Only Linux has the `/proc` that would show it."""
    first = LinuxWatcher({})
    first.start()
    LinuxWatcher({})
    first.stop()
    assert (stand_in / "said").exists()


def test_a_watcher_that_refuses_to_start_is_an_error(stand_in: Path) -> None:
    with pytest.raises(RuntimeError, match="code 7"):
        LinuxWatcher({"BROKEN": "1"}).start()


@pytest.mark.parametrize("environment", ["preview", "staging"])
@pytest.mark.parametrize("instrument", PCS)
def test_a_container_lets_its_watcher_delete_files_only_if_its_pc_may(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, instrument: str, environment: str
) -> None:
    given: list[dict[str, str]] = []

    class Stand:
        """In place of the watcher and of the program."""

        def __init__(self, first: Any, **_: Any) -> None:
            if isinstance(first, dict):
                given.append(first)

        def run(self) -> None: ...

        def stop(self) -> None: ...

    (tmp_path / "token").write_text("dhub_secret\n")
    monkeypatch.setattr(pc, "TOKEN_FILE", tmp_path / "token")
    monkeypatch.setattr(pc.signal, "signal", lambda *_: None)
    # It would end every watcher on this computer.
    monkeypatch.setattr(process, "kill_leftovers", lambda: None)
    monkeypatch.setattr(process, "LinuxWatcher", Stand)
    monkeypatch.setattr(program, "Program", Stand)
    monkeypatch.setenv(pc.APP_URL_VARIABLE, "https://datahub.example.org")
    monkeypatch.setenv(pc.INSTRUMENT_VARIABLE, instrument)
    monkeypatch.setenv(pc.ENVIRONMENT_VARIABLE, environment)
    pc._run_in_container()
    allowed = "1" if PCS[instrument].may_delete_files else None
    assert [each.get("DATA_HUB_WATCHER_ALLOW_LOCAL_DELETION") for each in given] == [allowed]
