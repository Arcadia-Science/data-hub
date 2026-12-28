"""`local_deletion`: a local file is deleted only when every doubt has been ruled out.

`TestOneFile…` classes drive `LocalDeleter.check_and_delete`, one listed file at a time.
`TestWorker…` classes drive `LocalDeletionWorker`. Both use real files in a temp folder, a real
`StateDB` and the uploader's real hold on a path. `FakeDataHub` stands in for the server.

How the worker is built, stopped and connected to the rest of the watcher is tested in
`test_local_deletion_runtime.py`.
"""

from __future__ import annotations
import errno
import logging
import os
import sys
import threading
import time
from collections.abc import Callable, Generator, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Literal
from unittest.mock import MagicMock

import pytest

from data_hub_watcher import local_deletion
from data_hub_watcher.api_client import ApiError, DataHubClient
from data_hub_watcher.local_deletion import (
    Ending,
    LocalDeleter,
    LocalDeletionWorker,
    may_delete_files,
    remove_empty_folders,
)
from data_hub_watcher.models import (
    ApiErrorDetail,
    LocalDeletionConfirmResponse,
    LocalDeletionFile,
    LocalDeletionListResponse,
)
from data_hub_watcher.state import LocalDeletionIntent, LocalDeletionOutcome, StateDB
from data_hub_watcher.uploader import Uploader
from data_hub_watcher.util import file_digests

WATCHER = "w-1"
Mode = Literal["off", "dry_run", "delete"]

needs_symlinks = pytest.mark.skipif(
    sys.platform == "win32", reason="symlinks need privileges on Windows"
)
needs_permissions = pytest.mark.skipif(
    sys.platform == "win32" or os.geteuid() == 0,
    reason="POSIX permissions, which root and Windows don't go by",
)

GO = LocalDeletionConfirmResponse(go=True, dry_run=False)
UNREACHABLE = ApiError("Connection error: refused")
SERVER_ERROR = ApiError("down", status_code=503)
# What a server answers that has no such route: Next.js's HTML page, with no JSON error in it.
ROUTE_MISSING = ApiError("<html>404</html>", status_code=404)


def no_go(reason: str) -> LocalDeletionConfirmResponse:
    return LocalDeletionConfirmResponse(go=False, dry_run=reason == "dry_run", reason=reason)


@dataclass
class FakeDataHub:
    """The server's three routes. What it answers is set by the test."""

    mode: Mode = "delete"
    policy_version: int = 7
    # The files each list returns. A file leaves it once its result is acknowledged, or after a
    # no-go that the server records, as on the real server.
    files: list[LocalDeletionFile] = field(default_factory=list)
    # The answer to every confirm, unless `answers` has one for the file.
    answer: LocalDeletionConfirmResponse | Exception | None = None
    answers: dict[int, LocalDeletionConfirmResponse | Exception] = field(default_factory=dict)
    list_error: Exception | None = None
    results_error: Exception | None = None
    # The files whose results it leaves out of `acknowledged`.
    unacknowledged: set[int] = field(default_factory=set)
    # Run inside the request, so a test can change something while it is out.
    during_confirm: Callable[[], None] = lambda: None
    on_list: Callable[[], None] = lambda: None

    lists: list[str] = field(default_factory=list)
    confirms: list[dict[str, Any]] = field(default_factory=list)
    results: list[LocalDeletionOutcome] = field(default_factory=list)
    result_requests: int = 0

    def list_local_deletions(
        self, watcher_id: str, watch_directory: str
    ) -> LocalDeletionListResponse:
        assert watcher_id == WATCHER
        self.lists.append(watch_directory)
        self.on_list()
        if self.list_error is not None:
            raise self.list_error
        return LocalDeletionListResponse(
            mode=self.mode,
            policy_version=self.policy_version,
            files=[] if self.mode == "off" else self.files[:20],
        )

    def confirm_local_deletion(
        self, watcher_id: str, file_id: int, **fields: Any
    ) -> LocalDeletionConfirmResponse:
        assert watcher_id == WATCHER
        self.confirms.append({"file_id": file_id, **fields})
        self.during_confirm()
        answer = self.answers.get(file_id, self.answer)
        if answer is None:
            answer = no_go("dry_run") if fields["dry_run"] or self.mode == "dry_run" else GO
        if isinstance(answer, Exception):
            raise answer
        if answer.reason in ("dry_run", "changed", "s3_unverified"):
            self._unlist({file_id})
        return answer

    def report_local_deletion_results(
        self, watcher_id: str, outcomes: Sequence[LocalDeletionOutcome]
    ) -> list[int]:
        assert watcher_id == WATCHER
        self.result_requests += 1
        if self.results_error is not None:
            raise self.results_error
        self.results.extend(outcomes)
        acknowledged = [o.file_id for o in outcomes if o.file_id not in self.unacknowledged]
        self._unlist(set(acknowledged))
        return acknowledged

    def _unlist(self, file_ids: set[int]) -> None:
        self.files = [f for f in self.files if f.file_id not in file_ids]

    @property
    def confirmed(self) -> list[int]:
        return [c["file_id"] for c in self.confirms]

    @property
    def reported(self) -> list[tuple[int, str, str | None]]:
        return [(o.file_id, o.outcome, o.reason) for o in self.results]


@dataclass
class Lab:
    """One watcher's part of the work, on a real folder and state database."""

    watch_dir: Path
    state_db: StateDB
    server: FakeDataHub
    uploader: Uploader
    environment: str = "production"
    opted_in: bool = False
    stopping: bool = False
    idle: bool = True
    folder_gone: bool = False
    forgotten: list[str] = field(default_factory=list)
    _next_id: int = 0

    def add(self, relative_path: str, content: str = "data") -> LocalDeletionFile:
        """Put a file on disk and on the server's list."""
        path = self.watch_dir / relative_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
        return self.list_only(relative_path)

    def list_only(self, relative_path: str) -> LocalDeletionFile:
        self._next_id += 1
        file = LocalDeletionFile(file_id=self._next_id, relative_path=relative_path)
        self.server.files.append(file)
        return file

    def deleter(self) -> LocalDeleter:
        return LocalDeleter(
            client=_client(self.server),
            state_db=self.state_db,
            watcher_id=WATCHER,
            watch_directory=self.watch_dir,
            environment=self.environment,
            opted_in=self.opted_in,
            exclusive_if_free=self.uploader.exclusive_if_free,
            is_idle=lambda: self.idle,
            should_stop=lambda: self.stopping,
            watch_folder_unavailable=lambda: self.folder_gone,
        )

    def check(self, file: LocalDeletionFile, mode: Mode = "delete") -> Ending:
        self.server.mode = mode
        return self.deleter().check_and_delete(file, mode=mode, policy_version=7)

    def worker(self, *, interval: float = 0.05) -> LocalDeletionWorker:
        def forget(relative_path: str) -> None:
            # What the monitor does at its next check.
            self.forgotten.append(relative_path)
            self.state_db.forget_path(relative_path)

        return LocalDeletionWorker(
            self.deleter(),
            client=_client(self.server),
            state_db=self.state_db,
            watcher_id=WATCHER,
            watch_directory=self.watch_dir,
            stop_event=threading.Event(),
            should_stop=lambda: self.stopping,
            is_idle=lambda: self.idle,
            forget_path=forget,
            interval_seconds=interval,
        )

    def on_disk(self) -> set[str]:
        """Every file and folder in the watch folder."""
        return {p.relative_to(self.watch_dir).as_posix() for p in self.watch_dir.rglob("*")}

    @property
    def outcomes(self) -> list[tuple[int, str, str | None, bool]]:
        return [
            (o.file_id, o.outcome, o.reason, o.dry_run)
            for o in self.state_db.local_deletion_outcomes(WATCHER)
        ]

    @property
    def intents(self) -> list[LocalDeletionIntent]:
        return self.state_db.local_deletion_intents(WATCHER)


def _client(server: FakeDataHub) -> DataHubClient:
    client = MagicMock(spec=DataHubClient)
    client.list_local_deletions.side_effect = server.list_local_deletions
    client.confirm_local_deletion.side_effect = server.confirm_local_deletion
    client.report_local_deletion_results.side_effect = server.report_local_deletion_results
    return client


@pytest.fixture()
def lab(tmp_path: Path) -> Generator[Lab, None, None]:
    watch_dir = tmp_path / "watch"
    watch_dir.mkdir()
    state_db = StateDB(tmp_path / "state.db")
    uploader = Uploader(
        client=MagicMock(),
        state_db=state_db,
        event_reporter=MagicMock(),
        counters=MagicMock(),
        instrument_id="inst-1",
        watcher_id=WATCHER,
        watch_directory=watch_dir,
    )
    yield Lab(watch_dir, state_db, FakeDataHub(), uploader)
    state_db.close()


