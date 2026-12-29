"""Forgetting one file, so that a new file at its path is reported like any other.

The watcher drops a file at a path it already has in a run, and a restart rebuilds that memory
from the state database. Once a file has been deleted from this PC, `FileMonitor.request_forget`
clears its path from the run's list in memory, the state database and the monitor's own list of
waiting files, and then looks at the path again.

These tests use a real `StateDB`, `RunDetector` and `FileMonitor`, and a stand-in for the server
and the uploader.
"""

from __future__ import annotations
import logging
import sqlite3
import threading
from collections.abc import Callable, Generator
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from data_hub_watcher.api_client import ApiError
from data_hub_watcher.monitor import FileMonitor
from data_hub_watcher.run_detector import FileInfo, RunDetector, RunState, relative_key
from data_hub_watcher.state import StateDB


@pytest.fixture()
def watch_dir(tmp_path: Path) -> Path:
    d = tmp_path / "watch"
    d.mkdir()
    return d


@dataclass
class Watcher:
    """The parts of one watcher process that remember files."""

    state_db: StateDB
    detector: RunDetector
    monitor: FileMonitor
    client: MagicMock
    # The names handed to each call of the upload callback.
    uploads: list[list[str]]

    def tick(self) -> None:
        """One stability check, on this thread."""
        self.monitor._check_pending()

    def arrive(self, *paths: Path) -> None:
        """Files show up while the watcher runs, and become stable one after the other."""
        for path in paths:
            self.monitor._enqueue(path)
            self.tick()

    def forget(self, relative_path: str) -> None:
        self.monitor.request_forget(relative_path)
        self.tick()

    def retry_now(self) -> None:
        """Make the scheduled retries due, and run the tick that retries one."""
        for run_id in self.detector._retry_at:
            self.detector._retry_at[run_id] = 0.0
        self.tick()

    def posted(self) -> list[list[str]]:
        """The files each POST carried."""
        return [_names(c.args[1]) for c in self.client.report_run.call_args_list]

    def patched(self) -> list[list[str]]:
        """The files each PATCH carried, whether the server accepted it or not."""
        return [_names(c.args[2]) for c in self.client.update_run.call_args_list]

    def in_memory(self, run_id: str = "RUN1") -> list[str]:
        return [f.filename for f in self.detector._runs[run_id].files]


def _names(payload: dict[str, list[dict[str, str]]]) -> list[str]:
    return [f["filename"] for f in payload["detected_files"]]


StartWatcher = Callable[..., Watcher]


@pytest.fixture()
def start(tmp_path: Path, watch_dir: Path) -> Generator[StartWatcher, None, None]:
    """Start watcher "processes" on the same state database, and close them at the end."""
    started: list[StateDB] = []

    def start_watcher(
        *,
        stability_period: int = 0,
        recursive: bool = True,
        report_only: Callable[[str, float], bool] | None = None,
    ) -> Watcher:
        state_db = StateDB(tmp_path / "state.db")
        started.append(state_db)
        client = MagicMock()
        client.report_run.return_value = SimpleNamespace(id="api-run")
        uploads: list[list[str]] = []

        def upload(run_id: str, files: list[FileInfo]) -> int:
            uploads.append([f.filename for f in files])
            for f in files:
                key = relative_key(f.path, watch_dir)
                # Also clears the file's `pending_uploads` row.
                state_db.record_upload(
                    f.filename,
                    f"sha of {f.path.read_text()}",
                    f"inst-1/{key}",
                    relative_path=key,
                    size_bytes=f.size_bytes,
                    mtime=f.mtime,
                )
            return len(files)

        detector = RunDetector(
            pattern=r"^([^/]+)/" if recursive else r"^([^_]+)_",
            instrument_id="inst-1",
            watcher_id="watcher-1",
            client=client,
            state_db=state_db,
            event_reporter=MagicMock(),
            counters=MagicMock(),
            upload_callback=upload,
            watch_directory=watch_dir,
        )
        monitor = FileMonitor(
            watch_directory=watch_dir,
            file_patterns=["*.csv"],
            stability_period=stability_period,
            on_stable_file=detector.on_stable_file,
            on_tick=detector.retry_failed_reports,
            on_forget=detector.forget_file,
            state_db=state_db,
            recursive=recursive,
            report_only=report_only,
            on_report_only_file=lambda path: detector.on_stable_file(path, upload=False),
        )
        # As in `start_runtime`: hydrate, then scan.
        detector.hydrate_from_state_db()
        monitor._initial_scan()
        return Watcher(state_db, detector, monitor, client, uploads)

    yield start_watcher
    for state_db in started:
        state_db.close()


