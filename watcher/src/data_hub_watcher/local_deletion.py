"""Deletes files from the instrument PC once Data Hub confirms that S3 has the same bytes.

Data Hub decides what to delete. `LocalDeletionWorker` polls its list and works through it one
file at a time, and `LocalDeleter.check_and_delete` does the work on one file:

    listed -> path checked -> read -> hashed -> confirmed -> intent saved -> last look
           -> deleted -> empty folders removed -> outcome saved -> acknowledged -> forgotten

A mistake here destroys research data, so these rules hold at every step:

* A file is deleted only after Data Hub answered `go` for it, in the request made just before.
  A go is never kept for later or used for another file.
* The watcher never picks a file itself, and deletes one named file at a time. The only folders
  it removes are ones the delete left empty, with `os.rmdir`, which refuses any other.
* Any doubt keeps the file: no answer from Data Hub, a watch folder that doesn't answer, a file
  that is locked or has changed since its hash began, a link anywhere in its path, or a stop.
* A dry run deletes nothing and forgets no path.
* Outside production nothing is deleted, unless this machine opted in (`may_delete_files`).

Every listed file ends in one `Ending`. A row in the state database (`StateDB`,
`local_deletions`) carries a file over a crash, in one of three states:

* `intent`: saved just before the delete. `LocalDeleter.recover` settles one that a stopped
  process left.
* `outcome`: what became of the file. It is sent until Data Hub acknowledges it.
* `acknowledged`: the file is gone, Data Hub knows, and the watcher still has to forget its path.
  The row goes in the same transaction that forgets it (`StateDB.forget_path`). A running watcher
  forgets a path through `FileMonitor.request_forget`, which can take a while and is lost in a
  stop, so `forget_deleted_files` does what is left at the next start.
"""

from __future__ import annotations
import errno
import logging
import os
import stat
import threading
import time
from collections.abc import Callable
from contextlib import AbstractContextManager
from dataclasses import dataclass
from enum import Enum
from pathlib import Path

from data_hub_watcher.api_client import ApiError, DataHubClient, is_route_missing
from data_hub_watcher.constants import (
    LOCAL_DELETION_DELETED,
    LOCAL_DELETION_KEPT,
    LOCAL_DELETION_NOT_FOUND,
    LOCAL_DELETION_POLL_INTERVAL_SECONDS,
    LOCAL_DELETION_ROUTE_MISSING_INTERVALS,
    LOCAL_DELETION_SET_ASIDE_INTERVALS,
    LOCAL_KEPT_LOCKED,
    LOCAL_KEPT_READ_ONLY,
    LOCAL_KEPT_UNSAFE_PATH,
    MAX_LOCAL_DELETION_RESULTS_PER_REQUEST,
)
from data_hub_watcher.models import (
    LocalDeletionFile,
    LocalDeletionListResponse,
    watch_directory_problem,
)
from data_hub_watcher.paths import is_link, locate_exactly
from data_hub_watcher.state import LocalDeletionIntent, LocalDeletionOutcome, StateDB
from data_hub_watcher.util import DigestCancelled, file_digests

logger = logging.getLogger(__name__)

# The modes of a list that ask for work. `off`, the third one, asks for none.
_DRY_RUN = "dry_run"
_DELETE = "delete"

# The `dry_run_reason` of a confirm request when Data Hub's mode is `delete` and the watcher
# does a dry run because of its environment.
_ENVIRONMENT_REASON = "environment"

# The reasons of a no-go that Data Hub has recorded for the file, so it isn't listed again.
_SETTLED_REASONS = frozenset({"dry_run", "changed", "s3_unverified"})
_POLICY_CHANGED_REASON = "policy_changed"

# Windows errors for a file that another program has open or has locked a part of.
_ERROR_SHARING_VIOLATION = 32
_ERROR_LOCK_VIOLATION = 33

# The status of a request whose body Data Hub doesn't accept.
_BAD_REQUEST = 400

# How often the worker looks whether the watcher is idle, while it waits for that.
_IDLE_STEP_SECONDS = 0.5


