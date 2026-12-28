"""The deletion worker inside the watcher that `build_runtime` and `WatcherSupervisor` build.

`test_local_deletion.py` tests the checks on one file and the worker alone. Here the worker is
connected to the real uploader, run detector, file monitor and state database: what counts as
idle, how a deleted path is forgotten, the start, the stop, and a rebuild.

Most tests drive the monitor and the worker by hand, on the test's own thread. The classes about
starting and stopping run the real threads.
"""

from __future__ import annotations
import threading
import time
from collections.abc import Callable, Generator, Sequence
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Literal
from unittest.mock import MagicMock

import pytest

from data_hub_watcher import runtime
from data_hub_watcher.api_client import ApiError, UploadFailure
from data_hub_watcher.config_io import save_config
from data_hub_watcher.events import EventType
from data_hub_watcher.folder_probe import FolderProbe
from data_hub_watcher.heartbeat import DeregisteredReplies
from data_hub_watcher.models import (
    ApiErrorDetail,
    HeartbeatResponse,
    InstrumentConfig,
    LocalDeletionConfirmResponse,
    LocalDeletionFile,
    LocalDeletionListResponse,
    PresignedUploadResponse,
    RunDetectionConfig,
    RunningConfig,
    UploadFailuresResponse,
    UploadQueueFile,
    UploadQueueResponse,
)
from data_hub_watcher.remote_config import settings_dict
from data_hub_watcher.runtime import (
    WatcherRuntime,
    WatcherSupervisor,
    build_runtime,
    start_runtime,
    stop_runtime,
)
from data_hub_watcher.state import AppliedConfig, LocalDeletionOutcome, StateDB
from data_hub_watcher.uploader import CantReadYet, Uploader

WATCHER = "w-1"
OPT_IN = "DATA_HUB_WATCHER_ALLOW_LOCAL_DELETION"
POLL_INTERVAL = "DATA_HUB_WATCHER_UPLOAD_POLL_INTERVAL_SECONDS"
Environment = Literal["staging", "production", "preview"]


class Server:
    """A client for the watcher, with a small Data Hub behind it.

    Runs, uploads and heartbeats all work. `list_file` puts a file on the deletion list, where it
    stays until its result is acknowledged.
    """

    def __init__(self) -> None:
        self.mode: Literal["off", "dry_run", "delete"] = "delete"
        self.go = True
        self.listed: dict[int, str] = {}
        self.results: list[LocalDeletionOutcome] = []
        self.failures: list[dict[str, Any]] = []
        # The names of files whose upload the server refuses.
        self.refused: set[str] = set()
        self.during_confirm: Callable[[], None] = lambda: None
        self.client = MagicMock(name="DataHubClient")
        self.client.report_run.return_value = SimpleNamespace(id="api-run")
        self.client.send_heartbeat.return_value = HeartbeatResponse(ok=True)
        self.client.get_upload_queue.return_value = UploadQueueResponse(files=[])
        self.client.get_latest_config_revision.return_value = None
        self.client.list_config_revisions.return_value = []
        self.client.request_upload_url.side_effect = self._upload_url
        self.client.report_upload_failures.side_effect = self._upload_failures
        self.client.list_local_deletions.side_effect = self._list
        self.client.confirm_local_deletion.side_effect = self._confirm
        self.client.report_local_deletion_results.side_effect = self._results

    def list_file(self, file_id: int, relative_path: str) -> None:
        self.listed[file_id] = relative_path

    def _upload_url(
        self, instrument_id: str, run_id: str, filename: str, **_fields: Any
    ) -> PresignedUploadResponse:
        if filename in self.refused:
            raise ApiError("refused", status_code=400)
        return PresignedUploadResponse(
            upload_url="http://example.test/put", s3_bucket="b", s3_key=f"k/{filename}", file_id=1
        )

    def _upload_failures(
        self, watcher_id: str, failures: Sequence[UploadFailure]
    ) -> UploadFailuresResponse:
        self.failures.extend(failure.payload() for failure in failures)
        return UploadFailuresResponse(failed=len(failures))

    def _list(self, watcher_id: str, watch_directory: str) -> LocalDeletionListResponse:
        files = [LocalDeletionFile(file_id=i, relative_path=p) for i, p in self.listed.items()]
        return LocalDeletionListResponse(mode=self.mode, policy_version=1, files=files[:20])

    def _confirm(self, *_args: Any, **_fields: Any) -> LocalDeletionConfirmResponse:
        self.during_confirm()
        return LocalDeletionConfirmResponse(go=self.go, dry_run=False)

    def _results(self, watcher_id: str, outcomes: Sequence[LocalDeletionOutcome]) -> list[int]:
        self.results.extend(outcomes)
        for outcome in outcomes:
            self.listed.pop(outcome.file_id, None)
        return [outcome.file_id for outcome in outcomes]

    def reported_files(self) -> list[str]:
        """The path of each file the watcher reported in a run, in order."""
        payloads = [c.args[1] for c in self.client.report_run.call_args_list]
        payloads += [c.args[2] for c in self.client.update_run.call_args_list]
        return [f["relative_path"] for payload in payloads for f in payload["detected_files"]]

    def uploads_asked_for(self) -> list[str]:
        return [c.kwargs["relative_path"] for c in self.client.request_upload_url.call_args_list]


