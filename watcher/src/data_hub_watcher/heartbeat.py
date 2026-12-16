from __future__ import annotations
import logging
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from data_hub_watcher.api_client import (
    DEFAULT_TIMEOUT,
    ApiError,
    DataHubClient,
    timeout_until,
)
from data_hub_watcher.constants import (
    DEREGISTERED_HEARTBEAT_THRESHOLD,
    HEARTBEAT_INTERVAL_SECONDS,
    WATCHER_VERSION,
)
from data_hub_watcher.events import EventReporter

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class CountsTaken:
    """The counts one heartbeat is sending, as `WatcherCounters.take` moved them out."""

    files_uploaded: int = 0
    runs_reported: int = 0
    errors: int = 0


@dataclass
class WatcherCounters:
    """The activity counts the next heartbeat reports, shared by the threads that do the work.

    The uploader, the run detector and the heartbeat all touch these from different threads,
    so every change goes through `_lock`: the `add_*` methods count, `take` moves the counts
    out for a heartbeat, and `restore` puts them back when that heartbeat failed. A heartbeat
    never reads or resets the fields itself, so a count added while its request is in flight
    stays for the next heartbeat, and two sends that overlap (a tick that outlived
    `HeartbeatLoop.stop_loop` and the final heartbeat) can't report the same count twice.

    The supervisor owns one instance and gives it to every runtime and to the waiting state,
    so counts that a rebuild or a pause for the watch folder caught between two heartbeats are
    reported by the next one.

    `files_uploaded`, `runs_reported` and `errors` are the counts not yet sent, which include
    counts carried over from a heartbeat that failed.

    The ``last_*`` fields are for consumers that run *after* a heartbeat (the updater, on the
    post-heartbeat tick callback). They are what was counted since the previous heartbeat
    began to send, and nothing that was carried over, so an outage doesn't make the next
    interval look busy. `take` sets them, and `restore` leaves them alone.
    """

    files_uploaded: int = 0
    runs_reported: int = 0
    errors: int = 0
    last_files_uploaded: int = 0
    last_runs_reported: int = 0
    last_errors: int = 0
    _lock: threading.Lock = field(
        default_factory=threading.Lock, init=False, repr=False, compare=False
    )
    # Counted since the last `take`, whether or not that heartbeat was delivered.
    _new_files_uploaded: int = field(default=0, init=False, repr=False)
    _new_runs_reported: int = field(default=0, init=False, repr=False)
    _new_errors: int = field(default=0, init=False, repr=False)

    def add_files_uploaded(self, count: int = 1) -> None:
        with self._lock:
            self.files_uploaded += count
            self._new_files_uploaded += count

    def add_runs_reported(self, count: int = 1) -> None:
        with self._lock:
            self.runs_reported += count
            self._new_runs_reported += count

    def add_errors(self, count: int = 1) -> None:
        with self._lock:
            self.errors += count
            self._new_errors += count

    def take(self) -> CountsTaken:
        """Move the counts out for a heartbeat: return them and start again from zero.

        A heartbeat that fails gives them back with `restore`.
        """
        with self._lock:
            taken = CountsTaken(self.files_uploaded, self.runs_reported, self.errors)
            self.files_uploaded = 0
            self.runs_reported = 0
            self.errors = 0
            self.last_files_uploaded = self._new_files_uploaded
            self.last_runs_reported = self._new_runs_reported
            self.last_errors = self._new_errors
            self._new_files_uploaded = 0
            self._new_runs_reported = 0
            self._new_errors = 0
            return taken

    def restore(self, taken: CountsTaken) -> None:
        """Add the counts of a heartbeat that failed back, for the next one to send."""
        with self._lock:
            self.files_uploaded += taken.files_uploaded
            self.runs_reported += taken.runs_reported
            self.errors += taken.errors