def _write(watch_dir: Path, relative: str, content: str | None = None) -> Path:
    path = watch_dir / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(relative if content is None else content)
    return path


def _known_paths(state_db: StateDB) -> set[str]:
    """Every path the state database remembers in any table."""
    paths = {row[0] for row in state_db.iter_uploaded_stat_keys()}
    paths |= {row[0] for row in state_db.iter_detected_stat_keys()}
    paths |= {row[0] for row in state_db.iter_baseline_stat_keys()}
    paths |= {record.relative_path for record in state_db.pending_uploads()}
    return paths


def _refuse_writes_to(state_db: StateDB, table: str, operation: str) -> None:
    """Make *operation* on *table* fail, as a write that can't be made does."""
    state_db._conn.execute(
        f"CREATE TRIGGER refuse BEFORE {operation} ON {table} "
        "BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END"
    )
    state_db._conn.commit()


def _allow_writes(state_db: StateDB) -> None:
    state_db._conn.execute("DROP TRIGGER refuse")
    state_db._conn.commit()


UNAVAILABLE = ApiError("Service unavailable", status_code=503)


class TestTheCursors:
    @pytest.mark.parametrize("position", range(4))
    @pytest.mark.parametrize(
        ("uploaded", "patched"),
        [(uploaded, patched) for patched in range(5) for uploaded in range(patched + 1)],
    )
    def test_each_cursor_still_marks_the_same_files(
        self, start: StartWatcher, watch_dir: Path, position: int, uploaded: int, patched: int
    ) -> None:
        w = start()
        names = ["a.csv", "b.csv", "c.csv", "d.csv"]
        run = RunState(
            run_id="RUN1",
            files=[FileInfo(watch_dir / "RUN1" / n, n, 1) for n in names],
            reported=True,
            patched_file_count=patched,
            uploaded_file_count=uploaded,
        )
        w.detector._runs["RUN1"] = run
        forgotten = names[position]

        w.forget(f"RUN1/{forgotten}")

        def without(expected: list[str]) -> list[str]:
            return [n for n in expected if n != forgotten]

        left = w.in_memory()
        assert left == without(names)
        assert left[: run.patched_file_count] == without(names[:patched])
        assert left[: run.uploaded_file_count] == without(names[:uploaded])

    @pytest.mark.parametrize("forgotten", ["a.csv", "b.csv", "c.csv"])
    def test_the_next_file_of_the_run_is_sent_and_uploaded_alone(
        self, start: StartWatcher, watch_dir: Path, forgotten: str
    ) -> None:
        w = start()
        w.arrive(*[_write(watch_dir, f"RUN1/{n}.csv") for n in "abc"])
        assert w.uploads == [["a.csv"], ["b.csv"], ["c.csv"]]
        (watch_dir / "RUN1" / forgotten).unlink()
        w.forget(f"RUN1/{forgotten}")

        w.arrive(_write(watch_dir, "RUN1/d.csv"))

        assert w.posted() == [["a.csv"]]
        assert w.patched() == [["b.csv"], ["c.csv"], ["d.csv"]]
        assert w.uploads == [["a.csv"], ["b.csv"], ["c.csv"], ["d.csv"]]
        assert _known_paths(w.state_db) == {
            f"RUN1/{n}" for n in ("a.csv", "b.csv", "c.csv", "d.csv") if n != forgotten
        }

    @pytest.mark.parametrize("forgotten", ["a.csv", "b.csv", "c.csv"])
    def test_a_failed_update_is_retried_with_the_files_that_are_left(
        self, start: StartWatcher, watch_dir: Path, forgotten: str
    ) -> None:
        w = start()
        w.arrive(_write(watch_dir, "RUN1/a.csv"))
        w.client.update_run.side_effect = UNAVAILABLE
        w.arrive(_write(watch_dir, "RUN1/b.csv"), _write(watch_dir, "RUN1/c.csv"))
        w.client.reset_mock(side_effect=True)
        (watch_dir / "RUN1" / forgotten).unlink()

        # The retry is due at the same check, and the forget goes first.
        w.monitor.request_forget(f"RUN1/{forgotten}")
        w.retry_now()

        backlog = [n for n in ("b.csv", "c.csv") if n != forgotten]
        assert w.patched() == [backlog]
        assert w.uploads == [["a.csv"], backlog]
        assert w.detector._retry_at == {}

    def test_a_retry_with_nothing_left_to_send_sends_nothing(
        self, start: StartWatcher, watch_dir: Path
    ) -> None:
        w = start()
        w.arrive(_write(watch_dir, "RUN1/a.csv"))
        w.client.update_run.side_effect = UNAVAILABLE
        late = _write(watch_dir, "RUN1/b.csv")
        w.arrive(late)
        w.client.reset_mock(side_effect=True)
        late.unlink()

        w.forget("RUN1/b.csv")
        w.retry_now()

        assert w.patched() == []
        assert w.uploads == [["a.csv"]]
        assert w.detector._retry_at == {}

    @pytest.mark.parametrize("forgotten", ["a.csv", "b.csv"])
    def test_a_file_reported_and_not_uploaded_yet_is_still_uploaded(
        self, start: StartWatcher, watch_dir: Path, forgotten: str
    ) -> None:
        w = start()
        w.arrive(_write(watch_dir, "RUN1/a.csv"))
        upload = w.detector._upload_cb
        w.detector._upload_cb = MagicMock(side_effect=RuntimeError("boom"))
        w.arrive(_write(watch_dir, "RUN1/b.csv"))  # Reported, and its upload raised.
        w.detector._upload_cb = upload
        (watch_dir / "RUN1" / forgotten).unlink()

        w.forget(f"RUN1/{forgotten}")
        w.arrive(_write(watch_dir, "RUN1/c.csv"))

        assert w.patched() == [["b.csv"], ["c.csv"]]
        assert w.uploads == [["a.csv"], [n for n in ("b.csv", "c.csv") if n != forgotten]]

    def test_a_report_that_is_not_recorded_yet_is_recorded_without_the_file(
        self, start: StartWatcher, watch_dir: Path
    ) -> None:
        w = start()
        _refuse_writes_to(w.state_db, "pending_uploads", "INSERT")
        path = _write(watch_dir, "RUN1/a.csv")
        w.arrive(path)  # The server has the file, and the state database doesn't.
        path.unlink()

        w.forget("RUN1/a.csv")
        _allow_writes(w.state_db)
        w.retry_now()

        # The retry still records the run itself, and has nothing to upload.
        assert w.state_db.get_run("RUN1") is not None
        assert _known_paths(w.state_db) == set()
        assert w.uploads == []
        assert w.detector._retry_at == {}
        assert w.detector._runs["RUN1"].unrecorded is None