@pytest.fixture(autouse=True)
def _nothing_is_sent_to_s3(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(Uploader, "_put_to_presigned_url", lambda *_args: None)


@pytest.fixture()
def server() -> Server:
    return Server()


@pytest.fixture()
def watch_dir(tmp_path: Path) -> Path:
    folder = tmp_path / "watch"
    folder.mkdir()
    return folder


def _config(watch_dir: Path, environment: Environment = "production") -> RunningConfig:
    return RunningConfig(
        version=1,
        environment=environment,
        api_base_urls={environment: "https://example.test/api/v1"},
        watcher_ids={environment: WATCHER},
        initial_scan="full",
        instrument=InstrumentConfig(
            id="inst-1",
            watch_directory=watch_dir,
            file_patterns=["*.csv"],
            stability_period_seconds=1,
            upload_parallelism=1,
            run_detection=RunDetectionConfig(pattern=r"^([^/]+)/"),
        ),
    )


Build = Callable[..., WatcherRuntime]


@pytest.fixture()
def build(tmp_path: Path, watch_dir: Path, server: Server) -> Generator[Build, None, None]:
    """Build runtimes, one after the other, on the same folder and state database."""
    built: list[WatcherRuntime] = []

    def build_one(environment: Environment = "production", **kwargs: Any) -> WatcherRuntime:
        rt = build_runtime(
            client=server.client,
            cfg=_config(watch_dir, environment),
            db_path=tmp_path / "state.db",
            config_dir=tmp_path,
            **kwargs,
        )
        built.append(rt)
        return rt

    yield build_one
    for rt in built:
        rt.uploader.request_stop()
        assert rt.local_deletion is not None
        rt.local_deletion.stop(5)
        rt.monitor.stop()
        rt.heartbeat.stop_loop(join_timeout=5)
        rt.state_db.close()


def _write(watch_dir: Path, relative: str, content: str = "data") -> Path:
    path = watch_dir / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content)
    return path


def _check(rt: WatcherRuntime) -> None:
    """One pass of the stability checker, on this thread."""
    rt.monitor._check_pending()


def _arrive(rt: WatcherRuntime, *paths: Path) -> None:
    """Files show up, become stable, and are reported and uploaded, one after the other."""
    rt.monitor._stability_period = 0
    for path in paths:
        rt.monitor._enqueue(path)
        _check(rt)


def _delete_listed(rt: WatcherRuntime) -> None:
    """One poll of the deletion worker, on this thread."""
    assert rt.local_deletion is not None
    rt.local_deletion._poll_once()


def _known(state_db: StateDB) -> set[str]:
    """Every path the state database remembers, in any table of files."""
    tables = ("uploaded_files", "detected_files", "baseline_files", "pending_uploads")
    return {
        row[0]
        for table in tables
        for row in state_db._conn.execute(f"SELECT relative_path FROM {table}")
    }


def _wait_for(condition: Callable[[], bool], timeout: float = 15) -> None:
    deadline = time.monotonic() + timeout
    while not condition():
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.01)


# ---------------------------------------------------------------------------
# What the worker is given
# ---------------------------------------------------------------------------


