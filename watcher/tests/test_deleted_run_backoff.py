"""A run deleted on Data Hub is reported once and then left alone until the watcher restarts.

The server refuses a report, an update, an upload-URL request, or a part-URL or complete request of
a multipart upload, for a deleted run with a 409 whose `error.details.reason` is `run_deleted`. A
watcher that has forgotten such a run (after `state forget`, or after switching from `watch` to the
Windows service) used to report it again for every stable file in the folder, and each refusal cost
an error and a `run_report_failed` event. The refusal is now remembered until the process ends, or
until the server accepts an upload that someone requested for the run: one event and one error for
the run, no request for its later files, no retry, no upload attempt, and a new process tries once
more. A large file that was uploading in parts when its run was deleted gets the same treatment,
after the watcher has cancelled its upload.
"""

from __future__ import annotations
import threading
from collections.abc import Callable, Iterator
from pathlib import Path
from types import SimpleNamespace
from typing import cast
from unittest.mock import MagicMock, patch

import pytest
import requests

from data_hub_watcher import run_detector
from data_hub_watcher.api_client import ApiError, UploadFailure, is_run_deleted
from data_hub_watcher.constants import (
    MAX_PENDING_UPLOAD_ATTEMPTS,
    MAX_QUEUE_FILE_ATTEMPTS,
    RUN_REPORT_RETRY_BASE_DELAY_SECONDS,
)
from data_hub_watcher.deleted_runs import DeletedRuns
from data_hub_watcher.events import EventReporter, EventType
from data_hub_watcher.heartbeat import WatcherCounters
from data_hub_watcher.models import (
    ApiErrorDetail,
    MultipartPartUrl,
    MultipartPartUrlsResponse,
    PresignedUploadResponse,
    UploadQueueFile,
    UploadQueueResponse,
)
from data_hub_watcher.run_detector import FileInfo, RunDetector
from data_hub_watcher.state import StateDB
from data_hub_watcher.uploader import Uploader

RUN = "R1"


def _refusal(reason: str | None = "run_deleted") -> ApiError:
    """The 409 the server sends for a request about a deleted run."""
    details = None if reason is None else {"reason": reason}
    return ApiError(
        "This run was deleted on Data Hub. Restore it to add files.",
        status_code=409,
        detail=ApiErrorDetail(code="CONFLICT", message="deleted", details=details),
    )


class TestIsRunDeleted:
    def test_a_409_with_the_reason_is_it(self) -> None:
        assert is_run_deleted(_refusal())

    @pytest.mark.parametrize(
        "exc",
        [
            _refusal(None),
            _refusal("something_else"),
            ApiError("no detail", status_code=409),
            ApiError("wrong status", status_code=400, detail=_refusal().detail),
            ApiError("no response", status_code=0),
            RuntimeError("not an ApiError"),
        ],
        ids=["no-reason", "other-reason", "no-detail", "other-status", "no-status", "other-error"],
    )
    def test_nothing_else_is(self, exc: BaseException) -> None:
        assert not is_run_deleted(exc)


