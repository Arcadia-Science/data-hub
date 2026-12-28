"""Unit tests for FileMonitor's structured event emissions.

Two anomalies that previously only logged locally now surface as
``EventType.ERROR`` events:

* ``kind=stability_timeout`` -- a file kept changing past the
  configured ``max_stability_wait_seconds`` and was abandoned.
* ``kind=stable_callback_failed`` -- the on-stable-file callback raised.

Tests drive ``_check_pending`` directly (with a forced-out-of-window
``first_seen``) so we don't have to wait the real stability window in
unit tests.
"""

from __future__ import annotations
import time
from collections.abc import Generator
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from data_hub_watcher.constants import MAX_STABILITY_WAIT_SECONDS
from data_hub_watcher.events import EventReporter
from data_hub_watcher.monitor import FileMonitor, _PendingFile
from data_hub_watcher.state import StateDB


@pytest.fixture()
def state_db(tmp_path: Path) -> Generator[StateDB, None, None]:
    db = StateDB(tmp_path / "state.db")
    yield db
    db.close()


@pytest.fixture()
def watch_dir(tmp_path: Path) -> Path:
    d = tmp_path / "watch"
    d.mkdir()
    return d


def _make_monitor(
    watch_dir: Path,
    state_db: StateDB,
    *,
    on_stable_file: MagicMock | None = None,
    reporter: MagicMock | None = None,
    max_stability_wait_seconds: int = MAX_STABILITY_WAIT_SECONDS,
    on_tick: MagicMock | None = None,
) -> FileMonitor:
    return FileMonitor(
        watch_directory=watch_dir,
        file_patterns=["*.csv"],
        stability_period=1,
        max_stability_wait_seconds=max_stability_wait_seconds,
        on_stable_file=on_stable_file or MagicMock(),
        on_tick=on_tick,
        state_db=state_db,
        recursive=False,
        event_reporter=reporter,
    )


class TestStabilityTimeout:
    def test_emits_event_for_abandoned_file(self, watch_dir: Path, state_db: StateDB) -> None:
        reporter = MagicMock(spec=EventReporter)
        monitor = _make_monitor(watch_dir, state_db, reporter=reporter)

        f = watch_dir / "growing.csv"
        f.write_text("a")
        st = f.stat()

        # Manually plant a pending entry whose first_seen is older than
        # the default max wait so _check_pending classifies it as timed
        # out without waiting in the test.
        now = time.monotonic()
        monitor._pending[f] = _PendingFile(
            path=f,
            size=st.st_size,
            mtime=st.st_mtime,
            first_seen=now - MAX_STABILITY_WAIT_SECONDS - 1,
            # Not yet stable, however long the check takes to start.
            last_changed=now + 3600,
        )

        monitor._check_pending()

        # The pending entry was discarded.
        assert f not in monitor._pending
        # And a structured event was emitted with the correct schema.
        assert reporter.report_error.call_count == 1
        call = reporter.report_error.call_args
        assert call.args[0] == "stability_timeout"
        assert call.kwargs["path"] == str(f)
        assert call.kwargs["max_wait_seconds"] == MAX_STABILITY_WAIT_SECONDS

    def test_uses_configured_max_wait(self, watch_dir: Path, state_db: StateDB) -> None:
        reporter = MagicMock(spec=EventReporter)
        custom_max_wait = 10
        monitor = _make_monitor(
            watch_dir,
            state_db,
            reporter=reporter,
            max_stability_wait_seconds=custom_max_wait,
        )

        f = watch_dir / "growing.csv"
        f.write_text("a")
        st = f.stat()
        now = time.monotonic()
        monitor._pending[f] = _PendingFile(
            path=f,
            size=st.st_size,
            mtime=st.st_mtime,
            first_seen=now - custom_max_wait - 1,
            # Not yet stable, however long the check takes to start.
            last_changed=now + 3600,
        )

        monitor._check_pending()

        assert f not in monitor._pending
        call = reporter.report_error.call_args
        assert call.args[0] == "stability_timeout"
        assert call.kwargs["max_wait_seconds"] == custom_max_wait

    def test_a_file_that_changed_since_the_last_check_still_times_out(
        self, watch_dir: Path, state_db: StateDB
    ) -> None:
        # A file written to more often than the checker runs has changed at every check.
        reporter = MagicMock(spec=EventReporter)
        monitor = _make_monitor(watch_dir, state_db, reporter=reporter)

        f = watch_dir / "growing.csv"
        f.write_text("a longer file than the check before saw")
        st = f.stat()
        now = time.monotonic()
        monitor._pending[f] = _PendingFile(
            path=f,
            size=st.st_size - 1,
            mtime=st.st_mtime,
            first_seen=now - MAX_STABILITY_WAIT_SECONDS - 1,
            last_changed=now - 1,
        )

        monitor._check_pending()

        assert f not in monitor._pending
        assert reporter.report_error.call_count == 1
        assert reporter.report_error.call_args.args[0] == "stability_timeout"

    def test_no_reporter_does_not_crash(self, watch_dir: Path, state_db: StateDB) -> None:
        """A FileMonitor built without a reporter must still function.

        Tests that build FileMonitor in isolation pass reporter=None.
        The timeout path used to log only; it should keep doing so
        without raising when the reporter is absent.
        """
        monitor = _make_monitor(watch_dir, state_db, reporter=None)
        f = watch_dir / "growing.csv"
        f.write_text("a")
        st = f.stat()
        now = time.monotonic()
        monitor._pending[f] = _PendingFile(
            path=f,
            size=st.st_size,
            mtime=st.st_mtime,
            first_seen=now - MAX_STABILITY_WAIT_SECONDS - 1,
            # Not yet stable, however long the check takes to start.
            last_changed=now + 3600,
        )

        monitor._check_pending()  # must not raise

        assert f not in monitor._pending