class TestTheOtherFiles:
    def test_those_of_other_runs_stay(self, start: StartWatcher, watch_dir: Path) -> None:
        w = start()
        paths = [_write(watch_dir, f"{run}/a.csv") for run in ("RUN1", "RUN2", "RUN3")]
        w.arrive(*paths)
        paths[1].unlink()

        w.forget("RUN2/a.csv")
        for run in ("RUN1", "RUN2", "RUN3"):
            w.arrive(_write(watch_dir, f"{run}/b.csv"))

        assert w.in_memory("RUN1") == w.in_memory("RUN3") == ["a.csv", "b.csv"]
        assert w.in_memory("RUN2") == ["b.csv"]
        assert w.monitor._forget_requests == {}
        assert w.patched() == [["b.csv"]] * 3
        assert w.uploads == [["a.csv"]] * 3 + [["b.csv"]] * 3

    def test_those_of_a_run_the_server_never_accepted_are_still_reported(
        self, start: StartWatcher, watch_dir: Path
    ) -> None:
        w = start()
        w.client.report_run.side_effect = UNAVAILABLE
        path = _write(watch_dir, "RUN1/a.csv")
        w.arrive(path, _write(watch_dir, "RUN1/b.csv"))
        w.client.reset_mock(side_effect=True)
        path.unlink()

        w.forget("RUN1/a.csv")
        w.retry_now()

        assert w.posted() == [["b.csv"]]
        assert w.uploads == [["b.csv"]]


