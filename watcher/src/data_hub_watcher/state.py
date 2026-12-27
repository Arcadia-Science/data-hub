"""Local SQLite state database for deduplication and crash recovery.

Stores which files have been uploaded (for dedup) and which runs have
been reported (for crash recovery).  Uses WAL mode for safe concurrent
reads from background threads without blocking writes.

Threading model
---------------
Each thread that touches the database gets its own
:class:`sqlite3.Connection` lazily on first access. SQLite is
fully thread-safe per connection but a single connection cannot be
shared across threads without serialising every call -- which is what
the previous process-wide ``threading.Lock`` was doing and what was
defeating WAL mode for parallel readers (and, with the upcoming
parallel uploader pool, parallel writers too).

Reads run unlocked: WAL lets multiple readers proceed against the
last-committed snapshot while a writer is in progress. Writes take
``_write_lock`` so only one Python thread at a time issues an
``INSERT/UPDATE/DELETE`` -- combined with ``PRAGMA busy_timeout`` this
gives us cooperative serialisation without ever surfacing
``database is locked`` to callers.
"""

from __future__ import annotations
import contextlib
import json
import logging
import sqlite3
import threading
import weakref
from collections.abc import Generator, Iterable, Iterator
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

# `meta` key set once `FileMonitor._seed_baseline_scan` has run for a
# `new-only` environment, so the one-shot seed gate survives an
# empty-at-first-start watch directory. See `StateDB.baseline_established`.
BASELINE_SEEDED_META_KEY = "baseline_seeded"

# `meta` keys for remote config revisions (see `runtime.WatcherSupervisor`).
# "Seen" is the highest revision this watcher has handled, whether it applied,
# rejected or skipped it, so a rejected revision is never fetched again.
CONFIG_REVISION_SEEN_META_KEY = "config_revision_seen"
# The settings the watcher runs, as one JSON record (`AppliedConfig`), from
# watcher 1.5.0. It replaces the two keys below, which older versions wrote.
APPLIED_CONFIG_META_KEY = "applied_config"
LEGACY_CONFIG_REVISION_APPLIED_META_KEY = "config_revision_applied"
LEGACY_CONFIG_SYNCED_CHECKSUM_META_KEY = "config_synced_checksum"
# A revision result (`applied` or `rejected`) that couldn't be sent yet, as
# JSON, so it is retried instead of leaving the revision pending forever.
CONFIG_REVISION_UNSENT_RESULT_META_KEY = "config_revision_unsent_result"
# The watcher ID the keys above belong to. Revisions are numbered per watcher,
# and re-running `init` after a deregister keeps this database but registers
# a new watcher whose revisions start again at 1.
CONFIG_REVISION_WATCHER_META_KEY = "config_revision_watcher_id"
_CONFIG_REVISION_META_KEYS = (
    CONFIG_REVISION_SEEN_META_KEY,
    APPLIED_CONFIG_META_KEY,
    LEGACY_CONFIG_REVISION_APPLIED_META_KEY,
    LEGACY_CONFIG_SYNCED_CHECKSUM_META_KEY,
    CONFIG_REVISION_UNSENT_RESULT_META_KEY,
)

# Every table that remembers a file by its `relative_path`. `forget_prefix` and
# `forget_path` clear the same ones.
_FILE_TABLES = ("uploaded_files", "detected_files", "baseline_files", "pending_uploads")


@dataclass(frozen=True)
class AppliedConfig:
    """The settings a watcher runs, and how Data Hub knows them (watcher 1.5.0).

    One per state database, so one per environment. *settings* are in the shape of
    a config revision's settings (`models.WatcherConfigSettings`), kept as a plain
    dict so settings that Data Hub refused can still be stored and run.

    *revision* is the config revision these settings are, or `None` while they
    aren't on Data Hub yet: during the move from `config.yaml`, or after Data Hub
    refused them. *unrecorded_reason* is Data Hub's reason for a refusal, so the
    watcher doesn't send the same settings again at every start.

    *unsent_since* is when settings that couldn't be sent were first stored, on this PC's
    clock. `init` can store the same unsent settings in two state databases, and only the
    one the watcher opens is updated later, so a revision newer than this means the copy is
    out of date and must not be sent.
    """

    watcher_id: str
    revision: int | None
    settings: dict[str, Any]
    unrecorded_reason: str | None = None
    unsent_since: datetime | None = None

    def to_json(self) -> str:
        return json.dumps(
            {
                "watcher_id": self.watcher_id,
                "revision": self.revision,
                "settings": self.settings,
                "unrecorded_reason": self.unrecorded_reason,
                "unsent_since": self.unsent_since.isoformat() if self.unsent_since else None,
            }
        )

    @classmethod
    def from_json(cls, raw: str) -> AppliedConfig | None:
        """The record in *raw*, or `None` when it can't be read."""
        try:
            data = json.loads(raw)
        except ValueError:
            return None
        if not isinstance(data, dict):
            return None
        watcher_id = data.get("watcher_id")
        revision = data.get("revision")
        settings = data.get("settings")
        reason = data.get("unrecorded_reason")
        if (
            not isinstance(watcher_id, str)
            or not (revision is None or (isinstance(revision, int) and revision > 0))
            or not isinstance(settings, dict)
            or not (reason is None or isinstance(reason, str))
        ):
            return None
        return cls(watcher_id, revision, settings, reason, _parse_time(data.get("unsent_since")))


def _parse_time(raw: object) -> datetime | None:
    """*raw* as a time with a zone, or `None`. An unreadable time doesn't spoil the record."""
    if not isinstance(raw, str):
        return None
    try:
        parsed = datetime.fromisoformat(raw)
    except ValueError:
        return None
    return parsed if parsed.tzinfo is not None else None


class _PerThreadHandle:
    """Owns a single ``sqlite3.Connection`` for the thread that opened it.

    Stored only in :class:`threading.local` so the holder is reachable
    exclusively through the owning thread's per-thread storage. When
    that thread terminates CPython clears its slice of the
    ``threading.local`` dict, drops the last strong reference to the
    holder, and the :func:`weakref.finalize` registered against it by
    :meth:`StateDB._conn` fires -- closing the connection and removing
    it from :attr:`StateDB._connections` so short-lived upload workers
    don't accumulate sqlite handles for the lifetime of the watcher.
    """

    __slots__ = ("conn", "__weakref__")

    def __init__(self, conn: sqlite3.Connection) -> None:
        self.conn = conn


