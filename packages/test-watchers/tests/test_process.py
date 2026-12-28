from __future__ import annotations
import os
import sys
from pathlib import Path

import pytest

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