class TestTheOnlyFileOfItsRun:
    def test_the_next_file_of_a_reported_run_updates_it(
        self, start: StartWatcher, watch_dir: Path
    ) -> None:
        w = start()
        path = _write(watch_dir, "RUN1/a.csv")
        w.arrive(path)
        path.unlink()
        w.forget("RUN1/a.csv")

        w.arrive(_write(watch_dir, "RUN1/b.csv"))

        assert w.posted() == [["a.csv"]]
        assert w.patched() == [["b.csv"]]
        assert w.uploads == [["a.csv"], ["b.csv"]]

    def test_a_run_the_server_never_accepted_is_not_reported_without_files(
        self, start: StartWatcher, watch_dir: Path
    ) -> None:
        w = start()
        w.client.report_run.side_effect = UNAVAILABLE
        path = _write(watch_dir, "RUN1/a.csv")
        w.arrive(path)
        w.client.reset_mock(side_effect=True)
        path.unlink()

        w.forget("RUN1/a.csv")

        assert w.detector._runs == {}
        assert w.detector._retry_at == {}
        w.client.report_run.assert_not_called()

    def test_a_path_that_two_runs_have_is_forgotten_by_both(
        self, start: StartWatcher, watch_dir: Path
    ) -> None:
        # A run-detection pattern that changed leaves the path recorded under two run IDs.
        first = start()
        for run_id in ("RUN1", "OLD"):
            first.state_db.record_report(
                run_id, [("RUN1/a.csv", "a.csv", 1, 1.0, None)], new_run=True
            )
        w = start()
        assert w.in_memory("RUN1") == w.in_memory("OLD") == ["a.csv"]

        w.forget("RUN1/a.csv")

        assert w.in_memory("RUN1") == w.in_memory("OLD") == []
        assert _known_paths(w.state_db) == set()


class TestANewFileAtAForgottenPath:
    def test_it_is_reported_and_uploaded_while_the_watcher_runs(
        self, start: StartWatcher, watch_dir: Path
    ) -> None:
        w = start()
        path = _write(watch_dir, "RUN1/a.csv")
        w.arrive(path, _write(watch_dir, "RUN1/b.csv"))
        path.unlink()
        w.forget("RUN1/a.csv")

        w.arrive(_write(watch_dir, "RUN1/a.csv", "a different file"))

        assert w.patched() == [["b.csv"], ["a.csv"]]
        assert w.uploads == [["a.csv"], ["b.csv"], ["a.csv"]]

    def test_one_that_landed_before_the_forget_is_picked_up_after_it(
        self, start: StartWatcher, watch_dir: Path
    ) -> None:
        w = start()
        path = _write(watch_dir, "RUN1/a.csv")
        w.arrive(path)
        path.unlink()
        w.arrive(_write(watch_dir, "RUN1/a.csv", "a different file"))
        # The detector still knew the path, so it dropped the file, and no event comes again.
        assert w.patched() == []
        assert w.monitor._pending == {}

        w.forget("RUN1/a.csv")

        assert w.patched() == [["a.csv"]]
        assert w.uploads == [["a.csv"], ["a.csv"]]

    def test_it_waits_to_become_stable_first(self, start: StartWatcher, watch_dir: Path) -> None:
        w = start(stability_period=60)
        path = _write(watch_dir, "RUN1/a.csv")
        w.detector.on_stable_file(path)
        path.write_text("a different file")

        w.forget("RUN1/a.csv")

        assert list(w.monitor._pending) == [path]
        assert w.patched() == []
        w.monitor._pending[path].last_changed -= 60
        w.tick()
        assert w.patched() == [["a.csv"]]

    def test_it_is_uploaded_even_if_the_scan_had_marked_the_path_report_only(
        self, start: StartWatcher, watch_dir: Path
    ) -> None:
        path = _write(watch_dir, "RUN1/a.csv")
        w = start(report_only=lambda _relative_path, _mtime: True)
        assert w.monitor._report_only_paths == {path}

        w.forget("RUN1/a.csv")

        assert w.uploads == [["a.csv"]]


