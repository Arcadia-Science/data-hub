"""File monitoring with watchdog and stability detection.

`FileMonitor` watches a directory for new/modified files, filters them
by glob patterns, waits for each file to become "stable" (size + mtime
unchanged for the configured period), then invokes a callback.
"""

from __future__ import annotations
import fnmatch
import logging
import os
import re
import threading
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from pathlib import Path, PurePath
from stat import S_ISREG

from watchdog.events import (
    FileCreatedEvent,
    FileModifiedEvent,
    FileSystemEvent,
    FileSystemEventHandler,
)
from watchdog.observers import Observer

from data_hub_watcher.constants import MAX_STABILITY_WAIT_SECONDS
from data_hub_watcher.events import EventReporter
from data_hub_watcher.run_detector import relative_key
from data_hub_watcher.state import StateDB

logger = logging.getLogger(__name__)

# ~1 second tolerance applied to stat-based dedup matches in the
# initial scan. Mirrors the SQL ``ABS(mtime - ?) < 1.0`` predicate used
# by ``StateDB.has_stat_match`` -- keep the two in sync.
_STAT_MTIME_TOLERANCE = 1.0

# How often the wait for the observer's stop checks whether it was told to give up.
_CANCEL_POLL_SECONDS = 0.1


def _compile_pattern_matcher(file_patterns: list[str]) -> Callable[[str], bool]:
    """Return a fast ``filename -> bool`` matcher for *file_patterns*.

    Pre-compiles the user-facing fnmatch globs (e.g. ``["*.csv",
    "*.txt"]``) into a single anchored regex so the hot paths
    (per-file initial-scan filter, per-event watchdog filter) only do
    one regex match instead of one ``fnmatch.fnmatch`` call per
    pattern. ``fnmatch.translate`` already produces anchored regexes,
    so combining them with ``|`` is safe.
    """
    if not file_patterns:
        # An empty pattern list rejects everything -- mirrors the
        # behaviour of ``any(... for pat in [])`` which is False.
        return lambda _name: False

    combined = "|".join(f"(?:{fnmatch.translate(pat)})" for pat in file_patterns)
    regex = re.compile(combined)
    return lambda name: regex.match(name) is not None


@dataclass
class _PendingFile:
    """Tracks a file waiting to become stable."""

    path: Path
    size: int
    mtime: float
    first_seen: float = field(default_factory=time.monotonic)
    last_changed: float = field(default_factory=time.monotonic)


class _ScanStopped(Exception):
    """The initial scan was asked to stop (see `FileMonitor`'s ``should_stop``)."""


class _EventHandler(FileSystemEventHandler):
    """Watchdog handler that forwards matching create/modify events.

    It also reports when the watched folder itself is deleted or moved, through
    *on_root_gone*. That is all it does with a delete or move: a file or folder
    removed from inside the watch folder is ignored, as it always was.
    """

    def __init__(
        self,
        matches: Callable[[str], bool],
        on_event: Callable[[Path], None],
        recursive: bool,
        *,
        root: str | None = None,
        on_root_gone: Callable[[], None] | None = None,
    ) -> None:
        super().__init__()
        # Pre-compiled matcher shared with the FileMonitor so we
        # don't pay fnmatch translation cost per event.
        self._matches = matches
        self._on_event = on_event
        self._recursive = recursive
        # The path the observer was scheduled with. Where watchdog reports the loss
        # of the watched folder, it gives that path as the event's `src_path`, so a
        # comparison with it is the test. It is not exact everywhere: FSEvents
        # normalizes the path to NFC on macOS, so a folder whose name is written
        # another way is not matched, and the heartbeat tick is what notices.
        self._root = root
        self._on_root_gone = on_root_gone

    def on_deleted(self, event: FileSystemEvent) -> None:
        self._note_root_event(event)

    def on_moved(self, event: FileSystemEvent) -> None:
        # In watchdog 6.0.0 no emitter reports the watched folder itself as moved, so
        # this does nothing there. It is harmless, and covers a release or a platform
        # that does. A folder that is renamed is noticed by the supervisor's check of
        # the folder's identity, not by this.
        self._note_root_event(event)

    def _note_root_event(self, event: FileSystemEvent) -> None:
        if self._on_root_gone is None or self._root is None:
            return
        if str(event.src_path) != self._root:
            return
        logger.info("Watchdog reports that the watch folder %s was deleted or moved", self._root)
        try:
            self._on_root_gone()
        except Exception:
            logger.exception("Callback for a deleted watch folder failed")

    def on_created(self, event: FileSystemEvent) -> None:
        if isinstance(event, FileCreatedEvent) and not event.is_directory:
            p = Path(str(event.src_path))
            if self._matches(p.name):
                self._on_event(p)

    def on_modified(self, event: FileSystemEvent) -> None:
        if isinstance(event, FileModifiedEvent) and not event.is_directory:
            p = Path(str(event.src_path))
            if self._matches(p.name):
                self._on_event(p)