@dataclass
class RunRecord:
    run_id: str
    reported_at: str
    uploaded_at: str | None


@dataclass
class DetectedFileRecord:
    """A single file recorded as already-detected-and-reported for a run."""

    relative_path: str
    filename: str
    size_bytes: int
    mtime: float
    # On-disk creation time at the moment the file was reported. NULL for
    # rows persisted before this column was added (legacy state DBs).
    file_created_at: float | None = None


@dataclass
class PendingUploadRecord:
    """An auto-mode upload that started but has not been confirmed."""

    relative_path: str
    run_id: str
    attempts: int


@dataclass(frozen=True)
class LocalDeletionIntent:
    """A file the deletion worker is about to delete, saved just before it does."""

    file_id: int
    relative_path: str
    watch_directory: str
    policy_version: int
    path: str
    size_bytes: int
    mtime_ns: int


@dataclass(frozen=True)
class LocalDeletionOutcome:
    """What became of a file Data Hub listed for deletion, until Data Hub has the result.

    *outcome* is one of the `LOCAL_DELETION_*` constants, and *reason* one of the
    `LOCAL_KEPT_*` constants for a file that was kept. *watch_directory* and
    *policy_version* are the ones the file was listed with.
    """

    file_id: int
    relative_path: str
    watch_directory: str
    policy_version: int
    outcome: str
    reason: str | None = None
    dry_run: bool = False


def clean_forget_prefix(prefix: str) -> str:
    """Normalize a folder prefix for `StateDB.forget_prefix`.

    Raises `ValueError` for an empty prefix or one with `.`/`..` segments.
    """
    cleaned = prefix.replace("\\", "/").strip("/")
    if not cleaned or any(part in {"", ".", ".."} for part in cleaned.split("/")):
        raise ValueError(f"Refusing unsafe prefix: {prefix!r}")
    return cleaned