class Ending(Enum):
    """How the work on one listed file ended."""

    # An outcome is saved for Data Hub: deleted, not found or kept.
    OUTCOME_SAVED = "outcome_saved"
    # A no-go, and Data Hub recorded why. It doesn't list the file again.
    SETTLED = "settled"
    # A no-go that Data Hub recorded nothing for, so it may list the file again.
    NO_GO = "no_go"
    # A no-go because the policy, or the file's place in it, changed since the list was made.
    POLICY_CHANGED = "policy_changed"
    # Data Hub couldn't be reached for the go. Counts as a no-go.
    NO_ANSWER = "no_answer"
    # The watcher got other work, or was told to stop. A later poll looks at the file again.
    CANCELLED = "cancelled"
    # The file changed after its hash began, or an upload has it. Also left for a later poll.
    CHANGED = "changed"
    # The watch folder is gone, isn't answering, or is a link now. It says nothing about the file.
    FOLDER_UNAVAILABLE = "folder_unavailable"


def may_delete_files(environment: str, *, opted_in: bool) -> bool:
    """Whether a watcher in *environment* may delete local files at all.

    One PC can switch between environments, which share the watch folder but not the S3 bucket,
    so a file that only staging has must stay for production to upload. *opted_in* is
    `testing_overrides.allow_local_deletion`, for tests and local development.
    """
    return environment == "production" or opted_in


def is_read_only(status: os.stat_result) -> bool:
    """Whether a file is marked read-only: nobody has permission to write to it.

    On Windows that is the read-only attribute, which Python shows as a mode without write bits
    and which makes a delete fail. On Linux and macOS it is the mode itself (`chmod a-w`). A
    delete would succeed there, but someone marked the file to be left alone.
    """
    return status.st_mode & (stat.S_IWUSR | stat.S_IWGRP | stat.S_IWOTH) == 0


def remove_empty_folders(folder: Path, watch_dir: Path) -> None:
    """Remove *folder* and then its parents, for as long as they are empty.

    Stops below *watch_dir*, which always stays, and at the first folder that holds anything,
    can't be removed, or is a link. `os.rmdir` would remove a Windows junction, so links are
    looked for first.
    """
    while watch_dir in folder.parents:
        try:
            if is_link(folder):
                return
            os.rmdir(folder)
        except OSError:
            return
        logger.info("Removed the empty folder %s", folder)
        folder = folder.parent


def _is_unchanged(before: os.stat_result, now: os.stat_result) -> bool:
    """Whether a file is the one it was before its hash, as far as `lstat` can say.

    `st_ctime_ns` is the last change of the file or its attributes on Linux and macOS, and the
    file's creation time on Windows, so it catches a file that was replaced by one with the
    same size and modified time. The inode is left out, because some network and virtual drives
    give a file another one at each look.
    """
    return stat.S_ISREG(now.st_mode) and (
        (before.st_size, before.st_mtime_ns, before.st_ctime_ns)
        == (now.st_size, now.st_mtime_ns, now.st_ctime_ns)
    )


def _is_not_there(path: Path) -> bool:
    """Whether there is nothing at *path*. One that can't be looked at counts as there."""
    try:
        os.lstat(path)
    except (FileNotFoundError, NotADirectoryError):
        return True
    except OSError:
        return False
    return False


def _read_first_byte(path: Path) -> None:
    """Open *path* and read from it. Raises the `OSError` of a file that can't be read."""
    with path.open("rb") as handle:
        handle.read(1)


def _reason_not_deleted(exc: OSError) -> str:
    """The reason to give for keeping a file whose delete failed with *exc*.

    `locked` is for what may clear by itself, and Data Hub lists such a file again after a day.
    `read_only` is for a delete that isn't allowed, which stays so until someone changes a
    permission: the file's own, or its folder's.
    """
    if getattr(exc, "winerror", None) in (_ERROR_SHARING_VIOLATION, _ERROR_LOCK_VIOLATION):
        return LOCAL_KEPT_LOCKED
    if isinstance(exc, PermissionError) or exc.errno == errno.EROFS:
        return LOCAL_KEPT_READ_ONLY
    return LOCAL_KEPT_LOCKED