class TestWhatIsQueuedAfterAForget:
    """Only what the initial scan would queue is."""

    def test_a_file_outside_the_watch_folder_is_not(
        self, start: StartWatcher, tmp_path: Path
    ) -> None:
        outside = _write(tmp_path, "outside/a.csv")
        w = start(stability_period=60)

        w.forget("../outside/a.csv")
        w.forget(str(outside))

        assert w.monitor._pending == {}

    def test_a_folder_a_link_and_another_file_type_are_not(
        self, start: StartWatcher, watch_dir: Path
    ) -> None:
        w = start(stability_period=60)
        (watch_dir / "RUN1" / "folder.csv").mkdir(parents=True)
        (watch_dir / "RUN1" / "link.csv").symlink_to(_write(watch_dir, "RUN1/notes.txt"))

        for name in ("folder.csv", "link.csv", "notes.txt"):
            w.forget(f"RUN1/{name}")

        assert w.monitor._pending == {}

    def test_a_file_in_a_subfolder_is_not_when_only_the_top_folder_is_watched(
        self, start: StartWatcher, watch_dir: Path
    ) -> None:
        w = start(stability_period=60, recursive=False)
        top = _write(watch_dir, "RUN1_a.csv")
        _write(watch_dir, "sub/RUN1_a.csv")

        w.forget("sub/RUN1_a.csv")
        w.forget("RUN1_a.csv")

        assert list(w.monitor._pending) == [top]