class FileMonitor:
    """Watches a directory, detects stable files, and invokes a callback.

    Parameters
    ----------
    watch_directory:
        Top-level directory to monitor.
    file_patterns:
        Glob patterns (e.g. `["*.csv", "*.txt"]`) matched against filenames.
    stability_period:
        Seconds a file's size + mtime must remain unchanged before it is
        considered stable.
    max_stability_wait_seconds:
        Seconds from first sighting after which a still-changing file is
        abandoned with a ``stability_timeout`` event. Defaults to
        ``MAX_STABILITY_WAIT_SECONDS``.
    on_stable_file:
        Called with the `Path` of each stable file.
    on_tick:
        Optional callback run at the end of every stability check, even when
        no files are pending, on the same thread as `on_stable_file`. Lets the
        owner do periodic work without waiting for a filesystem event.
    on_forget:
        Called with the relative path of each file to forget (see
        `request_forget`), on the same thread as `on_stable_file`. It clears the
        path from the run detector and the state database
        (`RunDetector.forget_file`). If it raises, the path is tried again at the
        next stability check.
    state_db:
        Used to skip files that have already been uploaded.
    recursive:
        Whether to monitor subdirectories (`True` for directory-mode run
        detection, `False` otherwise).
    seed_baseline:
        When `True`, the initial scan records every matching file already on
        disk as `baseline_files` (skip, never uploaded) instead of enqueuing
        it. Set by `runtime.build_runtime` on the first start of a `new-only`
        environment so the pre-existing backlog is suppressed in a single
        directory walk rather than a separate seeding pass plus a scan.
    report_only:
        Optional ``(relative_path, mtime) -> bool`` predicate for the initial
        scan. A file it returns `True` for (and that isn't already in the
        uploaded, detected or baseline state) goes to `on_report_only_file`
        instead of `on_stable_file` once stable. Set after a config revision
        widens what the watcher sees, so files already on disk that only the
        new config matches are reported as detected without being uploaded.
        Files that arrive later are not affected, and neither is a picked-out
        file that is written to again before it becomes stable.
    on_report_only_file:
        Called instead of `on_stable_file` for files picked out by
        `report_only`. Falls back to `on_stable_file` when unset.
    on_watch_root_gone:
        Called when watchdog reports the watch folder itself deleted or moved
        (not a file or folder inside it), on the observer's thread, so it must
        only note the event and return. It is a prompt to check sooner, not a
        guarantee: whether watchdog reports the loss of the folder depends on the
        platform and on how the path was written, so the owner's own check is the
        test: `watch_directory_problem` for a folder that is missing, and
        `is_watching` for one that was deleted and created again.
    should_stop:
        Called between the entries of the initial scan. When it returns `True`, the
        scan ends early and `start` returns without starting the observer or the
        stability checker (the owner is about to stop the monitor). The files the
        scan hadn't reached are found by the scan at the next start: the scan writes
        nothing to the state database for a file, and a baseline scan
        (`seed_baseline`) writes nothing at all, so the next start seeds it again.
    """

    def __init__(
        self,
        watch_directory: Path,
        file_patterns: list[str],
        stability_period: int,
        on_stable_file: Callable[[Path], None],
        state_db: StateDB,
        recursive: bool = False,
        event_reporter: EventReporter | None = None,
        seed_baseline: bool = False,
        max_stability_wait_seconds: int = MAX_STABILITY_WAIT_SECONDS,
        on_tick: Callable[[], None] | None = None,
        on_forget: Callable[[str], None] | None = None,
        report_only: Callable[[str, float], bool] | None = None,
        on_report_only_file: Callable[[Path], None] | None = None,
        on_watch_root_gone: Callable[[], None] | None = None,
        should_stop: Callable[[], bool] | None = None,
    ) -> None:
        self._watch_dir = watch_directory
        self._patterns = file_patterns
        self._seed_baseline = seed_baseline
        self._report_only = report_only
        self._on_report_only = on_report_only_file or on_stable_file
        self._on_watch_root_gone = on_watch_root_gone
        self._should_stop = should_stop
        # Paths the initial scan picked out with `report_only`. Removed once
        # the file is dispatched, times out, disappears or is forgotten.
        self._report_only_paths: set[Path] = set()
        # Compile the patterns once and reuse for both the initial scan
        # and the watchdog event handler. Hot-path scans of large
        # directories used to do ``len(file_patterns)`` fnmatch calls
        # per file; this is one regex match instead.
        self._matches_name = _compile_pattern_matcher(file_patterns)
        self._stability_period = stability_period
        self._max_stability_wait_seconds = max_stability_wait_seconds
        self._on_stable = on_stable_file
        self._on_tick = on_tick
        self._on_forget = on_forget
        self._state_db = state_db
        self._recursive = recursive
        # Optional so unit tests that build a FileMonitor in isolation
        # don't have to construct a full reporter graph. In production
        # the reporter is always wired by ``runtime.build_runtime``.
        self._reporter = event_reporter

        self._pending: dict[Path, _PendingFile] = {}
        self._lock = threading.Lock()

        # The paths to forget, in the order they were asked for: a dict used as an ordered
        # set, so a path asked for twice is there once. It has its own lock, because
        # `_lock` is held while every pending file is looked at, which can take long on a
        # slow share.
        self._forget_requests: dict[str, None] = {}
        self._forget_lock = threading.Lock()
        # Whether the last try to forget a path failed. Only the first failure in a row is
        # logged as a warning.
        self._forget_failing = False

        self._observer = Observer()
        self._checker_stop = threading.Event()
        self._checker_thread: threading.Thread | None = None

    # ------------------------------------------------------------------
    # public API
    # ------------------------------------------------------------------

    def start(self) -> None:
        """Run the initial scan, start the watchdog observer, and begin the stability checker.

        A stop during the scan (see ``should_stop``) ends it early, and then this returns
        without starting either.
        """
        try:
            # Before the scan loads its index of what was uploaded, which can be large.
            self._raise_if_stopping()
            self._initial_scan()
        except _ScanStopped:
            logger.info(
                "Initial scan stopped early because the watcher is stopping. The files it "
                "had not reached are scanned at the next start"
            )
            return

        handler = _EventHandler(
            self._matches_name,
            self._enqueue,
            self._recursive,
            root=str(self._watch_dir),
            on_root_gone=self._on_watch_root_gone,
        )
        self._observer.schedule(handler, str(self._watch_dir), recursive=self._recursive)
        self._observer.start()

        self._checker_stop.clear()
        self._checker_thread = threading.Thread(
            target=self._stability_loop, daemon=True, name="stability-checker"
        )
        self._checker_thread.start()
        logger.info(
            "FileMonitor started (dir=%s, patterns=%s, recursive=%s)",
            self._watch_dir,
            self._patterns,
            self._recursive,
        )

    def stop(
        self,
        timeout: float = 5.0,
        *,
        observer_timeout: float = 5.0,
        should_cancel: Callable[[], bool] | None = None,
    ) -> bool:
        """Stop the observer and stability-checker thread.

        *timeout* bounds the wait for the stability checker, which may be in
        the middle of an auto-mode upload, and *observer_timeout* the wait for
        the observer's stop and its thread together (see `_stop_observer`).
        *should_cancel* ends the wait for the observer early, when it returns `True`.
        Returns whether the stability checker exited in time.
        """
        self._checker_stop.set()
        self._stop_observer(observer_timeout, should_cancel)
        stopped = self._wait_for_checker(timeout)
        if stopped:
            logger.info("FileMonitor stopped")
        else:
            logger.info("FileMonitor stopping: its stability checker is still running")
        return stopped

    def _stop_observer(
        self, timeout: float, should_cancel: Callable[[], bool] | None = None
    ) -> None:
        """Stop the observer and wait for its thread, together for at most *timeout*.

        watchdog's `Observer.stop` joins its emitter threads with no timeout, and an
        emitter that is blocked on a hung network share doesn't end, so the stop runs on
        its own thread. A stop that is still running when *timeout* is up, or when
        *should_cancel* returns `True` first, is left to finish: the observer's threads
        are daemon threads, and the watcher goes on without them.
        """
        deadline = time.monotonic() + timeout

        def stop() -> None:
            try:
                self._observer.stop()
            except Exception:
                logger.exception("Stopping the file observer failed")

        stopper = threading.Thread(target=stop, daemon=True, name="observer-stop")
        stopper.start()
        cancelled = False
        while stopper.is_alive():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            if should_cancel is None:
                stopper.join(timeout=remaining)
            else:
                stopper.join(timeout=min(remaining, _CANCEL_POLL_SECONDS))
                if stopper.is_alive() and should_cancel():
                    cancelled = True
                    break
        if stopper.is_alive():
            if cancelled:
                logger.warning(
                    "Not waiting any longer for the file observer to stop, because the "
                    "watcher is stopping; going on without it"
                )
            else:
                logger.warning(
                    "The file observer did not stop within %ss (is the watch folder's share "
                    "hung?); going on without waiting for it",
                    timeout,
                )
            return
        # Not started when `start()` failed partway, e.g. in a rebuild that is
        # being rolled back, and joining an unstarted thread raises.
        if self._observer.is_alive():
            self._observer.join(timeout=max(0.0, deadline - time.monotonic()))

    def is_watching(self) -> bool:
        """Whether watchdog is still watching the folder.

        watchdog 6.0.0's emitter stops itself when its folder is deleted, and a folder
        created at the same path afterwards isn't watched again. Nothing else says so:
        the stability checker and the observer thread keep running.
        """
        return self._observer.is_alive() and all(
            emitter.is_alive() for emitter in self._observer.emitters
        )

    def join(self, timeout: float) -> bool:
        """Wait up to *timeout* for the stability checker to exit, after `stop`.

        Returns whether it has exited.
        """
        stopped = self._wait_for_checker(timeout)
        if stopped:
            logger.info("FileMonitor stopped")
        return stopped

    def has_exited(self) -> bool:
        """Whether the stability checker has exited, or never ran. Unlike `join`, logs nothing.

        For an owner that asks again and again while it waits for the checker.
        """
        return self._checker_thread is None or not self._checker_thread.is_alive()

    def has_pending_files(self) -> bool:
        """Whether any file is waiting to become stable.

        Takes no lock. `_check_pending` holds it while it stats every pending file, which a
        hung share can block, and the deletion worker asks this while it is told to stop.
        """
        return bool(self._pending)

    def request_forget(self, relative_path: str) -> None:
        """Ask the monitor to forget everything the watcher remembers about one file.

        *relative_path* is the file's `relative_key`: its forward-slash path relative to
        the watch folder. Can be called from any thread, and only notes the request. The
        stability checker carries it out at its next check (`_run_forget_requests`), after
        which a file at the path is treated as a new one, whether it is there already or
        arrives later. A path the watcher doesn't know, or one asked for twice, is fine.

        The request is kept in memory only. One made before the stability checker's last
        pass (see `_stability_loop`) is carried out, and one that comes later, or that a
        kill cuts off, is lost: the next start remembers the file again, and it has to be
        asked for again.
        """
        with self._forget_lock:
            self._forget_requests[relative_path] = None

    def _wait_for_checker(self, timeout: float) -> bool:
        if self._checker_thread and self._checker_thread.is_alive():
            self._checker_thread.join(timeout=timeout)
        return self._checker_thread is None or not self._checker_thread.is_alive()

    # ------------------------------------------------------------------
    # initial scan
    # ------------------------------------------------------------------

    def _iter_dir_entries(self, root: Path) -> Iterator[os.DirEntry[str]]:
        """Yield ``os.DirEntry`` objects under *root*, optionally recursively.

        ``os.scandir`` returns ``DirEntry`` objects that cache the
        result of one ``lstat`` syscall per entry: ``is_file()`` and
        ``stat()`` then come from cache rather than triggering more
        syscalls. The previous ``Path.rglob('*') + entry.is_file() +
        entry.stat()`` chain costs three stats per file on Windows
        network shares (~hundreds of microseconds each) -- this is
        one. Walking via an explicit stack avoids the recursion-depth
        cap on deeply nested run trees and keeps a single open
        ``scandir`` handle per directory at a time.

        ``OSError`` from a deleted/unreadable directory is logged and
        skipped so a single transient permission glitch doesn't
        abort the whole scan. Per-entry ``is_dir`` failures are also
        logged: a silently-skipped subdirectory means the scan never
        descends into it, which can mask whole runs from the watcher.
        """
        stack: list[Path] = [root]
        while stack:
            self._raise_if_stopping()
            current = stack.pop()
            try:
                it = os.scandir(current)
            except OSError as exc:
                logger.warning("scandir failed for %s: %s", current, exc)
                continue
            with it:
                for entry in it:
                    # Between entries, so a stop doesn't wait for the rest of a large
                    # folder. An entry that is a folder is no work, but it counts: a
                    # tree of folders is as long to walk.
                    self._raise_if_stopping()
                    if self._recursive:
                        try:
                            is_dir = entry.is_dir(follow_symlinks=False)
                        except OSError as exc:
                            # Don't silently drop: an unreadable
                            # subdirectory here means we'll never
                            # descend into it and the operator has no
                            # way to find out without comparing
                            # uploads against on-disk reality.
                            logger.warning(
                                "is_dir() failed for %s: %s; skipping entry",
                                entry.path,
                                exc,
                            )
                            continue
                        if is_dir:
                            stack.append(Path(entry.path))
                            continue
                    yield entry

    def _raise_if_stopping(self) -> None:
        if self._should_stop is not None and self._should_stop():
            raise _ScanStopped

    def _load_dedup_index(self) -> dict[str, list[tuple[int, float]]]:
        """Bulk-load the union of upload + detected stat keys keyed by relative path.

        One ``SELECT`` per table replaces what used to be two ``SELECT``
        s per scanned file. Multiple rows can exist for the same
        relative path (re-uploads with different content / mtime), so
        the value is a list of ``(size_bytes, mtime)`` tuples and
        membership is checked with the same ~1s mtime tolerance the
        SQL ``has_stat_match`` predicate uses (see
        :data:`_STAT_MTIME_TOLERANCE`).
        """
        index: dict[str, list[tuple[int, float]]] = {}
        for rel_path, size_bytes, mtime in self._state_db.iter_uploaded_stat_keys():
            index.setdefault(rel_path, []).append((size_bytes, mtime))
        for rel_path, size_bytes, mtime in self._state_db.iter_detected_stat_keys():
            index.setdefault(rel_path, []).append((size_bytes, mtime))
        # Baseline rows mark the pre-existing backlog of a `new-only`
        # environment as already-handled so the scan skips it without upload.
        for rel_path, size_bytes, mtime in self._state_db.iter_baseline_stat_keys():
            index.setdefault(rel_path, []).append((size_bytes, mtime))
        return index

    def _initial_scan(self) -> None:
        """Walk the directory for existing files and enqueue unuploaded ones.

        This catches files that appeared while the watcher was stopped (e.g.
        between a crash and restart, or overnight when running as a service).

        Identity for "already uploaded" is `(relative_path, size, mtime)` —
        a cheap `stat()` rather than a full-content SHA-256. The path is
        relative to the watch directory, so same-named files in different
        subdirectories don't collide. For write-once instrument output this
        is a safe and much faster heuristic. The uploader still computes a
        real SHA-256 on its way out, so content integrity is not
        compromised. See also: `StateDB.has_stat_match`.

        In addition to `uploaded_files`, files recorded in `detected_files`
        (i.e. already part of a reported run's manifest) are also skipped.
        This matters in manual mode where the uploader never runs locally
        and `uploaded_files` stays empty — without this, every restart
        would re-POST / PATCH the full manifest.
        See also: `StateDB.has_detected_stat_match`.

        Implementation notes
        --------------------
        The scan walks via :meth:`_iter_dir_entries` (a thin
        ``os.scandir`` wrapper) and consults a single in-memory
        dedup index built up front by :meth:`_load_dedup_index`.
        Together they replace the previous "one ``Path.is_file()`` +
        one ``entry.stat()`` + two SQL ``SELECT`` s per file" pattern
        with "one cached ``DirEntry.stat()`` + one Python dict lookup"
        -- typically a 5-10x speedup on lab-PC sized trees.

        On the first start of a `new-only` environment (`seed_baseline`)
        the same walk records the backlog as `baseline_files` instead of
        enqueuing it -- see :meth:`_seed_baseline_scan` -- so startup costs
        one directory walk, not one to seed and one to scan it back.
        """
        if self._seed_baseline:
            self._seed_baseline_scan()
            return
        logger.info(
            "Initial scan starting (dir=%s, patterns=%s, recursive=%s)…",
            self._watch_dir,
            self._patterns,
            self._recursive,
        )
        dedup_index = self._load_dedup_index()
        total = 0
        queued = 0
        skipped = 0
        report_only = 0
        for entry in self._iter_dir_entries(self._watch_dir):
            try:
                if not entry.is_file(follow_symlinks=False):
                    continue
            except OSError:
                continue
            if not self._matches_name(entry.name):
                continue
            total += 1
            try:
                # ``DirEntry.stat()`` is cached after the first call,
                # so this and a subsequent ``entry.stat()`` in
                # ``_enqueue`` (via ``stat_result=st`` below) share the
                # same syscall.
                st = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            entry_path = Path(entry.path)
            rel_path = relative_key(entry_path, self._watch_dir)
            if _stat_in_dedup_index(dedup_index, rel_path, st.st_size, st.st_mtime):
                skipped += 1
                continue
            if self._report_only is not None and self._report_only(rel_path, st.st_mtime):
                with self._lock:
                    self._report_only_paths.add(entry_path)
                report_only += 1
            # Pass `st` through so `_enqueue` doesn't issue a redundant
            # stat() syscall. ``DirEntry.stat()`` returns the same
            # ``os.stat_result`` shape as ``Path.stat()`` so the call
            # site doesn't care which producer it came from.
            self._enqueue(entry_path, stat_result=st)
            queued += 1
            if total % 100 == 0:
                logger.info(
                    "Initial scan progress: %d scanned, %d queued, %d skipped",
                    total,
                    queued,
                    skipped,
                )

        logger.info(
            "Initial scan complete: %d scanned, %d queued, %d skipped",
            total,
            queued,
            skipped,
        )
        if report_only:
            logger.info(
                "%d of the queued file(s) were already on disk and only match the "
                "new config; they will be reported as detected without uploading",
                report_only,
            )

    def _seed_baseline_scan(self) -> int:
        """Record every matching file on disk as baseline, enqueue nothing.

        Runs in place of the normal initial scan on the first start of a
        `new-only` environment (see :class:`FileMonitor`'s ``seed_baseline``).
        A baseline row means "skip, never uploaded"; the rows also feed
        :meth:`_load_dedup_index` so future restarts skip the same backlog.

        Reuses :meth:`_iter_dir_entries` -- the very walker the normal scan
        uses -- so the traversal and stat semantics match exactly and the
        first start pays for a single directory walk. Returns the count of
        baselined files.
        """
        rows: list[tuple[str, int, float]] = []
        for entry in self._iter_dir_entries(self._watch_dir):
            try:
                if not entry.is_file(follow_symlinks=False):
                    continue
            except OSError:
                continue
            if not self._matches_name(entry.name):
                continue
            try:
                st = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            rel_path = relative_key(Path(entry.path), self._watch_dir)
            rows.append((rel_path, st.st_size, st.st_mtime))

        self._state_db.record_baseline_files(rows)
        # Mark even when zero files matched so an empty watch dir isn't
        # re-walked on every start (the gate in `build_runtime` reads this).
        self._state_db.mark_baseline_seeded()
        logger.info(
            "Baseline seeded: %d existing file(s) under %s marked as skip (new-only env)",
            len(rows),
            self._watch_dir,
        )
        return len(rows)

    # ------------------------------------------------------------------
    # stability tracking
    # ------------------------------------------------------------------

    def _enqueue(self, path: Path, *, stat_result: os.stat_result | None = None) -> None:
        """Add or refresh a file in the pending-stability dict.

        *stat_result* lets callers that already hold a fresh `stat()`
        (notably `_initial_scan`) avoid a redundant syscall. Watchdog
        event callbacks don't have one and pass `None`.
        """
        if stat_result is None:
            try:
                stat_result = path.stat()
            except OSError:
                return
        with self._lock:
            existing = self._pending.get(path)
            if existing is None:
                self._pending[path] = _PendingFile(
                    path=path, size=stat_result.st_size, mtime=stat_result.st_mtime
                )
            else:
                if stat_result.st_size != existing.size or stat_result.st_mtime != existing.mtime:
                    existing.size = stat_result.st_size
                    existing.mtime = stat_result.st_mtime
                    existing.last_changed = time.monotonic()
                    # See `_check_pending`: a file written to after the
                    # report-only scan follows `upload_mode` again.
                    self._report_only_paths.discard(path)

    def _stability_loop(self) -> None:
        """Periodically check pending files for stability or timeout."""
        while not self._checker_stop.wait(timeout=1.0):
            self._check_pending()
        # Carry out what was asked for since the last check, so the next start doesn't
        # bring those files back from the state database.
        self._run_forget_requests()

    def _run_forget_requests(self) -> None:
        """Forget each file `request_forget` was called for. Never raises.

        Runs on the stability checker's thread, the only one that may touch the run
        detector. A failure, such as a state database that can't be written, ends the pass:
        the file goes to the back of the line, and the rest wait for the next check. So a
        database that stays locked holds up a check once, and one file that keeps failing
        doesn't keep the others from their turn.
        """
        with self._forget_lock:
            requests = list(self._forget_requests)
            self._forget_requests.clear()
        for index, relative_path in enumerate(requests):
            try:
                self._forget(relative_path)
            except Exception:
                logger.log(
                    logging.DEBUG if self._forget_failing else logging.WARNING,
                    "Could not forget %s. It is tried again at each check until the watcher stops",
                    relative_path,
                    exc_info=True,
                )
                self._forget_failing = True
                with self._forget_lock:
                    for waiting in (*requests[index + 1 :], relative_path):
                        self._forget_requests[waiting] = None
                return
            self._forget_failing = False

    def _forget(self, relative_path: str) -> None:
        """Forget one file, then queue whatever is at its path now as a new file."""
        if self._on_forget is None:
            logger.error("Can't forget %s: this monitor has no `on_forget`", relative_path)
            return
        self._on_forget(relative_path)
        path = self._watch_dir / relative_path
        with self._lock:
            self._pending.pop(path, None)
            self._report_only_paths.discard(path)
        if self._checker_stop.is_set():
            # Nothing would wait for the file to become stable. The next start's scan
            # finds it, because the state database no longer knows the path.
            return
        # A file that landed before the forget may have become stable already, and the run
        # detector dropped it as one it knew. No event comes for it again, so look here.
        self._enqueue_if_scannable(relative_path, path)

    def _enqueue_if_scannable(self, relative_path: str, path: Path) -> None:
        """Queue the file at *path* if there is one and the initial scan would queue it."""
        # The path came from outside the monitor, and must not lead out of the watch folder.
        if ".." in PurePath(relative_path).parts or not path.is_relative_to(self._watch_dir):
            return
        if not self._matches_name(path.name):
            return
        if not self._recursive and path.parent != self._watch_dir:
            return
        try:
            st = path.lstat()
        except OSError:
            return
        if S_ISREG(st.st_mode):
            self._enqueue(path, stat_result=st)

    def _check_pending(self) -> None:
        """Forget the files it was asked to, then look at each pending file.

        Forgetting comes first, so that nothing below reports, retries or uploads a file
        that is about to be forgotten.

        Each pending file's size + mtime is compared with its last-known values. A file
        is "stable" when its size and mtime haven't changed for the full
        stability period.  If the file keeps changing beyond
        ``max_stability_wait_seconds`` it is abandoned — this guards against
        files that are continuously appended to (e.g. active log streams).
        """
        self._run_forget_requests()

        now = time.monotonic()
        stable: list[tuple[Path, bool]] = []
        timed_out: list[Path] = []
        max_wait = self._max_stability_wait_seconds

        with self._lock:
            for path, pf in list(self._pending.items()):
                try:
                    stat = path.stat()
                except OSError:
                    del self._pending[path]
                    self._report_only_paths.discard(path)
                    continue

                if stat.st_size != pf.size or stat.st_mtime != pf.mtime:
                    pf.size = stat.st_size
                    pf.mtime = stat.st_mtime
                    pf.last_changed = now
                    # Written to after the scan, so it holds data from after
                    # the config change: it follows `upload_mode` again.
                    self._report_only_paths.discard(path)
                elif now - pf.last_changed >= self._stability_period:
                    is_report_only = path in self._report_only_paths
                    self._report_only_paths.discard(path)
                    stable.append((path, is_report_only))
                    del self._pending[path]
                    continue

                # Checked whether or not the file changed since the last check:
                # a file written to more often than this loop runs changes at
                # every check, and would otherwise never time out. (Watchdog's
                # modify events often refresh `pf` between checks, which hid
                # this.)
                if now - pf.first_seen >= max_wait:
                    timed_out.append(path)
                    self._report_only_paths.discard(path)
                    del self._pending[path]

        for path in timed_out:
            logger.error(
                "File %s did not stabilise within %ds — skipping",
                path,
                max_wait,
            )
            if self._reporter is not None:
                self._reporter.report_error(
                    "stability_timeout",
                    f"File {path.name} did not stabilise within {max_wait}s",
                    path=str(path),
                    max_wait_seconds=max_wait,
                )

        for path, is_report_only in stable:
            logger.info("File stable: %s%s", path, " (report only)" if is_report_only else "")
            try:
                if is_report_only:
                    self._on_report_only(path)
                else:
                    self._on_stable(path)
            except Exception as exc:
                logger.exception("Callback failed for %s", path)
                if self._reporter is not None:
                    self._reporter.report_error(
                        "stable_callback_failed",
                        f"Stable-file callback failed for {path.name}: {exc}",
                        path=str(path),
                        error=str(exc),
                    )

        if self._on_tick is not None:
            try:
                self._on_tick()
            except Exception:
                logger.exception("Monitor tick callback failed")


def _stat_in_dedup_index(
    index: dict[str, list[tuple[int, float]]],
    relative_path: str,
    size_bytes: int,
    mtime: float,
) -> bool:
    """Return True if *index* contains a matching ``(size, mtime)`` for *relative_path*.

    Mirrors the ``ABS(mtime - ?) < 1.0`` tolerance that
    :meth:`StateDB.has_stat_match` and
    :meth:`StateDB.has_detected_stat_match` apply in SQL so the bulk
    lookup behaves identically to the per-row helpers it replaces in
    the initial-scan hot path.
    """
    candidates = index.get(relative_path)
    if not candidates:
        return False
    for cand_size, cand_mtime in candidates:
        if cand_size == size_bytes and abs(cand_mtime - mtime) < _STAT_MTIME_TOLERANCE:
            return True
    return False