def forget_deleted_files(state_db: StateDB) -> None:
    """Forget the files that an earlier session deleted and didn't get to forget.

    For the start of a runtime, before the run detector loads what it knows from *state_db*. After
    that only the monitor may forget a file. One that fails here stays listed, and the worker
    asks the monitor for it.
    """
    try:
        for relative_path in state_db.local_deletions_to_forget():
            state_db.forget_path(relative_path)
    except Exception:
        logger.exception("Forgetting files that were deleted from this PC failed")


class _HashCancel:
    """The `file_digests` cancel signal: set whenever *check* says so."""

    def __init__(self, check: Callable[[], bool]) -> None:
        self._check = check

    def is_set(self) -> bool:
        return self._check()


@dataclass(frozen=True)
class _Task:
    """One listed file, and what the watcher may do about it."""

    file_id: int
    relative_path: str
    policy_version: int
    dry_run: bool
    dry_run_reason: str | None


class LocalDeleter:
    """Checks one listed file against S3 and deletes it, if Data Hub says go.

    Parameters
    ----------
    client:
        API client for the confirm request.
    state_db:
        Where intents and outcomes are saved.
    watcher_id:
        Watcher identity for the requests, and the owner of the saved rows.
    watch_directory:
        The folder that listed paths are relative to. Its text is what every request states, so
        it has to be the folder the heartbeat reports.
    environment:
        The watcher's environment. See `may_delete_files`.
    opted_in:
        Whether this machine lets a watcher outside production delete.
    exclusive_if_free:
        `Uploader.exclusive_if_free`: holds a path against uploads, or yields `False` when an
        upload has it.
    is_idle:
        Whether the watcher has no upload in flight and no file waiting for stability. A hash
        ends once it is not.
    should_stop:
        Whether the watcher was told to stop. Asked last before a file is deleted.
    watch_folder_unavailable:
        The bounded look at the watch folder that the uploader makes too. `None` (tests) looks
        at the folder directly.
    """

    def __init__(
        self,
        *,
        client: DataHubClient,
        state_db: StateDB,
        watcher_id: str,
        watch_directory: Path,
        environment: str,
        opted_in: bool,
        exclusive_if_free: Callable[[Path], AbstractContextManager[bool]],
        is_idle: Callable[[], bool],
        should_stop: Callable[[], bool],
        watch_folder_unavailable: Callable[[], bool] | None = None,
    ) -> None:
        self._client = client
        self._state_db = state_db
        self._watcher_id = watcher_id
        self._watch_dir = watch_directory
        self._may_delete = may_delete_files(environment, opted_in=opted_in)
        self._exclusive_if_free = exclusive_if_free
        self._should_stop = should_stop
        self._watch_folder_unavailable = watch_folder_unavailable
        self._hash_cancel = _HashCancel(lambda: should_stop() or not is_idle())

    def check_and_delete(
        self, file: LocalDeletionFile, *, mode: str, policy_version: int
    ) -> Ending:
        """Delete *file* if its bytes are in S3 and Data Hub says go. Returns how it ended.

        *mode* and *policy_version* are the ones of the list that named the file. Any mode but
        `delete` is a dry run, and so is `delete` where this watcher may not delete.

        The size and the times are noted before the file is read, and compared after the hash
        and again right before the delete, so a file that is written to in between is kept.
        """
        environment_only = mode == _DELETE and not self._may_delete
        task = _Task(
            file_id=file.file_id,
            relative_path=file.relative_path,
            policy_version=policy_version,
            dry_run=mode != _DELETE or environment_only,
            dry_run_reason=_ENVIRONMENT_REASON if environment_only else None,
        )
        try:
            path = locate_exactly(self._watch_dir, task.relative_path)
        except OSError as exc:
            logger.info("Can't look at %s, so it stays on this PC: %s", task.relative_path, exc)
            return self._keep(task, LOCAL_KEPT_LOCKED)
        if path is None:
            return self._keep(task, LOCAL_KEPT_UNSAFE_PATH)
        try:
            before = os.lstat(path)
            if not stat.S_ISREG(before.st_mode):
                # A folder, a device or a pipe where the file was.
                return self._keep(task, LOCAL_KEPT_UNSAFE_PATH)
            _read_first_byte(path)
            if is_read_only(before):
                return self._keep(task, LOCAL_KEPT_READ_ONLY)
            _sha256, crc64nvme = file_digests(path, self._hash_cancel)
            after = os.lstat(path)
        except DigestCancelled:
            logger.debug("Stopped checking %s: the watcher is busy or stopping", path.name)
            return Ending.CANCELLED
        except OSError as exc:
            if _is_not_there(path):
                return self._not_found(task, path)
            logger.info("Can't read %s, so it stays on this PC: %s", task.relative_path, exc)
            return self._keep(task, LOCAL_KEPT_LOCKED)
        if not _is_unchanged(before, after):
            logger.info("%s changed while it was checked; leaving it", task.relative_path)
            return Ending.CHANGED
        if self._should_stop():
            return Ending.CANCELLED
        refusal = self._refusal(task, before.st_size, crc64nvme)
        if refusal is not None:
            return refusal
        return self._delete(task, path, before)

    def recover(self) -> None:
        """Settle the intents that a stopped process, or a failed write, left behind.

        A file that is gone was deleted, if this watcher runs the same folder and the folder
        answers. In any other case the intent is dropped and nothing is reported. A file that is
        still there has to be listed and confirmed again, and Data Hub counts a file it said go
        for as deleted when it is reported as not found within a day.
        """
        for intent in self._state_db.local_deletion_intents(self._watcher_id):
            if self._should_stop():
                return
            self._settle(intent)

    def _settle(self, intent: LocalDeletionIntent) -> bool:
        """Turn *intent* into a `deleted` outcome or drop it. Returns whether it was deleted."""
        try:
            path = locate_exactly(self._watch_dir, intent.relative_path)
        except OSError:
            path = None
        deleted = (
            intent.watch_directory == str(self._watch_dir)
            and path is not None
            and _is_not_there(path)
            and not self._folder_unavailable()
            # Again, now that the folder is known to answer.
            and _is_not_there(path)
        )
        if not deleted:
            if not self._should_stop():
                # A stop ends the look at the folder early, so it says nothing. The next start
                # settles the intent.
                self._state_db.discard_local_deletion_intent(self._watcher_id, intent.file_id)
            return False
        self._state_db.save_local_deletion_outcome(
            self._watcher_id,
            LocalDeletionOutcome(
                file_id=intent.file_id,
                relative_path=intent.relative_path,
                watch_directory=intent.watch_directory,
                policy_version=intent.policy_version,
                outcome=LOCAL_DELETION_DELETED,
            ),
        )
        logger.info("%s had been deleted before the watcher could say so", intent.relative_path)
        return True

    def folder_answers(self) -> bool:
        """Whether the watch folder is there and can be listed. The look is bounded in time."""
        if self._watch_folder_unavailable is not None:
            return not self._watch_folder_unavailable()
        return watch_directory_problem(self._watch_dir) is None

    def folder_now(self) -> Path:
        """Where the watch folder leads now, which is itself unless something changed.

        The settings hold the folder resolved. One that resolves elsewhere was replaced by a
        link since, or is a mapped drive or a link that wasn't there when they were loaded.
        Ask only after `folder_answers`, because on a share that has hung this look can block.
        """
        return self._watch_dir.resolve()

    def _folder_unavailable(self) -> bool:
        """Whether the watch folder can't be trusted to say what is in it."""
        return not self.folder_answers() or self.folder_now() != self._watch_dir

    def _keep(self, task: _Task, reason: str) -> Ending:
        if self._folder_unavailable():
            return Ending.FOLDER_UNAVAILABLE
        return self._save(task, LOCAL_DELETION_KEPT, reason)

    def _not_found(self, task: _Task, path: Path) -> Ending:
        """Report *path* as not found, if it is the file that is missing and not the folder."""
        if self._folder_unavailable():
            return Ending.FOLDER_UNAVAILABLE
        if not _is_not_there(path):
            # A share that dropped for a moment.
            return Ending.CHANGED
        return self._save(task, LOCAL_DELETION_NOT_FOUND)

    def _save(self, task: _Task, outcome: str, reason: str | None = None) -> Ending:
        self._state_db.save_local_deletion_outcome(
            self._watcher_id,
            LocalDeletionOutcome(
                file_id=task.file_id,
                relative_path=task.relative_path,
                watch_directory=str(self._watch_dir),
                policy_version=task.policy_version,
                outcome=outcome,
                reason=reason,
                dry_run=task.dry_run,
            ),
        )
        logger.info(
            "Local file %s: %s%s%s",
            task.relative_path,
            outcome,
            f" ({reason})" if reason else "",
            ", in a dry run" if task.dry_run else "",
        )
        return Ending.OUTCOME_SAVED

    def _refusal(self, task: _Task, size_bytes: int, crc64nvme: str) -> Ending | None:
        """Ask Data Hub whether to delete the file. Returns `None` for a go, and only for a go.

        Every other answer, and no answer, is how the work on the file ends. A go in a dry run
        breaks the contract and doesn't count.
        """
        try:
            reply = self._client.confirm_local_deletion(
                self._watcher_id,
                task.file_id,
                watch_directory=str(self._watch_dir),
                policy_version=task.policy_version,
                size_bytes=size_bytes,
                crc64nvme=crc64nvme,
                dry_run=task.dry_run,
                dry_run_reason=task.dry_run_reason,
            )
        except ApiError as exc:
            logger.warning("Data Hub didn't confirm %s: %s", task.relative_path, exc.message)
            return Ending.NO_ANSWER if exc.is_transient else Ending.NO_GO
        except Exception as exc:
            logger.warning("Can't read Data Hub's answer for %s: %s", task.relative_path, exc)
            return Ending.NO_GO
        if reply.go:
            if not task.dry_run and not reply.dry_run:
                return None
            logger.error("Data Hub said to delete %s in a dry run; keeping it", task.relative_path)
            return Ending.NO_GO
        logger.info("Not deleting %s: %s", task.relative_path, reply.reason)
        if reply.reason in _SETTLED_REASONS:
            return Ending.SETTLED
        if reply.reason == _POLICY_CHANGED_REASON:
            return Ending.POLICY_CHANGED
        return Ending.NO_GO

    def _delete(self, task: _Task, path: Path, before: os.stat_result) -> Ending:
        """Delete *path*, which Data Hub has just said go for, unless the last look finds a doubt.

        No upload of the same path can start while this runs. An error once the file is gone
        leaves the intent, which the next poll settles.
        """
        with self._exclusive_if_free(path) as free:
            if not free:
                logger.info("%s is being uploaded; leaving it", task.relative_path)
                return Ending.CHANGED
            intent = LocalDeletionIntent(
                file_id=task.file_id,
                relative_path=task.relative_path,
                watch_directory=str(self._watch_dir),
                policy_version=task.policy_version,
                path=str(path),
                size_bytes=before.st_size,
                mtime_ns=before.st_mtime_ns,
            )
            self._state_db.save_local_deletion_intent(self._watcher_id, intent)
            doubt = self._last_look(task, path, before)
            if doubt is not None:
                self._state_db.discard_local_deletion_intent(self._watcher_id, task.file_id)
                return doubt
            try:
                os.unlink(path)
            except OSError as exc:
                logger.warning("Could not delete %s: %s", task.relative_path, exc)
                if self._settle(intent):
                    # The delete went through, and only its answer was lost.
                    return Ending.OUTCOME_SAVED
                return self._keep(task, _reason_not_deleted(exc))
            remove_empty_folders(path.parent, self._watch_dir)
            return self._save(task, LOCAL_DELETION_DELETED)

    def _last_look(self, task: _Task, path: Path, before: os.stat_result) -> Ending | None:
        """Look for a reason not to delete *path* after all. The delete follows at once.

        Returns `None` when there is none. The stop is the last thing it asks about.
        """
        try:
            if locate_exactly(self._watch_dir, task.relative_path) != path:
                return Ending.CHANGED
            now = os.lstat(path)
        except OSError:
            return Ending.CHANGED
        if not _is_unchanged(before, now):
            logger.info("%s changed after it was checked; keeping it", task.relative_path)
            return Ending.CHANGED
        if task.dry_run or not self._may_delete:
            # Outside production nothing is deleted, whatever Data Hub said. Keep this check
            # here, next to the delete.
            return Ending.NO_GO
        if self._should_stop():
            return Ending.CANCELLED
        return None