class TestWiring:
    def test_a_file_is_uploaded_deleted_and_forgotten_and_the_next_one_is_new(
        self, build: Build, server: Server, watch_dir: Path
    ) -> None:
        rt = build()
        path = _write(watch_dir, "RUN1/a.csv", "first")
        _arrive(rt, path)
        assert server.uploads_asked_for() == ["RUN1/a.csv"]
        server.list_file(41, "RUN1/a.csv")

        _delete_listed(rt)
        assert not path.exists()
        assert watch_dir.is_dir() and not path.parent.exists()
        assert [(o.file_id, o.outcome, o.dry_run) for o in server.results] == [
            (41, "deleted", False)
        ]
        # The monitor's thread does the forgetting, at its next check.
        assert _known(rt.state_db) == {"RUN1/a.csv"}
        _check(rt)
        assert _known(rt.state_db) == set()
        assert rt.state_db.local_deletion_file_ids(WATCHER) == set()

        _arrive(rt, _write(watch_dir, "RUN1/a.csv", "a different file"))
        assert server.reported_files() == ["RUN1/a.csv", "RUN1/a.csv"]
        assert server.uploads_asked_for() == ["RUN1/a.csv", "RUN1/a.csv"]
        assert server.failures == []

    def test_a_new_file_at_the_path_is_uploaded_after_the_report_was_turned_away_for_a_while(
        self, build: Build, server: Server, watch_dir: Path
    ) -> None:
        # Without the outcome, the watcher would take the new file for the listed one, find it
        # changed, and never report it.
        rt = build()
        _arrive(rt, _write(watch_dir, "RUN1/a.csv", "first"))
        server.list_file(41, "RUN1/a.csv")
        accept = server.client.report_local_deletion_results.side_effect
        server.client.report_local_deletion_results.side_effect = ApiError("no", status_code=403)
        _delete_listed(rt)
        _arrive(rt, _write(watch_dir, "RUN1/a.csv", "a different file"))
        assert server.uploads_asked_for() == ["RUN1/a.csv"]

        server.client.report_local_deletion_results.side_effect = accept
        _delete_listed(rt)
        # The first check forgets the path and finds the new file, and the second uploads it.
        _check(rt)
        _check(rt)

        assert [(o.file_id, o.outcome) for o in server.results] == [(41, "deleted")]
        assert server.client.confirm_local_deletion.call_count == 1
        assert server.uploads_asked_for() == ["RUN1/a.csv", "RUN1/a.csv"]

    def test_every_request_states_the_folder_the_heartbeat_reports(
        self, build: Build, server: Server, watch_dir: Path
    ) -> None:
        rt = build()
        _arrive(rt, _write(watch_dir, "RUN1/a.csv"))
        server.list_file(41, "RUN1/a.csv")
        _delete_listed(rt)

        folder = rt.heartbeat._build_payload("watching")["watch_directory"]
        assert folder == str(watch_dir)
        client = server.client
        assert client.request_upload_url.call_args.kwargs["watch_directory"] == folder
        assert client.list_local_deletions.call_args.args == (WATCHER, folder)
        assert client.confirm_local_deletion.call_args.kwargs["watch_directory"] == folder
        assert [o.watch_directory for o in server.results] == [folder]

    def test_so_do_the_uploads_of_the_queue_and_of_an_earlier_start(
        self, build: Build, server: Server, watch_dir: Path
    ) -> None:
        # A request without the folder clears the one Data Hub has for the file.
        rt = build()
        _write(watch_dir, "RUN1/queued.csv")
        _write(watch_dir, "RUN1/pending.csv")
        server.client.get_upload_queue.return_value = UploadQueueResponse(
            files=[
                UploadQueueFile(
                    id=1,
                    instrument_id="inst-1",
                    run_id="RUN1",
                    relative_path="RUN1/queued.csv",
                    filename="queued.csv",
                )
            ]
        )
        rt.state_db.record_report(
            "RUN1",
            [("RUN1/pending.csv", "pending.csv", 4, 1.0, None)],
            new_run=True,
            pending_relative_paths=["RUN1/pending.csv"],
        )
        rt.uploader.poll_upload_queue()
        rt.uploader.retry_pending_uploads()

        asked = server.client.request_upload_url.call_args_list
        assert [(c.args[2], c.kwargs["watch_directory"]) for c in asked] == [
            ("queued.csv", str(watch_dir)),
            ("pending.csv", str(watch_dir)),
        ]

    def test_a_multipart_upload_that_starts_over_states_it_again(
        self, build: Build, server: Server, watch_dir: Path
    ) -> None:
        rt = build()
        path = _write(watch_dir, "RUN1/a.csv")
        rt.uploader._restart_multipart(path, "k", None, "RUN1/a.csv", "RUN1")
        fields = server.client.request_upload_url.call_args.kwargs
        assert fields["watch_directory"] == str(watch_dir)

    def test_a_file_outside_the_folder_is_uploaded_without_one(
        self, build: Build, server: Server, tmp_path: Path
    ) -> None:
        # The one-shot `upload --file` takes any path. Data Hub must not look for the file here.
        rt = build()
        outside = _write(tmp_path, "elsewhere/a.csv")
        assert rt.uploader._upload_single(outside, "RUN1") is True
        assert server.client.request_upload_url.call_args.kwargs["watch_directory"] is None

    @pytest.mark.parametrize("environment", ["staging", "preview"])
    def test_outside_production_a_go_deletes_nothing(
        self, build: Build, server: Server, watch_dir: Path, environment: Environment
    ) -> None:
        rt = build(environment)
        path = _write(watch_dir, "RUN1/a.csv")
        server.list_file(41, "RUN1/a.csv")

        _delete_listed(rt)

        fields = server.client.confirm_local_deletion.call_args.kwargs
        assert (fields["dry_run"], fields["dry_run_reason"]) == (True, "environment")
        assert path.exists()
        assert server.results == []

    @pytest.mark.parametrize("environment", ["staging", "preview"])
    def test_outside_production_the_opt_in_lets_it_delete(
        self,
        build: Build,
        server: Server,
        watch_dir: Path,
        environment: Environment,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setenv(OPT_IN, "1")
        rt = build(environment)
        path = _write(watch_dir, "RUN1/a.csv")
        server.list_file(41, "RUN1/a.csv")
        _delete_listed(rt)
        assert not path.exists()

    def test_the_interval_is_a_minute_and_follows_the_upload_polls_override(
        self, build: Build, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        first = build()
        monkeypatch.setenv(POLL_INTERVAL, "2")
        second = build()
        assert first.local_deletion is not None and second.local_deletion is not None
        assert (first.local_deletion._interval, second.local_deletion._interval) == (60, 2)

    def test_a_folder_that_cant_be_looked_at_asks_the_supervisor_and_reports_nothing(
        self, build: Build, server: Server, watch_dir: Path
    ) -> None:
        asked = MagicMock()
        rt = build(folder_probe=FolderProbe(), request_folder_check=asked)
        server.list_file(41, "RUN1/a.csv")
        watch_dir.rmdir()

        _delete_listed(rt)

        assert server.results == []
        asked.assert_called_once_with()


class TestIdle:
    def _is_idle(self, rt: WatcherRuntime) -> bool:
        assert rt.local_deletion is not None
        return rt.local_deletion._is_idle()

    def test_an_upload_in_flight_is_work(self, build: Build, watch_dir: Path) -> None:
        rt = build()
        assert self._is_idle(rt)
        with rt.uploader._exclusive(watch_dir / "RUN1" / "a.csv"):
            assert not self._is_idle(rt)
        assert self._is_idle(rt)

    def test_a_file_waiting_for_stability_is_work(self, build: Build, watch_dir: Path) -> None:
        rt = build()
        rt.monitor._enqueue(_write(watch_dir, "RUN1/a.csv"))
        assert not self._is_idle(rt)
        rt.monitor._stability_period = 0
        _check(rt)
        assert self._is_idle(rt)

    def test_a_leftover_pending_upload_is_not(self, build: Build) -> None:
        # Such a row can stay for good, for a file that never uploads.
        rt = build()
        rt.state_db.record_report(
            "RUN1",
            [("RUN1/a.csv", "a.csv", 4, 1.0, None)],
            new_run=True,
            pending_relative_paths=["RUN1/a.csv"],
        )
        assert self._is_idle(rt)

    def test_asking_doesnt_wait_for_a_check_that_is_stuck_on_the_folder(self, build: Build) -> None:
        rt = build()
        with rt.monitor._lock:
            answers: list[bool] = []
            asking = threading.Thread(target=lambda: answers.append(self._is_idle(rt)))
            asking.start()
            asking.join(10)
        assert answers == [True]


# ---------------------------------------------------------------------------
# A file that was deleted is not a failed upload
# ---------------------------------------------------------------------------


class TestADeletedFileIsNotAFailedUpload:
    """Until a deleted file is forgotten, the watcher can still try to upload it."""

    def _deleted(self, rt: WatcherRuntime, path: Path, outcome: str = "deleted") -> None:
        """*path* was deleted, and Data Hub hasn't acknowledged it."""
        path.unlink()
        folder = rt.heartbeat._build_payload("watching")["watch_directory"]
        rt.state_db.save_local_deletion_outcome(
            WATCHER,
            LocalDeletionOutcome(41, path.relative_to(folder).as_posix(), folder, 1, outcome),
        )

    def _errors(self, rt: WatcherRuntime) -> list[str]:
        return [
            queued.event.message
            for queued in rt.reporter._queue
            if queued.event.event_type in (EventType.ERROR, EventType.UPLOAD_FAILED)
        ]

    @pytest.mark.parametrize("outcome", ["deleted", "not_found"])
    def test_when_the_runs_upload_cursor_lags(
        self, build: Build, server: Server, watch_dir: Path, outcome: str
    ) -> None:
        # The cursor counts uploads from the head of the run's list. The first file fails and the
        # second works, so the cursor stops before the second, and the next file of the run hands
        # the second one to the uploader again.
        rt = build()
        failing, deleted = _write(watch_dir, "RUN1/a.csv"), _write(watch_dir, "RUN1/b.csv")
        server.refused = {"a.csv"}
        server.client.report_run.side_effect = [ApiError("down"), SimpleNamespace(id="api-run")]
        _arrive(rt, failing, deleted)
        run = rt.detector._runs["RUN1"]
        assert (run.uploaded_file_count, len(run.files)) == (1, 2)
        self._deleted(rt, deleted, outcome)
        server.failures.clear()
        rt.reporter._queue.clear()

        _arrive(rt, _write(watch_dir, "RUN1/c.csv"))

        assert server.uploads_asked_for() == ["RUN1/a.csv", "RUN1/b.csv", "RUN1/c.csv"]
        assert server.failures == []
        assert self._errors(rt) == []
        assert [p.relative_path for p in rt.state_db.pending_uploads()] == ["RUN1/a.csv"]

    def test_when_a_pending_upload_is_left_from_an_earlier_start(
        self, build: Build, server: Server, watch_dir: Path
    ) -> None:
        rt = build()
        path = _write(watch_dir, "RUN1/a.csv")
        rt.state_db.record_report(
            "RUN1",
            [("RUN1/a.csv", "a.csv", 4, 1.0, None)],
            new_run=True,
            pending_relative_paths=["RUN1/a.csv"],
        )
        self._deleted(rt, path)

        rt.uploader.retry_pending_uploads()

        assert server.failures == []
        assert self._errors(rt) == []
        assert rt.state_db.pending_uploads() == []

    def test_when_the_uploader_was_waiting_to_read_it(
        self, build: Build, server: Server, watch_dir: Path
    ) -> None:
        # Its row is gone by the time the uploader looks at it again.
        rt = build()
        path = _write(watch_dir, "RUN1/a.csv")
        rt.uploader._wait_for_file(path, "RUN1", CantReadYet(path, "sharing violation"))
        rt.reporter._queue.clear()
        server.list_file(41, "RUN1/a.csv")
        _delete_listed(rt)
        _check(rt)
        assert rt.state_db.local_deletion_file_ids(WATCHER) == set()

        rt.uploader.retry_waiting_files()

        assert server.failures == []
        assert self._errors(rt) == []

    def test_a_give_up_that_was_not_reported_goes_with_the_file(
        self, build: Build, server: Server, watch_dir: Path
    ) -> None:
        # Sent later, it could be taken for a failure of a new file at the same path.
        rt = build()
        path = _write(watch_dir, "RUN1/a.csv")
        rt.uploader._give_up_auto("RUN1/a.csv", "RUN1", "upload_error", detail="lost")
        server.list_file(41, "RUN1/a.csv")
        _delete_listed(rt)
        assert not path.exists()

        rt.uploader._report_unsent()
        assert server.failures == []

    def test_a_file_that_is_missing_for_another_reason_still_is(
        self, build: Build, server: Server, watch_dir: Path
    ) -> None:
        rt = build()
        _write(watch_dir, "RUN1/b.csv")
        rt.state_db.record_report(
            "RUN1",
            [("RUN1/a.csv", "a.csv", 4, 1.0, None)],
            new_run=True,
            pending_relative_paths=["RUN1/a.csv"],
        )
        rt.uploader.retry_pending_uploads()
        assert server.failures == [
            {"run_id": "RUN1", "relative_path": "RUN1/a.csv", "reason": "file_missing"}
        ]

    def test_a_new_file_at_the_path_is_uploaded(
        self, build: Build, server: Server, watch_dir: Path
    ) -> None:
        rt = build()
        path = _write(watch_dir, "RUN1/a.csv")
        self._deleted(rt, path)
        _write(watch_dir, "RUN1/a.csv", "a different file")
        assert rt.uploader._upload_single(path, "RUN1") is True
        assert server.uploads_asked_for() == ["RUN1/a.csv"]


# ---------------------------------------------------------------------------
# Start
# ---------------------------------------------------------------------------


def _start(rt: WatcherRuntime, **kwargs: Any) -> None:
    start_runtime(rt, started_message="started", check_upgrade_marker=False, **kwargs)


class TestStart:
    def _acknowledged(self, rt: WatcherRuntime, watch_dir: Path, watcher_id: str) -> None:
        """An uploaded file was deleted and acknowledged, and not forgotten before the end."""
        path = _write(watch_dir, "RUN1/a.csv", "first")
        _arrive(rt, path, _write(watch_dir, "RUN1/b.csv"))
        path.unlink()
        rt.state_db.save_local_deletion_outcome(
            watcher_id, LocalDeletionOutcome(41, "RUN1/a.csv", str(watch_dir), 1, "deleted")
        )
        rt.state_db.acknowledge_local_deletions(watcher_id, [41])

    # A PC that registered again keeps what the state database knows of its files.
    @pytest.mark.parametrize("watcher_id", [WATCHER, "w-old"])
    def test_a_file_that_was_not_forgotten_is_forgotten_before_the_runs_are_loaded(
        self, build: Build, server: Server, watch_dir: Path, watcher_id: str
    ) -> None:
        first = build()
        self._acknowledged(first, watch_dir, watcher_id)
        assert _known(first.state_db) == {"RUN1/a.csv", "RUN1/b.csv"}
        first.state_db.close()

        second = build()
        _write(watch_dir, "RUN1/a.csv", "a different file")
        _start(second)

        assert [f.filename for f in second.detector._runs["RUN1"].files][:1] == ["b.csv"]
        assert second.state_db.local_deletions_to_forget() == []
        # So the new file, which landed while the watcher was stopped, is reported and uploaded.
        _wait_for(lambda: server.uploads_asked_for().count("RUN1/a.csv") == 2)

    def test_a_forget_that_fails_doesnt_keep_the_watcher_from_starting(
        self, build: Build, watch_dir: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        first = build()
        self._acknowledged(first, watch_dir, WATCHER)
        first.state_db.close()

        second = build()
        with monkeypatch.context() as patch:
            patch.setattr(second.state_db, "forget_path", MagicMock(side_effect=OSError("locked")))
            _start(second)
        assert second.state_db.local_deletions_to_forget() == ["RUN1/a.csv"]

        # The worker asks the monitor for it at its next poll.
        _delete_listed(second)
        _wait_for(lambda: second.state_db.local_deletions_to_forget() == [])
        assert _known(second.state_db) == {"RUN1/b.csv"}

    def test_the_worker_runs_until_the_stop(
        self,
        build: Build,
        server: Server,
        watch_dir: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setenv(POLL_INTERVAL, "1")
        rt = build()
        path = _write(watch_dir, "RUN1/a.csv")
        _start(rt)
        assert rt.local_deletion is not None and not rt.local_deletion.has_exited()

        # The scan finds the file, and Data Hub lists it once it is uploaded.
        _wait_for(lambda: rt.state_db.has_stat_match("RUN1/a.csv", 4, path.stat().st_mtime))
        server.list_file(41, "RUN1/a.csv")
        _wait_for(lambda: not path.exists())
        _wait_for(lambda: _known(rt.state_db) == set())
        assert server.uploads_asked_for() == ["RUN1/a.csv"]

        stop_runtime(rt, stopped_message="stopped")
        assert rt.local_deletion.has_exited()
        assert not rt.state_db._connections

    def test_a_stop_during_the_start_doesnt_start_it(self, build: Build) -> None:
        rt = build()
        _start(rt, should_stop=lambda: True)
        assert rt.local_deletion is not None and rt.local_deletion._thread is None

    def test_a_deregistered_watcher_doesnt_start_it(self, build: Build, server: Server) -> None:
        gone = ApiErrorDetail(code="WATCHER_DEREGISTERED", message="gone")
        server.client.send_heartbeat.side_effect = ApiError("gone", 404, gone)
        replies = DeregisteredReplies()
        for _ in range(2):
            replies.add()
        rt = build(deregistered_replies=replies)
        _start(rt)
        assert rt.deregistered_event.is_set()
        assert rt.local_deletion is not None and rt.local_deletion._thread is None


# ---------------------------------------------------------------------------
# Stop
# ---------------------------------------------------------------------------


def _stop_kinds() -> list[Any]:
    return [
        pytest.param({}, id="normal"),
        pytest.param({"system_shutdown": True}, id="windows-shutdown"),
        pytest.param({"deregistered": True}, id="deregistered"),
    ]


class TestStop:
    @pytest.mark.parametrize("kind", _stop_kinds())
    def test_the_worker_stops_before_the_monitor_and_what_it_asked_for_is_forgotten(
        self,
        build: Build,
        server: Server,
        watch_dir: Path,
        monkeypatch: pytest.MonkeyPatch,
        kind: dict[str, Any],
    ) -> None:
        # A stop waits only briefly for the worker, and for the monitor when Windows shuts
        # down. This test is about the order, so neither limit may run out.
        monkeypatch.setattr(runtime, "LOCAL_DELETION_STOP_FIRST_SECONDS", 10)
        monkeypatch.setattr(runtime, "SYSTEM_SHUTDOWN_JOIN_SECONDS", 10)
        rt = build()
        worker = rt.local_deletion
        assert worker is not None
        # The file is there, uploaded, before the scan, so no check runs on the test's thread
        # while the monitor runs its own.
        path = _write(watch_dir, "RUN1/a.csv")
        _arrive(rt, path)
        _start(rt)
        exited: list[bool] = []
        real_stop = rt.monitor.stop

        def stop(*args: Any, **kwargs: Any) -> bool:
            exited.append(worker.has_exited())
            return real_stop(*args, **kwargs)

        monkeypatch.setattr(rt.monitor, "stop", stop)
        path.unlink()
        rt.state_db.save_local_deletion_outcome(
            WATCHER, LocalDeletionOutcome(41, "RUN1/a.csv", str(watch_dir), 1, "deleted")
        )
        _delete_listed(rt)

        stop_runtime(rt, stopped_message="stopped", **kind)

        assert exited == [True]
        state = StateDB(rt.state_db._db_path)
        assert _known(state) == set()
        assert state.local_deletions_to_forget() == []
        state.close()

    @pytest.mark.parametrize("kind", _stop_kinds())
    def test_a_worker_that_is_still_asking_data_hub_is_left_behind_and_deletes_nothing(
        self,
        build: Build,
        server: Server,
        watch_dir: Path,
        monkeypatch: pytest.MonkeyPatch,
        kind: dict[str, Any],
    ) -> None:
        monkeypatch.setenv(POLL_INTERVAL, "1")
        monkeypatch.setattr(runtime, "STOP_BUDGET_SECONDS", 3)
        monkeypatch.setattr(runtime, "STOP_RESERVE_SECONDS", 1)
        rt = build()
        path = _write(watch_dir, "RUN1/a.csv")
        _arrive(rt, path)
        asked, answer = threading.Event(), threading.Event()

        def hang() -> None:
            asked.set()
            answer.wait(60)

        server.during_confirm = hang
        server.list_file(41, "RUN1/a.csv")
        _start(rt)
        assert asked.wait(10)

        worker = rt.local_deletion
        assert worker is not None
        real_stop = worker.stop
        limits: list[float | None] = []

        def stop(timeout: float | None = None) -> bool:
            limits.append(timeout)
            return real_stop(timeout)

        monkeypatch.setattr(worker, "stop", stop)
        stop_runtime(rt, stopped_message="stopped", **kind)

        # The stop's waits for the worker fit in its budget, and it gave up while the request
        # was still out, leaving the state database open for the thread.
        assert limits
        assert sum(float("inf") if limit is None else limit for limit in limits) <= 3
        assert rt.local_deletion is not None and not rt.local_deletion.has_exited()
        assert rt.state_db._connections
        # The go arrives after the stop.
        answer.set()
        _wait_for(rt.local_deletion.has_exited)
        assert path.exists()
        assert rt.state_db.local_deletion_intents(WATCHER) == []

    def test_uploads_being_told_to_stop_is_enough_to_delete_nothing_more(
        self, build: Build, server: Server, watch_dir: Path
    ) -> None:
        # What a heartbeat does that learns the watcher was deregistered, on its own thread.
        rt = build()
        path = _write(watch_dir, "RUN1/a.csv")
        server.list_file(41, "RUN1/a.csv")
        server.during_confirm = rt.uploader.request_stop
        _delete_listed(rt)
        assert server.client.confirm_local_deletion.call_count == 1
        assert path.exists()

    def test_the_uploads_being_told_to_stop_ends_the_thread(self, build: Build) -> None:
        rt = build()
        _start(rt)
        assert rt.local_deletion is not None and not rt.local_deletion.has_exited()
        rt.uploader.request_stop()
        _wait_for(rt.local_deletion.has_exited)

    def test_a_stop_that_has_only_been_requested_is_enough_too(
        self, build: Build, server: Server, watch_dir: Path
    ) -> None:
        requested = threading.Event()
        rt = build(should_stop=requested.is_set)
        path = _write(watch_dir, "RUN1/a.csv")
        server.list_file(41, "RUN1/a.csv")
        server.during_confirm = requested.set
        _delete_listed(rt)
        assert path.exists()


# ---------------------------------------------------------------------------
# The supervisor
# ---------------------------------------------------------------------------


@pytest.fixture()
def supervise(
    tmp_path: Path, watch_dir: Path, server: Server, monkeypatch: pytest.MonkeyPatch
) -> Generator[Callable[[], WatcherSupervisor], None, None]:
    monkeypatch.setenv(POLL_INTERVAL, "1")
    supervisors: list[WatcherSupervisor] = []

    def start() -> WatcherSupervisor:
        cfg = _config(watch_dir)
        save_config(cfg.connection(), tmp_path / "config.yaml")
        db = StateDB(tmp_path / "state.db")
        db.record_applied_config(AppliedConfig(WATCHER, 1, settings_dict(cfg.instrument)))
        db.close()
        sup = WatcherSupervisor(
            client=server.client,
            cfg=cfg.connection(),
            config_path=tmp_path / "config.yaml",
            db_path=tmp_path / "state.db",
            config_dir=tmp_path,
            role="Watcher",
            host="test-host",
        )
        supervisors.append(sup)
        sup.start()
        return sup

    yield start
    for sup in supervisors:
        sup.stop(stopped_message="test teardown")


def _running(sup: WatcherSupervisor) -> WatcherRuntime:
    assert sup.rt is not None
    return sup.rt


class TestSupervisor:
    def test_nothing_is_listed_while_the_watcher_waits_for_its_folder(
        self,
        supervise: Callable[[], WatcherSupervisor],
        server: Server,
        watch_dir: Path,
    ) -> None:
        watch_dir.rmdir()
        sup = supervise()
        assert sup.rt is None and sup.waiting_reason is not None
        time.sleep(1.5)
        server.client.list_local_deletions.assert_not_called()

        watch_dir.mkdir()
        sup._request_folder_check()
        sup.poll(timeout=0)
        assert sup.waiting_reason is None
        _wait_for(lambda: server.client.list_local_deletions.called)

    def test_a_rebuild_ends_the_old_worker_before_the_new_runtime_starts(
        self,
        supervise: Callable[[], WatcherSupervisor],
        server: Server,
        watch_dir: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        path = _write(watch_dir, "RUN1/a.csv")
        asked = threading.Event()
        rebuilding = threading.Event()

        def answer_during_the_rebuild() -> None:
            asked.set()
            assert rebuilding.wait(20)

        server.during_confirm = answer_during_the_rebuild
        server.list_file(41, "RUN1/a.csv")
        sup = supervise()
        old = _running(sup).local_deletion
        assert old is not None
        assert asked.wait(20)
        real_stop = old.stop
        waits: list[float | None] = []

        def stop(timeout: float | None = None) -> bool:
            waits.append(timeout)
            # The first wait is the short one. At the second, the teardown is waiting for the
            # request to end, so the go comes now.
            if len(waits) == 2:
                server.listed.clear()
                rebuilding.set()
            return real_stop(timeout)

        monkeypatch.setattr(old, "stop", stop)
        sup._teardown_for_rebuild()

        # The teardown waited for the request, and the go in its answer deleted nothing.
        assert old.has_exited()
        assert path.exists()
        server.during_confirm = lambda: None
        sup._start_or_wait_on_error(started_message="resumed", already_started=True)
        new = _running(sup).local_deletion
        assert new is not None and new is not old and not new.has_exited()

    def test_no_runtime_starts_next_to_a_worker_that_a_dead_share_holds(
        self,
        supervise: Callable[[], WatcherSupervisor],
        server: Server,
        watch_dir: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setattr(runtime, "WATCH_FOLDER_GONE_DRAIN_TIMEOUT_SECONDS", 0.2)
        monkeypatch.setattr(runtime, "WATCH_FOLDER_GONE_JOIN_SECONDS", 0.5)
        _write(watch_dir, "RUN1/a.csv")
        asked, answer = threading.Event(), threading.Event()

        def hang() -> None:
            asked.set()
            answer.wait(20)

        server.during_confirm = hang
        server.list_file(41, "RUN1/a.csv")
        sup = supervise()
        old = _running(sup)
        assert asked.wait(20)

        sup._move_to_waiting("watch_directory not found: x")
        assert [c.rt for c in sup._cut_off] == [old]
        # The short waits of the move may end before the other threads do. Once they have,
        # only the deletion worker holds the old runtime.
        _wait_for(old.monitor.has_exited)
        _wait_for(old.heartbeat.has_exited)
        assert old.upload_worker is not None
        _wait_for(old.upload_worker.has_exited)
        sup._check_waiting_folder()
        assert sup.rt is None

        answer.set()
        assert old.local_deletion is not None
        _wait_for(old.local_deletion.has_exited)
        sup._check_waiting_folder()
        assert sup.rt is not None and sup._cut_off == []
        assert not old.state_db._connections