class TestStableCallbackFailure:
    def test_callback_exception_emits_event(self, watch_dir: Path, state_db: StateDB) -> None:
        reporter = MagicMock(spec=EventReporter)
        on_stable = MagicMock(side_effect=RuntimeError("downstream blew up"))
        monitor = _make_monitor(
            watch_dir,
            state_db,
            on_stable_file=on_stable,
            reporter=reporter,
        )

        f = watch_dir / "ready.csv"
        f.write_text("hello")
        st = f.stat()
        now = time.monotonic()
        monitor._pending[f] = _PendingFile(
            path=f,
            size=st.st_size,
            mtime=st.st_mtime,
            first_seen=now - 5,
            last_changed=now - 5,  # already past the 1 s stability period
        )

        monitor._check_pending()

        on_stable.assert_called_once_with(f)
        assert reporter.report_error.call_count == 1
        call = reporter.report_error.call_args
        assert call.args[0] == "stable_callback_failed"
        assert call.kwargs["path"] == str(f)
        assert "downstream blew up" in call.kwargs["error"]


class TestTickCallback:
    def test_runs_when_no_files_are_pending(self, watch_dir: Path, state_db: StateDB) -> None:
        on_tick = MagicMock()
        monitor = _make_monitor(watch_dir, state_db, on_tick=on_tick)

        monitor._check_pending()

        on_tick.assert_called_once_with()

    def test_runs_after_stable_file_callbacks(self, watch_dir: Path, state_db: StateDB) -> None:
        calls: list[str] = []
        monitor = _make_monitor(
            watch_dir,
            state_db,
            on_stable_file=MagicMock(side_effect=lambda _path: calls.append("stable")),
            on_tick=MagicMock(side_effect=lambda: calls.append("tick")),
        )
        f = watch_dir / "ready.csv"
        f.write_text("hello")
        st = f.stat()
        now = time.monotonic()
        monitor._pending[f] = _PendingFile(
            path=f,
            size=st.st_size,
            mtime=st.st_mtime,
            first_seen=now - 5,
            last_changed=now - 5,
        )

        monitor._check_pending()

        assert calls == ["stable", "tick"]

    def test_exception_does_not_escape(self, watch_dir: Path, state_db: StateDB) -> None:
        on_tick = MagicMock(side_effect=RuntimeError("tick blew up"))
        monitor = _make_monitor(watch_dir, state_db, on_tick=on_tick)

        monitor._check_pending()  # Must not raise, or the checker thread would die.

        on_tick.assert_called_once_with()