class LocalDeletionWorker:
    """Polls Data Hub's list of files to delete, on a thread of its own.

    It works only while the watcher is idle, one file at a time, and gives way when an upload
    starts or a new file appears. It asks for the list every *interval_seconds*, and at once
    after a batch that got somewhere. It doesn't ask while the watch folder is unavailable, or
    leads somewhere else than when the settings were loaded. A server without the routes is
    asked again only after `LOCAL_DELETION_ROUTE_MISSING_INTERVALS` intervals.

    *stop_event* is the one the uploader has, so whatever stops the uploads stops this too:
    a stop, a rebuild, or the watcher having been deregistered. *should_stop* also covers a stop
    that was requested and hasn't reached the runtime yet.

    *forget_path* asks for a file that is gone to be forgotten, by its relative path, so that a
    later file at the same path counts as new. It is called once Data Hub has acknowledged the
    `deleted` or `not_found` outcome of a real delete, and again at each poll until
    `StateDB.forget_path` has run for the path. Asking twice is harmless.
    """

    def __init__(
        self,
        deleter: LocalDeleter,
        *,
        client: DataHubClient,
        state_db: StateDB,
        watcher_id: str,
        watch_directory: Path,
        stop_event: threading.Event,
        should_stop: Callable[[], bool],
        is_idle: Callable[[], bool],
        forget_path: Callable[[str], None],
        interval_seconds: float = LOCAL_DELETION_POLL_INTERVAL_SECONDS,
    ) -> None:
        self._deleter = deleter
        self._client = client
        self._state_db = state_db
        self._watcher_id = watcher_id
        self._watch_dir = watch_directory
        self._watch_directory = str(watch_directory)
        self._stop_event = stop_event
        self._should_stop = should_stop
        self._is_idle = is_idle
        self._forget_path = forget_path
        self._interval = interval_seconds
        self._thread: threading.Thread | None = None
        # When to ask a server again that turned out to have no such routes (`time.monotonic()`).
        # `None` while it has them, as far as the worker knows.
        self._ask_again_at: float | None = None
        # Where the watch folder led when it last led elsewhere, so that is logged once.
        self._leads_to: Path | None = None
        # The policy version of the last list. What is remembered below is about that version.
        self._policy_version: int | None = None
        # When a file whose last try settled nothing may be tried again (`time.monotonic()`).
        self._set_aside: dict[int, float] = {}
        # The files settled since the last wait between polls. Polls that follow each other at
        # once skip them, so a server that keeps listing one can't keep the worker spinning.
        self._done: set[int] = set()
        self._last_sent = time.monotonic()

    # ------------------------------------------------------------------
    # lifecycle
    # ------------------------------------------------------------------

    def start(self) -> None:
        """Start the thread, which runs until the stop event is set."""
        self._thread = threading.Thread(target=self._run, daemon=True, name="local-deletion")
        self._thread.start()

    def has_exited(self) -> bool:
        """Whether the thread is gone: it never started, or it ended."""
        return self._thread is None or not self._thread.is_alive()

    def stop(self, timeout: float | None = None) -> bool:
        """Signal the loop and join it. Returns whether the thread exited.

        ``False`` means a request, or a look at a share that has hung, is still running past
        *timeout*. The thread starts no delete after the signal, and the caller leaves the
        state database open for it.
        """
        self._stop_event.set()
        if self._thread is not None:
            self._thread.join(timeout=timeout)
        return self.has_exited()

    def _run(self) -> None:
        try:
            self._state_db.delete_local_deletions_of_other_watchers(self._watcher_id)
            self._deleter.recover()
        except Exception:
            logger.exception("Settling unfinished local deletes failed")
        wait = self._interval
        while not self._stop_event.wait(timeout=wait):
            try:
                again = self._poll_once()
            except Exception:
                logger.exception("Checking for local files to delete failed")
                again = False
            wait = 0.0 if again else self._interval
            if not again:
                self._done.clear()

    # ------------------------------------------------------------------
    # one poll
    # ------------------------------------------------------------------

    def _poll_once(self) -> bool:
        """Send saved outcomes, then work through a new list. Returns whether to poll at once."""
        if self._should_stop() or self._is_leaving_data_hub_alone():
            return False
        self._deleter.recover()
        self._send_outcomes()
        if self._is_leaving_data_hub_alone() or not self._folder_is_the_one_stated():
            return False
        try:
            listing = self._client.list_local_deletions(self._watcher_id, self._watch_directory)
        except ApiError as exc:
            if is_route_missing(exc):
                self._routes_are_missing()
            else:
                logger.warning("Failed to fetch the local files to delete: %s", exc.message)
            return False
        if self._ask_again_at is not None:
            logger.info("Data Hub answers about deleting files from this PC again")
            self._ask_again_at = None
        if listing.mode not in (_DRY_RUN, _DELETE):
            return False
        return self._work_through(listing)

    def _routes_are_missing(self) -> None:
        """Leave a server alone for a while that turned out to have no such routes.

        It is older than watcher 1.6.0, or something else answered for it: a build that was
        rolled back to for a few minutes, or a proxy. The second kind passes, so the worker asks
        again later and doesn't end. Saved outcomes wait as well.
        """
        wait = LOCAL_DELETION_ROUTE_MISSING_INTERVALS * self._interval
        if self._ask_again_at is None:
            logger.info(
                "Data Hub can't delete files from instrument PCs (it is older than watcher "
                "1.6.0, or something else answered for it), so the watcher only asks every "
                "%.0f seconds until it can",
                wait,
            )
        self._ask_again_at = time.monotonic() + wait

    def _is_leaving_data_hub_alone(self) -> bool:
        """Whether the server had no such routes a short while ago (`_routes_are_missing`)."""
        return self._ask_again_at is not None and time.monotonic() < self._ask_again_at

    def _folder_is_the_one_stated(self) -> bool:
        """Whether the watch folder answers, and is still the one that every request states.

        Data Hub records the folder of an instrument's first list requests on all its files from
        before watcher 1.6.0, and doesn't change it later. If the folder leads elsewhere now, the
        next start states that place instead, and files recorded under this one would never be
        listed again. So the watcher doesn't ask, whatever the mode is. Nothing is lost: it
        deletes nothing from such a folder either (`LocalDeleter._folder_unavailable`).
        """
        if not self._deleter.folder_answers():
            # The supervisor looks at the folder too, and says so.
            return False
        now = self._deleter.folder_now()
        if now == self._watch_dir:
            self._leads_to = None
            return True
        if now != self._leads_to:
            logger.warning(
                "The watch folder %s now leads to %s, as a mapped drive or a link does that "
                "wasn't there when the watcher loaded its settings. No files are deleted from "
                "this PC until the watcher is restarted",
                self._watch_directory,
                now,
            )
            self._leads_to = now
        return False

    def _work_through(self, listing: LocalDeletionListResponse) -> bool:
        """Check each file of *listing*. Returns whether to ask for the next ones at once."""
        got_somewhere = False
        for file in self._files_to_try(listing):
            if not self._wait_until_idle():
                break
            ending = self._check(file, listing)
            if ending in (Ending.OUTCOME_SAVED, Ending.SETTLED):
                self._done.add(file.file_id)
            elif ending is Ending.CANCELLED:
                self._set_aside[file.file_id] = time.monotonic() + self._interval
            elif ending is not Ending.FOLDER_UNAVAILABLE:
                self._set_aside[file.file_id] = (
                    time.monotonic() + LOCAL_DELETION_SET_ASIDE_INTERVALS * self._interval
                )
            if ending in (Ending.NO_ANSWER, Ending.FOLDER_UNAVAILABLE):
                # The files after it would fare the same. Saved outcomes wait for the next poll.
                return False
            if ending is Ending.SETTLED:
                got_somewhere = True
            elif ending is Ending.POLICY_CHANGED:
                # Hashing the rest of an outdated list would be for nothing.
                got_somewhere = True
                break
            if time.monotonic() - self._last_sent >= self._interval:
                got_somewhere = self._send_outcomes() > 0 or got_somewhere
        return self._send_outcomes() > 0 or got_somewhere

    def _files_to_try(self, listing: LocalDeletionListResponse) -> list[LocalDeletionFile]:
        """The files of *listing* to look at now, those that settled nothing before last."""
        if listing.policy_version != self._policy_version:
            self._policy_version = listing.policy_version
            self._set_aside.clear()
            self._done.clear()
        listed = {file.file_id: file for file in listing.files}
        self._set_aside = {
            file_id: until for file_id, until in self._set_aside.items() if file_id in listed
        }
        # Data Hub lists a file until it has the result, and these have one.
        finished = self._state_db.local_deletion_file_ids(self._watcher_id)
        now = time.monotonic()
        files = [
            file
            for file_id, file in listed.items()
            if file_id not in finished
            and file_id not in self._done
            and self._set_aside.get(file_id, now) <= now
        ]
        return sorted(files, key=lambda file: self._set_aside.get(file.file_id, 0.0))

    def _wait_until_idle(self) -> bool:
        """Wait up to an interval for the watcher to be idle. Returns whether to go on."""
        deadline = time.monotonic() + self._interval
        while not self._should_stop():
            if self._is_idle():
                return True
            if time.monotonic() >= deadline or self._stop_event.wait(_IDLE_STEP_SECONDS):
                return False
        return False

    def _check(self, file: LocalDeletionFile, listing: LocalDeletionListResponse) -> Ending:
        try:
            return self._deleter.check_and_delete(
                file, mode=listing.mode, policy_version=listing.policy_version
            )
        except Exception:
            # The state database can't be written to, say. The next file still gets its turn.
            logger.exception("Checking local file %s failed", file.relative_path)
            return Ending.CHANGED

    def _send_outcomes(self) -> int:
        """Report the saved outcomes. Returns how many Data Hub acknowledged.

        Those stay saved that it didn't acknowledge, or that couldn't be sent, and go out again
        at the next poll. Only a 400 is about the outcomes themselves. They would be refused
        every time, so they are dropped, and Data Hub lists the files again. Any other error can
        pass, such as a token that isn't accepted or a rate limit. An outcome dropped for one of
        those would leave the path remembered, and a new file there would never be reported.

        Also asks for the files that are gone to be forgotten, those of this call and any from
        before that haven't been.
        """
        self._last_sent = time.monotonic()
        outcomes = self._state_db.local_deletion_outcomes(self._watcher_id)
        acknowledged = 0
        for start in range(0, len(outcomes), MAX_LOCAL_DELETION_RESULTS_PER_REQUEST):
            if self._should_stop():
                break
            batch = outcomes[start : start + MAX_LOCAL_DELETION_RESULTS_PER_REQUEST]
            try:
                answered = set(self._client.report_local_deletion_results(self._watcher_id, batch))
            except ApiError as exc:
                if is_route_missing(exc):
                    self._routes_are_missing()
                    break
                if exc.status_code != _BAD_REQUEST:
                    logger.warning("Failed to report local deletes: %s", exc.message)
                    break
                logger.error(
                    "Data Hub refused the results of %d local file(s), so they are dropped: %s",
                    len(batch),
                    exc.message,
                )
                self._state_db.delete_local_deletion_outcomes(
                    self._watcher_id, [outcome.file_id for outcome in batch]
                )
                continue
            except Exception as exc:
                logger.warning("Can't read Data Hub's answer to the local deletes: %s", exc)
                break
            done = [outcome.file_id for outcome in batch if outcome.file_id in answered]
            self._state_db.acknowledge_local_deletions(self._watcher_id, done)
            acknowledged += len(done)
        for relative_path in self._state_db.local_deletions_to_forget(self._watch_directory):
            self._forget_path(relative_path)
        return acknowledged