class StateDB:
    """Thin wrapper around a SQLite database, one file per environment.

    - `uploaded_files` — tracks files already sent to S3.
    - `runs` — tracks runs reported to and uploaded via the API.
    - `detected_files` — tracks the file manifest for every run we have
      reported to the API, so subsequent restarts can hydrate
      `RunDetector._runs` and skip files in the initial scan even in
      manual mode (where `uploaded_files` stays empty).
    - `baseline_files` — files that existed on disk when a `new-only`
      environment was first entered and were deliberately skipped (never
      uploaded). Distinct from `uploaded_files`: a baseline row means
      "ignore", not "sent". Never pruned, unlike `uploaded_files`.
    - `pending_uploads` — auto-mode uploads that have not succeeded yet,
      so the next start can retry them. `detected_files` can't answer
      this because `uploaded_files` is pruned and it is not.
    - `pending_events` — watcher events that the supervisor's `EventReporter` has
      queued and the server hasn't acknowledged, so a kill doesn't lose them.
      Tagged with the watcher ID, because one file can serve a watcher that
      registered again.
    - `local_deletions` — files the deletion worker is deleting (state `intent`), what
      became of listed files that the server hasn't acknowledged (state `outcome`), and
      files that are gone, that the server knows about, and that the watcher still has to
      forget (state `acknowledged`). Tagged with the watcher ID like `pending_events`.
    - `meta` — small key/value store (e.g. the preview deployment URL this
      DB was seeded against) used to decide when to reset on a redeploy.
    """

    def __init__(self, db_path: Path) -> None:
        db_path.parent.mkdir(parents=True, exist_ok=True)
        self._db_path = db_path
        # Per-thread connection storage. Each thread that calls into this
        # StateDB gets its own sqlite3 handle the first time it touches
        # the ``_conn`` property (see below). Sharing a single handle
        # across threads serialises every call on Python's lock and
        # nullifies WAL's concurrent-read benefit.
        self._local = threading.local()
        # Live per-thread connections, used so ``close()`` can reach
        # handles that belong to threads other than the closer. Stored
        # as a ``set`` (not a list) for O(1) removal by the per-thread
        # weakref finaliser when an upload-worker thread dies; without
        # that pruning, every short-lived ThreadPoolExecutor worker
        # would leak an open sqlite handle for the lifetime of the
        # watcher process.
        self._connections: set[sqlite3.Connection] = set()
        self._connections_lock = threading.Lock()
        # Serialises concurrent writers from this Python process so we
        # never surface ``database is locked`` to callers. SQLite itself
        # only allows one writer at a time; this lock just makes the
        # contention happen in user space (cheap) instead of at the
        # SQLite layer (busy-wait + retry storms).
        self._write_lock = threading.Lock()
        # Eagerly materialise the main-thread connection so DDL runs
        # exactly once at construction time -- subsequent worker threads
        # see the schema already in place when they open their handles.
        self._create_tables()

    # ------------------------------------------------------------------
    # connection plumbing
    # ------------------------------------------------------------------

    @property
    def _conn(self) -> sqlite3.Connection:
        """Return the current thread's sqlite3 connection, opening one if needed.

        Exposed as a property (rather than a private helper) so existing
        callers and tests that historically reached for ``state_db._conn``
        keep working unchanged. The underlying handle is now per-thread,
        which is the behavioural difference -- but every call site only
        used it on the main thread, so the change is invisible.
        """
        holder = getattr(self._local, "holder", None)
        if holder is not None:
            return holder.conn

        # ``check_same_thread=False`` is no longer strictly needed (each
        # connection is used by exactly one thread) but keeping it set
        # tolerates the rare test that constructs a StateDB on the main
        # thread and immediately uses its handle from a child thread
        # before the child has triggered its own lazy init.
        conn = sqlite3.connect(str(self._db_path), check_same_thread=False)
        # WAL is a database-file property and persists once enabled, but
        # the other PRAGMAs are per-connection and have to be set on
        # every handle.
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        # 64 MiB page cache (negative => kibibytes) and a 256 MiB mmap
        # window. On lab PCs with millions of historical upload rows,
        # these turn the bulk-load scans (``iter_uploaded_stat_keys`` /
        # ``iter_detected_stat_keys``) into mostly in-memory work.
        conn.execute("PRAGMA cache_size=-65536")
        conn.execute("PRAGMA temp_store=MEMORY")
        conn.execute("PRAGMA mmap_size=268435456")
        # If two writer threads race, the loser waits up to 5 s for the
        # winner's transaction to commit instead of immediately raising
        # ``database is locked``. Combined with ``_write_lock`` above
        # this is belt-and-suspenders -- the lock makes contention
        # cooperative; ``busy_timeout`` covers the case where a worker
        # bypasses the lock (e.g. via the ``_conn`` property in a test).
        conn.execute("PRAGMA busy_timeout=5000")

        # Hold the handle behind a per-thread wrapper so the finaliser
        # registered just below has something to watch other than the
        # connection itself -- registering finalize() on the connection
        # would race with ``sqlite3.Connection.__del__`` and confuse the
        # "already-closed" detection.
        holder = _PerThreadHandle(conn)
        self._local.holder = holder
        with self._connections_lock:
            self._connections.add(conn)
        # When this thread terminates, CPython clears the per-thread
        # slice of ``self._local``, the holder loses its last strong
        # reference, and this finaliser closes the connection and
        # removes it from ``_connections``. The result: an upload
        # ThreadPoolExecutor that spawns -> dies -> spawns again on
        # every batch no longer accumulates a sqlite handle per worker
        # per batch for the watcher's lifetime.
        weakref.finalize(holder, self._reap_connection, conn)
        return conn

    def _reap_connection(self, conn: sqlite3.Connection) -> None:
        """Drop *conn* from the live set and best-effort close it.

        Invoked from a :func:`weakref.finalize` callback when the
        owning thread's :class:`threading.local` storage is reclaimed.
        Idempotent against an explicit :meth:`close` -- if the
        connection has already been closed there, ``conn.close()`` is
        a no-op and the ``discard`` simply finds nothing to remove.
        """
        with self._connections_lock:
            self._connections.discard(conn)
        try:
            conn.close()
        except sqlite3.Error:
            # Already closed (e.g. close() ran first) or otherwise in a
            # bad state. We've removed it from the live set so there is
            # nothing left to clean up.
            pass

    def _create_tables(self) -> None:
        with self._write_lock:
            self._conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS uploaded_files (
                    filename   TEXT NOT NULL,
                    sha256     TEXT NOT NULL,
                    uploaded_at TEXT NOT NULL,
                    s3_key     TEXT NOT NULL,
                    PRIMARY KEY (filename, sha256, s3_key)
                );

                CREATE TABLE IF NOT EXISTS runs (
                    run_id      TEXT PRIMARY KEY,
                    reported_at TEXT NOT NULL,
                    uploaded_at TEXT
                );

                CREATE TABLE IF NOT EXISTS detected_files (
                    run_id        TEXT NOT NULL,
                    relative_path TEXT NOT NULL,
                    filename      TEXT NOT NULL,
                    size_bytes    INTEGER NOT NULL,
                    mtime         REAL NOT NULL,
                    PRIMARY KEY (run_id, relative_path)
                );

                CREATE INDEX IF NOT EXISTS idx_detected_files_stat
                    ON detected_files (relative_path, size_bytes, mtime);

                CREATE TABLE IF NOT EXISTS baseline_files (
                    relative_path TEXT PRIMARY KEY,
                    size_bytes    INTEGER NOT NULL,
                    mtime         REAL NOT NULL
                );

                CREATE TABLE IF NOT EXISTS pending_uploads (
                    relative_path TEXT PRIMARY KEY,
                    run_id        TEXT NOT NULL,
                    attempts      INTEGER NOT NULL DEFAULT 0
                );

                CREATE TABLE IF NOT EXISTS pending_events (
                    id         INTEGER PRIMARY KEY AUTOINCREMENT,
                    watcher_id TEXT NOT NULL,
                    event_json TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS local_deletions (
                    watcher_id      TEXT NOT NULL,
                    file_id         INTEGER NOT NULL,
                    state           TEXT NOT NULL,
                    relative_path   TEXT NOT NULL,
                    watch_directory TEXT NOT NULL,
                    policy_version  INTEGER NOT NULL,
                    path            TEXT,
                    size_bytes      INTEGER,
                    mtime_ns        INTEGER,
                    outcome         TEXT,
                    reason          TEXT,
                    dry_run         INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (watcher_id, file_id)
                );

                CREATE TABLE IF NOT EXISTS meta (
                    key   TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                """
            )
            # Additive migration: older state DBs predate the stat-based
            # initial scan and have no size/mtime/relative_path columns.
            # Add them as nullable so legacy rows remain valid;
            # has_stat_match simply misses them and the scan falls back
            # to enqueuing (uploader-side dedup prevents re-upload).
            #
            # relative_path is keyed instead of just `filename` so
            # same-named files in different subdirectories (common in
            # recursive watches) don't collide on the cheap stat check.
            cols = {row[1] for row in self._conn.execute("PRAGMA table_info(uploaded_files)")}
            if "size_bytes" not in cols:
                self._conn.execute("ALTER TABLE uploaded_files ADD COLUMN size_bytes INTEGER")
            if "mtime" not in cols:
                self._conn.execute("ALTER TABLE uploaded_files ADD COLUMN mtime REAL")
            if "relative_path" not in cols:
                self._conn.execute("ALTER TABLE uploaded_files ADD COLUMN relative_path TEXT")
            self._conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_uploaded_files_stat "
                "ON uploaded_files (relative_path, size_bytes, mtime)"
            )
            # detected_files predates the file_created_at column; add it
            # as nullable so legacy rows survive the migration. New rows
            # always populate it (record_report passes the value
            # through).
            detected_cols = {
                row[1] for row in self._conn.execute("PRAGMA table_info(detected_files)")
            }
            if "file_created_at" not in detected_cols:
                self._conn.execute("ALTER TABLE detected_files ADD COLUMN file_created_at REAL")
            self._conn.commit()

    # ------------------------------------------------------------------
    # uploaded_files
    # ------------------------------------------------------------------

    def prune_uploaded_files(self, days: int = 90) -> int:
        """Delete upload records older than *days*. Returns rows removed."""
        cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
        with self._write_lock:
            cur = self._conn.execute("DELETE FROM uploaded_files WHERE uploaded_at < ?", (cutoff,))
            self._conn.commit()
        removed = cur.rowcount
        if removed:
            logger.info("Pruned %d uploaded_files record(s) older than %d days", removed, days)
        return removed

    def forget_prefix(self, prefix: str) -> dict[str, int]:
        """Delete dedup rows for *prefix* and everything nested under it.

        The next watcher start reports those files again. Compared with
        ``substr`` rather than ``LIKE`` because names contain ``_``, which
        ``LIKE`` treats as a single-character wildcard.

        Returns the number of rows removed from each table.
        """
        cleaned = clean_forget_prefix(prefix)
        boundary = f"{cleaned}/"
        width = len(boundary)
        counts: dict[str, int] = {}
        # Table names are fixed. The prefix is bound, never interpolated.
        with self._write_lock:
            for table in _FILE_TABLES:
                cur = self._conn.execute(
                    f"DELETE FROM {table} "
                    "WHERE relative_path = ? OR substr(relative_path, 1, ?) = ?",
                    (cleaned, width, boundary),
                )
                counts[table] = cur.rowcount
            self._conn.commit()
        removed = sum(counts.values())
        if removed:
            logger.info("Forgot %d state row(s) under %s", removed, cleaned)
        return counts

    def forget_path(self, relative_path: str) -> dict[str, int]:
        """Delete the dedup rows of one file, in one transaction.

        *relative_path* is compared exactly, so a folder that shares its name and paths that
        only start with it keep their rows. A path with no rows is not an error. A failed
        write is rolled back and raised, so the rows are all gone or all there.

        A detector that still has the file in memory writes its row back with the run's next
        report, so a running watcher forgets a file through `FileMonitor.request_forget`.

        The same transaction drops the note that the file still has to be forgotten
        (`local_deletions_to_forget`), so that note stays until this has worked.

        Returns the number of rows removed from each table.
        """
        counts: dict[str, int] = {}
        with self._write_lock:
            try:
                for table in _FILE_TABLES:
                    cur = self._conn.execute(
                        f"DELETE FROM {table} WHERE relative_path = ?", (relative_path,)
                    )
                    counts[table] = cur.rowcount
                self._conn.execute(
                    "DELETE FROM local_deletions "
                    "WHERE relative_path = ? AND state = 'acknowledged'",
                    (relative_path,),
                )
                if any(counts.values()):
                    # These may have been the last rows. Without them `baseline_established`
                    # would be false, and the next start of a `new-only` environment would
                    # mark files that arrived in the meantime as backlog to skip.
                    self._conn.execute(
                        "INSERT OR IGNORE INTO meta (key, value) VALUES (?, '1')",
                        (BASELINE_SEEDED_META_KEY,),
                    )
                self._conn.commit()
            except BaseException:
                with contextlib.suppress(sqlite3.Error):
                    self._conn.rollback()
                raise
        removed = sum(counts.values())
        if removed:
            logger.info("Forgot %d state row(s) of %s", removed, relative_path)
        return counts

    def is_uploaded(self, filename: str, sha256: str, s3_key: str) -> bool:
        """Check whether this exact file has already been uploaded to *s3_key*.

        Keyed on `(filename, sha256, s3_key)` so the same file content can
        be uploaded to different S3 destinations (e.g. different runs that
        produce identically-named output files).
        """
        cur = self._conn.execute(
            "SELECT 1 FROM uploaded_files WHERE filename = ? AND sha256 = ? AND s3_key = ?",
            (filename, sha256, s3_key),
        )
        return cur.fetchone() is not None

    def has_stat_match(self, relative_path: str, size_bytes: int, mtime: float) -> bool:
        """Cheap identity check for the initial scan.

        Returns True if any prior upload record matches
        `(relative_path, size, mtime)`. We key on the watch-dir-relative
        path rather than basename so same-named files in different
        subdirectories (common in recursive watches) don't collide.

        The mtime comparison uses a ~1s tolerance to absorb filesystem
        timestamp resolution differences (FAT = 2s, NTFS = 100ns, ext4 = ns)
        and minor float rounding between Python versions / platforms.

        Production hot paths (notably ``FileMonitor._initial_scan``)
        use :meth:`iter_uploaded_stat_keys` to bulk-load every key in a
        single ``SELECT`` and check membership in Python -- one query
        for the whole scan instead of one per file. This per-row
        helper remains for ad-hoc lookups and for the
        ``test_monitor_initial_scan`` unit suite that drives it
        directly.
        """
        cur = self._conn.execute(
            "SELECT 1 FROM uploaded_files "
            "WHERE relative_path = ? AND size_bytes = ? AND ABS(mtime - ?) < 1.0 "
            "LIMIT 1",
            (relative_path, size_bytes, mtime),
        )
        return cur.fetchone() is not None

    def iter_uploaded_stat_keys(self) -> Iterator[tuple[str, int, float]]:
        """Yield ``(relative_path, size_bytes, mtime)`` for every upload row.

        Bulk-load helper used by :meth:`FileMonitor._initial_scan` so
        the scan can build an in-memory dedup index in a single SQL
        round trip rather than issuing one ``SELECT`` per scanned file.
        Legacy rows that predate the stat columns (any of the three
        being NULL) are filtered out -- they would never match the
        scan's tolerance check anyway.
        """
        cur = self._conn.execute(
            "SELECT relative_path, size_bytes, mtime FROM uploaded_files "
            "WHERE relative_path IS NOT NULL AND size_bytes IS NOT NULL AND mtime IS NOT NULL"
        )
        for row in cur:
            yield row[0], row[1], row[2]

    def record_upload(
        self,
        filename: str,
        sha256: str,
        s3_key: str,
        *,
        relative_path: str,
        size_bytes: int,
        mtime: float,
    ) -> None:
        now = datetime.now(timezone.utc).isoformat()
        with self._write_lock:
            self._conn.execute(
                "INSERT OR REPLACE INTO uploaded_files "
                "(filename, sha256, uploaded_at, s3_key, relative_path, size_bytes, mtime) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                (filename, sha256, now, s3_key, relative_path, size_bytes, mtime),
            )
            # Covers queue-driven uploads of a file an auto-mode upload left
            # pending, so the next start doesn't hash it again for nothing.
            self._conn.execute(
                "DELETE FROM pending_uploads WHERE relative_path = ?",
                (relative_path,),
            )
            self._conn.commit()

    # ------------------------------------------------------------------
    # pending_uploads
    # ------------------------------------------------------------------

    def pending_uploads(self) -> list[PendingUploadRecord]:
        """Return every pending upload, oldest first."""
        cur = self._conn.execute(
            "SELECT relative_path, run_id, attempts FROM pending_uploads ORDER BY rowid"
        )
        return [
            PendingUploadRecord(relative_path=row[0], run_id=row[1], attempts=row[2])
            for row in cur.fetchall()
        ]

    def clear_pending_upload(self, relative_path: str) -> None:
        with self._write_lock:
            self._conn.execute(
                "DELETE FROM pending_uploads WHERE relative_path = ?",
                (relative_path,),
            )
            self._conn.commit()

    def bump_pending_upload_attempts(self, relative_path: str) -> int:
        """Count one more failed retry and return the new total."""
        with self._write_lock:
            self._conn.execute(
                "UPDATE pending_uploads SET attempts = attempts + 1 WHERE relative_path = ?",
                (relative_path,),
            )
            self._conn.commit()
            cur = self._conn.execute(
                "SELECT attempts FROM pending_uploads WHERE relative_path = ?",
                (relative_path,),
            )
            row = cur.fetchone()
        return 0 if row is None else int(row[0])

    # ------------------------------------------------------------------
    # detected_files
    # ------------------------------------------------------------------

    def has_detected_stat_match(self, relative_path: str, size_bytes: int, mtime: float) -> bool:
        """Return True if this file was already reported as part of some run.

        Mirrors `has_stat_match` but targets the `detected_files` table
        so the initial scan can skip files that are already represented
        in a reported run's manifest — even when they haven't been
        uploaded yet (manual mode).

        Uses the same ~1s mtime tolerance as `has_stat_match` for
        consistency across filesystem timestamp resolutions. As with
        ``has_stat_match``, the production initial-scan path uses
        :meth:`iter_detected_stat_keys` to bulk-load instead of calling
        this per file.
        """
        cur = self._conn.execute(
            "SELECT 1 FROM detected_files "
            "WHERE relative_path = ? AND size_bytes = ? AND ABS(mtime - ?) < 1.0 "
            "LIMIT 1",
            (relative_path, size_bytes, mtime),
        )
        return cur.fetchone() is not None

    def iter_detected_stat_keys(self) -> Iterator[tuple[str, int, float]]:
        """Yield ``(relative_path, size_bytes, mtime)`` for every detected-file row.

        Bulk-load counterpart to :meth:`iter_uploaded_stat_keys` for the
        ``detected_files`` table. Excludes rows with NULL stat columns
        (none should exist today, but the guard keeps the helper safe
        if a future migration introduces them).
        """
        cur = self._conn.execute(
            "SELECT relative_path, size_bytes, mtime FROM detected_files "
            "WHERE relative_path IS NOT NULL AND size_bytes IS NOT NULL AND mtime IS NOT NULL"
        )
        for row in cur:
            yield row[0], row[1], row[2]

    def get_detected_files_for_run(self, run_id: str) -> list[DetectedFileRecord]:
        """Return the persisted file manifest for *run_id*, ordered by path."""
        cur = self._conn.execute(
            "SELECT relative_path, filename, size_bytes, mtime, file_created_at "
            "FROM detected_files WHERE run_id = ? ORDER BY relative_path",
            (run_id,),
        )
        rows = cur.fetchall()
        return [
            DetectedFileRecord(
                relative_path=row[0],
                filename=row[1],
                size_bytes=row[2],
                mtime=row[3],
                file_created_at=row[4],
            )
            for row in rows
        ]

    def get_reported_run_ids_with_files(self) -> list[str]:
        """Return every run_id that has at least one recorded detected file.

        Runs present in the legacy `runs` table but absent from
        `detected_files` (pre-upgrade rows) are intentionally excluded:
        they fall back to the pre-hydration code path and re-report once,
        after which their manifest will be recorded and future restarts
        will skip them.
        """
        cur = self._conn.execute("SELECT DISTINCT run_id FROM detected_files ORDER BY run_id")
        return [row[0] for row in cur.fetchall()]

    # ------------------------------------------------------------------
    # baseline_files
    # ------------------------------------------------------------------

    def record_baseline_files(self, files: Iterable[tuple[str, int, float]]) -> None:
        """Record `(relative_path, size_bytes, mtime)` rows as baseline.

        Used by `FileMonitor._seed_baseline_scan` when entering a `new-only`
        environment: the rows feed the initial-scan dedup index so the
        pre-existing backlog is skipped without ever being uploaded.
        """
        rows = list(files)
        if not rows:
            return
        with self._write_lock:
            self._conn.executemany(
                "INSERT OR REPLACE INTO baseline_files "
                "(relative_path, size_bytes, mtime) VALUES (?, ?, ?)",
                rows,
            )
            self._conn.commit()

    def iter_baseline_stat_keys(self) -> Iterator[tuple[str, int, float]]:
        """Yield `(relative_path, size_bytes, mtime)` for every baseline row."""
        cur = self._conn.execute("SELECT relative_path, size_bytes, mtime FROM baseline_files")
        for row in cur:
            yield row[0], row[1], row[2]

    def baseline_established(self) -> bool:
        """Whether this DB already has baseline or real upload/run history.

        Gate for one-shot baseline seeding: if any of `baseline_files`,
        `uploaded_files`, or `detected_files` is non-empty we must not reseed,
        or we would mark genuinely-new files as skippable backlog. Also true
        once seeding has run via the `baseline_seeded` meta sentinel — without
        it a `new-only` watch dir that was empty at first start would re-walk
        the whole tree on every restart until the first file appears.
        """
        if self.get_meta(BASELINE_SEEDED_META_KEY) is not None:
            return True
        cur = self._conn.execute(
            "SELECT "
            "EXISTS(SELECT 1 FROM baseline_files) OR "
            "EXISTS(SELECT 1 FROM uploaded_files) OR "
            "EXISTS(SELECT 1 FROM detected_files)"
        )
        return bool(cur.fetchone()[0])

    def mark_baseline_seeded(self) -> None:
        """Record that baseline seeding has run for this environment.

        Makes the one-shot seed gate hold even when the initial scan matched
        zero files (see `baseline_established`).
        """
        self.set_meta(BASELINE_SEEDED_META_KEY, "1")

    # ------------------------------------------------------------------
    # meta
    # ------------------------------------------------------------------

    def get_meta(self, key: str) -> str | None:
        cur = self._conn.execute("SELECT value FROM meta WHERE key = ?", (key,))
        row = cur.fetchone()
        return None if row is None else str(row[0])

    def set_meta(self, key: str, value: str) -> None:
        with self._write_lock:
            self._conn.execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
                (key, value),
            )
            self._conn.commit()

    def delete_meta(self, key: str) -> None:
        with self._write_lock:
            self._conn.execute("DELETE FROM meta WHERE key = ?", (key,))
            self._conn.commit()

    def _get_int_meta(self, key: str) -> int | None:
        value = self.get_meta(key)
        if value is None:
            return None
        try:
            return int(value)
        except ValueError:
            logger.warning("Ignoring non-integer state value %s=%r", key, value)
            return None

    # ------------------------------------------------------------------
    # remote config revisions
    # ------------------------------------------------------------------

    def claim_config_revisions(self, watcher_id: str) -> bool:
        """Tie the config revision keys to *watcher_id*. Returns whether they were reset.

        Keys recorded for another watcher, or before the owner was recorded,
        are dropped, the record of the applied settings among them. Otherwise a
        watcher registered again on the same PC would compare its new revisions
        (1, 2, …) against the old watcher's numbers and ignore every change until
        it caught up.
        """
        owner = self.get_meta(CONFIG_REVISION_WATCHER_META_KEY)
        if owner == watcher_id:
            return False
        reset = False
        with self._write_lock:
            for key in _CONFIG_REVISION_META_KEYS:
                cur = self._conn.execute("DELETE FROM meta WHERE key = ?", (key,))
                reset = reset or cur.rowcount > 0
            self._conn.execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
                (CONFIG_REVISION_WATCHER_META_KEY, watcher_id),
            )
            self._conn.commit()
        return reset

    def config_revision_seen(self) -> int | None:
        return self._get_int_meta(CONFIG_REVISION_SEEN_META_KEY)

    def legacy_config_revision_applied(self) -> int | None:
        """The applied revision a watcher before 1.5.0 recorded, for the move from config.yaml."""
        return self._get_int_meta(LEGACY_CONFIG_REVISION_APPLIED_META_KEY)

    def has_legacy_config_keys(self) -> bool:
        """Whether a watcher before 1.5.0 wrote its config revision keys here.

        `record_applied_config` removes them in the same transaction that stores the record.
        So with a record, they mean that an older watcher ran after it, as after a rollback.
        """
        cur = self._conn.execute(
            "SELECT 1 FROM meta WHERE key IN (?, ?) LIMIT 1",
            (LEGACY_CONFIG_REVISION_APPLIED_META_KEY, LEGACY_CONFIG_SYNCED_CHECKSUM_META_KEY),
        )
        return cur.fetchone() is not None

    def forget_applied_config(self) -> None:
        """Remove the record of the applied settings, when it is known to be out of date."""
        self.delete_meta(APPLIED_CONFIG_META_KEY)

    def record_config_revision_seen(self, revision: int) -> None:
        """Raise the last-seen revision to *revision*. Never lowers it."""
        current = self.config_revision_seen()
        if current is None or revision > current:
            self.set_meta(CONFIG_REVISION_SEEN_META_KEY, str(revision))

    def applied_config(self) -> AppliedConfig | None:
        """The record of the settings the watcher runs, or `None` if there is none."""
        raw = self.get_meta(APPLIED_CONFIG_META_KEY)
        if raw is None:
            return None
        record = AppliedConfig.from_json(raw)
        if record is None:
            logger.warning("Ignoring an unreadable record of the applied settings: %r", raw)
        return record

    def record_applied_config(self, record: AppliedConfig) -> None:
        """Store *record* in one transaction.

        A record with a revision also counts that revision as seen. The keys that
        watchers before 1.5.0 kept for the same purpose are removed. With no owner of the
        config revision keys yet (see `claim_config_revisions`), the record's watcher
        becomes their owner, so the next claim keeps the record.
        """
        with self._write_lock:
            self._conn.execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
                (APPLIED_CONFIG_META_KEY, record.to_json()),
            )
            self._conn.execute(
                "INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)",
                (CONFIG_REVISION_WATCHER_META_KEY, record.watcher_id),
            )
            if record.revision is not None:
                self._conn.execute(
                    "INSERT INTO meta (key, value) VALUES (?, ?) "
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value "
                    "WHERE CAST(meta.value AS INTEGER) < CAST(excluded.value AS INTEGER)",
                    (CONFIG_REVISION_SEEN_META_KEY, str(record.revision)),
                )
            self._conn.execute(
                "DELETE FROM meta WHERE key IN (?, ?)",
                (LEGACY_CONFIG_REVISION_APPLIED_META_KEY, LEGACY_CONFIG_SYNCED_CHECKSUM_META_KEY),
            )
            self._conn.commit()

    def clear_pending_uploads(self) -> int:
        """Delete every `pending_uploads` row. Returns rows removed.

        Used when the watch folder changes: the rows are relative to the old
        folder, and retrying them against the new one could upload a different
        file that happens to sit at the same relative path.
        """
        with self._write_lock:
            cur = self._conn.execute("DELETE FROM pending_uploads")
            self._conn.commit()
        return cur.rowcount

    # ------------------------------------------------------------------
    # pending events
    # ------------------------------------------------------------------

    def add_pending_event(self, watcher_id: str, event_json: str) -> int:
        """Save an event for *watcher_id* until the server has it. Returns the row's id.

        Ids only grow, so the oldest event has the lowest id. Writers on any thread are
        serialised by `_write_lock`, and each has its own connection.
        """
        with self._write_lock:
            try:
                cur = self._conn.execute(
                    "INSERT INTO pending_events (watcher_id, event_json, created_at) "
                    "VALUES (?, ?, ?)",
                    (watcher_id, event_json, datetime.now(timezone.utc).isoformat()),
                )
                self._conn.commit()
            except BaseException:
                with contextlib.suppress(sqlite3.Error):
                    self._conn.rollback()
                raise
        assert cur.lastrowid is not None
        return cur.lastrowid

    def pending_events(self, watcher_id: str) -> list[tuple[int, str]]:
        """The saved events of *watcher_id* as `(id, event_json)`, oldest first."""
        cur = self._conn.execute(
            "SELECT id, event_json FROM pending_events WHERE watcher_id = ? ORDER BY id",
            (watcher_id,),
        )
        return [(row[0], row[1]) for row in cur.fetchall()]

    def delete_pending_events(self, row_ids: Iterable[int]) -> None:
        """Delete saved events by id, in one transaction. An id that is gone is ignored."""
        ids = [(row_id,) for row_id in row_ids]
        if not ids:
            return
        with self._write_lock:
            try:
                self._conn.executemany("DELETE FROM pending_events WHERE id = ?", ids)
                self._conn.commit()
            except BaseException:
                with contextlib.suppress(sqlite3.Error):
                    self._conn.rollback()
                raise

    def delete_pending_events_of_other_watchers(self, watcher_id: str) -> int:
        """Delete the saved events that belong to a watcher other than *watcher_id*.

        A watcher registered again on the same PC keeps this file, and its predecessor's
        events would be refused by the server or filed under the wrong watcher. Returns
        the number of rows removed.
        """
        with self._write_lock:
            try:
                cur = self._conn.execute(
                    "DELETE FROM pending_events WHERE watcher_id != ?", (watcher_id,)
                )
                self._conn.commit()
            except BaseException:
                with contextlib.suppress(sqlite3.Error):
                    self._conn.rollback()
                raise
        return cur.rowcount

    # ------------------------------------------------------------------
    # local deletions
    # ------------------------------------------------------------------

    @contextlib.contextmanager
    def _local_deletion_write(self) -> Generator[sqlite3.Connection, None, None]:
        """One write transaction: committed at the end, rolled back on an error."""
        with self._write_lock:
            conn = self._conn
            try:
                yield conn
                conn.commit()
            except BaseException:
                with contextlib.suppress(sqlite3.Error):
                    conn.rollback()
                raise

    def save_local_deletion_intent(self, watcher_id: str, intent: LocalDeletionIntent) -> None:
        """Remember that *watcher_id* is about to delete a file. Replaces the file's row."""
        with self._local_deletion_write() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO local_deletions (watcher_id, file_id, state, "
                "relative_path, watch_directory, policy_version, path, size_bytes, mtime_ns) "
                "VALUES (?, ?, 'intent', ?, ?, ?, ?, ?, ?)",
                (
                    watcher_id,
                    intent.file_id,
                    intent.relative_path,
                    intent.watch_directory,
                    intent.policy_version,
                    intent.path,
                    intent.size_bytes,
                    intent.mtime_ns,
                ),
            )

    def local_deletion_intents(self, watcher_id: str) -> list[LocalDeletionIntent]:
        """The deletes *watcher_id* started and saved no outcome for, oldest first."""
        cur = self._conn.execute(
            "SELECT file_id, relative_path, watch_directory, policy_version, path, size_bytes, "
            "mtime_ns FROM local_deletions WHERE watcher_id = ? AND state = 'intent' "
            "ORDER BY rowid",
            (watcher_id,),
        )
        return [LocalDeletionIntent(*row) for row in cur.fetchall()]

    def discard_local_deletion_intent(self, watcher_id: str, file_id: int) -> None:
        """Drop the intent for a file that wasn't deleted. An outcome for it stays."""
        with self._local_deletion_write() as conn:
            conn.execute(
                "DELETE FROM local_deletions "
                "WHERE watcher_id = ? AND file_id = ? AND state = 'intent'",
                (watcher_id, file_id),
            )

    def save_local_deletion_outcome(self, watcher_id: str, outcome: LocalDeletionOutcome) -> None:
        """Save what became of a listed file, in place of its intent if it has one."""
        with self._local_deletion_write() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO local_deletions (watcher_id, file_id, state, "
                "relative_path, watch_directory, policy_version, outcome, reason, dry_run) "
                "VALUES (?, ?, 'outcome', ?, ?, ?, ?, ?, ?)",
                (
                    watcher_id,
                    outcome.file_id,
                    outcome.relative_path,
                    outcome.watch_directory,
                    outcome.policy_version,
                    outcome.outcome,
                    outcome.reason,
                    int(outcome.dry_run),
                ),
            )

    def local_deletion_outcomes(self, watcher_id: str) -> list[LocalDeletionOutcome]:
        """The outcomes the server hasn't acknowledged for *watcher_id*, oldest first."""
        cur = self._conn.execute(
            "SELECT file_id, relative_path, watch_directory, policy_version, outcome, reason, "
            "dry_run FROM local_deletions WHERE watcher_id = ? AND state = 'outcome' "
            "ORDER BY rowid",
            (watcher_id,),
        )
        return [LocalDeletionOutcome(*row[:6], dry_run=bool(row[6])) for row in cur.fetchall()]

    def acknowledge_local_deletions(self, watcher_id: str, file_ids: Iterable[int]) -> None:
        """Note that the server has the outcomes of these files, so they are not sent again.

        A file that is gone from the PC stays as `acknowledged` until the watcher has forgotten
        its path (see `local_deletions_to_forget`). The other rows go: a file that was kept, or
        one that a dry run looked at.
        """
        rows = [(watcher_id, file_id) for file_id in file_ids]
        if not rows:
            return
        with self._local_deletion_write() as conn:
            conn.executemany(
                "UPDATE local_deletions SET state = 'acknowledged' "
                "WHERE watcher_id = ? AND file_id = ? AND state = 'outcome' "
                "AND dry_run = 0 AND outcome IN ('deleted', 'not_found')",
                rows,
            )
            conn.executemany(
                "DELETE FROM local_deletions "
                "WHERE watcher_id = ? AND file_id = ? AND state = 'outcome'",
                rows,
            )

    def local_deletions_to_forget(self, watch_directory: str | None = None) -> list[str]:
        """The paths of files that are gone and that the watcher still has to forget.

        Each is listed until `forget_path` has run for it. *watch_directory* leaves out the
        files of any other folder. Those of an earlier registration of this PC are included,
        because the rows to forget are kept across registrations.
        """
        cur = self._conn.execute(
            "SELECT DISTINCT relative_path FROM local_deletions WHERE state = 'acknowledged' "
            "AND (? IS NULL OR watch_directory = ?) ORDER BY rowid",
            (watch_directory, watch_directory),
        )
        return [row[0] for row in cur.fetchall()]

    def was_deleted_locally(self, relative_path: str, watch_directory: str) -> bool:
        """Whether a file is missing because it was deleted from this PC, as Data Hub asked.

        True from the moment before the delete until the watcher has forgotten the file, and
        for a listed file that was found missing. The caller has checked that it is missing.
        """
        cur = self._conn.execute(
            "SELECT 1 FROM local_deletions WHERE relative_path = ? AND watch_directory = ? "
            "AND dry_run = 0 AND (state = 'intent' OR outcome IN ('deleted', 'not_found')) "
            "LIMIT 1",
            (relative_path, watch_directory),
        )
        return cur.fetchone() is not None

    def local_deletion_file_ids(self, watcher_id: str) -> set[int]:
        """The files *watcher_id* has a row for, in any state."""
        cur = self._conn.execute(
            "SELECT file_id FROM local_deletions WHERE watcher_id = ?", (watcher_id,)
        )
        return {row[0] for row in cur.fetchall()}

    def delete_local_deletion_outcomes(self, watcher_id: str, file_ids: Iterable[int]) -> None:
        """Delete outcomes that the server refused. A row in another state stays."""
        rows = [(watcher_id, file_id) for file_id in file_ids]
        if not rows:
            return
        with self._local_deletion_write() as conn:
            conn.executemany(
                "DELETE FROM local_deletions "
                "WHERE watcher_id = ? AND file_id = ? AND state = 'outcome'",
                rows,
            )

    def delete_local_deletions_of_other_watchers(self, watcher_id: str) -> int:
        """Delete the intents and outcomes of any watcher but *watcher_id*. Returns the count.

        They belong to an earlier registration of this PC, as with
        `delete_pending_events_of_other_watchers`. What still has to be forgotten stays.
        """
        with self._local_deletion_write() as conn:
            cur = conn.execute(
                "DELETE FROM local_deletions WHERE watcher_id != ? AND state != 'acknowledged'",
                (watcher_id,),
            )
        return cur.rowcount

    # ------------------------------------------------------------------
    # runs
    # ------------------------------------------------------------------

    def get_run(self, run_id: str) -> RunRecord | None:
        cur = self._conn.execute(
            "SELECT run_id, reported_at, uploaded_at FROM runs WHERE run_id = ?",
            (run_id,),
        )
        row = cur.fetchone()
        if row is None:
            return None
        return RunRecord(run_id=row[0], reported_at=row[1], uploaded_at=row[2])

    def record_report(
        self,
        run_id: str,
        files: Iterable[tuple[str, str, int, float, float | None]],
        *,
        new_run: bool,
        pending_relative_paths: Iterable[str] = (),
    ) -> None:
        """Remember a run report the server accepted, all in one transaction.

        The only way run reports, manifests and pending uploads are written, so
        that nothing can store one without the others. It writes:

        - the `runs` row, with *new_run* only: a PATCH leaves the row (and its
          `reported_at`) alone. A run that has a row keeps its `uploaded_at`,
          which is what a repeated POST after a failed write needs.
        - the manifest rows for *files*, as `(relative_path, filename,
          size_bytes, mtime, file_created_at)` tuples. Rows are upserted, so
          repeated calls for the same run (as more files stabilise and PATCHes
          are issued) keep the table consistent with the in-memory
          `RunState`. *file_created_at* may be `None`.
        - a `pending_uploads` row for each of *pending_relative_paths*. A file
          that has a row keeps its attempt count, so a file retried within one
          session doesn't reset its restart budget.

        A kill or a failed write leaves all of it or none of it.

        That matters in auto mode. The next start skips a file that has a
        `detected_files` row and retries one that has a `pending_uploads` row,
        so a file with the first and not the second is never uploaded. With
        none of it the initial scan finds the file again and reports it again,
        which the server accepts and dedups. A failed write is rolled back
        here, so rows written before the failing one aren't left in an open
        transaction on this thread's connection for the next write to commit.
        """
        manifest = [
            (run_id, rel_path, filename, size_bytes, mtime, file_created_at)
            for rel_path, filename, size_bytes, mtime, file_created_at in files
        ]
        pending = [(rel_path, run_id) for rel_path in pending_relative_paths]
        with self._write_lock:
            try:
                if new_run:
                    self._conn.execute(
                        "INSERT OR REPLACE INTO runs (run_id, reported_at, uploaded_at) "
                        "VALUES (?, ?, (SELECT uploaded_at FROM runs WHERE run_id = ?))",
                        (run_id, datetime.now(timezone.utc).isoformat(), run_id),
                    )
                if manifest:
                    self._conn.executemany(
                        "INSERT OR REPLACE INTO detected_files "
                        "(run_id, relative_path, filename, size_bytes, mtime, file_created_at) "
                        "VALUES (?, ?, ?, ?, ?, ?)",
                        manifest,
                    )
                if pending:
                    self._conn.executemany(
                        "INSERT OR IGNORE INTO pending_uploads (relative_path, run_id) "
                        "VALUES (?, ?)",
                        pending,
                    )
                self._conn.commit()
            except BaseException:
                # Don't let a failed rollback hide the error that caused it.
                with contextlib.suppress(sqlite3.Error):
                    self._conn.rollback()
                raise

    def last_run_reported_at(self) -> str | None:
        """Most recent ``reported_at`` timestamp across all runs, or None.

        Used by the updater to gate auto-updates on a quiet-instrument
        window: we don't want to take down the watcher in the middle of
        an actively-running experiment.
        """
        cur = self._conn.execute("SELECT MAX(reported_at) FROM runs")
        row = cur.fetchone()
        if row is None or row[0] is None:
            return None
        return str(row[0])

    def record_run_uploaded(self, run_id: str) -> None:
        now = datetime.now(timezone.utc).isoformat()
        with self._write_lock:
            self._conn.execute(
                "UPDATE runs SET uploaded_at = ? WHERE run_id = ?",
                (now, run_id),
            )
            self._conn.commit()

    # ------------------------------------------------------------------
    # lifecycle
    # ------------------------------------------------------------------

    def close(self) -> None:
        """Close every per-thread sqlite3 handle opened by this StateDB.

        Safe to call from any thread: we snapshot the connection set
        under ``_connections_lock`` and close each one outside the
        lock. Connections opened after this call (e.g. a stray late
        write attempt) will simply re-open against the file -- there
        is no "is closed" flag because the watcher's shutdown sequence
        guarantees the runtime threads have already joined before
        ``close()`` runs.
        """
        with self._connections_lock:
            conns = list(self._connections)
            self._connections.clear()
        for conn in conns:
            try:
                conn.close()
            except sqlite3.Error as exc:
                # A best-effort close: if a connection is already closed
                # or in a bad state, log and move on so we still close
                # the rest. Re-raising would leave handles dangling.
                logger.warning("Error closing StateDB connection: %s", exc)
        # Drop the thread-local holder so any subsequent _conn access
        # from this thread re-initialises rather than reusing a closed
        # connection. The other threads' holders (and their dead
        # connections) are reaped lazily by the per-thread finaliser
        # registered in ``_conn``.
        if hasattr(self._local, "holder"):
            del self._local.holder