@pytest.fixture()
def clock(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """The worker's clock, which stands still until the test moves `clock[0]`."""
    now = [1000.0]
    monkeypatch.setattr(local_deletion, "time", SimpleNamespace(monotonic=lambda: now[0]))
    return now


def _raise_on(monkeypatch: pytest.MonkeyPatch, name: str, path: Path, error: OSError) -> list[Path]:
    """Make `os.<name>` fail for *path* in the module under test. Returns the calls for it."""
    real = getattr(os, name)
    calls: list[Path] = []

    def fake(target: Any, *args: Any, **kwargs: Any) -> Any:
        if Path(target) == path:
            calls.append(path)
            raise error
        return real(target, *args, **kwargs)

    monkeypatch.setattr(local_deletion.os, name, fake)
    return calls


def _after_hash(monkeypatch: pytest.MonkeyPatch, action: Callable[[], None]) -> None:
    """Run *action* when the file has been hashed, before the hash is returned."""

    def digests(path: Path, cancel: Any = None) -> tuple[str, str]:
        result = file_digests(path, cancel)
        action()
        return result

    monkeypatch.setattr(local_deletion, "file_digests", digests)


# ---------------------------------------------------------------------------
# One file
# ---------------------------------------------------------------------------


class TestOneFileIsDeleted:
    def test_on_a_go_with_its_empty_folders_and_an_outcome(self, lab: Lab) -> None:
        file = lab.add("run_a/raw/img.tif", "pixels")

        assert lab.check(file) is Ending.OUTCOME_SAVED

        assert lab.on_disk() == set()
        assert lab.watch_dir.is_dir()
        assert lab.outcomes == [(file.file_id, "deleted", None, False)]
        assert lab.intents == []

    def test_the_confirm_states_the_bytes_on_disk_and_the_folder(self, lab: Lab) -> None:
        file = lab.add("run_a/img.tif", "pixels")
        _sha, crc = file_digests(lab.watch_dir / "run_a/img.tif")

        lab.check(file)

        assert lab.server.confirms == [
            {
                "file_id": file.file_id,
                "watch_directory": str(lab.watch_dir),
                "policy_version": 7,
                "size_bytes": 6,
                "crc64nvme": crc,
                "dry_run": False,
                "dry_run_reason": None,
            }
        ]

    def test_an_empty_file_too(self, lab: Lab) -> None:
        file = lab.add("run_a/empty.txt", "")
        assert lab.check(file) is Ending.OUTCOME_SAVED
        assert lab.on_disk() == set()

    def test_the_intent_is_saved_before_the_delete_and_the_outcome_after_it(
        self, lab: Lab, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        file = lab.add("run_a/img.tif", "pixels")
        path = lab.watch_dir / "run_a" / "img.tif"
        status = path.stat()
        seen: list[Any] = []
        real_unlink = os.unlink

        def unlink(target: Any) -> None:
            seen.append((lab.intents, lab.outcomes, path.exists()))
            real_unlink(target)

        monkeypatch.setattr(local_deletion.os, "unlink", unlink)
        lab.check(file)

        intent = LocalDeletionIntent(
            file.file_id,
            "run_a/img.tif",
            str(lab.watch_dir),
            7,
            str(path),
            status.st_size,
            status.st_mtime_ns,
        )
        assert seen == [([intent], [], True)]

    def test_files_and_folders_beside_it_survive(self, lab: Lab) -> None:
        file = lab.add("run_a/img_1.tif")
        (lab.watch_dir / "run_a" / "notes.txt").write_text("not listed")
        (lab.watch_dir / "run_b").mkdir()

        lab.check(file)

        assert lab.on_disk() == {"run_a", "run_a/notes.txt", "run_b"}


class TestOneFileIsKeptWithoutAGo:
    """Safety rule 1: only `go: true`, in the answer for this file, deletes it."""

    @pytest.mark.parametrize(
        ("answer", "ending"),
        [
            (no_go("dry_run"), Ending.SETTLED),
            (no_go("changed"), Ending.SETTLED),
            (no_go("s3_unverified"), Ending.SETTLED),
            (no_go("waiting_upload"), Ending.NO_GO),
            (no_go("folder_mismatch"), Ending.NO_GO),
            (no_go("policy_changed"), Ending.POLICY_CHANGED),
            (no_go("a reason from a newer server"), Ending.NO_GO),
            (LocalDeletionConfirmResponse(go=False, dry_run=False), Ending.NO_GO),
            # A go that contradicts itself.
            (LocalDeletionConfirmResponse(go=True, dry_run=True), Ending.NO_GO),
            (UNREACHABLE, Ending.NO_ANSWER),
            (ApiError("timed out", read_timed_out=True), Ending.NO_ANSWER),
            (SERVER_ERROR, Ending.NO_ANSWER),
            (ApiError("forbidden", status_code=403), Ending.NO_GO),
            (ROUTE_MISSING, Ending.NO_GO),
            (ValueError("not JSON"), Ending.NO_GO),
        ],
    )
    def test_any_other_answer(
        self, lab: Lab, answer: LocalDeletionConfirmResponse | Exception, ending: Ending
    ) -> None:
        file = lab.add("run_a/img.tif")
        lab.server.answer = answer

        assert lab.check(file) is ending

        assert lab.on_disk() == {"run_a", "run_a/img.tif"}
        # A no-go reports nothing, and leaves nothing behind that could be used later.
        assert lab.outcomes == []
        assert lab.intents == []

    def test_a_go_for_one_file_is_not_used_for_the_next(self, lab: Lab) -> None:
        first, second = lab.add("run_a/1.tif"), lab.add("run_a/2.tif")
        lab.server.answers = {first.file_id: GO, second.file_id: no_go("waiting_upload")}

        lab.check(first)
        lab.check(second)

        assert lab.on_disk() == {"run_a", "run_a/2.tif"}

    def test_a_go_that_was_not_used_is_asked_for_again(
        self, lab: Lab, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        file = lab.add("run_a/img.tif")
        # The stop comes with the go, so nothing is deleted.
        lab.server.during_confirm = lambda: setattr(lab, "stopping", True)
        assert lab.check(file) is Ending.CANCELLED

        lab.stopping = False
        lab.server.during_confirm = lambda: None
        lab.server.answer = no_go("policy_changed")
        assert lab.check(file) is Ending.POLICY_CHANGED

        assert lab.server.confirmed == [file.file_id, file.file_id]
        assert lab.on_disk() == {"run_a", "run_a/img.tif"}


class TestOneFileChanges:
    """A file that is written to after its hash began is kept."""

    def _write(self, path: Path, content: str) -> None:
        path.write_text(content)
        # Later than any clock resolution can hide.
        later = time.time_ns() + 5_000_000_000
        os.utime(path, ns=(later, later))

    def test_during_the_hash(self, lab: Lab, monkeypatch: pytest.MonkeyPatch) -> None:
        file = lab.add("run_a/img.tif", "before")
        path = lab.watch_dir / "run_a" / "img.tif"
        _after_hash(monkeypatch, lambda: self._write(path, "after!"))

        assert lab.check(file) is Ending.CHANGED

        assert path.read_text() == "after!"
        assert lab.server.confirms == []
        assert lab.outcomes == []

    def test_during_the_confirm(self, lab: Lab) -> None:
        file = lab.add("run_a/img.tif", "before")
        path = lab.watch_dir / "run_a" / "img.tif"
        lab.server.during_confirm = lambda: self._write(path, "after!")

        assert lab.check(file) is Ending.CHANGED

        assert path.read_text() == "after!"
        assert (lab.intents, lab.outcomes) == ([], [])

    def test_during_the_confirm_with_only_its_size_different(self, lab: Lab) -> None:
        file = lab.add("run_a/img.tif", "before")
        path = lab.watch_dir / "run_a" / "img.tif"
        status = path.stat()

        def append() -> None:
            path.write_text("before and after")
            os.utime(path, ns=(status.st_atime_ns, status.st_mtime_ns))

        lab.server.during_confirm = append
        assert lab.check(file) is Ending.CHANGED
        assert path.read_text() == "before and after"

    @pytest.mark.skipif(sys.platform == "win32", reason="ctime is the creation time on Windows")
    def test_during_the_confirm_with_its_size_and_modified_time_put_back(self, lab: Lab) -> None:
        file = lab.add("run_a/img.tif", "before")
        path = lab.watch_dir / "run_a" / "img.tif"
        status = path.stat()

        def rewrite() -> None:
            time.sleep(0.02)
            path.write_text("after!")
            os.utime(path, ns=(status.st_atime_ns, status.st_mtime_ns))

        lab.server.during_confirm = rewrite
        assert lab.check(file) is Ending.CHANGED
        assert path.read_text() == "after!"

    def test_after_the_intent_is_saved(self, lab: Lab, monkeypatch: pytest.MonkeyPatch) -> None:
        file = lab.add("run_a/img.tif", "before")
        path = lab.watch_dir / "run_a" / "img.tif"
        save = lab.state_db.save_local_deletion_intent

        def save_then_write(watcher_id: str, intent: LocalDeletionIntent) -> None:
            save(watcher_id, intent)
            self._write(path, "after!")

        monkeypatch.setattr(lab.state_db, "save_local_deletion_intent", save_then_write)

        assert lab.check(file) is Ending.CHANGED
        assert path.read_text() == "after!"
        assert lab.intents == []

    def test_a_file_that_goes_away_during_the_confirm_is_left_for_the_next_poll(
        self, lab: Lab
    ) -> None:
        file = lab.add("run_a/img.tif")
        lab.server.during_confirm = (lab.watch_dir / "run_a" / "img.tif").unlink

        assert lab.check(file) is Ending.CHANGED
        assert (lab.intents, lab.outcomes) == ([], [])
        # Which finds it missing.
        assert lab.check(file) is Ending.OUTCOME_SAVED
        assert lab.outcomes == [(file.file_id, "not_found", None, False)]

    @needs_permissions
    def test_a_folder_that_denies_access_since_the_confirm(self, lab: Lab) -> None:
        file = lab.add("run_a/img.tif")
        folder = lab.watch_dir / "run_a"
        lab.server.during_confirm = lambda: folder.chmod(0o000)
        try:
            assert lab.check(file) is Ending.CHANGED
        finally:
            folder.chmod(0o755)
        assert (lab.intents, lab.outcomes) == ([], [])
        assert (folder / "img.tif").exists()

    @needs_symlinks
    def test_a_folder_on_the_way_that_becomes_a_link_during_the_confirm(
        self, lab: Lab, tmp_path: Path
    ) -> None:
        file = lab.add("run_a/img.tif", "same")
        archive = tmp_path / "archive"

        def move_and_link() -> None:
            (lab.watch_dir / "run_a").rename(archive)
            (lab.watch_dir / "run_a").symlink_to(archive, target_is_directory=True)

        lab.server.during_confirm = move_and_link
        assert lab.check(file) is Ending.CHANGED
        assert (archive / "img.tif").read_text() == "same"
        assert (lab.watch_dir / "run_a").is_symlink()


class TestOneFileStops:
    def test_a_stop_during_the_hash_ends_it(
        self, lab: Lab, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        file = lab.add("run_a/img.tif", "x" * 100)
        reads = 0
        monkeypatch.setattr("data_hub_watcher.util.HASH_CHUNK_SIZE", 10)

        def crc(chunk: bytes, previous: int) -> int:
            nonlocal reads
            reads += 1
            lab.stopping = reads == 3
            return 0

        monkeypatch.setattr("data_hub_watcher.util.checksums.crc64nvme", crc)

        assert lab.check(file) is Ending.CANCELLED
        assert reads == 3
        assert lab.server.confirms == []
        assert lab.on_disk() == {"run_a", "run_a/img.tif"}

    def test_other_work_during_the_hash_ends_it(
        self, lab: Lab, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        file = lab.add("run_a/img.tif", "x" * 100)
        monkeypatch.setattr("data_hub_watcher.util.HASH_CHUNK_SIZE", 10)
        reads = 0

        def crc(chunk: bytes, previous: int) -> int:
            nonlocal reads
            reads += 1
            lab.idle = reads < 3
            return 0

        monkeypatch.setattr("data_hub_watcher.util.checksums.crc64nvme", crc)

        assert lab.check(file) is Ending.CANCELLED
        assert reads == 3
        assert lab.server.confirms == []

    def test_a_stop_between_the_hash_and_the_confirm_asks_nothing(
        self, lab: Lab, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        file = lab.add("run_a/img.tif")
        _after_hash(monkeypatch, lambda: setattr(lab, "stopping", True))
        assert lab.check(file) is Ending.CANCELLED
        assert lab.server.confirms == []

    def test_a_stop_right_before_the_delete_keeps_the_file(
        self, lab: Lab, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        file = lab.add("run_a/img.tif")
        save = lab.state_db.save_local_deletion_intent

        def save_then_stop(watcher_id: str, intent: LocalDeletionIntent) -> None:
            save(watcher_id, intent)
            lab.stopping = True

        monkeypatch.setattr(lab.state_db, "save_local_deletion_intent", save_then_stop)

        assert lab.check(file) is Ending.CANCELLED
        assert lab.on_disk() == {"run_a", "run_a/img.tif"}
        assert (lab.intents, lab.outcomes) == ([], [])


class TestOneFileCantBeUsed:
    """Files that end in an outcome, or in nothing, without a confirm."""

    def test_a_missing_file_is_not_found(self, lab: Lab) -> None:
        file = lab.list_only("run_a/gone.tif")
        assert lab.check(file) is Ending.OUTCOME_SAVED
        assert lab.outcomes == [(file.file_id, "not_found", None, False)]
        assert lab.server.confirms == []

    def test_a_missing_file_says_nothing_while_the_watch_folder_is_unavailable(
        self, lab: Lab
    ) -> None:
        file = lab.list_only("run_a/gone.tif")
        lab.folder_gone = True
        assert lab.check(file) is Ending.FOLDER_UNAVAILABLE
        assert lab.outcomes == []

    def test_a_file_that_is_back_after_the_folder_was_looked_at_is_not_missing(
        self, lab: Lab, tmp_path: Path
    ) -> None:
        # A share that dropped for a moment: the file couldn't be found, and by the time the
        # folder is looked at, both are back.
        file = lab.add("run_a/img.tif")
        path = lab.watch_dir / "run_a" / "img.tif"
        path.rename(tmp_path / "away")
        deleter = lab.deleter()

        def look_when_it_is_back() -> bool:
            (tmp_path / "away").rename(path)
            return False

        deleter._watch_folder_unavailable = look_when_it_is_back
        ending = deleter.check_and_delete(file, mode="delete", policy_version=7)

        assert ending is Ending.CHANGED
        assert lab.outcomes == []

    def test_without_a_probe_the_folder_itself_is_looked_at(self, lab: Lab) -> None:
        file = lab.list_only("run_a/gone.tif")
        deleter = lab.deleter()
        deleter._watch_folder_unavailable = None
        assert (
            deleter.check_and_delete(file, mode="delete", policy_version=7) is Ending.OUTCOME_SAVED
        )
        lab.watch_dir.rmdir()
        assert (
            deleter.check_and_delete(file, mode="delete", policy_version=7)
            is Ending.FOLDER_UNAVAILABLE
        )

    @needs_symlinks
    def test_a_watch_folder_that_became_a_link_says_nothing(self, lab: Lab, tmp_path: Path) -> None:
        file = lab.add("run_a/img.tif")
        missing = lab.list_only("run_a/gone.tif")
        moved = tmp_path / "moved"
        lab.watch_dir.rename(moved)
        lab.watch_dir.symlink_to(moved, target_is_directory=True)

        assert lab.check(file) is Ending.FOLDER_UNAVAILABLE
        assert lab.check(missing) is Ending.FOLDER_UNAVAILABLE
        assert (moved / "run_a" / "img.tif").exists()
        assert lab.outcomes == []

    @pytest.mark.parametrize("relative", ["../outside.tif", ".", "run_a/../../outside.tif"])
    def test_a_path_that_leaves_the_folder_is_unsafe(
        self, lab: Lab, tmp_path: Path, relative: str
    ) -> None:
        (tmp_path / "outside.tif").write_text("someone else's")
        file = lab.list_only(relative)

        assert lab.check(file) is Ending.OUTCOME_SAVED

        assert lab.outcomes == [(file.file_id, "kept", "unsafe_path", False)]
        assert (tmp_path / "outside.tif").exists()
        assert lab.server.confirms == []

    @needs_symlinks
    def test_links_are_not_followed_or_removed(self, lab: Lab, tmp_path: Path) -> None:
        outside = tmp_path / "outside"
        outside.mkdir()
        (outside / "img.tif").write_text("someone else's")
        (lab.watch_dir / "linked_folder").symlink_to(outside, target_is_directory=True)
        (lab.watch_dir / "link.tif").symlink_to(outside / "img.tif")
        files = [lab.list_only("linked_folder/img.tif"), lab.list_only("link.tif")]

        for file in files:
            assert lab.check(file) is Ending.OUTCOME_SAVED

        assert lab.outcomes == [(f.file_id, "kept", "unsafe_path", False) for f in files]
        assert (outside / "img.tif").read_text() == "someone else's"
        assert (lab.watch_dir / "linked_folder").is_symlink()
        assert (lab.watch_dir / "link.tif").is_symlink()

    def test_a_junction_is_not_followed_or_removed(
        self, lab: Lab, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        file = lab.add("junction/img.tif")
        junction = lab.watch_dir / "junction"
        monkeypatch.setattr(Path, "is_junction", lambda self: self == junction)

        lab.check(file)

        assert lab.outcomes == [(file.file_id, "kept", "unsafe_path", False)]
        assert lab.on_disk() == {"junction", "junction/img.tif"}

    def test_a_folder_at_the_path_is_unsafe_and_stays(self, lab: Lab) -> None:
        (lab.watch_dir / "run_a" / "img.tif").mkdir(parents=True)
        file = lab.list_only("run_a/img.tif")

        lab.check(file)

        assert lab.outcomes == [(file.file_id, "kept", "unsafe_path", False)]
        assert lab.on_disk() == {"run_a", "run_a/img.tif"}

    def test_a_read_only_file_is_kept(self, lab: Lab) -> None:
        # On Windows `chmod` without write bits sets the read-only attribute.
        file = lab.add("run_a/img.tif")
        path = lab.watch_dir / "run_a" / "img.tif"
        path.chmod(0o444)

        lab.check(file)

        assert lab.outcomes == [(file.file_id, "kept", "read_only", False)]
        assert lab.server.confirms == []
        assert path.exists()
        path.chmod(0o644)

    @needs_permissions
    def test_a_file_that_cant_be_opened_is_locked(self, lab: Lab) -> None:
        file = lab.add("run_a/img.tif")
        (lab.watch_dir / "run_a" / "img.tif").chmod(0o000)

        lab.check(file)

        assert lab.outcomes == [(file.file_id, "kept", "locked", False)]
        assert lab.server.confirms == []

    @needs_permissions
    def test_a_file_in_a_folder_that_denies_access_is_locked(self, lab: Lab) -> None:
        # Not `unsafe_path`: Data Hub would list the file again only once the setting changes.
        file = lab.add("run_a/img.tif")
        folder = lab.watch_dir / "run_a"
        folder.chmod(0o000)
        try:
            lab.check(file)
        finally:
            folder.chmod(0o755)

        assert lab.outcomes == [(file.file_id, "kept", "locked", False)]
        assert lab.server.confirms == []
        assert (folder / "img.tif").exists()

    def test_a_file_that_cant_be_looked_at_is_not_missing(
        self, lab: Lab, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        file = lab.add("run_a/img.tif")
        path = lab.watch_dir / "run_a" / "img.tif"

        def fail(_path: Path, cancel: Any = None) -> tuple[str, str]:
            _raise_on(monkeypatch, "lstat", path, OSError(errno.EIO, "the share dropped"))
            raise OSError(errno.EIO, "the share dropped")

        monkeypatch.setattr(local_deletion, "file_digests", fail)
        lab.check(file)
        assert lab.outcomes == [(file.file_id, "kept", "locked", False)]

    @pytest.mark.parametrize(
        "error",
        [PermissionError(errno.EACCES, "sharing violation"), OSError(errno.EIO, "bad sector")],
        ids=["locked-part", "bad-sector"],
    )
    def test_a_file_that_cant_be_read_to_the_end_is_locked(
        self, lab: Lab, monkeypatch: pytest.MonkeyPatch, error: OSError
    ) -> None:
        file = lab.add("run_a/img.tif")

        def fail(path: Path, cancel: Any = None) -> tuple[str, str]:
            raise error

        monkeypatch.setattr(local_deletion, "file_digests", fail)
        lab.check(file)
        assert lab.outcomes == [(file.file_id, "kept", "locked", False)]

    def test_a_file_that_cant_be_read_says_nothing_while_the_folder_is_unavailable(
        self, lab: Lab, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        file = lab.add("run_a/img.tif")

        def fail(path: Path, cancel: Any = None) -> tuple[str, str]:
            lab.folder_gone = True
            raise OSError(errno.EINVAL, "the share dropped")

        monkeypatch.setattr(local_deletion, "file_digests", fail)
        assert lab.check(file) is Ending.FOLDER_UNAVAILABLE
        assert lab.outcomes == []


class TestTheDeleteFails:
    """Data Hub said go, and the file is still there after the delete."""

    @pytest.mark.parametrize(
        ("error", "reason"),
        [
            (PermissionError(errno.EACCES, "not allowed"), "read_only"),
            (PermissionError(errno.EPERM, "not allowed"), "read_only"),
            (OSError(errno.EROFS, "read-only file system"), "read_only"),
            (OSError(errno.EBUSY, "busy"), "locked"),
        ],
    )
    def test_the_file_is_kept_with_a_reason(
        self, lab: Lab, monkeypatch: pytest.MonkeyPatch, error: OSError, reason: str
    ) -> None:
        file = lab.add("run_a/img.tif")
        _raise_on(monkeypatch, "unlink", lab.watch_dir / "run_a" / "img.tif", error)

        assert lab.check(file) is Ending.OUTCOME_SAVED

        assert lab.outcomes == [(file.file_id, "kept", reason, False)]
        assert lab.intents == []
        assert lab.on_disk() == {"run_a", "run_a/img.tif"}

    @pytest.mark.parametrize("winerror", [32, 33])
    def test_a_file_another_program_has_open_on_windows_is_locked(
        self, lab: Lab, monkeypatch: pytest.MonkeyPatch, winerror: int
    ) -> None:
        # Python raises the same class for it as for a delete that isn't allowed.
        error = PermissionError(errno.EACCES, "used by another process")
        monkeypatch.setattr(error, "winerror", winerror, raising=False)
        file = lab.add("run_a/img.tif")
        _raise_on(monkeypatch, "unlink", lab.watch_dir / "run_a" / "img.tif", error)

        lab.check(file)
        assert lab.outcomes == [(file.file_id, "kept", "locked", False)]

    @needs_permissions
    def test_a_folder_that_doesnt_allow_it_makes_the_file_read_only(self, lab: Lab) -> None:
        file = lab.add("run_a/img.tif")
        folder = lab.watch_dir / "run_a"
        folder.chmod(0o555)
        try:
            lab.check(file)
        finally:
            folder.chmod(0o755)
        assert lab.outcomes == [(file.file_id, "kept", "read_only", False)]
        assert (folder / "img.tif").exists()

    def test_a_delete_that_went_through_all_the_same_is_reported_as_deleted(
        self, lab: Lab, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # A share can lose the answer to a delete it carried out.
        file = lab.add("run_a/img.tif")
        real_unlink = os.unlink

        def unlink(target: Any) -> None:
            real_unlink(target)
            raise OSError(errno.EIO, "the answer was lost")

        monkeypatch.setattr(local_deletion.os, "unlink", unlink)
        assert lab.check(file) is Ending.OUTCOME_SAVED
        assert lab.outcomes == [(file.file_id, "deleted", None, False)]
        assert lab.intents == []


class TestTheUploadersHold:
    def test_a_file_that_is_being_uploaded_is_left(self, lab: Lab) -> None:
        file = lab.add("run_a/img.tif")
        with lab.uploader._exclusive(lab.watch_dir / "run_a" / "img.tif"):
            assert lab.uploader.has_uploads_in_flight()
            assert lab.check(file) is Ending.CHANGED
            # The upload still has it, so a second one can't start next to it.
            assert lab.uploader.has_uploads_in_flight()
        assert lab.on_disk() == {"run_a", "run_a/img.tif"}
        assert (lab.intents, lab.outcomes) == ([], [])

    def test_no_upload_of_the_path_can_start_during_the_delete(
        self, lab: Lab, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        file = lab.add("run_a/img.tif")
        path = lab.watch_dir / "run_a" / "img.tif"
        order: list[str] = []

        def upload() -> None:
            with lab.uploader._exclusive(path) as waited:
                order.append(f"upload (waited: {waited}, file there: {path.exists()})")

        uploading = threading.Thread(target=upload, daemon=True)
        real_unlink = os.unlink
        waiting = threading.Event()
        real_wait = lab.uploader._in_flight_changed.wait

        def note_wait(timeout: float | None = None) -> bool:
            waiting.set()
            return real_wait(timeout)

        monkeypatch.setattr(lab.uploader._in_flight_changed, "wait", note_wait)

        def unlink(target: Any) -> None:
            uploading.start()
            assert waiting.wait(10)
            real_unlink(target)
            order.append("deleted")

        monkeypatch.setattr(local_deletion.os, "unlink", unlink)
        lab.check(file)
        uploading.join(10)

        assert order == ["deleted", "upload (waited: True, file there: False)"]
        assert not lab.uploader.has_uploads_in_flight()

    def test_the_hold_ends_when_the_delete_is_called_off(self, lab: Lab) -> None:
        file = lab.add("run_a/img.tif")
        lab.server.during_confirm = lambda: setattr(lab, "stopping", True)
        lab.check(file)
        assert not lab.uploader.has_uploads_in_flight()


class TestDryRun:
    """Safety rule 4: a dry run deletes nothing."""

    def test_a_file_that_passes_every_check_stays(self, lab: Lab) -> None:
        file = lab.add("run_a/img.tif")

        assert lab.check(file, "dry_run") is Ending.SETTLED

        assert lab.server.confirms[0]["dry_run"] is True
        assert lab.server.confirms[0]["dry_run_reason"] is None
        assert lab.on_disk() == {"run_a", "run_a/img.tif"}
        assert (lab.intents, lab.outcomes) == ([], [])

    def test_a_go_does_not_count(self, lab: Lab) -> None:
        file = lab.add("run_a/img.tif")
        lab.server.answer = GO
        assert lab.check(file, "dry_run") is Ending.NO_GO
        assert lab.on_disk() == {"run_a", "run_a/img.tif"}

    def test_what_it_would_not_delete_is_marked_as_a_dry_run(self, lab: Lab) -> None:
        missing = lab.list_only("run_a/gone.tif")
        unsafe = lab.list_only("../outside.tif")
        read_only = lab.add("run_a/img.tif")
        (lab.watch_dir / "run_a" / "img.tif").chmod(0o444)

        for file in (missing, unsafe, read_only):
            lab.check(file, "dry_run")

        assert lab.outcomes == [
            (missing.file_id, "not_found", None, True),
            (unsafe.file_id, "kept", "unsafe_path", True),
            (read_only.file_id, "kept", "read_only", True),
        ]

    def test_a_mode_that_isnt_delete_is_a_dry_run(self, lab: Lab) -> None:
        file = lab.add("run_a/img.tif")
        lab.server.answer = GO
        lab.check(file, "off")
        assert lab.server.confirms[0]["dry_run"] is True
        assert lab.on_disk() == {"run_a", "run_a/img.tif"}


class TestOutsideProduction:
    """Safety rule 5: nothing is deleted unless the machine opted in."""

    @pytest.mark.parametrize("environment", ["staging", "preview"])
    def test_a_go_deletes_nothing(self, lab: Lab, environment: str) -> None:
        lab.environment = environment
        lab.server.answer = GO
        file = lab.add("run_a/img.tif")

        assert lab.check(file) is Ending.NO_GO

        assert lab.server.confirms[0]["dry_run"] is True
        assert lab.server.confirms[0]["dry_run_reason"] == "environment"
        assert lab.on_disk() == {"run_a", "run_a/img.tif"}

    @pytest.mark.parametrize(
        ("environment", "dry_run"), [("staging", False), ("preview", False), ("production", True)]
    )
    def test_the_last_look_refuses_on_its_own(
        self, lab: Lab, environment: str, dry_run: bool
    ) -> None:
        # The check next to the delete holds even if the ones before it are lost: the one that
        # makes it a dry run outside production, and the one that refuses a go in a dry run.
        lab.environment = environment
        file = lab.add("run_a/img.tif")
        path = lab.watch_dir / "run_a" / "img.tif"
        task = local_deletion._Task(file.file_id, file.relative_path, 7, dry_run, None)

        ending = lab.deleter()._delete(task, path, os.lstat(path))

        assert ending is Ending.NO_GO
        assert lab.on_disk() == {"run_a", "run_a/img.tif"}
        assert lab.intents == []

    @pytest.mark.parametrize("environment", ["staging", "preview"])
    def test_the_opt_in_makes_it_delete(self, lab: Lab, environment: str) -> None:
        lab.environment = environment
        lab.opted_in = True
        file = lab.add("run_a/img.tif")

        assert lab.check(file) is Ending.OUTCOME_SAVED

        assert lab.server.confirms[0]["dry_run"] is False
        assert lab.server.confirms[0]["dry_run_reason"] is None
        assert lab.on_disk() == set()

    def test_a_dry_run_by_data_hub_has_no_reason_of_the_watchers(self, lab: Lab) -> None:
        lab.environment = "staging"
        lab.check(lab.add("run_a/img.tif"), "dry_run")
        assert lab.server.confirms[0]["dry_run_reason"] is None

    @pytest.mark.parametrize(
        ("environment", "opted_in", "expected"),
        [
            ("production", False, True),
            ("production", True, True),
            ("staging", False, False),
            ("staging", True, True),
            ("preview", False, False),
            ("preview", True, True),
            ("Production", False, False),
            ("", False, False),
        ],
    )
    def test_the_rule(self, environment: str, opted_in: bool, expected: bool) -> None:
        assert may_delete_files(environment, opted_in=opted_in) is expected


class TestRemoveEmptyFolders:
    def test_it_stops_at_the_first_folder_that_holds_anything(self, tmp_path: Path) -> None:
        deepest = tmp_path / "watch" / "run" / "raw" / "z1"
        deepest.mkdir(parents=True)
        (tmp_path / "watch" / "run" / "log.txt").write_text("kept")

        remove_empty_folders(deepest, tmp_path / "watch")

        assert sorted(p.name for p in (tmp_path / "watch").rglob("*")) == ["log.txt", "run"]

    def test_a_folder_that_holds_only_an_empty_folder_stays(self, tmp_path: Path) -> None:
        run = tmp_path / "watch" / "run"
        (run / "next").mkdir(parents=True)
        remove_empty_folders(run, tmp_path / "watch")
        assert (run / "next").is_dir()

    def test_the_watch_folder_and_what_is_outside_it_stay(self, tmp_path: Path) -> None:
        watch_dir = tmp_path / "watch"
        watch_dir.mkdir()
        outside = tmp_path / "outside"
        outside.mkdir()
        remove_empty_folders(watch_dir, watch_dir)
        remove_empty_folders(outside, watch_dir)
        remove_empty_folders(tmp_path, watch_dir)
        assert watch_dir.is_dir() and outside.is_dir()

    def test_a_junction_stays(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        # `os.rmdir` removes a junction whether or not its target is empty.
        junction = tmp_path / "watch" / "junction"
        junction.mkdir(parents=True)
        monkeypatch.setattr(Path, "is_junction", lambda self: self == junction)
        remove_empty_folders(junction, tmp_path / "watch")
        assert junction.is_dir()

    @needs_symlinks
    def test_a_link_stays(self, tmp_path: Path) -> None:
        target = tmp_path / "target"
        target.mkdir()
        (tmp_path / "watch").mkdir()
        link = tmp_path / "watch" / "link"
        link.symlink_to(target, target_is_directory=True)
        remove_empty_folders(link, tmp_path / "watch")
        assert link.is_symlink() and target.is_dir()


# ---------------------------------------------------------------------------
# Crash recovery
# ---------------------------------------------------------------------------


class _Killed(BaseException):
    """Stands in for the process ending: nothing handles it."""


class TestRecovery:
    def _kill_at(self, monkeypatch: pytest.MonkeyPatch, *, after_unlink: bool) -> None:
        real_unlink = os.unlink

        def unlink(target: Any) -> None:
            if after_unlink:
                real_unlink(target)
            raise _Killed

        monkeypatch.setattr(local_deletion.os, "unlink", unlink)

    def test_a_kill_after_the_delete_is_reported_as_deleted(
        self, lab: Lab, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        file = lab.add("run_a/img.tif")
        with monkeypatch.context() as patch, pytest.raises(_Killed):
            self._kill_at(patch, after_unlink=True)
            lab.check(file)
        assert lab.outcomes == []

        lab.deleter().recover()

        assert lab.outcomes == [(file.file_id, "deleted", None, False)]
        assert lab.intents == []

    def test_a_kill_before_the_delete_drops_the_go_and_starts_over(
        self, lab: Lab, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        file = lab.add("run_a/img.tif")
        with monkeypatch.context() as patch, pytest.raises(_Killed):
            self._kill_at(patch, after_unlink=False)
            lab.check(file)
        assert [i.file_id for i in lab.intents] == [file.file_id]

        lab.deleter().recover()

        assert lab.on_disk() == {"run_a", "run_a/img.tif"}
        assert (lab.intents, lab.outcomes) == ([], [])
        # The next try asks again, and goes by the new answer.
        lab.server.answer = no_go("changed")
        assert lab.check(file) is Ending.SETTLED
        assert lab.on_disk() == {"run_a", "run_a/img.tif"}

    def _intent(self, lab: Lab, *, folder: str | None = None) -> LocalDeletionIntent:
        return LocalDeletionIntent(
            1,
            "run_a/gone.tif",
            folder or str(lab.watch_dir),
            7,
            str(lab.watch_dir / "run_a" / "gone.tif"),
            4,
            1,
        )

    def test_a_file_of_another_folder_is_dropped(self, lab: Lab) -> None:
        lab.state_db.save_local_deletion_intent(WATCHER, self._intent(lab, folder="/lab/old"))
        lab.deleter().recover()
        assert (lab.intents, lab.outcomes) == ([], [])

    def test_a_file_of_another_watcher_is_left_alone_here_and_dropped_by_the_worker(
        self, lab: Lab
    ) -> None:
        lab.state_db.save_local_deletion_intent("w-old", self._intent(lab))
        lab.deleter().recover()
        assert lab.outcomes == []
        assert lab.state_db.local_deletion_intents("w-old") == [self._intent(lab)]

        worker = lab.worker(interval=60)
        worker.start()
        assert worker.stop(10)
        assert lab.state_db.local_deletion_intents("w-old") == []
        assert lab.state_db.local_deletion_outcomes("w-old") == []

    @needs_symlinks
    def test_a_file_whose_folder_is_a_link_now_was_not_deleted(
        self, lab: Lab, tmp_path: Path
    ) -> None:
        # Someone moved the run and left a link. What the link leads to says nothing.
        (tmp_path / "archive").mkdir()
        (lab.watch_dir / "run_a").symlink_to(tmp_path / "archive", target_is_directory=True)
        lab.state_db.save_local_deletion_intent(WATCHER, self._intent(lab))
        lab.deleter().recover()
        assert (lab.intents, lab.outcomes) == ([], [])

    @needs_permissions
    def test_a_file_that_cant_be_looked_at_was_not_deleted(self, lab: Lab) -> None:
        folder = lab.watch_dir / "run_a"
        folder.mkdir()
        lab.state_db.save_local_deletion_intent(WATCHER, self._intent(lab))
        folder.chmod(0o000)
        try:
            lab.deleter().recover()
        finally:
            folder.chmod(0o755)
        assert (lab.intents, lab.outcomes) == ([], [])

    def test_while_the_folder_is_unavailable_the_intent_is_dropped(self, lab: Lab) -> None:
        lab.state_db.save_local_deletion_intent(WATCHER, self._intent(lab))
        lab.folder_gone = True
        lab.deleter().recover()
        assert (lab.intents, lab.outcomes) == ([], [])

    def test_a_file_that_is_back_after_the_folder_was_looked_at_was_not_deleted(
        self, lab: Lab
    ) -> None:
        lab.state_db.save_local_deletion_intent(WATCHER, self._intent(lab))
        deleter = lab.deleter()

        def look_when_it_is_back() -> bool:
            lab.add("run_a/gone.tif")
            return False

        deleter._watch_folder_unavailable = look_when_it_is_back
        deleter.recover()
        assert (lab.intents, lab.outcomes) == ([], [])

    def test_a_stop_leaves_the_intent_for_the_next_start(self, lab: Lab) -> None:
        lab.state_db.save_local_deletion_intent(WATCHER, self._intent(lab))
        deleter = lab.deleter()

        # The look at the folder that a stop cuts short answers "unavailable".
        def cut_short() -> bool:
            lab.stopping = True
            return True

        deleter._watch_folder_unavailable = cut_short
        deleter.recover()
        assert lab.intents == [self._intent(lab)]

        deleter.recover()
        assert lab.intents == [self._intent(lab)]

    def test_an_outcome_that_could_not_be_saved_is_settled_at_the_next_poll(
        self, lab: Lab, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        file = lab.add("run_a/img.tif")
        worker = lab.worker()
        with monkeypatch.context() as patch:
            patch.setattr(
                lab.state_db,
                "save_local_deletion_outcome",
                MagicMock(side_effect=OSError("disk full")),
            )
            worker._poll_once()
        assert lab.on_disk() == set()
        assert lab.server.reported == []

        worker._poll_once()
        assert lab.server.reported == [(file.file_id, "deleted", None)]


# ---------------------------------------------------------------------------
# The worker
# ---------------------------------------------------------------------------


class TestWorkerPolls:
    def test_it_works_through_the_list_reports_and_forgets(self, lab: Lab) -> None:
        files = [lab.add(f"run_a/{n}.tif") for n in range(3)]
        beside = lab.watch_dir / "run_b" / "not_listed.tif"
        beside.parent.mkdir()
        beside.write_text("not listed")

        # Results go out during a batch once an interval has passed, and this one counts them.
        lab.worker(interval=60)._poll_once()

        assert lab.on_disk() == {"run_b", "run_b/not_listed.tif"}
        assert lab.server.lists == [str(lab.watch_dir)]
        assert lab.server.reported == [(f.file_id, "deleted", None) for f in files]
        assert lab.server.result_requests == 1
        assert lab.forgotten == [f.relative_path for f in files]
        assert lab.state_db.local_deletion_file_ids(WATCHER) == set()

    def test_a_locked_and_a_read_only_file_dont_hold_up_the_next(
        self, lab: Lab, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        locked = lab.add("run_a/locked.tif")
        read_only = lab.add("run_a/read_only.tif")
        fine = lab.add("run_a/fine.tif")
        (lab.watch_dir / "run_a" / "read_only.tif").chmod(0o444)
        locked_path = lab.watch_dir / "run_a" / "locked.tif"
        real_open = Path.open

        def fake_open(self: Path, *args: Any, **kwargs: Any) -> Any:
            if self == locked_path:
                raise PermissionError(errno.EACCES, "sharing violation")
            return real_open(self, *args, **kwargs)

        monkeypatch.setattr(Path, "open", fake_open)
        lab.worker()._poll_once()

        assert lab.server.reported == [
            (locked.file_id, "kept", "locked"),
            (read_only.file_id, "kept", "read_only"),
            (fine.file_id, "deleted", None),
        ]
        # Only the file that is gone is forgotten.
        assert lab.forgotten == ["run_a/fine.tif"]

    def test_off_does_nothing(self, lab: Lab) -> None:
        file = lab.add("run_a/img.tif")
        worker = lab.worker()
        worker._client = MagicMock()
        # Not even with files on the list, which the server leaves empty in this mode.
        worker._client.list_local_deletions.return_value = LocalDeletionListResponse(
            mode="off", policy_version=7, files=[file]
        )
        assert worker._poll_once() is False
        worker._client.list_local_deletions.assert_called_once()
        assert lab.server.confirms == []
        assert lab.outcomes == []
        assert lab.on_disk() == {"run_a", "run_a/img.tif"}

    def test_a_dry_run_reports_no_delete_and_forgets_nothing(self, lab: Lab) -> None:
        lab.server.mode = "dry_run"
        fine = lab.add("run_a/fine.tif")
        missing = lab.list_only("run_a/gone.tif")

        lab.worker()._poll_once()

        assert lab.server.confirmed == [fine.file_id]
        assert lab.server.reported == [(missing.file_id, "not_found", None)]
        assert [o.dry_run for o in lab.server.results] == [True]
        assert lab.forgotten == []
        assert lab.on_disk() == {"run_a", "run_a/fine.tif"}

    def test_a_file_listed_twice_is_checked_once(self, lab: Lab) -> None:
        file = lab.add("run_a/img.tif")
        lab.server.files.append(file)
        lab.worker()._poll_once()
        assert lab.server.reported == [(file.file_id, "deleted", None)]

    def test_a_folder_that_goes_after_the_list_ends_the_poll_and_reports_nothing(
        self, lab: Lab
    ) -> None:
        lab.list_only("run_a/gone.tif")
        lab.add("run_a/img.tif")

        def folder_goes() -> None:
            lab.folder_gone = True

        lab.server.on_list = folder_goes

        worker = lab.worker()
        assert worker._poll_once() is False
        assert len(lab.server.lists) == 1
        assert lab.server.confirms == []
        assert lab.server.results == []
        # The file is not set aside for it: the next poll starts with it again.
        lab.folder_gone = False
        lab.server.on_list = lambda: None
        worker._poll_once()
        assert [r[1] for r in lab.server.reported] == ["not_found", "deleted"]

    def test_nothing_is_asked_while_the_folder_is_unavailable(self, lab: Lab) -> None:
        lab.add("run_a/img.tif")
        worker = lab.worker()
        lab.folder_gone = True
        assert worker._poll_once() is False
        assert lab.server.lists == []

        lab.folder_gone = False
        worker._poll_once()
        assert [r[1] for r in lab.server.reported] == ["deleted"]

    @needs_symlinks
    @pytest.mark.parametrize("mode", ["off", "delete"])
    def test_nothing_is_asked_while_the_folder_leads_elsewhere(
        self, lab: Lab, tmp_path: Path, caplog: pytest.LogCaptureFixture, mode: Mode
    ) -> None:
        # The first list gives the instrument's older files this folder for good, in any mode.
        lab.server.mode = mode
        file = lab.add("run_a/img.tif")
        # What is saved already still goes out.
        lab.state_db.save_local_deletion_outcome(
            WATCHER,
            LocalDeletionOutcome(
                file_id=99,
                relative_path="run_a/old.tif",
                watch_directory=str(lab.watch_dir),
                policy_version=7,
                outcome="deleted",
            ),
        )
        moved = tmp_path / "moved"
        lab.watch_dir.rename(moved)
        lab.watch_dir.symlink_to(moved, target_is_directory=True)
        worker = lab.worker()

        for _ in range(3):
            assert worker._poll_once() is False

        assert lab.server.lists == []
        assert lab.server.reported == [(99, "deleted", None)]
        warnings = [r.getMessage() for r in caplog.records if r.levelname == "WARNING"]
        assert len(warnings) == 1
        assert str(lab.watch_dir) in warnings[0] and str(moved) in warnings[0]

        # The folder is itself again, and the next poll sees it.
        lab.watch_dir.unlink()
        moved.rename(lab.watch_dir)
        worker._poll_once()
        assert lab.server.lists[0] == str(lab.watch_dir)
        assert lab.server.confirmed == ([] if mode == "off" else [file.file_id])

    def test_one_file_that_raises_does_not_stop_the_others(
        self, lab: Lab, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        bad = lab.add("run_a/bad.tif")
        fine = lab.add("run_a/fine.tif")
        save = lab.state_db.save_local_deletion_intent

        def refuse(watcher_id: str, intent: LocalDeletionIntent) -> None:
            if intent.file_id == bad.file_id:
                raise OSError("disk full")
            save(watcher_id, intent)

        monkeypatch.setattr(lab.state_db, "save_local_deletion_intent", refuse)
        lab.worker()._poll_once()

        assert lab.on_disk() == {"run_a", "run_a/bad.tif"}
        assert lab.server.reported == [(fine.file_id, "deleted", None)]


class TestWorkerAskingAgain:
    """When the next list is asked for at once, and which files a poll leaves alone."""

    def test_a_batch_that_got_somewhere_is_followed_by_the_next(self, lab: Lab) -> None:
        for n in range(25):
            lab.add(f"run_a/{n:02}.tif")
        worker = lab.worker()
        assert worker._poll_once() is True
        assert len(lab.on_disk()) == 6
        assert worker._poll_once() is True
        assert lab.on_disk() == set()
        assert worker._poll_once() is False

    def test_so_is_one_in_which_data_hub_recorded_every_no_go(self, lab: Lab) -> None:
        # A dry run, which reports nothing itself for the files it would delete.
        lab.server.mode = "dry_run"
        for n in range(25):
            lab.add(f"run_a/{n:02}.tif")
        worker = lab.worker(interval=60)
        assert worker._poll_once() is True
        assert worker._poll_once() is True
        assert len(lab.server.confirmed) == 25
        assert worker._poll_once() is False

    @pytest.mark.parametrize("error", [UNREACHABLE, SERVER_ERROR], ids=["unreachable", "error"])
    def test_a_list_that_fails_waits_for_the_next_poll(self, lab: Lab, error: ApiError) -> None:
        lab.server.list_error = error
        assert lab.worker()._poll_once() is False

    @pytest.mark.parametrize("reason", ["waiting_upload", "folder_mismatch"])
    def test_a_file_that_settles_nothing_is_not_hashed_at_every_poll(
        self, lab: Lab, reason: str
    ) -> None:
        stuck = lab.add("run_a/stuck.tif")
        lab.server.answers[stuck.file_id] = no_go(reason)
        worker = lab.worker(interval=60)

        assert worker._poll_once() is False
        fine = lab.add("run_a/fine.tif")
        worker._poll_once()
        worker._poll_once()

        assert lab.server.confirmed == [stuck.file_id, fine.file_id]

    def test_it_gets_another_try_later_after_the_files_that_have_had_none(self, lab: Lab) -> None:
        stuck = lab.add("run_a/stuck.tif")
        lab.server.answers[stuck.file_id] = no_go("waiting_upload")
        worker = lab.worker(interval=0.01)
        worker._poll_once()
        fine = lab.add("run_a/fine.tif")
        time.sleep(0.15)

        worker._poll_once()

        assert lab.server.confirmed == [stuck.file_id, fine.file_id, stuck.file_id]

    def test_a_new_policy_version_gives_every_file_a_new_try(self, lab: Lab) -> None:
        file = lab.add("run_a/img.tif")
        lab.server.answer = no_go("folder_mismatch")
        worker = lab.worker(interval=60)
        worker._poll_once()

        lab.server.policy_version = 8
        lab.server.answer = None
        worker._poll_once()

        assert lab.server.confirmed == [file.file_id, file.file_id]
        assert lab.server.confirms[1]["policy_version"] == 8
        assert lab.on_disk() == set()

    def test_a_changed_policy_ends_the_batch_and_fetches_a_new_list(self, lab: Lab) -> None:
        first = lab.add("run_a/1.tif")
        lab.add("run_a/2.tif")
        lab.server.answer = no_go("policy_changed")
        worker = lab.worker(interval=60)

        assert worker._poll_once() is True
        assert lab.server.confirmed == [first.file_id]

        lab.server.mode = "off"
        assert worker._poll_once() is False
        assert lab.server.confirmed == [first.file_id]

    def test_an_unreachable_server_ends_the_batch(self, lab: Lab) -> None:
        first = lab.add("run_a/1.tif")
        lab.add("run_a/2.tif")
        lab.server.answer = UNREACHABLE

        assert lab.worker()._poll_once() is False

        # Hashing the second file would be for nothing.
        assert lab.server.confirmed == [first.file_id]
        assert lab.on_disk() == {"run_a", "run_a/1.tif", "run_a/2.tif"}

    def test_a_server_that_keeps_listing_a_settled_file_doesnt_keep_the_worker_spinning(
        self, lab: Lab
    ) -> None:
        file = lab.add("run_a/img.tif")
        (lab.watch_dir / "run_a" / "img.tif").chmod(0o444)
        worker = lab.worker(interval=60)

        assert worker._poll_once() is True
        lab.server.files = [file]
        assert worker._poll_once() is False
        assert len(lab.server.results) == 1


class TestWorkerWithoutTheRoutes:
    """A server that has no deletion routes is left alone for a while, and then asked again."""

    def test_it_is_not_asked_at_every_poll(self, lab: Lab) -> None:
        lab.add("run_a/img.tif")
        lab.server.list_error = ROUTE_MISSING
        worker = lab.worker(interval=60)

        for _ in range(5):
            assert worker._poll_once() is False

        assert len(lab.server.lists) == 1
        assert lab.on_disk() == {"run_a", "run_a/img.tif"}

    def test_it_is_asked_again_later_and_the_work_goes_on(
        self, lab: Lab, caplog: pytest.LogCaptureFixture
    ) -> None:
        lab.add("run_a/img.tif")
        lab.server.list_error = ROUTE_MISSING
        worker = lab.worker(interval=0.01)
        caplog.set_level(logging.INFO, logger="data_hub_watcher.local_deletion")
        worker._poll_once()
        time.sleep(0.15)
        worker._poll_once()
        assert len(lab.server.lists) == 2
        time.sleep(0.15)
        lab.server.list_error = None

        worker._poll_once()
        worker._poll_once()

        assert lab.on_disk() == set()
        # It says so once, and once that the routes are back.
        said = [r.getMessage() for r in caplog.records]
        assert sum("can't delete files from instrument PCs" in m for m in said) == 1
        assert sum("answers about deleting files" in m for m in said) == 1

    def test_any_other_failure_of_the_list_is_asked_about_at_the_next_poll(self, lab: Lab) -> None:
        lab.server.list_error = ApiError(
            "?", 404, ApiErrorDetail(code="NOT_FOUND", message="unknown watcher")
        )
        worker = lab.worker(interval=60)

        worker._poll_once()
        worker._poll_once()

        assert len(lab.server.lists) == 2

    def test_saved_outcomes_wait_too_and_are_kept(self, lab: Lab, clock: list[float]) -> None:
        file = lab.add("run_a/img.tif")
        lab.server.results_error = ROUTE_MISSING
        worker = lab.worker(interval=60)
        # The delete goes through, and its report is the first request to find no route.
        worker._poll_once()
        assert lab.outcomes == [(file.file_id, "deleted", None, False)]
        asked = (len(lab.server.lists), lab.server.result_requests)

        worker._poll_once()
        assert (len(lab.server.lists), lab.server.result_requests) == asked

        clock[0] += 601
        lab.server.results_error = None
        worker._poll_once()
        assert lab.server.reported == [(file.file_id, "deleted", None)]
        assert lab.outcomes == []
        assert lab.forgotten == ["run_a/img.tif"]


class TestWorkerIdle:
    def test_no_file_is_started_while_the_watcher_is_busy(self, lab: Lab) -> None:
        lab.add("run_a/img.tif")
        lab.idle = False
        assert lab.worker()._poll_once() is False
        assert lab.server.confirms == []
        assert lab.on_disk() == {"run_a", "run_a/img.tif"}

    def test_it_goes_on_with_the_batch_once_the_watcher_is_idle_again(
        self, lab: Lab, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        lab.add("run_a/img.tif")
        lab.idle = False
        worker = lab.worker(interval=30)

        def become_idle(timeout: float | None = None) -> bool:
            lab.idle = True
            return False

        monkeypatch.setattr(worker._stop_event, "wait", become_idle)
        worker._poll_once()
        assert lab.on_disk() == set()

    def test_after_a_cancel_the_next_file_is_tried_before_the_same_one(
        self, lab: Lab, monkeypatch: pytest.MonkeyPatch, clock: list[float]
    ) -> None:
        big, small = lab.add("run_a/big.tif"), lab.add("run_a/small.tif")
        hashed: list[str] = []

        def digests(path: Path, cancel: Any = None) -> tuple[str, str]:
            hashed.append(path.name)
            if path.name == "big.tif":
                # An upload starts, and is over by the time the next file is up.
                lab.idle = False
                try:
                    return file_digests(path, cancel)
                finally:
                    lab.idle = True
            return file_digests(path, cancel)

        monkeypatch.setattr(local_deletion, "file_digests", digests)
        worker = lab.worker(interval=60)
        worker._poll_once()
        # The one that was cut off isn't tried again before an interval has passed.
        worker._poll_once()
        assert hashed == ["big.tif", "small.tif"]
        assert lab.server.reported == [(small.file_id, "deleted", None)]

        # And then it comes after a file that has had no try.
        lab.add("run_a/new.tif")
        clock[0] += 61
        worker._poll_once()
        assert hashed == ["big.tif", "small.tif", "new.tif", "big.tif"]
        assert big.file_id not in lab.server.confirmed

    def test_a_stop_ends_the_wait_for_idle(self, lab: Lab, monkeypatch: pytest.MonkeyPatch) -> None:
        lab.add("run_a/img.tif")
        lab.idle = False
        worker = lab.worker(interval=60)
        real_wait = worker._stop_event.wait
        waits: list[bool] = []

        def stop_during_the_wait(timeout: float | None = None) -> bool:
            worker._stop_event.set()
            waits.append(real_wait(timeout))
            return waits[-1]

        monkeypatch.setattr(worker._stop_event, "wait", stop_during_the_wait)
        assert worker._poll_once() is False
        # The wait that the stop ended was the last one.
        assert waits == [True]


class TestWorkerResults:
    """Saved outcomes are sent until they are acknowledged, and never after."""

    @pytest.mark.parametrize(
        "error",
        [
            UNREACHABLE,
            SERVER_ERROR,
            ValueError("?"),
            # These are about the watcher or the request, not about what it reports.
            ApiError("the token was revoked", status_code=401),
            ApiError("not this watcher's token", status_code=403),
            ApiError("?", 404, ApiErrorDetail(code="NOT_FOUND", message="unknown watcher")),
            ApiError("too many requests", status_code=429),
        ],
        ids=[
            "unreachable",
            "server-error",
            "unreadable",
            "unauthorized",
            "forbidden",
            "unknown-watcher",
            "rate-limited",
        ],
    )
    def test_a_request_that_fails_is_sent_again(self, lab: Lab, error: Exception) -> None:
        file = lab.add("run_a/img.tif")
        lab.server.results_error = error
        worker = lab.worker()

        assert worker._poll_once() is False
        assert lab.on_disk() == set()
        assert lab.forgotten == []

        # Data Hub lists the file until it has the result. It isn't looked at again meanwhile,
        # which would find it missing.
        worker._done.clear()
        worker._poll_once()
        assert lab.outcomes == [(file.file_id, "deleted", None, False)]

        lab.server.results_error = None
        worker._poll_once()
        worker._poll_once()
        assert lab.server.reported == [(file.file_id, "deleted", None)]
        assert lab.forgotten == ["run_a/img.tif"]

    def test_only_what_was_left_out_is_sent_again(self, lab: Lab) -> None:
        first, second = lab.add("run_a/1.tif"), lab.add("run_a/2.tif")
        lab.server.unacknowledged = {second.file_id}
        # An interval that passes during the batch would send the results in the middle of it.
        worker = lab.worker(interval=60)

        worker._poll_once()
        assert lab.forgotten == ["run_a/1.tif"]
        lab.server.unacknowledged = set()
        worker._poll_once()

        assert [r[0] for r in lab.server.reported] == [
            first.file_id,
            second.file_id,
            second.file_id,
        ]
        assert lab.forgotten == ["run_a/1.tif", "run_a/2.tif"]

    def test_an_outcome_of_an_earlier_process_is_sent_at_the_first_poll(self, lab: Lab) -> None:
        lab.state_db.save_local_deletion_outcome(
            WATCHER,
            LocalDeletionOutcome(41, "run_a/img.tif", str(lab.watch_dir), 6, "deleted"),
        )
        lab.server.mode = "off"
        lab.worker()._poll_once()
        assert [(o.file_id, o.policy_version) for o in lab.server.results] == [(41, 6)]
        assert lab.forgotten == ["run_a/img.tif"]

    def test_a_refused_batch_is_dropped_without_forgetting_anything(self, lab: Lab) -> None:
        file = lab.add("run_a/img.tif")
        lab.server.results_error = ApiError("bad request", status_code=400)
        worker = lab.worker()
        worker._poll_once()

        assert lab.outcomes == []
        assert lab.forgotten == []
        # The file is still listed, so the next poll finds it missing and says so.
        lab.server.results_error = None
        worker._done.clear()
        worker._poll_once()
        assert lab.server.reported == [(file.file_id, "not_found", None)]
        assert lab.forgotten == ["run_a/img.tif"]

    def test_no_request_carries_more_than_the_server_takes(self, lab: Lab) -> None:
        for n in range(250):
            lab.state_db.save_local_deletion_outcome(
                WATCHER,
                LocalDeletionOutcome(n, f"run_a/{n}.tif", str(lab.watch_dir), 7, "not_found"),
            )
        sizes: list[int] = []
        report = lab.server.report_local_deletion_results
        worker = lab.worker()

        def count(watcher_id: str, outcomes: Sequence[LocalDeletionOutcome]) -> list[int]:
            sizes.append(len(outcomes))
            return report(watcher_id, outcomes)

        worker._client = MagicMock()
        worker._client.report_local_deletion_results.side_effect = count
        worker._send_outcomes()
        assert sizes == [100, 100, 50]
        assert lab.outcomes == []

    def test_an_id_that_was_not_sent_is_ignored(self, lab: Lab) -> None:
        lab.state_db.save_local_deletion_outcome(
            WATCHER, LocalDeletionOutcome(1, "a.tif", str(lab.watch_dir), 7, "deleted")
        )
        worker = lab.worker()
        worker._client = MagicMock()
        worker._client.report_local_deletion_results.return_value = [2, 3]
        assert worker._send_outcomes() == 0
        assert lab.outcomes == [(1, "deleted", None, False)]

    def test_results_go_out_during_a_batch_that_takes_long(self, lab: Lab) -> None:
        for n in range(3):
            lab.add(f"run_a/{n}.tif")
        lab.server.during_confirm = lambda: time.sleep(0.03)
        lab.worker(interval=0.01)._poll_once()
        assert lab.server.result_requests == 3


class TestWorkerForgets:
    def test_a_path_is_asked_for_until_it_is_forgotten(self, lab: Lab) -> None:
        # The monitor can take a while: auto-mode uploads run on the same thread.
        lab.add("run_a/img.tif")
        worker = lab.worker()
        asked: list[str] = []
        worker._forget_path = asked.append

        worker._poll_once()
        worker._poll_once()
        assert set(asked) == {"run_a/img.tif"}
        before = len(asked)

        lab.state_db.forget_path("run_a/img.tif")
        worker._poll_once()
        assert len(asked) == before

    def test_a_path_of_another_folder_waits_for_the_next_start(self, lab: Lab) -> None:
        lab.state_db.save_local_deletion_outcome(
            WATCHER, LocalDeletionOutcome(1, "run_a/img.tif", "/lab/old", 7, "deleted")
        )
        lab.worker()._poll_once()
        # The same relative path is another file in this folder.
        assert lab.forgotten == []
        assert lab.state_db.local_deletions_to_forget() == ["run_a/img.tif"]


class TestWorkerThread:
    def test_it_polls_until_it_is_stopped(self, lab: Lab) -> None:
        lab.add("run_a/img.tif")
        worker = lab.worker(interval=0.01)
        assert worker.has_exited()
        worker.start()
        deadline = time.monotonic() + 10
        while len(lab.server.lists) < 3 and time.monotonic() < deadline:
            time.sleep(0.01)
        assert not worker.has_exited()
        assert worker.stop(10) is True
        assert worker.has_exited()
        lists = len(lab.server.lists)
        time.sleep(0.05)
        assert len(lab.server.lists) == lists >= 3
        assert lab.on_disk() == set()

    def test_a_settled_file_that_is_listed_again_later_gets_another_try(self, lab: Lab) -> None:
        # As a file that was locked is, a day later.
        file = lab.add("run_a/img.tif")
        path = lab.watch_dir / "run_a" / "img.tif"
        path.chmod(0o444)
        worker = lab.worker(interval=0.01)
        worker.start()
        deadline = time.monotonic() + 10

        def wait_for(condition: Callable[[], bool]) -> None:
            while not condition():
                assert time.monotonic() < deadline, "timed out"
                time.sleep(0.01)

        wait_for(lambda: lab.server.reported == [(file.file_id, "kept", "read_only")])
        lists = len(lab.server.lists)
        wait_for(lambda: len(lab.server.lists) >= lists + 2)
        path.chmod(0o644)
        lab.server.files = [file]

        wait_for(lambda: not path.exists())
        assert worker.stop(10)

    def test_a_server_without_the_routes_doesnt_end_it(self, lab: Lab) -> None:
        # A build that was rolled back to for a few minutes answers like an older server.
        lab.add("run_a/img.tif")
        lab.server.list_error = ROUTE_MISSING
        worker = lab.worker(interval=0.01)
        worker.start()
        deadline = time.monotonic() + 10
        while len(lab.server.lists) < 2 and time.monotonic() < deadline:
            time.sleep(0.01)
        assert not worker.has_exited()
        lab.server.list_error = None
        while lab.on_disk() and time.monotonic() < deadline:
            time.sleep(0.01)
        assert worker.stop(10)
        assert lab.on_disk() == set()

    @pytest.mark.parametrize(
        "error",
        [
            UNREACHABLE,
            SERVER_ERROR,
            ValueError("not a list"),
            ApiError("?", 404, ApiErrorDetail(code="NOT_FOUND", message="unknown watcher")),
        ],
        ids=["unreachable", "server-error", "unreadable", "unknown-watcher"],
    )
    def test_any_other_failure_is_tried_again(self, lab: Lab, error: Exception) -> None:
        lab.add("run_a/img.tif")
        lab.server.list_error = error

        def recover() -> None:
            if len(lab.server.lists) == 3:
                lab.server.list_error = None

        lab.server.on_list = recover
        worker = lab.worker(interval=0.01)
        worker.start()
        deadline = time.monotonic() + 10
        while lab.on_disk() and time.monotonic() < deadline:
            time.sleep(0.01)
        assert worker.stop(10)
        assert lab.on_disk() == set()

    def test_a_stop_during_a_request_gives_up_waiting_and_nothing_is_deleted(
        self, lab: Lab
    ) -> None:
        lab.add("run_a/img.tif")
        asked, answer = threading.Event(), threading.Event()

        def hang() -> None:
            asked.set()
            answer.wait(10)

        lab.server.during_confirm = hang
        worker = lab.worker(interval=0.01)
        worker._should_stop = worker._stop_event.is_set
        worker._deleter._should_stop = worker._stop_event.is_set
        worker.start()
        assert asked.wait(10)

        assert worker.stop(0.05) is False
        # The go arrives after the stop.
        answer.set()
        assert worker.stop(10) is True
        assert lab.on_disk() == {"run_a", "run_a/img.tif"}
        assert (lab.intents, lab.outcomes) == ([], [])