class DeregisteredReplies:
    """How many heartbeats in a row Data Hub has answered with its "deregistered" reply.

    The supervisor owns one and gives it to every heartbeat loop it builds, because every
    switch between watching and waiting, every retry of a failed start and every config
    rebuild makes a new `HeartbeatLoop`. A count that started again at 0 with each loop would
    let a watcher that keeps changing state postpone its stop for good. Thread-safe: the
    loop of the old runtime can still be finishing a tick when the next one starts.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._count = 0

    @property
    def count(self) -> int:
        with self._lock:
            return self._count

    def add(self) -> int:
        """Count one more reply and return the new total."""
        with self._lock:
            self._count += 1
            return self._count

    def reset(self) -> None:
        """Start again at 0: a heartbeat got any other result."""
        with self._lock:
            self._count = 0


class HeartbeatLoop:
    """Sends periodic heartbeats and flushes queued events."""

    def __init__(
        self,
        client: DataHubClient,
        watcher_id: str,
        interval_seconds: int,
        event_reporter: EventReporter,
        instrument_id: str,
        watch_directory: str | None,
        upload_mode: str | None,
        counters: WatcherCounters | None = None,
        on_tick: Callable[[], None] | None = None,
        status: str = "watching",
        status_reason: str | None = None,
        config_revision: Callable[[], int | None] | None = None,
        on_config_revision: Callable[[int | None], None] | None = None,
        on_deregistered: Callable[[], None] | None = None,
        deregistered_replies: DeregisteredReplies | None = None,
    ) -> None:
        self._client = client
        self._watcher_id = watcher_id
        self._interval = interval_seconds
        self._event_reporter = event_reporter
        self._instrument_id = instrument_id
        self._watch_directory = watch_directory
        self._upload_mode = upload_mode
        self.counters = counters or WatcherCounters()
        self._on_tick = on_tick
        # "watching" normally. "waiting" while the watch folder is missing, in
        # which case `status_reason` says why and only this loop runs.
        self._status = status
        self._status_reason = status_reason
        # Returns the highest config revision this watcher has applied, sent
        # as `config_revision`. `None` leaves the field out (older callers).
        self._config_revision = config_revision
        # Called with the reply's `config_revision` (the server's latest) after
        # every successful heartbeat, so the runtime can fetch a new revision.
        self._on_config_revision = on_config_revision
        # Called once, from the loop's thread, when the server has answered
        # `DEREGISTERED_HEARTBEAT_THRESHOLD` heartbeats in a row with its "deregistered"
        # reply. The loop ends itself first (see `_note_heartbeat_failure`).
        self._on_deregistered = on_deregistered
        # The run of those replies. Shared with the other loops of the same watcher when
        # the supervisor passes one in; a loop built without one counts on its own.
        self._deregistered_replies = (
            deregistered_replies if deregistered_replies is not None else DeregisteredReplies()
        )

        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._start_time: float = 0.0
        # Track consecutive heartbeat failures so we can emit a
        # ``kind=heartbeat_recovered`` event on the first success after
        # an outage. Emitting *during* the outage would itself fail
        # (the network is the very thing that's down) so the recovery
        # event is the only reliable signal.
        self._consecutive_heartbeat_failures = 0
        self._first_failure_at: float | None = None
        # Whether this loop has ended itself because of that reply. See
        # `_note_heartbeat_failure`.
        self._deregistered = False

    def start(self) -> None:
        """Send an immediate heartbeat, then run periodic heartbeats in a thread.

        The synchronous startup beat is critical because ``start()`` is
        always called immediately before ``FileMonitor.start()`` runs the
        initial directory scan, which can block the main thread for
        several minutes on large or networked watch volumes. Without the
        immediate beat, the dashboard would see nothing for the full
        scan window plus up to one ``interval``, and the watcher would
        be indistinguishable from a hung process — especially painful on
        Windows where the service runs headless and the only liveness
        signal an operator has is what shows up in Data Hub.

        We also flush the event reporter on this initial tick so the
        ``WATCHER_STARTED`` event the runtime queued moments ago becomes
        visible right away rather than piggy-backing on the first
        loop-driven flush ~``interval`` seconds later.

        The run of "deregistered" replies is shared with the loops that came before this one
        (see `DeregisteredReplies`), so the startup beat can be the reply that reaches
        `DEREGISTERED_HEARTBEAT_THRESHOLD`. The loop has then ended itself and called
        `on_deregistered`, and ``start()`` returns at once: it flushes no events (they would
        get the same 404) and starts no thread. A caller that has more to start, such as
        `start_runtime`, checks for the stop before it starts it.
        """
        self._start_time = time.monotonic()
        self._stop_event.clear()
        # Synchronous startup beat + flush so the dashboard sees the
        # watcher come up before the (potentially long-running) initial
        # scan begins. ``_send_heartbeat`` and ``flush`` both swallow
        # network errors internally, so a startup with the API
        # unreachable still proceeds — the next loop tick will retry
        # and emit the standard ``heartbeat_recovered`` event when the
        # link comes back.
        self._send_heartbeat(status=self._status)
        if self._deregistered:
            return
        self._event_reporter.flush()
        self._thread = threading.Thread(target=self._run, daemon=True, name="heartbeat")
        self._thread.start()

    def set_status_reason(self, reason: str | None) -> None:
        """Change the ``status_reason`` sent from the next heartbeat on."""
        self._status_reason = reason

    def stop(self, *, send_stopped: bool = True, stop_reason: str | None = None) -> None:
        """Stop the loop and, unless *send_stopped* is false, send the final heartbeat.

        *stop_reason* is the `status_reason` of that heartbeat (see `send_final_heartbeat`).

        Both halves have no time limit: this waits as long as a tick in progress can take,
        and sends the final heartbeat with the client's usual timeout. A stop that has a
        deadline calls `stop_loop` and `send_final_heartbeat` itself, with the events sent
        in between (see `stop_runtime`). The config rebuild calls this with
        *send_stopped* false.
        """
        self.stop_loop()
        if send_stopped:
            self.send_final_heartbeat(stop_reason=stop_reason)

    def stop_loop(self, *, join_timeout: float | None = None) -> bool:
        """Stop the periodic heartbeats and wait for a tick in progress. Sends nothing.

        Returns whether the loop's thread has exited (`True` too when it never ran).

        A tick is a heartbeat request, which can run for tens of seconds, an event flush and
        an update check. The final "stopped" heartbeat must not overtake that tick's
        "watching" one, or the server ends on "watching". So with no *join_timeout* the wait
        is as long as a tick can take, and never drops below the production interval, which
        a short test override of the interval would otherwise shrink.

        A stop with a deadline passes a *join_timeout* in seconds. A tick that is still
        running after it is left behind: it is a daemon thread, and it ends with the
        process. If its request is slow, its "watching" heartbeat can reach the server
        after the "stopped" one, which is no worse than a watcher that was killed: the
        server marks the PC offline when no heartbeat follows. The two never report the same
        counts: each heartbeat takes the counts it sends out of `WatcherCounters`.
        """
        self._stop_event.set()
        if self._thread and self._thread.is_alive():
            if join_timeout is None:
                join_timeout = max(self._interval, HEARTBEAT_INTERVAL_SECONDS) + 5
            self._thread.join(timeout=join_timeout)
        return self.has_exited()

    def has_exited(self) -> bool:
        """Whether the loop's thread is gone: never started, or ended after a stop."""
        return self._thread is None or not self._thread.is_alive()

    def send_final_heartbeat(
        self,
        *,
        stop_reason: str | None = None,
        deadline: float | None = None,
        timeout_cap: tuple[float, float] = DEFAULT_TIMEOUT,
    ) -> None:
        """Send the final "stopped" heartbeat, so the server knows the watcher shut down
        gracefully rather than silently disappearing.

        A rebuild for a new config doesn't send it, because a new loop starts straight away
        and the watcher never actually stops.

        *stop_reason* is the `status_reason` of that heartbeat:
        `SYSTEM_SHUTDOWN_STATUS_REASON` when Windows is shutting down or restarting,
        `AUTO_UPDATE_STATUS_REASON` when the watcher stops to install an automatic
        update. The server then keeps the instrument's requested uploads queued for
        the watcher to upload once it starts again, instead of cancelling them as it
        does for any other stop.

        *deadline* (a `time.monotonic()` value) is when the request should be done. Its HTTP
        timeout is *timeout_cap*, the client's usual one unless told otherwise, cut down to
        fit before the deadline. A deadline that has passed only makes the request short: it
        is the one request that matters, so it is still sent. Without a *deadline* the
        client's usual timeout applies.
        """
        self._send_heartbeat(
            status="stopped",
            stop_reason=stop_reason,
            timeout=None if deadline is None else timeout_until(deadline, timeout_cap),
        )

    def _run(self) -> None:
        # Event.wait() returns True when set (stop requested) and False on timeout,
        # so the loop fires a tick every interval and exits immediately on stop.
        while not self._stop_event.wait(timeout=self._interval):
            self._tick()

    def _tick(self) -> None:
        # Heartbeat first, then flush events — the heartbeat tells the server
        # the watcher is alive, and flushing piggybacks on that liveness signal.
        self._send_heartbeat(status=self._status)
        if self._stop_event.is_set():
            # A stop came while the heartbeat was in flight. It sends the events and the final
            # heartbeat itself, whether it gave up on this tick (see `stop_loop`) or waited for
            # it. A flush here could send `watcher_stopped` out of order with no deadline, or
            # lose it at exit, and the updater could be run against a state database that is
            # closed, or even start an update during the stop.
            return
        self._event_reporter.flush()
        if self._on_tick is not None:
            self._on_tick()

    def _send_heartbeat(
        self,
        status: str = "watching",
        *,
        stop_reason: str | None = None,
        timeout: tuple[float, float] | None = None,
    ) -> None:
        # The counts leave the shared counters before the request is made and come back
        # if it fails, so a count added while the request is in flight is never wiped, a
        # count from a failed heartbeat goes out with the next one, and a heartbeat that
        # overlaps this one (see `stop_loop`) takes only what this one left.
        taken = self.counters.take()
        delivered = False
        try:
            payload = self._build_payload(status, counts=taken, stop_reason=stop_reason)
            try:
                response = self._client.send_heartbeat(self._watcher_id, payload, timeout=timeout)
            except (ApiError, Exception) as exc:
                logger.warning("Heartbeat failed: %s", exc)
                if self._consecutive_heartbeat_failures == 0:
                    self._first_failure_at = time.monotonic()
                self._consecutive_heartbeat_failures += 1
                if status != "stopped":
                    self._note_heartbeat_failure(exc)
                return
            delivered = True
        finally:
            if not delivered:
                self.counters.restore(taken)

        # Any success starts the count of "deregistered" replies again.
        self._deregistered_replies.reset()

        if self._consecutive_heartbeat_failures > 0:
            # Recovery — emit a single event covering the full
            # outage so the dashboard can correlate the gap with
            # whatever was happening on the network at the time.
            gap_seconds = (
                int(time.monotonic() - self._first_failure_at)
                if self._first_failure_at is not None
                else 0
            )
            self._event_reporter.report_error(
                "heartbeat_recovered",
                (
                    f"Heartbeat recovered after "
                    f"{self._consecutive_heartbeat_failures} consecutive failure(s)"
                ),
                consecutive_failures=self._consecutive_heartbeat_failures,
                gap_seconds=gap_seconds,
            )
            self._consecutive_heartbeat_failures = 0
            self._first_failure_at = None
        if self._on_config_revision is not None and status != "stopped":
            # Older servers leave `config_revision` out of the reply, so
            # anything but an int means "no revision".
            latest = getattr(response, "config_revision", None)
            try:
                self._on_config_revision(latest if isinstance(latest, int) else None)
            except Exception:
                logger.exception("Config revision callback failed")

    def _note_heartbeat_failure(self, exc: Exception) -> None:
        """Count a failed heartbeat towards the watcher having been deregistered.

        Only the server's "deregistered" reply counts (`ApiError.is_deregistered_reply`): a
        404 whose JSON body has the code `WATCHER_DEREGISTERED`. A plain `NOT_FOUND`, an HTML
        404, any other status and a network error say nothing about the registration, and any
        of them, like a success, starts the count again, so a bad deploy, a bad proxy or rows
        missing from the server's database can't stop a watcher for good by answering a few
        heartbeats wrong. The count is shared with the other loops of the watcher (see
        `DeregisteredReplies`).

        On the `DEREGISTERED_HEARTBEAT_THRESHOLD`-th reply in a row the loop ends itself, so
        that this tick flushes no events and runs no updater (both would get the same 404),
        and calls `on_deregistered` once. The final "stopped" heartbeat is the caller's to
        skip (`WatcherSupervisor.stop` does), and a failed one is not counted here.
        """
        if not (isinstance(exc, ApiError) and exc.is_deregistered_reply):
            self._deregistered_replies.reset()
            return
        in_a_row = self._deregistered_replies.add()
        if self._deregistered or in_a_row < DEREGISTERED_HEARTBEAT_THRESHOLD:
            return
        self._deregistered = True
        self._stop_event.set()
        if self._on_deregistered is not None:
            try:
                self._on_deregistered()
            except Exception:
                logger.exception("Deregistered callback failed")

    def _build_payload(
        self,
        status: str,
        *,
        counts: CountsTaken | None = None,
        stop_reason: str | None = None,
    ) -> dict[str, Any]:
        if counts is None:
            counts = CountsTaken()
        payload: dict[str, Any] = {
            "status": status,
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "instrument_id": self._instrument_id,
            "watcher_version": WATCHER_VERSION,
            "files_uploaded_since_last_heartbeat": counts.files_uploaded,
            "runs_reported_since_last_heartbeat": counts.runs_reported,
            "errors_since_last_heartbeat": counts.errors,
            "uptime_seconds": int(time.monotonic() - self._start_time),
        }
        # Both are left out while the watcher waits for its first settings (watcher 1.5.0).
        if self._watch_directory is not None:
            payload["watch_directory"] = self._watch_directory
        if self._upload_mode is not None:
            payload["upload_mode"] = self._upload_mode
        if status == "waiting" and self._status_reason:
            # The server caps `status_reason` at 500 characters.
            payload["status_reason"] = self._status_reason[:500]
        elif status == "stopped" and stop_reason:
            payload["status_reason"] = stop_reason
        if self._config_revision is not None:
            payload["config_revision"] = self._config_revision()
        return payload