class TestDeletedRuns:
    def test_only_the_first_add_is_new(self) -> None:
        deleted = DeletedRuns()
        assert RUN not in deleted
        assert deleted.add(RUN) is True
        assert deleted.add(RUN) is False
        assert RUN in deleted
        assert "R2" not in deleted

    def test_discard_forgets_a_run_once(self) -> None:
        deleted = DeletedRuns()
        deleted.add(RUN)
        deleted.add("R2")

        assert deleted.discard(RUN) is True
        assert deleted.discard(RUN) is False
        assert RUN not in deleted
        assert "R2" in deleted
        # A run that was forgotten is new again, and is reported once more.
        assert deleted.add(RUN) is True

    def test_one_of_many_threads_adding_a_run_is_told_so(self) -> None:
        deleted = DeletedRuns()
        start = threading.Barrier(16)
        results: list[bool] = []

        def add() -> None:
            start.wait()
            results.append(deleted.add(RUN))

        threads = [threading.Thread(target=add) for _ in range(16)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        assert results.count(True) == 1


# ==================================================================
# Reports and updates (the run detector)
# ==================================================================


class _Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


@pytest.fixture()
def watch_dir(tmp_path: Path) -> Path:
    d = tmp_path / "watch"
    d.mkdir()
    return d


@pytest.fixture()
def state_db(tmp_path: Path) -> Iterator[StateDB]:
    db = StateDB(tmp_path / "state.db")
    yield db
    db.close()


@pytest.fixture()
def clock(monkeypatch: pytest.MonkeyPatch) -> _Clock:
    clock = _Clock()
    monkeypatch.setattr(run_detector, "time", SimpleNamespace(monotonic=clock))
    return clock


class _Process:
    """The run detector of one watcher process, over a state DB that outlives it."""

    def __init__(
        self,
        watch_dir: Path,
        state_db: StateDB,
        *,
        deleted_runs: DeletedRuns | None = None,
        upload: Callable[[str, list[FileInfo]], int] | None = None,
    ) -> None:
        self.client = MagicMock()
        self.reporter = MagicMock(spec=EventReporter)
        self.counters = WatcherCounters()
        self.uploads: list[tuple[str, list[str]]] = []

        def record(run_id: str, files: list[FileInfo]) -> int:
            self.uploads.append((run_id, [f.filename for f in files]))
            return len(files)

        self.detector = RunDetector(
            pattern=r"^(R\d)_",
            instrument_id="inst-1",
            watcher_id="watcher-1",
            client=self.client,
            state_db=state_db,
            event_reporter=self.reporter,
            counters=self.counters,
            upload_callback=upload or record,
            watch_directory=watch_dir,
            deleted_runs=deleted_runs,
        )
        self.watch_dir = watch_dir

    def file(self, name: str) -> Path:
        path = self.watch_dir / name
        path.write_text(name)
        return path

    def arrive(self, *names: str) -> None:
        for name in names:
            self.detector.on_stable_file(self.file(name))

    @property
    def errors(self) -> list[MagicMock]:
        return list(self.reporter.report_error.call_args_list)


def _names(run: str, n: int) -> list[str]:
    return [f"{run}_{i}.csv" for i in range(n)]


class TestForgottenRunRefusedOnReport:
    def test_many_files_cost_one_request_one_event_and_one_error(
        self, watch_dir: Path, state_db: StateDB, clock: _Clock
    ) -> None:
        p = _Process(watch_dir, state_db)
        p.client.report_run.side_effect = _refusal()

        p.arrive(*_names(RUN, 12))

        assert p.client.report_run.call_count == 1
        p.client.update_run.assert_not_called()
        [event] = p.errors
        assert event.args[0] == "run_report_failed"
        assert event.kwargs == {
            "run_id": RUN,
            "operation": "create",
            "status_code": 409,
            "error": _refusal().message,
            "file_count": 1,
            "reason": "run_deleted",
        }
        assert event.args[1].startswith(f"Failed to report run {RUN}")
        assert p.counters.errors == 1
        # Nothing is recorded or uploaded, and no retry is waiting.
        assert state_db.get_run(RUN) is None
        assert state_db.get_detected_files_for_run(RUN) == []
        assert state_db.pending_uploads() == []
        assert p.uploads == []
        assert p.detector._retry_at == {}

    def test_other_runs_are_still_reported(
        self, watch_dir: Path, state_db: StateDB, clock: _Clock
    ) -> None:
        p = _Process(watch_dir, state_db)
        p.client.report_run.side_effect = [_refusal(), SimpleNamespace(id="api-r2")]

        p.arrive("R1_a.csv", "R1_b.csv", "R2_a.csv")

        assert p.client.report_run.call_count == 2
        assert [c.args[1]["run_id"] for c in p.client.report_run.call_args_list] == ["R1", "R2"]
        assert state_db.get_run("R2") is not None

    def test_a_refusal_ends_a_retry_that_was_waiting(
        self, watch_dir: Path, state_db: StateDB, clock: _Clock
    ) -> None:
        p = _Process(watch_dir, state_db)
        p.client.report_run.side_effect = [ApiError("down", 503), _refusal()]

        p.arrive("R1_a.csv")
        assert RUN in p.detector._retry_at
        p.arrive("R1_b.csv")

        assert p.detector._retry_at == {}
        clock.now += 10_000
        p.detector.retry_failed_reports()
        assert p.client.report_run.call_count == 2
        # The 503 was the first failure and the refusal the second: two events, one each.
        assert [c.kwargs["status_code"] for c in p.errors] == [503, 409]
        assert p.counters.errors == 2


class TestKnownRunRefusedOnUpdate:
    def test_many_files_cost_one_request_one_event_and_one_error(
        self, watch_dir: Path, state_db: StateDB, clock: _Clock
    ) -> None:
        p = _Process(watch_dir, state_db)
        p.client.report_run.return_value = SimpleNamespace(id="api-run")
        p.client.update_run.side_effect = _refusal()

        # The first file is accepted. An admin then deletes the run.
        p.arrive("R1_0.csv")
        p.arrive(*_names(RUN, 12)[1:])

        p.client.report_run.assert_called_once()
        assert p.client.update_run.call_count == 1
        [event] = p.errors
        assert event.args[0] == "run_report_failed"
        assert event.kwargs["operation"] == "update"
        assert event.kwargs["status_code"] == 409
        assert event.kwargs["reason"] == "run_deleted"
        assert event.kwargs["file_count"] == 2
        assert p.counters.errors == 1
        # Only the accepted file was recorded and uploaded.
        assert [r.filename for r in state_db.get_detected_files_for_run(RUN)] == ["R1_0.csv"]
        assert p.uploads == [(RUN, ["R1_0.csv"])]
        assert p.detector._retry_at == {}
        assert p.detector._runs[RUN].patched_file_count == 1

    def test_the_monitors_tick_does_not_retry_a_refused_run(
        self, watch_dir: Path, state_db: StateDB, clock: _Clock
    ) -> None:
        p = _Process(watch_dir, state_db)
        p.client.report_run.return_value = SimpleNamespace(id="api-run")
        p.client.update_run.side_effect = _refusal()
        p.arrive("R1_0.csv", "R1_1.csv", "R1_2.csv")

        for _ in range(3):
            clock.now += 10_000
            p.detector.retry_failed_reports()

        assert p.client.update_run.call_count == 1
        assert len(p.errors) == 1

    def test_a_retry_due_when_the_uploader_finds_the_run_deleted_sends_nothing(
        self, watch_dir: Path, state_db: StateDB, clock: _Clock
    ) -> None:
        deleted = DeletedRuns()
        p = _Process(watch_dir, state_db, deleted_runs=deleted)
        p.client.report_run.side_effect = ApiError("down", 503)
        p.arrive("R1_0.csv")
        assert RUN in p.detector._retry_at

        deleted.add(RUN)  # What the uploader does when its upload-URL request is refused.
        clock.now += RUN_REPORT_RETRY_BASE_DELAY_SECONDS
        p.detector.retry_failed_reports()

        assert p.client.report_run.call_count == 1
        assert p.detector._retry_at == {}
        assert p.detector._runs[RUN].retry_attempts == 0

    def test_a_run_the_uploader_found_deleted_is_not_reported_by_the_detector(
        self, watch_dir: Path, state_db: StateDB, clock: _Clock
    ) -> None:
        deleted = DeletedRuns()
        deleted.add(RUN)
        p = _Process(watch_dir, state_db, deleted_runs=deleted)

        p.arrive(*_names(RUN, 3))

        p.client.report_run.assert_not_called()
        p.client.update_run.assert_not_called()
        assert p.errors == []
        assert p.counters.errors == 0


class TestOtherConflictsAreUnchanged:
    @pytest.mark.parametrize(
        "refusal",
        [_refusal(None), _refusal("something_else"), ApiError("conflict", status_code=409)],
        ids=["no-reason", "other-reason", "no-detail"],
    )
    @pytest.mark.parametrize("operation", ["create", "update"])
    def test_every_file_still_sends_a_request_and_reports_an_event(
        self,
        watch_dir: Path,
        state_db: StateDB,
        clock: _Clock,
        refusal: ApiError,
        operation: str,
    ) -> None:
        p = _Process(watch_dir, state_db)
        if operation == "create":
            p.client.report_run.side_effect = refusal
        else:
            p.client.report_run.return_value = SimpleNamespace(id="api-run")
            p.client.update_run.side_effect = refusal
            p.arrive("R1_0.csv")

        p.arrive("R1_1.csv", "R1_2.csv", "R1_3.csv")

        sent = p.client.report_run if operation == "create" else p.client.update_run
        assert sent.call_count == 3
        failures = p.errors
        assert len(failures) == 3
        assert all("reason" not in c.kwargs for c in failures)
        assert p.counters.errors == 3


class TestANewProcessTriesOnceMore:
    def test_each_start_sends_one_request_and_a_restored_run_gets_its_files(
        self, watch_dir: Path, state_db: StateDB, clock: _Clock
    ) -> None:
        names = _names(RUN, 5)

        # Two starts while the run is deleted: one request and one event each.
        for _ in range(2):
            p = _Process(watch_dir, state_db)
            p.client.report_run.side_effect = _refusal()
            p.arrive(*names)
            assert p.client.report_run.call_count == 1
            assert len(p.errors) == 1
            assert state_db.get_run(RUN) is None

        # An admin restores the run. The next start sends everything.
        p = _Process(watch_dir, state_db)
        p.client.report_run.return_value = SimpleNamespace(id="api-run")
        p.arrive(*names)

        assert p.errors == []
        assert p.client.report_run.call_count == 1
        assert p.client.update_run.call_count == len(names) - 1
        assert sorted(r.filename for r in state_db.get_detected_files_for_run(RUN)) == sorted(names)
        assert p.uploads == [(RUN, [n]) for n in names]


# ==================================================================
# Uploads (the uploader)
# ==================================================================


@pytest.fixture()
def uploads_dir(watch_dir: Path) -> Path:
    (watch_dir / RUN).mkdir()
    return watch_dir


def _uploader(
    watch_dir: Path,
    state_db: StateDB,
    *,
    parallelism: int = 1,
    deleted_runs: DeletedRuns | None = None,
) -> Uploader:
    client = MagicMock()
    client.request_upload_url.side_effect = _refusal()
    return Uploader(
        client=client,
        state_db=state_db,
        event_reporter=MagicMock(spec=EventReporter),
        counters=WatcherCounters(),
        instrument_id="inst-1",
        watcher_id="watcher-1",
        watch_directory=watch_dir,
        upload_parallelism=parallelism,
        deleted_runs=deleted_runs,
    )


def _make_files(watch_dir: Path, n: int) -> list[FileInfo]:
    infos = []
    for i in range(n):
        path = watch_dir / RUN / f"f{i}.csv"
        path.write_text(f"file {i}")
        infos.append(FileInfo(path=path, filename=path.name, size_bytes=path.stat().st_size))
    return infos


def _request_url_mock(up: Uploader) -> MagicMock:
    return cast(MagicMock, up._client.request_upload_url)


def _events(up: Uploader) -> list[MagicMock]:
    reporter = cast(MagicMock, up._reporter)
    return [c.args[0] for c in reporter.queue_event.call_args_list]


class TestUploadsOfADeletedRun:
    def test_a_refused_upload_url_request_stops_the_uploads_of_the_run(
        self, uploads_dir: Path, state_db: StateDB
    ) -> None:
        up = _uploader(uploads_dir, state_db)
        files = _make_files(uploads_dir, 6)

        assert up.upload_files(RUN, files) == 0

        # The first file asked and was refused. The others were skipped before any request.
        assert _request_url_mock(up).call_count == 1
        [event] = _events(up)
        assert event.event_type == EventType.UPLOAD_FAILED
        assert event.details["reason"] == "run_deleted"
        assert event.details["run_id"] == RUN
        assert up._counters.errors == 1
        assert RUN in up._deleted_runs
        run = state_db.get_run(RUN)
        assert run is None or run.uploaded_at is None

    def test_files_in_flight_together_are_reported_once(
        self, uploads_dir: Path, state_db: StateDB
    ) -> None:
        up = _uploader(uploads_dir, state_db, parallelism=4)
        files = _make_files(uploads_dir, 4)
        # Every request is out before any of them is answered.
        together = threading.Barrier(4, timeout=10)

        def refuse(*args: object, **kwargs: object) -> None:
            together.wait()
            raise _refusal()

        _request_url_mock(up).side_effect = refuse

        assert up.upload_files(RUN, files) == 0

        assert _request_url_mock(up).call_count == 4
        assert len(_events(up)) == 1
        assert up._counters.errors == 1

    def test_the_detector_stops_reporting_a_run_the_uploader_found_deleted(
        self, uploads_dir: Path, state_db: StateDB, clock: _Clock
    ) -> None:
        deleted = DeletedRuns()
        up = _uploader(uploads_dir, state_db, deleted_runs=deleted)
        p = _Process(uploads_dir, state_db, deleted_runs=deleted)
        p.client.report_run.return_value = SimpleNamespace(id="api-run")
        p.client.update_run.return_value = MagicMock()

        # Reported and accepted, then the upload of its file is refused: the run was
        # deleted between the two.
        p.arrive("R1_0.csv")
        up.upload_files(
            RUN, [FileInfo(path=p.watch_dir / "R1_0.csv", filename="R1_0.csv", size_bytes=1)]
        )
        p.arrive("R1_1.csv", "R1_2.csv")

        p.client.update_run.assert_not_called()
        assert p.errors == []

    def test_pending_uploads_of_a_deleted_run_count_no_attempts(
        self, uploads_dir: Path, state_db: StateDB
    ) -> None:
        files = _make_files(uploads_dir, 4)
        state_db.record_report(
            RUN,
            [(f"{RUN}/{f.filename}", f.filename, f.size_bytes, 0.0, None) for f in files],
            new_run=True,
            pending_relative_paths=[f"{RUN}/{f.filename}" for f in files],
        )

        # More starts than the pending-upload cap, each a new process that asks once.
        for _ in range(MAX_PENDING_UPLOAD_ATTEMPTS + 2):
            up = _uploader(uploads_dir, state_db, parallelism=2)
            up.retry_pending_uploads()
            assert 1 <= _request_url_mock(up).call_count <= 2
            [event] = _events(up)
            assert event.details["reason"] == "run_deleted"
            assert up._counters.errors == 1

        # Nothing was given up on: the rows and their zero attempts are still there.
        rows = state_db.pending_uploads()
        assert len(rows) == len(files)
        assert [r.attempts for r in rows] == [0] * len(files)

    def test_files_of_other_runs_are_uploaded_normally(
        self, uploads_dir: Path, state_db: StateDB
    ) -> None:
        deleted = DeletedRuns()
        deleted.add("R2")
        up = _uploader(uploads_dir, state_db, deleted_runs=deleted)
        _request_url_mock(up).side_effect = ApiError("down", status_code=503)
        files = _make_files(uploads_dir, 2)

        up.upload_files(RUN, files)

        # Not skipped: each file asked, and each failure was reported as before.
        assert _request_url_mock(up).call_count == 2
        assert [e.message for e in _events(up)] == [
            "Presigned URL request failed: f0.csv",
            "Presigned URL request failed: f1.csv",
        ]
        assert up._counters.errors == 2


# ==================================================================
# Large files that were uploading in parts when their run was deleted
# ==================================================================


def _multipart_file(watch_dir: Path, *, parts: int) -> FileInfo:
    """A file that uploads as *parts* parts of two bytes."""
    path = watch_dir / RUN / "big.bin"
    path.write_bytes(b"x" * (2 * parts))
    return FileInfo(path=path, filename=path.name, size_bytes=path.stat().st_size)


def _start_multipart(up: Uploader, file: FileInfo, *, parts: int) -> MagicMock:
    """Make the upload-URL request open a multipart upload of *file*, and return the client."""
    client = cast(MagicMock, up._client)
    client.request_upload_url.side_effect = None
    client.request_upload_url.return_value = PresignedUploadResponse(
        upload_type="multipart",
        upload_id="abc123",
        part_size=2,
        part_count=parts,
        s3_bucket="test-bucket",
        s3_key=f"inst-1/{RUN}/{file.filename}",
        file_id=42,
        expires_in=900,
        already_uploaded=False,
    )
    client.get_part_urls.side_effect = lambda file_id, upload_id, numbers: (
        MultipartPartUrlsResponse(
            expires_in=900,
            parts=[
                MultipartPartUrl(part_number=n, upload_url=f"https://s3.example/part/{n}")
                for n in numbers
            ],
        )
    )
    return client


def _stored_part() -> MagicMock:
    response = MagicMock()
    response.headers = {"ETag": '"etag"'}
    return response


def _upload_parts(up: Uploader, file: FileInfo) -> bool:
    with patch.object(up._s3_session, "put", return_value=_stored_part()):
        return up._upload_single(file.path, RUN)


def _refuse(client: MagicMock, call_name: str, error: ApiError) -> None:
    """Make the multipart request *call_name* fail with *error*."""
    method = {"part-urls": client.get_part_urls, "complete": client.complete_multipart_upload}
    method[call_name].side_effect = error


class TestMultipartUploadOfADeletedRun:
    """The run was deleted while a file uploaded in parts, so the next request about it is refused.

    The watcher cancels the upload first (the server lets that through for a deleted run) and
    then reports the run once, as for any other refusal. It is not a failed upload of the file.
    """

    @pytest.mark.parametrize("refused", ["part-urls", "complete"])
    def test_the_upload_is_cancelled_and_the_run_is_reported_once(
        self, uploads_dir: Path, state_db: StateDB, refused: str
    ) -> None:
        up = _uploader(uploads_dir, state_db)
        file = _multipart_file(uploads_dir, parts=1)
        client = _start_multipart(up, file, parts=1)
        _refuse(client, refused, _refusal())
        # What happened first: the upload was cancelled, then the event was queued.
        order: list[str] = []
        client.abort_multipart_upload.side_effect = lambda *args: order.append("abort")
        cast(MagicMock, up._reporter).queue_event.side_effect = lambda e: order.append(e.message)

        assert _upload_parts(up, file) is False

        client.abort_multipart_upload.assert_called_once_with(42, "abc123")
        assert RUN in up._deleted_runs
        [event] = _events(up)
        assert event.event_type == EventType.UPLOAD_FAILED
        assert event.message == f"Upload refused: run {RUN} was deleted on Data Hub"
        assert event.details["reason"] == "run_deleted"
        assert event.details["run_id"] == RUN
        assert up._counters.errors == 1
        assert order == ["abort", event.message]
        assert up._last_failure.refused_run_id == RUN
        assert up._counters.files_uploaded == 0
        if refused == "part-urls":
            # Nothing was sent to S3 and nothing was finished.
            client.complete_multipart_upload.assert_not_called()
        else:
            # Every part was sent, and the finish was asked for once: a 409 isn't retried.
            client.complete_multipart_upload.assert_called_once()

    @pytest.mark.parametrize("refused", ["part-urls", "complete"])
    def test_the_other_files_of_the_run_send_no_request_afterwards(
        self, uploads_dir: Path, state_db: StateDB, refused: str
    ) -> None:
        up = _uploader(uploads_dir, state_db)
        file = _multipart_file(uploads_dir, parts=1)
        [other] = _make_files(uploads_dir, 1)
        client = _start_multipart(up, file, parts=1)
        _refuse(client, refused, _refusal())
        assert _upload_parts(up, file) is False

        assert _upload_parts(up, other) is False

        assert _request_url_mock(up).call_count == 1
        assert len(_events(up)) == 1
        assert up._counters.errors == 1

    def test_parts_in_flight_finish_before_the_upload_is_cancelled(
        self, uploads_dir: Path, state_db: StateDB
    ) -> None:
        up = _uploader(uploads_dir, state_db, parallelism=3)
        file = _multipart_file(uploads_dir, parts=3)
        client = _start_multipart(up, file, parts=3)
        all_in_flight = threading.Barrier(3, timeout=5)
        refused = threading.Event()
        order: list[str] = []
        order_lock = threading.Lock()

        def note(what: str) -> None:
            with order_lock:
                order.append(what)

        def get_part_urls(
            file_id: int, upload_id: str, numbers: list[int]
        ) -> MultipartPartUrlsResponse:
            if numbers == [3]:
                # Part 3's retry asks for a fresh URL, after the run was deleted.
                refused.set()
                raise _refusal()
            return MultipartPartUrlsResponse(
                expires_in=900,
                parts=[
                    MultipartPartUrl(part_number=n, upload_url=f"https://s3.example/part/{n}")
                    for n in numbers
                ],
            )

        def put(url: str, **kwargs: object) -> MagicMock:
            number = int(url.rsplit("/", 1)[1])
            all_in_flight.wait()
            if number == 3:
                raise requests.ConnectionError("reset")
            # Parts 1 and 2 are still sending when part 3 is refused.
            assert refused.wait(timeout=5)
            note(f"part {number} done")
            return _stored_part()

        client.get_part_urls.side_effect = get_part_urls
        client.abort_multipart_upload.side_effect = lambda *args: note("abort")
        cast(MagicMock, up._reporter).queue_event.side_effect = lambda e: note(e.message)

        with (
            patch.object(up._s3_session, "put", side_effect=put),
            patch.object(Uploader, "_part_backoff"),
        ):
            assert up._upload_single(file.path, RUN) is False

        # The upload was cancelled once, after the parts in flight had finished, and
        # then the run was reported once. Nothing reported the file as failed.
        assert sorted(order[:2]) == ["part 1 done", "part 2 done"]
        assert order[2:] == ["abort", f"Upload refused: run {RUN} was deleted on Data Hub"]
        client.abort_multipart_upload.assert_called_once_with(42, "abc123")
        client.complete_multipart_upload.assert_not_called()
        assert up._counters.errors == 1
        assert RUN in up._deleted_runs

    @pytest.mark.parametrize("path", ["batch", "start-up retry"])
    def test_an_auto_mode_file_refused_this_way_is_not_given_up_on(
        self, uploads_dir: Path, state_db: StateDB, path: str
    ) -> None:
        file = _multipart_file(uploads_dir, parts=1)
        relative = f"{RUN}/{file.filename}"
        state_db.record_report(
            RUN,
            [(relative, file.filename, file.size_bytes, 0.0, None)],
            new_run=True,
            pending_relative_paths=[relative],
        )
        up = _uploader(uploads_dir, state_db)
        client = _start_multipart(up, file, parts=1)
        _refuse(client, "part-urls", _refusal())

        with patch.object(up._s3_session, "put", return_value=_stored_part()):
            if path == "batch":
                assert up.upload_files(RUN, [file]) == 0
            else:
                up.retry_pending_uploads()

        # Data Hub isn't told the file failed, and the row keeps its attempts, so a
        # restored run uploads the file at the next start.
        client.report_upload_failures.assert_not_called()
        [event] = _events(up)
        assert event.details["reason"] == "run_deleted"
        [row] = state_db.pending_uploads()
        assert (row.relative_path, row.attempts) == (relative, 0)

    @pytest.mark.parametrize("reason", [None, "something_else"], ids=["no-reason", "other-reason"])
    @pytest.mark.parametrize("refused", ["part-urls", "complete"])
    def test_a_conflict_that_is_not_about_the_run_still_fails_the_upload(
        self, uploads_dir: Path, state_db: StateDB, refused: str, reason: str | None
    ) -> None:
        up = _uploader(uploads_dir, state_db)
        file = _multipart_file(uploads_dir, parts=1)
        client = _start_multipart(up, file, parts=1)
        _refuse(client, refused, _refusal(reason))

        assert _upload_parts(up, file) is False

        client.abort_multipart_upload.assert_called_once_with(42, "abc123")
        assert RUN not in up._deleted_runs
        [event] = _events(up)
        assert event.event_type == EventType.UPLOAD_FAILED
        assert event.message == "Upload failed: big.bin"
        assert "reason" not in event.details
        assert event.details["s3_key"] == f"inst-1/{RUN}/big.bin"
        assert up._counters.errors == 1
        assert up._last_failure.refused_run_id is None

    def test_a_requested_file_refused_this_way_is_not_an_attempt(
        self, uploads_dir: Path, state_db: StateDB
    ) -> None:
        up = _uploader(uploads_dir, state_db)
        file = _multipart_file(uploads_dir, parts=1)
        client = _start_multipart(up, file, parts=1)
        # The upload-URL request was accepted, and the run was deleted before the next one.
        _refuse(client, "part-urls", _refusal())
        _queue(up, [file])

        with patch.object(up._s3_session, "put", return_value=_stored_part()):
            up.poll_upload_queue()

        # The run was deleted again, which is nobody's failure, so the request keeps its
        # full number of attempts and is not reported as given up on.
        client.abort_multipart_upload.assert_called_once_with(42, "abc123")
        assert up._queue_attempts == {}
        client.report_upload_failures.assert_not_called()
        [event] = _events(up)
        assert event.details["reason"] == "run_deleted"
        assert up._counters.errors == 1


# ==================================================================
# Uploads someone requested from the web (the upload queue)
# ==================================================================


def _presigned() -> PresignedUploadResponse:
    return PresignedUploadResponse(
        upload_url="https://s3.example.com/presigned",
        s3_bucket="test-bucket",
        s3_key=f"inst-1/{RUN}/f0.csv",
        file_id=42,
        expires_in=3600,
    )


def _queue(up: Uploader, files: list[FileInfo], *, run_id: str = RUN) -> None:
    """Make the server's upload queue list *files*, as it does for files someone requested."""
    queued = [
        UploadQueueFile(
            id=i + 1,
            instrument_id="inst-1",
            run_id=run_id,
            relative_path=f"{RUN}/{f.filename}",
            filename=f.filename,
        )
        for i, f in enumerate(files)
    ]
    cast(MagicMock, up._client).get_upload_queue.return_value = UploadQueueResponse(files=queued)


def _in_deleted_runs(up: Uploader, run_id: str = RUN) -> Uploader:
    up._deleted_runs.add(run_id)
    return up


class _WaitSpy(threading.Condition):
    """The uploader's per-file condition, which says when a thread starts to wait on it."""

    def __init__(self) -> None:
        super().__init__()
        self.waiting = threading.Event()

    def wait(self, timeout: float | None = None) -> bool:
        self.waiting.set()
        return super().wait(timeout)


def _upload_that_waits_for_the_file(
    up: Uploader, path: Path, *, requested: bool, meanwhile: Callable[[], object]
) -> bool:
    """Upload *path* on a thread that has to wait for another thread to finish with it.

    *meanwhile* runs once the thread is waiting, before the other thread lets go.
    """
    spy = _WaitSpy()
    up._in_flight_changed = spy
    result: list[bool] = []
    thread = threading.Thread(
        target=lambda: result.append(up._upload_single(path, RUN, requested=requested))
    )
    with up._exclusive(path):
        thread.start()
        assert spy.waiting.wait(10)
        meanwhile()
    thread.join(10)
    assert not thread.is_alive()
    return result[0]


def _reports(up: Uploader) -> list[list[UploadFailure]]:
    """The give-ups of each `report_upload_failures` call, in order."""
    client = cast(MagicMock, up._client)
    return [list(c.args[1]) for c in client.report_upload_failures.call_args_list]


class TestAnUploadRequestedForARunInTheSet:
    """A queue that lists a file of a run in the set means the run was restored since.

    The server cancels the requests of a deleted run and refuses new ones, so the only way a
    file of such a run is in the queue is that the run was restored and someone asked for the
    file. That request is how the watcher learns the run is back.
    """

    def test_the_file_is_requested_once_and_uploaded_when_the_server_accepts(
        self, uploads_dir: Path, state_db: StateDB
    ) -> None:
        up = _in_deleted_runs(_uploader(uploads_dir, state_db))
        [file] = _make_files(uploads_dir, 1)
        _queue(up, [file])
        _request_url_mock(up).side_effect = None
        _request_url_mock(up).return_value = _presigned()

        with patch.object(Uploader, "_put_to_presigned_url") as put:
            up.poll_upload_queue()

        _request_url_mock(up).assert_called_once()
        put.assert_called_once()
        cast(MagicMock, up._client).mark_file_uploaded.assert_called_once()
        assert up._counters.files_uploaded == 1
        assert up._counters.errors == 0
        assert [e.event_type for e in _events(up)] == [EventType.FILE_UPLOADED]
        assert up._queue_attempts == {}
        cast(MagicMock, up._client).report_upload_failures.assert_not_called()

    def test_the_run_leaves_the_set_when_the_server_accepts_the_request(
        self, uploads_dir: Path, state_db: StateDB
    ) -> None:
        up = _in_deleted_runs(_uploader(uploads_dir, state_db))
        up._deleted_runs.add("R2")
        [file] = _make_files(uploads_dir, 1)
        _queue(up, [file])
        _request_url_mock(up).side_effect = None
        _request_url_mock(up).return_value = _presigned()

        with patch.object(Uploader, "_put_to_presigned_url"):
            up.poll_upload_queue()

        assert RUN not in up._deleted_runs
        assert "R2" in up._deleted_runs

    def test_the_uploader_and_the_detector_take_up_the_run_again(
        self, uploads_dir: Path, state_db: StateDB, clock: _Clock
    ) -> None:
        deleted = DeletedRuns()
        deleted.add(RUN)
        up = _uploader(uploads_dir, state_db, deleted_runs=deleted)
        p = _Process(uploads_dir, state_db, deleted_runs=deleted)
        p.client.report_run.return_value = SimpleNamespace(id="api-run")
        [requested, auto] = _make_files(uploads_dir, 2)
        _queue(up, [requested])
        _request_url_mock(up).side_effect = None
        _request_url_mock(up).return_value = _presigned()

        # While the run is in the set, the detector sends nothing and an auto-mode upload is
        # skipped without a request.
        p.arrive("R1_0.csv")
        assert up.upload_files(RUN, [auto]) == 0
        p.client.report_run.assert_not_called()
        _request_url_mock(up).assert_not_called()

        with patch.object(Uploader, "_put_to_presigned_url"):
            up.poll_upload_queue()
            assert _request_url_mock(up).call_count == 1

            # The run is back. The detector reports the files that become stable now, and the
            # file that was skipped is uploaded when it is tried again.
            p.arrive("R1_1.csv")
            assert up.upload_files(RUN, [auto]) == 1

        [(report,)] = [c.args[1:] for c in p.client.report_run.call_args_list]
        assert [f["filename"] for f in report["detected_files"]] == ["R1_1.csv"]
        assert p.errors == []
        assert _request_url_mock(up).call_count == 2

    def test_a_file_the_detector_skipped_is_not_reported_until_a_restart(
        self, watch_dir: Path, state_db: StateDB, clock: _Clock
    ) -> None:
        deleted = DeletedRuns()
        p = _Process(watch_dir, state_db, deleted_runs=deleted)
        # The server refuses the run's first report. Its other file arrives while the run is in
        # the set, so it is skipped and never recorded.
        p.client.report_run.side_effect = _refusal()
        p.arrive("R1_0.csv", "R1_1.csv")
        assert RUN in deleted

        # An accepted upload request takes the run out of the set. Nothing sends the skipped
        # file by itself: no retry is waiting, and the monitor reports a file only when it
        # becomes stable.
        deleted.discard(RUN)
        p.client.report_run.reset_mock()
        p.client.report_run.side_effect = None
        p.client.report_run.return_value = SimpleNamespace(id="api-run")
        p.detector.retry_failed_reports()
        p.client.report_run.assert_not_called()

        # The run's next new file reports the run with the file that the refusal left behind,
        # and not with the skipped one.
        p.arrive("R1_2.csv")
        [sent] = [c.args[1] for c in p.client.report_run.call_args_list]
        assert [f["filename"] for f in sent["detected_files"]] == ["R1_0.csv", "R1_2.csv"]
        assert "R1_1.csv" not in {f.filename for f in p.detector._runs[RUN].files}

    @pytest.mark.parametrize("already_in_the_set", [True, False])
    def test_a_refusal_is_not_an_attempt_and_is_reported_only_by_the_call_that_adds_the_run(
        self, uploads_dir: Path, state_db: StateDB, already_in_the_set: bool
    ) -> None:
        up = _uploader(uploads_dir, state_db)
        if already_in_the_set:
            up._deleted_runs.add(RUN)
        [file] = _make_files(uploads_dir, 1)
        _queue(up, [file])
        polls = MAX_QUEUE_FILE_ATTEMPTS + 2

        for _ in range(polls):
            up.poll_upload_queue()

        # Each poll asks once, because the request is explicit, and the queue of this test
        # lists the file every time. The run was deleted again, which is nobody's failure.
        assert _request_url_mock(up).call_count == polls
        assert RUN in up._deleted_runs
        assert up._queue_attempts == {}
        cast(MagicMock, up._client).report_upload_failures.assert_not_called()
        # Reported once, by the call that added the run, or not at all when it was in the set.
        assert len(_events(up)) == (0 if already_in_the_set else 1)
        assert up._counters.errors == (0 if already_in_the_set else 1)

    def test_a_request_that_fails_for_another_reason_is_still_an_attempt(
        self, uploads_dir: Path, state_db: StateDB
    ) -> None:
        up = _in_deleted_runs(_uploader(uploads_dir, state_db))
        [file] = _make_files(uploads_dir, 1)
        _queue(up, [file])
        _request_url_mock(up).side_effect = ApiError("down", status_code=503)

        for _ in range(MAX_QUEUE_FILE_ATTEMPTS):
            up.poll_upload_queue()

        # Asked on every poll, and given up on after the usual number of attempts.
        assert _request_url_mock(up).call_count == MAX_QUEUE_FILE_ATTEMPTS
        [[failure]] = _reports(up)
        assert (failure.file_id, failure.reason) == (1, "upload_error")
        assert RUN in up._deleted_runs

    def test_a_file_that_is_missing_is_still_an_attempt(
        self, uploads_dir: Path, state_db: StateDB
    ) -> None:
        up = _in_deleted_runs(_uploader(uploads_dir, state_db))
        gone = FileInfo(path=uploads_dir / RUN / "gone.csv", filename="gone.csv", size_bytes=0)
        _queue(up, [gone])

        for _ in range(MAX_QUEUE_FILE_ATTEMPTS):
            up.poll_upload_queue()

        # Counted as missing once, then given up on, as for any run. No upload URL was asked.
        assert up._counters.errors == 1
        _request_url_mock(up).assert_not_called()
        [[failure]] = _reports(up)
        assert (failure.file_id, failure.reason) == (1, "file_missing")

    def test_a_thread_that_waited_for_the_file_sends_no_request_after_a_refusal(
        self, uploads_dir: Path, state_db: StateDB
    ) -> None:
        up = _uploader(uploads_dir, state_db)
        [file] = _make_files(uploads_dir, 1)

        # The thread that holds the file is refused while this one waits for it.
        uploaded = _upload_that_waits_for_the_file(
            up, file.path, requested=False, meanwhile=lambda: up._deleted_runs.add(RUN)
        )

        assert uploaded is False
        _request_url_mock(up).assert_not_called()

    def test_a_requested_upload_that_waited_for_the_file_still_asks(
        self, uploads_dir: Path, state_db: StateDB
    ) -> None:
        up = _in_deleted_runs(_uploader(uploads_dir, state_db))
        [file] = _make_files(uploads_dir, 1)

        uploaded = _upload_that_waits_for_the_file(
            up, file.path, requested=True, meanwhile=lambda: None
        )

        # The stub refuses it, but it was asked.
        assert uploaded is False
        _request_url_mock(up).assert_called_once()