class TestAfterARestart:
    def test_a_path_with_no_file_stays_forgotten(
        self, start: StartWatcher, watch_dir: Path
    ) -> None:
        first = start()
        path = _write(watch_dir, "RUN1/a.csv")
        first.arrive(path, _write(watch_dir, "RUN1/b.csv"))
        path.unlink()
        first.forget("RUN1/a.csv")
        # A later report of the run writes its manifest again, and must leave the file out.
        first.arrive(_write(watch_dir, "RUN1/c.csv"))
        first.state_db.close()

        second = start()
        second.tick()

        assert second.in_memory() == ["b.csv", "c.csv"]
        second.client.report_run.assert_not_called()
        second.client.update_run.assert_not_called()
        assert second.uploads == []

    @pytest.mark.parametrize("while_stopped", [True, False])
    def test_a_new_file_at_the_path_is_reported(
        self, start: StartWatcher, watch_dir: Path, while_stopped: bool
    ) -> None:
        first = start()
        path = _write(watch_dir, "RUN1/a.csv")
        first.arrive(path, _write(watch_dir, "RUN1/b.csv"))
        path.unlink()
        first.forget("RUN1/a.csv")
        first.state_db.close()

        if while_stopped:
            _write(watch_dir, "RUN1/a.csv", "a different file")
            second = start()
            second.tick()  # The initial scan found the file.
        else:
            second = start()
            second.arrive(_write(watch_dir, "RUN1/a.csv", "a different file"))

        assert second.patched() == [["a.csv"]]
        assert second.uploads == [["a.csv"]]

    def test_the_run_of_a_forgotten_only_file_is_reported_again_with_its_next_file(
        self, start: StartWatcher, watch_dir: Path
    ) -> None:
        first = start()
        path = _write(watch_dir, "RUN1/a.csv")
        first.arrive(path)
        path.unlink()
        first.forget("RUN1/a.csv")
        first.state_db.close()

        second = start()
        assert second.detector._runs == {}
        second.arrive(_write(watch_dir, "RUN1/b.csv"))

        assert second.posted() == [["b.csv"]]

    def test_a_kill_right_after_the_write_leaves_the_path_forgotten(
        self, start: StartWatcher, watch_dir: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        first = start()
        path = _write(watch_dir, "RUN1/a.csv")
        first.arrive(path)
        path.unlink()
        forget_path = first.state_db.forget_path

        def write_and_die(relative_path: str) -> dict[str, int]:
            forget_path(relative_path)
            raise SystemExit

        monkeypatch.setattr(first.state_db, "forget_path", write_and_die)
        with pytest.raises(SystemExit):
            first.forget("RUN1/a.csv")
        first.state_db.close()

        second = start()

        assert second.detector._runs == {}

    def test_a_request_that_a_kill_cut_off_can_be_made_again(
        self, start: StartWatcher, watch_dir: Path
    ) -> None:
        first = start()
        path = _write(watch_dir, "RUN1/a.csv")
        first.arrive(path)
        path.unlink()
        first.monitor.request_forget("RUN1/a.csv")
        first.state_db.close()  # The process dies before the next check.
        _write(watch_dir, "RUN1/a.csv", "a different file")

        second = start()
        second.tick()
        # The path came back with the state database, and the new file was dropped.
        assert second.patched() == []
        second.forget("RUN1/a.csv")

        assert second.patched() == [["a.csv"]]


class TestRequestsThatChangeNothing:
    def test_a_path_the_watcher_does_not_know(self, start: StartWatcher, watch_dir: Path) -> None:
        w = start()
        w.arrive(_write(watch_dir, "RUN1/a.csv"))

        # Not in any run, not on disk, and one of a run the watcher doesn't have.
        w.forget("RUN1/a.csv.csv")
        w.forget("RUN1")
        w.forget("RUN2/a.csv")
        w.forget("")

        assert w.in_memory() == ["a.csv"]
        assert _known_paths(w.state_db) == {"RUN1/a.csv"}
        assert w.posted() == [["a.csv"]] and w.patched() == []

    def test_a_path_asked_for_twice(self, start: StartWatcher, watch_dir: Path) -> None:
        w = start()
        path = _write(watch_dir, "RUN1/a.csv")
        w.arrive(path, *[_write(watch_dir, f"RUN1/{n}.csv") for n in "bc"])
        path.unlink()

        w.monitor.request_forget("RUN1/a.csv")
        w.monitor.request_forget("RUN1/a.csv")
        w.tick()
        w.forget("RUN1/a.csv")

        run = w.detector._runs["RUN1"]
        assert w.in_memory() == ["b.csv", "c.csv"]
        assert (run.patched_file_count, run.uploaded_file_count) == (2, 2)

    def test_a_path_asked_for_again_after_its_new_file_was_reported(
        self, start: StartWatcher, watch_dir: Path
    ) -> None:
        w = start()
        path = _write(watch_dir, "RUN1/a.csv")
        w.arrive(path)
        path.write_text("a different file")
        w.forget("RUN1/a.csv")

        w.forget("RUN1/a.csv")

        # The new file is reported once more, which the server accepts as the same file.
        assert w.patched() == [["a.csv"], ["a.csv"]]
        assert w.in_memory() == ["a.csv"]
        assert _known_paths(w.state_db) == {"RUN1/a.csv"}


class TestAForgetThatFails:
    def test_nothing_is_forgotten_and_it_is_tried_again_at_the_next_check(
        self, start: StartWatcher, watch_dir: Path, caplog: pytest.LogCaptureFixture
    ) -> None:
        w = start()
        path = _write(watch_dir, "RUN1/a.csv")
        w.arrive(path)
        path.unlink()
        _refuse_writes_to(w.state_db, "detected_files", "DELETE")

        with caplog.at_level(logging.WARNING, logger="data_hub_watcher.monitor"):
            w.forget("RUN1/a.csv")  # Does not raise.
            w.tick()

        assert w.in_memory() == ["a.csv"]
        # The upload's row was deleted before the write that failed, and was rolled back.
        assert w.state_db.has_stat_match("RUN1/a.csv", len("RUN1/a.csv"), _recorded_mtime(w))
        assert [r.levelname for r in caplog.records] == ["WARNING"]
        _allow_writes(w.state_db)

        w.tick()

        assert w.in_memory() == []
        assert _known_paths(w.state_db) == set()

    def test_the_rest_of_the_check_still_runs_and_the_other_paths_get_their_turn(
        self, start: StartWatcher, watch_dir: Path
    ) -> None:
        w = start()
        paths = [_write(watch_dir, f"RUN1/{n}.csv") for n in "abc"]
        w.arrive(*paths)
        for path in paths:
            path.unlink()
        forget_file = w.detector.forget_file

        def forget_all_but_a(relative_path: str) -> None:
            if relative_path == "RUN1/a.csv":
                raise sqlite3.OperationalError("disk I/O error")
            forget_file(relative_path)

        w.monitor._on_forget = forget_all_but_a
        for n in "abc":
            w.monitor.request_forget(f"RUN1/{n}.csv")

        # The first check stops at the failure, and still reports the file that became stable.
        w.arrive(_write(watch_dir, "RUN1/d.csv"))
        assert w.patched() == [["b.csv"], ["c.csv"], ["d.csv"]]
        w.tick()

        assert w.in_memory() == ["a.csv", "d.csv"]
        assert list(w.monitor._forget_requests) == ["RUN1/a.csv"]

    def test_a_monitor_that_was_given_nothing_to_forget_with_says_so(
        self, start: StartWatcher, caplog: pytest.LogCaptureFixture
    ) -> None:
        w = start()
        w.monitor._on_forget = None

        with caplog.at_level(logging.ERROR, logger="data_hub_watcher.monitor"):
            w.forget("RUN1/a.csv")

        assert "Can't forget RUN1/a.csv" in caplog.text


def _recorded_mtime(w: Watcher) -> float:
    return w.detector._runs["RUN1"].files[0].mtime


class TestThreads:
    def test_a_request_is_only_noted_even_while_the_check_holds_the_waiting_files(
        self, start: StartWatcher, watch_dir: Path
    ) -> None:
        w = start()
        path = _write(watch_dir, "RUN1/a.csv")
        w.arrive(path)
        path.unlink()

        with w.monitor._lock:
            other = threading.Thread(target=w.monitor.request_forget, args=("RUN1/a.csv",))
            other.start()
            other.join(timeout=10)
            assert not other.is_alive()

        assert w.in_memory() == ["a.csv"]
        assert _known_paths(w.state_db) == {"RUN1/a.csv"}

    def test_the_running_monitor_forgets_on_its_stability_thread(
        self, start: StartWatcher, watch_dir: Path
    ) -> None:
        w = start()
        path = _write(watch_dir, "RUN1/a.csv")
        w.arrive(path)
        path.unlink()
        forgotten = threading.Event()
        threads: list[threading.Thread] = []
        forget_file = w.detector.forget_file

        def forget(relative_path: str) -> None:
            threads.append(threading.current_thread())
            forget_file(relative_path)
            forgotten.set()

        w.monitor._on_forget = forget
        w.monitor.start()
        try:
            w.monitor.request_forget("RUN1/a.csv")
            assert forgotten.wait(10)
            assert threads == [w.monitor._checker_thread]
        finally:
            assert w.monitor.stop()

        assert w.in_memory() == []


class TestAMonitorThatStops:
    def test_a_request_made_before_the_last_pass_is_carried_out(
        self, start: StartWatcher, watch_dir: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        w = start()
        path = _write(watch_dir, "RUN1/a.csv")
        w.arrive(path)
        path.write_text("a different file")
        # The stop signal is set before the checker's first check, so only the last pass runs.
        monkeypatch.setattr(w.monitor, "_check_pending", MagicMock())
        w.monitor.start()
        w.monitor.request_forget("RUN1/a.csv")

        assert w.monitor.stop()

        assert w.in_memory() == []
        assert _known_paths(w.state_db) == set()
        # Nothing would look at a queued file any more. The next start's scan finds it.
        assert w.monitor._pending == {}
        w.state_db.close()
        second = start()
        second.tick()
        assert second.posted() == [["a.csv"]]

    def test_a_request_made_after_it_stopped_does_nothing(
        self, start: StartWatcher, watch_dir: Path
    ) -> None:
        w = start()
        path = _write(watch_dir, "RUN1/a.csv")
        w.arrive(path)
        path.unlink()
        w.monitor.start()
        assert w.monitor.stop()

        w.monitor.request_forget("RUN1/a.csv")

        assert w.in_memory() == ["a.csv"]
        assert _known_paths(w.state_db) == {"RUN1/a.csv"}

    def test_a_last_pass_that_fails_ends_the_checker_without_an_error(
        self, start: StartWatcher
    ) -> None:
        w = start()
        forget = MagicMock(side_effect=sqlite3.OperationalError("disk I/O error"))
        w.monitor._on_forget = forget
        w.monitor.request_forget("RUN1/a.csv")
        w.monitor._checker_stop.set()

        w.monitor._stability_loop()  # Returns, and does not raise.

        forget.assert_called_once_with("RUN1/a.csv")
