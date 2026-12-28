"""Config revisions: settings changed in Data Hub or on the PC, applied by the running watcher.

The real watcher runs from a ``uv tool`` install, and every scenario drives it from outside:
revisions an admin saves through the REST routes, changes made on the PC with the real
``config edit``, and faults the proxy puts on the config routes. What each test checks is what
the server holds (the watcher row, the revision history, the events) and what the PC ends up
with (the watcher's record of the settings it applied, in the state database).

From watcher 1.5.0 the settings live in Data Hub, and ``config.yaml`` says only how to reach
it. The ``watcher`` fixture sends the settings as revision 1, as ``init`` does, and the first
start applies them. Moving the settings out of an older ``config.yaml`` is in
``test_settings_migration.py``.

The behavior under test lives in ``WatcherSupervisor`` (``runtime.py``:
``apply_config_revision``, the in-process rebuild, the waiting state), in ``config edit``
(``cli.py``) and, on the server, in ``lib/api/watcher-config/revisions.ts``. An admin can save
a revision only after the watcher has sent a heartbeat, because the server needs to know its
version. ``_start`` waits for the first heartbeat.
"""

from __future__ import annotations
import json
import re
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, cast

import pytest

from data_hub_shared.testing_proxy import FaultProxy
from data_hub_watcher.constants import NO_SETTINGS_STATUS_REASON, ConfigEditExit
from data_hub_watcher.runtime import NO_SETTINGS_REASON
from e2e_support.admin import Admin
from e2e_support.drivers import EditAnswers, RunDetection, WatcherDriver
from e2e_support.factory import WatcherFactory
from e2e_support.files import payload, write_file
from e2e_support.server import ServerView, WatcherRow
from e2e_support.waiting import stays_true, wait_until

pytestmark = pytest.mark.e2e

# Where the watcher keeps a revision result the server hasn't received yet (state.py).
UNSENT_RESULT_KEY = "config_revision_unsent_result"

# Config routes, as the watcher calls them (the part after /api/v1/watchers/<id>/).
PUSH_ROUTE = "config"
LATEST_ROUTE = "config-revisions/latest"

# Routes as patterns for the proxy, which searches the request path and query: the one that
# takes a revision's verdict, the one the watcher fetches the latest revision from, and the
# one `config edit` sends a change to.
RESULT_PATH = r"/config-revisions/\d+/result$"
LATEST_PATH = r"/config-revisions/latest$"
FROM_PC_PATH = r"/config-revisions/from-pc$"


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _start(pc: WatcherDriver, server: ServerView) -> WatcherRow:
    """Start the watcher and wait until the server shows it watching.

    By then it has sent its first heartbeat, so the server knows its version and an admin may
    edit its config.
    """
    pc.start()
    return server.wait_for_watcher_status(pc.watcher_id, "watching")


def _settings_on_pc(pc: WatcherDriver) -> dict[str, Any]:
    """The settings the watcher applied, from its record in the state database."""
    record = pc.applied_config()
    assert record is not None, "the watcher has no record of applied settings"
    return record.settings


# The text of a `watcher_started` event starts with the role of the process, which the driver
# knows: "Watcher" for `data-hub-watcher watch`, "Service" for the Windows service.
def _is_start_message(pc: WatcherDriver, message: str) -> bool:
    """Whether ``message`` is the one of a plain start."""
    return message.startswith(pc.started_prefix)


def _is_restart_message(pc: WatcherDriver, message: str, revision: int) -> bool:
    """Whether ``message`` is the one of a rebuild for this config revision, in the same process."""
    pattern = rf"{re.escape(pc.restarted_prefix)}.+ with config revision {revision}"
    return re.fullmatch(pattern, message) is not None


def _running_pid(pc: WatcherDriver) -> int:
    """The pid of the running watcher. Compare it later to see that no new process was made."""
    pid = pc.pid
    assert pid is not None, "the watcher is not running"
    return pid


def _config_calls(proxy: FaultProxy, watcher_id: str) -> list[str]:
    """``METHOD route`` of each request sent to the watcher's config routes, oldest first.

    The route is the part after ``/api/v1/watchers/<id>/``, so a fetch of the latest revision
    reads ``GET config-revisions/latest`` and a push of an old config.yaml ``PUT config``.
    """
    prefix = f"/api/v1/watchers/{watcher_id}/"
    calls: list[str] = []
    for request in proxy.requests:
        path = request.path.split("?", 1)[0]
        if path.startswith(prefix) and path[len(prefix) :].startswith("config"):
            calls.append(f"{request.method} {path[len(prefix) :]}")
    return calls


def _unsent_result(pc: WatcherDriver) -> dict[str, Any] | None:
    """The revision result the watcher has kept because the server hasn't received it."""
    rows = pc.state_query("SELECT value FROM meta WHERE key = ?", (UNSENT_RESULT_KEY,))
    return json.loads(rows[0][0]) if rows else None


def _pending_upload_paths(pc: WatcherDriver) -> list[str]:
    rows = pc.state_query("SELECT relative_path FROM pending_uploads ORDER BY rowid")
    return [str(row[0]) for row in rows]


def _wait_for_from_pc(proxy: FaultProxy) -> None:
    """Wait until `config edit` has sent its change, which a ``hold`` fault keeps."""
    proxy.wait_for_request(
        lambda r: r.method == "POST" and re.search(FROM_PC_PATH, r.path) is not None, 60
    )


class Revisions:
    """What an admin sees and does with one watcher's config history."""

    def __init__(self, admin: Admin, server: ServerView, watcher_id: str) -> None:
        self.admin = admin
        self.server = server
        self.watcher_id = watcher_id

    def history(self) -> list[tuple[int, str, str]]:
        """``(number, source, status)`` of every revision, newest first."""
        return [
            (r["revision"], r["source"], r["status"])
            for r in self.admin.config_revisions(self.watcher_id)
        ]

    def save(self, settings: dict[str, Any]) -> dict[str, Any]:
        """Save ``settings`` as a new revision based on the latest one, and return it."""
        result = self.admin.save_config_revision(self.watcher_id, settings)
        assert result.status_code == 201, result
        return cast("dict[str, Any]", result.body)

    def wait_for(self, number: int, status: str, timeout: float = 30.0) -> dict[str, Any]:
        """Wait until the revision has this status and return it."""

        def reached() -> dict[str, Any] | None:
            matches = [
                r for r in self.admin.config_revisions(self.watcher_id) if r["revision"] == number
            ]
            return matches[0] if matches and matches[0]["status"] == status else None

        return wait_until(
            reached,
            timeout,
            lambda: f"history: {self.history()}\n{self.server.dump(self.watcher_id)}",
            what=f"config revision {number} to be {status!r}",
        )


def _wait_for_row(
    server: ServerView, watcher_id: str, what: str, check: Any, timeout: float = 30.0
) -> WatcherRow:
    """Wait until ``check(row)`` is true for the watcher's row and return the row."""

    def found() -> WatcherRow | None:
        row = server.watcher(watcher_id)
        return row if check(row) else None

    return wait_until(found, timeout, lambda: server.dump(watcher_id), what=what)


# ---------------------------------------------------------------------------
# Revisions from the web app
# ---------------------------------------------------------------------------


@pytest.mark.covers("config.revision->editable_after_first_heartbeat")
def test_a_watcher_can_be_edited_from_the_web_once_its_first_heartbeat_reports_its_version(
    watcher: WatcherFactory, server: ServerView, admin: Admin
) -> None:
    """The server edits only watchers that report a version supporting config revisions."""
    pc = watcher()
    revisions = Revisions(admin, server, pc.watcher_id)
    settings = pc.revision_settings(upload_mode="manual")

    # Registered, but no heartbeat yet, so the server doesn't know its version.
    refused = admin.save_config_revision(pc.watcher_id, settings, base_revision=None)
    assert refused.status_code == 409, refused
    assert refused.body["error"]["details"]["reason"] == "watcher_update_required"

    # A version from before config revisions is refused the same way.
    server.execute("UPDATE watchers SET watcher_version = '1.3.0' WHERE id = %s", (pc.watcher_id,))
    refused = admin.save_config_revision(pc.watcher_id, settings, base_revision=None)
    assert refused.status_code == 409, refused
    assert refused.body["error"]["details"]["watcher_version"] == "1.3.0"

    # The settings `init` sent are there, waiting for the watcher.
    assert revisions.history() == [(1, "pc", "pending")]

    # The first heartbeat of the real watcher reports its version, and then the admin may edit.
    _start(pc, server)
    created = revisions.save(settings)
    assert (created["revision"], created["status"]) == (2, "pending")
    revisions.wait_for(2, "applied")


@pytest.mark.covers(
    "config.revision->applied",
    "event.config_revision_applied->recorded",
    "event.watcher_started->emitted",
)
def test_an_admin_revision_is_applied_by_rebuilding_in_the_same_process(
    watcher: WatcherFactory,
    server: ServerView,
    admin: Admin,
    proxy: FaultProxy,
    watch_dir: Path,
    instrument_id: str,
) -> None:
    pc = watcher()
    revisions = Revisions(admin, server, pc.watcher_id)
    _start(pc, server)
    pid = _running_pid(pc)
    proxy.clear_log()

    # An admin switches the instrument to manual uploads and adds a file pattern.
    changed = pc.revision_settings(upload_mode="manual", file_patterns=["*.csv", "*.txt"])
    created = revisions.save(changed)
    assert (created["revision"], created["status"], created["source"]) == (2, "pending", "web")

    # The next heartbeat reply carries the number; the watcher fetches the revision, applies it
    # and reports the result.
    revisions.wait_for(2, "applied")
    record = pc.applied_config()
    assert record is not None and record.revision == 2
    applied = record.settings
    assert (applied["upload_mode"], applied["file_patterns"]) == ("manual", ["*.csv", "*.txt"])
    assert f"GET {LATEST_ROUTE}" in _config_calls(proxy, pc.watcher_id)
    assert any(
        r.method == "POST" and r.path.endswith("/config-revisions/2/result") for r in proxy.requests
    )

    # It took effect by rebuilding inside the same process: no stop, no restart.
    started = server.wait_for_event(
        pc.watcher_id, event_type="watcher_started", message_contains="with config revision 2"
    )
    assert _is_restart_message(pc, started.message, 2), started.message
    assert len(server.events(pc.watcher_id, event_type="watcher_started")) == 2
    assert server.events(pc.watcher_id, event_type="watcher_stopped") == []
    assert "stopped" not in [b.status for b in server.heartbeats(pc.watcher_id)]
    assert pc.pid == pid
    assert "Applying config revision 2" in pc.log_text()

    # The server recorded the result. Nothing was pushed back, and config.yaml has no settings.
    server.wait_for_revision_applied(pc.watcher_id, 2)
    assert f"PUT {PUSH_ROUTE}" not in _config_calls(proxy, pc.watcher_id)
    assert "watch_directory" not in pc.config_path.read_text(encoding="utf-8")
    assert revisions.history() == [(2, "web", "applied"), (1, "pc", "applied")]

    # The heartbeat reports the applied revision. Clear it on the server so the next
    # heartbeat has to put it back.
    server.execute(
        "UPDATE watchers SET applied_config_revision = NULL WHERE id = %s", (pc.watcher_id,)
    )
    row = _wait_for_row(
        server,
        pc.watcher_id,
        "a heartbeat to report the applied revision",
        lambda r: r.applied_config_revision == 2,
    )
    assert row.config_revision == 2
    wait_until(
        lambda: server.heartbeats(pc.watcher_id)[-1].upload_mode == "manual",
        30,
        what="heartbeats to report the new upload mode",
    )

    # The rebuilt watcher runs the new settings: a .txt file now matches, and manual mode
    # leaves it detected instead of uploading it.
    write_file(watch_dir / "RUN1" / "notes.txt", 300)
    server.wait_for_file(instrument_id, "RUN1", "RUN1/notes.txt", status="detected")

    # Saving on top of a revision the admin hadn't seen is refused.
    stale = admin.save_config_revision(pc.watcher_id, changed, base_revision=1)
    assert stale.status_code == 409, stale
    assert stale.body["error"]["details"] == {"reason": "stale_revision", "latest_revision": 2}


@pytest.mark.covers("config.revision->applied_at_start", "event.config_revision_applied->recorded")
def test_a_revision_saved_while_stopped_is_applied_before_watching_starts(
    watcher: WatcherFactory,
    server: ServerView,
    admin: Admin,
    watch_dir: Path,
    instrument_id: str,
) -> None:
    pc = watcher()
    revisions = Revisions(admin, server, pc.watcher_id)
    _start(pc, server)
    assert pc.stop() == 0

    # An admin saves a change while the watcher is off, and a .json file is waiting in the folder.
    revisions.save(pc.revision_settings(file_patterns=["*.csv", "*.json"]))
    write_file(watch_dir / "RUN1" / "waiting.json", 300, mtime=time.time() - 3600)

    _start(pc, server)

    # The start applied it, and the first runtime already ran the new config: the file the
    # new pattern picks out was found by the first scan.
    revisions.wait_for(2, "applied")
    assert revisions.history() == [(2, "web", "applied"), (1, "pc", "applied")]
    assert _settings_on_pc(pc)["file_patterns"] == ["*.csv", "*.json"]
    server.wait_for_file(instrument_id, "RUN1", "RUN1/waiting.json", status="detected")

    # There was no rebuild: the watcher announces a plain start, after the revision was applied.
    started = server.wait_for_events(pc.watcher_id, event_type="watcher_started", count=2)[-1]
    assert _is_start_message(pc, started.message), started.message
    applied = server.wait_for_revision_applied(pc.watcher_id, 2)
    assert applied.id < started.id
    assert not any("with config revision" in e.message for e in server.events(pc.watcher_id))
    assert pc.is_running()


@pytest.mark.covers(
    "config.revision->applied_while_waiting",
    "event.watch_directory_unavailable->emitted",
    "event.watcher_started->emitted",
)
def test_a_revision_that_fixes_the_folder_ends_the_waiting_without_a_restart(
    watcher: WatcherFactory,
    server: ServerView,
    admin: Admin,
    tmp_path: Path,
    watch_dir: Path,
    instrument_id: str,
) -> None:
    # The folder in the settings doesn't exist, so the watcher starts waiting.
    unplugged = tmp_path / "unplugged"
    pc = watcher(watch_dir=unplugged, create_watch_dir=False)
    revisions = Revisions(admin, server, pc.watcher_id)
    pc.start()
    pid = _running_pid(pc)
    waiting = server.wait_for_watcher_status(pc.watcher_id, "waiting")
    assert "watch_directory not found" in (waiting.status_reason or "")
    unavailable = server.wait_for_event(
        pc.watcher_id, event_type="error", kind="watch_directory_unavailable"
    )
    assert str(unplugged) in unavailable.message
    # It still applied the settings `init` sent, so the admin has a revision to build on.
    assert revisions.history() == [(1, "pc", "applied")]

    # An admin points it at a folder that exists.
    revisions.save(pc.revision_settings(watch_directory=str(watch_dir)))

    revisions.wait_for(2, "applied")
    row = server.wait_for_watcher_status(pc.watcher_id, "watching")
    assert row.status_reason is None
    assert _settings_on_pc(pc)["watch_directory"] == str(watch_dir)
    assert pc.pid == pid
    resumed = server.wait_for_event(
        pc.watcher_id, event_type="watcher_started", message_contains="with config revision 2"
    )
    assert _is_restart_message(pc, resumed.message, 2), resumed.message
    assert server.events(pc.watcher_id, event_type="watcher_stopped") == []

    # It watches the new folder.
    data = write_file(watch_dir / "RUN1" / "a.csv", 300)
    server.wait_for_uploaded(instrument_id, "RUN1", "RUN1/a.csv", content=data)


@pytest.mark.covers(
    "config.revision->rejected_missing_folder", "event.config_revision_rejected->recorded"
)
def test_a_revision_whose_folder_is_missing_is_rejected_and_not_fetched_again(
    watcher: WatcherFactory, server: ServerView, admin: Admin, proxy: FaultProxy, tmp_path: Path
) -> None:
    pc = watcher()
    revisions = Revisions(admin, server, pc.watcher_id)
    _start(pc, server)
    config_before = pc.config_path.read_bytes()
    settings_before = _settings_on_pc(pc)
    missing = tmp_path / "not-there"
    proxy.clear_log()

    revisions.save(pc.revision_settings(watch_directory=str(missing)))

    # The watcher checked the folder, which only it can do, and rejected the revision with a reason.
    rejected = revisions.wait_for(2, "rejected")
    assert "watch_directory not found" in rejected["status_reason"]
    assert str(missing) in rejected["status_reason"]
    event = server.wait_for_event(
        pc.watcher_id, event_type="error", kind="config_revision_rejected"
    )
    assert event.details["revision"] == 2
    assert event.details["reason"] == rejected["status_reason"]
    assert event.message.startswith("Rejected config revision 2: ")

    # It keeps running with the old settings, untouched.
    assert pc.config_path.read_bytes() == config_before
    assert _settings_on_pc(pc) == settings_before
    assert pc.is_running()
    assert server.watcher(pc.watcher_id).status == "watching"
    assert len(server.events(pc.watcher_id, event_type="watcher_started")) == 1
    row = server.watcher(pc.watcher_id)
    assert (row.config_revision, row.applied_config_revision) == (2, 1)

    # The heartbeats keep announcing revision 2, but it was seen, so it isn't fetched again.
    def fetches() -> int:
        return _config_calls(proxy, pc.watcher_id).count(f"GET {LATEST_ROUTE}")

    assert fetches() == 1
    server.wait_for_heartbeats(
        pc.watcher_id, count=2, after_id=server.last_heartbeat_id(pc.watcher_id)
    )
    assert fetches() == 1
    assert revisions.history()[0] == (2, "web", "rejected")


@pytest.mark.covers("config.revision->no_rebuild_when_unchanged")
def test_a_revision_equal_to_the_running_settings_is_applied_without_a_rebuild(
    watcher: WatcherFactory, server: ServerView, admin: Admin, proxy: FaultProxy, tmp_path: Path
) -> None:
    pc = watcher()
    revisions = Revisions(admin, server, pc.watcher_id)
    _start(pc, server)
    pid = _running_pid(pc)
    running = pc.revision_settings()
    config_before = pc.config_path.read_bytes()

    # The server refuses a save that changes nothing, so first get a revision rejected: after a
    # rejection, saving the settings the watcher kept is a change worth recording.
    unchanged = admin.save_config_revision(pc.watcher_id, running)
    assert unchanged.status_code == 400, unchanged
    revisions.save(pc.revision_settings(watch_directory=str(tmp_path / "not-there")))
    revisions.wait_for(2, "rejected")
    proxy.clear_log()
    revisions.save(running)

    revisions.wait_for(3, "applied")
    assert revisions.history() == [
        (3, "web", "applied"),
        (2, "web", "rejected"),
        (1, "pc", "applied"),
    ]
    server.wait_for_revision_applied(pc.watcher_id, 3)
    done = server.events(pc.watcher_id, event_type="config_synced", kind="config_revision_applied")
    assert [e.details["revision"] for e in done] == [1, 3]
    row = _wait_for_row(
        server,
        pc.watcher_id,
        "the applied revision to show",
        lambda r: r.applied_config_revision == 3,
    )
    assert row.config_revision == 3

    # No rebuild: one `watcher_started` event, no stop, the same process, the file untouched,
    # and no push.
    assert len(server.events(pc.watcher_id, event_type="watcher_started")) == 1
    assert server.events(pc.watcher_id, event_type="watcher_stopped") == []
    assert "stopped" not in [b.status for b in server.heartbeats(pc.watcher_id)]
    assert pc.pid == pid
    assert "Applying config revision 3" not in pc.log_text()
    assert pc.config_path.read_bytes() == config_before
    assert f"PUT {PUSH_ROUTE}" not in _config_calls(proxy, pc.watcher_id)


@pytest.mark.covers("config.revision->result_retried")
def test_a_revision_result_the_server_missed_is_sent_after_the_next_heartbeat(
    watcher: WatcherFactory, server: ServerView, admin: Admin, proxy: FaultProxy
) -> None:
    pc = watcher()
    revisions = Revisions(admin, server, pc.watcher_id)
    _start(pc, server)
    pid = _running_pid(pc)

    # The watcher applies a revision, but its result doesn't get through.
    with proxy.fault("status", path=RESULT_PATH, method="POST", status=503):
        revisions.save(pc.revision_settings(upload_mode="manual"))
        _wait_for_row(
            server,
            pc.watcher_id,
            "the heartbeat to report revision 2",
            lambda r: r.applied_config_revision == 2,
        )

        # It applied the revision, and kept the result because the server never got it.
        assert _settings_on_pc(pc)["upload_mode"] == "manual"
        assert admin.config_revision(pc.watcher_id, 2)["status"] == "pending"
        kept = wait_until(lambda: _unsent_result(pc), 15, what="the watcher to keep the result")
        assert kept == {"revision": 2, "status": "applied", "reason": None}
        assert pc.is_running()

    # Once the server is reachable again, the next heartbeat makes it send the result.
    revisions.wait_for(2, "applied")
    wait_until(lambda: _unsent_result(pc) is None, 15, what="the kept result to be cleared")
    server.wait_for_revision_applied(pc.watcher_id, 2)
    assert pc.pid == pid


@pytest.mark.covers("config.revision->result_retried")
def test_a_revision_result_the_server_missed_is_sent_after_a_restart(
    watcher: WatcherFactory, server: ServerView, admin: Admin, proxy: FaultProxy
) -> None:
    pc = watcher()
    revisions = Revisions(admin, server, pc.watcher_id)
    _start(pc, server)

    with proxy.fault("status", path=RESULT_PATH, method="POST", status=503):
        revisions.save(pc.revision_settings(upload_mode="manual"))
        _wait_for_row(
            server,
            pc.watcher_id,
            "the heartbeat to report revision 2",
            lambda r: r.applied_config_revision == 2,
        )
        wait_until(lambda: _unsent_result(pc), 15, what="the watcher to keep the result")
        # The PC is switched off before the server comes back.
        assert pc.stop() == 0

    # The result is still on the PC, and the server still thinks the change is pending.
    assert _unsent_result(pc) == {"revision": 2, "status": "applied", "reason": None}
    assert admin.config_revision(pc.watcher_id, 2)["status"] == "pending"

    # The next start sends it. Heartbeats are kept from getting through meanwhile, so it can
    # only be the start that does it, not the first heartbeat.
    with proxy.fault("status", path=r"/heartbeat$", method="POST", status=503):
        pc.start()
        revisions.wait_for(2, "applied")
        wait_until(lambda: _unsent_result(pc) is None, 15, what="the kept result to be cleared")
    server.wait_for_watcher_status(pc.watcher_id, "watching")
    assert revisions.history() == [(2, "web", "applied"), (1, "pc", "applied")]
    server.wait_for_revision_applied(pc.watcher_id, 2)
    assert _settings_on_pc(pc)["upload_mode"] == "manual"


@pytest.mark.covers(
    "config.folder_change->pending_uploads_cleared",
    "config.folder_change->queue_reverted",
    "event.upload_requests_cancelled->recorded",
)
def test_changing_the_watch_folder_drops_pending_uploads_and_reverts_the_queue(
    watcher: WatcherFactory,
    server: ServerView,
    admin: Admin,
    proxy: FaultProxy,
    tmp_path: Path,
    watch_dir: Path,
    instrument_id: str,
) -> None:
    pc = watcher()
    revisions = Revisions(admin, server, pc.watcher_id)
    new_dir = (tmp_path / "moved").resolve()
    new_dir.mkdir()
    _start(pc, server)

    # Uploads can't get a URL, and the queue can't be read, so a file stays unfinished on the
    # PC (a `pending_uploads` row) and a request for it stays queued on the server.
    with (
        proxy.fault("status", path=r"/request-upload-url$", method="POST", status=503),
        proxy.fault("status", path=r"/upload-queue$", method="GET", status=503),
    ):
        write_file(watch_dir / "RUN1" / "a.csv", 300)
        # The refused upload is reported at once, so the file is `upload_failed` (watcher 1.4.5).
        detected = server.wait_for_file(instrument_id, "RUN1", "RUN1/a.csv", status="upload_failed")
        wait_until(
            lambda: _pending_upload_paths(pc) == ["RUN1/a.csv"],
            15,
            what="the file to be a pending upload",
        )
        assert admin.request_upload(instrument_id, "RUN1", [detected.id]).status_code == 200
        queued = server.wait_for_file(
            instrument_id, "RUN1", "RUN1/a.csv", status="upload_requested"
        )
        assert queued.upload_requested_at is not None

        # An admin moves the watcher to another folder.
        moved_at = len(proxy.requests)
        revisions.save(pc.revision_settings(watch_directory=str(new_dir)))
        revisions.wait_for(2, "applied")

        # The watcher dropped the rows that point into the old folder.
        assert _pending_upload_paths(pc) == []
        assert _settings_on_pc(pc)["watch_directory"] == str(new_dir)

        # The server took the request back out of the queue when the watcher reported the
        # revision as applied, and said so. Nothing was pushed.
        reverted = server.wait_for_file(instrument_id, "RUN1", "RUN1/a.csv", status="detected")
        assert reverted.upload_requested_at is None
        cancelled = server.wait_for_event(
            pc.watcher_id, event_type="config_synced", kind="upload_requests_cancelled"
        )
        assert cancelled.details["cancelled_count"] == 1
        assert cancelled.details["previous_watch_directory"] == str(watch_dir)
        assert cancelled.details["watch_directory"] == str(new_dir)
        assert f"PUT {PUSH_ROUTE}" not in _config_calls(proxy, pc.watcher_id)

    # With the server reachable again, nothing is retried against the new folder. The new
    # runtime retries its pending uploads before it polls the queue, so once a poll got through,
    # a row or a request that had been left over would have been reported as a failed upload.
    applied_at = time.time()
    proxy.wait_for_request(
        lambda r: (
            r.method == "GET"
            and r.path.endswith("/upload-queue")
            and r.fault_mode is None
            and r.timestamp > applied_at
        ),
        30,
    )
    server.wait_for_heartbeats(
        pc.watcher_id, count=2, after_id=server.last_heartbeat_id(pc.watcher_id)
    )
    assert server.upload_queue(pc.watcher_id) == []
    left = server.file(instrument_id, "RUN1", "RUN1/a.csv", include_deleted=False)
    assert left is not None and left.status == "detected"
    since_move = [r.path.split("?")[0] for r in proxy.requests[moved_at:] if r.method == "POST"]
    assert not [p for p in since_move if p.endswith(("/upload-failures", "/request-upload-url"))]
    assert server.settled_events(pc, kind="pending_upload_missing") == []
    assert server.events(pc.watcher_id, kind="queued_file_missing") == []
    assert _pending_upload_paths(pc) == []

    # And the watcher works in the new folder.
    data = write_file(new_dir / "RUN2" / "b.csv", 300)
    server.wait_for_uploaded(instrument_id, "RUN2", "RUN2/b.csv", content=data)


@pytest.mark.covers(
    "config.scope_widened->report_only_scan", "upload.report->marks_the_files_it_will_upload"
)
def test_a_wider_scope_reports_old_files_without_uploading_them(
    watcher: WatcherFactory,
    server: ServerView,
    admin: Admin,
    watch_dir: Path,
    instrument_id: str,
) -> None:
    pc = watcher()
    revisions = Revisions(admin, server, pc.watcher_id)
    _start(pc, server)

    # A .csv is uploaded as usual. A .txt that has been in the folder for a while matches no
    # pattern yet, so the watcher ignores it.
    run = watch_dir / "RUN1"
    old = write_file(run / "old.txt", payload(300, seed=1), mtime=time.time() - 3600)
    data = write_file(run / "a.csv", 300)
    server.wait_for_uploaded(instrument_id, "RUN1", "RUN1/a.csv", content=data)
    assert server.file(instrument_id, "RUN1", "RUN1/old.txt") is None

    # An admin adds *.txt. The file is reported, but in auto mode it is not uploaded.
    revisions.save(pc.revision_settings(file_patterns=["*.csv", "*.txt"]))
    revisions.wait_for(2, "applied")
    old_row = server.wait_for_file(instrument_id, "RUN1", "RUN1/old.txt", status="detected")

    # A file written after the change follows upload_mode, which is auto.
    fresh = write_file(run / "new.txt", payload(300, seed=2))
    server.wait_for_uploaded(instrument_id, "RUN1", "RUN1/new.txt", content=fresh)
    stored = server.file(instrument_id, "RUN1", "RUN1/old.txt")
    assert stored is not None and stored.status == "detected"
    assert not server.object_exists(instrument_id, "RUN1", "old.txt")
    # The watcher didn't say it would upload it, so the server doesn't show it as waiting.
    assert stored.auto_upload_expected_at is None

    # It waits for someone to ask for it.
    assert admin.request_upload(instrument_id, "RUN1", [old_row.id]).status_code == 200
    server.wait_for_uploaded(instrument_id, "RUN1", "RUN1/old.txt", content=old)


# ---------------------------------------------------------------------------
# Changes made on the PC with `config edit`
# ---------------------------------------------------------------------------


@pytest.mark.covers(
    "config.pc_edit->applied_while_running", "event.config_revision_applied->recorded"
)
def test_an_edit_on_the_pc_is_applied_by_the_running_watcher_without_a_restart(
    watcher: WatcherFactory,
    server: ServerView,
    admin: Admin,
    proxy: FaultProxy,
    watch_dir: Path,
    instrument_id: str,
) -> None:
    pc = watcher()
    revisions = Revisions(admin, server, pc.watcher_id)
    _start(pc, server)
    pid = _running_pid(pc)
    proxy.clear_log()

    # Someone on the PC adds a file pattern and switches to manual uploads.
    result = pc.config_edit(EditAnswers(file_patterns=["*.csv", "*.txt"], upload_mode="manual"))

    # The command sent it as revision 2, waited, and says the watcher applied it.
    assert result.returncode == ConfigEditExit.APPLIED, result.output
    assert "Saved as revision 2" in result.stdout
    assert "The watcher applied revision 2." in result.stdout
    assert any(r.method == "POST" and re.search(FROM_PC_PATH, r.path) for r in proxy.requests)
    assert revisions.history() == [(2, "pc", "applied"), (1, "pc", "applied")]
    second = admin.config_revision(pc.watcher_id, 2)
    assert second["settings"]["file_patterns"] == ["*.csv", "*.txt"]
    assert second["created_by"] is None
    assert second["created_by_token"] is not None
    server.wait_for_revision_applied(pc.watcher_id, 2)

    # The same process rebuilt itself with the new settings, and config.yaml didn't change.
    assert pc.pid == pid
    started = server.wait_for_event(
        pc.watcher_id, event_type="watcher_started", message_contains="with config revision 2"
    )
    assert _is_restart_message(pc, started.message, 2), started.message
    assert server.events(pc.watcher_id, event_type="watcher_stopped") == []
    assert _settings_on_pc(pc)["upload_mode"] == "manual"
    assert "file_patterns" not in pc.config_path.read_text(encoding="utf-8")

    # A .txt file now matches, and manual mode leaves it detected.
    write_file(watch_dir / "RUN1" / "notes.txt", 300)
    server.wait_for_file(instrument_id, "RUN1", "RUN1/notes.txt", status="detected")

    # Running it again without changing anything sends nothing.
    again = pc.config_edit(EditAnswers())
    assert again.returncode == ConfigEditExit.APPLIED, again.output
    assert "Nothing changed, so nothing was sent to Data Hub." in again.stdout
    assert len(revisions.history()) == 2


@pytest.mark.covers("config.pc_edit->applied_at_start")
def test_an_edit_on_the_pc_while_the_watcher_is_stopped_is_applied_at_the_next_start(
    watcher: WatcherFactory, server: ServerView, admin: Admin
) -> None:
    pc = watcher()
    revisions = Revisions(admin, server, pc.watcher_id)
    _start(pc, server)
    assert pc.stop() == 0
    server.wait_for_watcher_status(pc.watcher_id, "stopped")

    result = pc.config_edit(EditAnswers(upload_mode="manual"))

    # It saved the change and didn't wait for a watcher that isn't running.
    assert result.returncode == ConfigEditExit.WATCHER_NOT_RUNNING, result.output
    assert "Saved as revision 2" in result.stdout
    assert "applies the change when it next starts" in " ".join(result.stdout.split())
    assert revisions.history() == [(2, "pc", "pending"), (1, "pc", "applied")]

    # The next start applies it before the monitor starts: a plain start, not a rebuild.
    _start(pc, server)
    revisions.wait_for(2, "applied")
    assert _settings_on_pc(pc)["upload_mode"] == "manual"
    started = server.wait_for_events(pc.watcher_id, event_type="watcher_started", count=2)[-1]
    assert _is_start_message(pc, started.message), started.message
    wait_until(
        lambda: server.heartbeats(pc.watcher_id)[-1].upload_mode == "manual",
        30,
        what="heartbeats to report the new upload mode",
    )


@pytest.mark.covers("config.pc_edit->rejected", "event.config_revision_rejected->recorded")
def test_an_edit_whose_folder_goes_before_the_watcher_applies_it_is_rejected(
    watcher: WatcherFactory,
    server: ServerView,
    admin: Admin,
    proxy: FaultProxy,
    tmp_path: Path,
) -> None:
    pc = watcher()
    revisions = Revisions(admin, server, pc.watcher_id)
    _start(pc, server)
    pid = _running_pid(pc)
    settings_before = _settings_on_pc(pc)
    soon_gone = (tmp_path / "soon-gone").resolve()
    soon_gone.mkdir()

    # `config edit` checks the folder, which exists. The proxy holds the change on its way to
    # Data Hub, and the folder goes meanwhile.
    with (
        ThreadPoolExecutor(max_workers=1) as pool,
        proxy.fault("hold", path=FROM_PC_PATH, method="POST", count=1) as change,
    ):
        edit = pool.submit(pc.config_edit, EditAnswers(watch_directory=soon_gone))
        _wait_for_from_pc(proxy)
        soon_gone.rmdir()
        change.release()
        result = edit.result(timeout=180)

    # The watcher rejected it with the reason, and the command says so.
    assert result.returncode == ConfigEditExit.REJECTED, result.output
    assert "The watcher rejected revision 2" in result.stderr
    assert "watch_directory not found" in result.stderr
    rejected = revisions.wait_for(2, "rejected")
    assert "watch_directory not found" in rejected["status_reason"]
    event = server.wait_for_event(
        pc.watcher_id, event_type="error", kind="config_revision_rejected"
    )
    assert event.details["revision"] == 2

    # It keeps running with its old settings.
    assert pc.pid == pid
    assert _settings_on_pc(pc) == settings_before
    assert server.watcher(pc.watcher_id).status == "watching"
    assert len(server.events(pc.watcher_id, event_type="watcher_started")) == 1


@pytest.mark.covers("config.pc_edit->stale_base")
def test_an_edit_on_the_pc_based_on_an_old_revision_is_refused(
    watcher: WatcherFactory, server: ServerView, admin: Admin, proxy: FaultProxy
) -> None:
    pc = watcher()
    revisions = Revisions(admin, server, pc.watcher_id)
    _start(pc, server)

    # `config edit` starts from revision 1. While its change is on the way, an admin saves
    # revision 2.
    with (
        ThreadPoolExecutor(max_workers=1) as pool,
        proxy.fault("hold", path=FROM_PC_PATH, method="POST", count=1) as change,
    ):
        edit = pool.submit(pc.config_edit, EditAnswers(file_patterns=["*.csv", "*.dat"]))
        _wait_for_from_pc(proxy)
        revisions.save(pc.revision_settings(upload_mode="manual"))
        change.release()
        result = edit.result(timeout=180)

    # Data Hub refused the edit, so nothing was saved, and the command says why.
    assert result.returncode == ConfigEditExit.STALE_BASE, result.output
    message = " ".join(result.stderr.split())
    assert "Someone changed the settings while you were editing them" in message
    assert "(revision 2 is the latest now)" in message
    assert "Nothing was saved" in message
    revisions.wait_for(2, "applied")
    assert revisions.history() == [(2, "web", "applied"), (1, "pc", "applied")]
    assert _settings_on_pc(pc)["file_patterns"] == ["*.csv"]


@pytest.mark.covers("config.pc_edit->superseded_by_web")
def test_an_edit_on_the_pc_replaced_by_a_web_change_before_it_is_applied(
    watcher: WatcherFactory, server: ServerView, admin: Admin, proxy: FaultProxy
) -> None:
    pc = watcher()
    revisions = Revisions(admin, server, pc.watcher_id)
    _start(pc, server)

    # The watcher can't fetch revisions, so the PC's change waits. An admin saves another
    # change on top of it.
    with (
        ThreadPoolExecutor(max_workers=1) as pool,
        proxy.fault("status", path=LATEST_PATH, method="GET", status=503),
    ):
        edit = pool.submit(pc.config_edit, EditAnswers(file_patterns=["*.csv", "*.dat"]))
        revisions.wait_for(2, "pending", timeout=60)
        revisions.save(pc.revision_settings(upload_mode="manual"))
        result = edit.result(timeout=180)

    # The command says which revision replaced the PC's change.
    assert result.returncode == ConfigEditExit.SUPERSEDED, result.output
    assert "Revision 2 was replaced by revision 3 (a change saved in Data Hub)" in " ".join(
        result.stdout.split()
    )
    history = revisions.history()
    assert history[0][:2] == (3, "web")
    assert history[1:] == [(2, "pc", "superseded"), (1, "pc", "applied")]

    # With the route back, the watcher applies the admin's change, never the PC's.
    revisions.wait_for(3, "applied")
    settings = _settings_on_pc(pc)
    assert (settings["upload_mode"], settings["file_patterns"]) == ("manual", ["*.csv"])
    stays_true(
        lambda: revisions.history()[1] == (2, "pc", "superseded"),
        3,
        what="the superseded PC revision to stay unapplied",
    )


# ---------------------------------------------------------------------------
# A watcher with no settings
# ---------------------------------------------------------------------------


@pytest.mark.covers(
    "config.no_settings->waiting",
    "config.no_settings->watching_after_revision",
    "event.no_settings->emitted",
)
def test_a_watcher_with_no_settings_waits_until_config_edit_sends_them(
    watcher: WatcherFactory,
    server: ServerView,
    admin: Admin,
    watch_dir: Path,
    instrument_id: str,
) -> None:
    # The watcher is registered, and neither Data Hub nor the PC has settings for it, as
    # when Data Hub refused the ones `init` sent.
    pc = watcher(send_settings=False)
    revisions = Revisions(admin, server, pc.watcher_id)
    pc.start()
    pid = _running_pid(pc)

    waiting = server.wait_for_watcher_status(pc.watcher_id, "waiting")
    # The heartbeat sends a code, and the error event the sentence the console shows.
    assert waiting.status_reason == NO_SETTINGS_STATUS_REASON
    event = server.wait_for_event(pc.watcher_id, event_type="error", kind="no_settings")
    assert event.details["reason"] == NO_SETTINGS_REASON
    server.wait_for_heartbeats(
        pc.watcher_id, count=2, after_id=server.last_heartbeat_id(pc.watcher_id)
    )
    assert revisions.history() == []
    assert pc.applied_config() is None

    # Someone runs `config edit` on the PC, as the reason says. With nothing to start from,
    # every answer is typed.
    result = pc.config_edit(
        EditAnswers(
            watch_directory=watch_dir,
            file_patterns=["*.csv"],
            run_detection=RunDetection.TOP_SUBDIRECTORY,
            recursive=True,
            stability_period_seconds=1,
            upload_mode="auto",
        )
    )

    # The waiting watcher applied revision 1 and started watching, in the same process.
    assert result.returncode == ConfigEditExit.APPLIED, result.output
    assert "The watcher applied revision 1." in result.stdout
    assert revisions.history() == [(1, "pc", "applied")]
    row = server.wait_for_watcher_status(pc.watcher_id, "watching")
    assert row.status_reason is None
    assert pc.pid == pid
    assert _settings_on_pc(pc)["watch_directory"] == str(watch_dir)

    data = write_file(watch_dir / "RUN1" / "a.csv", payload(300, seed=3))
    server.wait_for_uploaded(instrument_id, "RUN1", "RUN1/a.csv", content=data)


# ---------------------------------------------------------------------------
# More about results and rebuilds
# ---------------------------------------------------------------------------


@pytest.mark.covers("config.rebuild_same_folder->pending_uploads_kept")
def test_a_rebuild_in_the_same_folder_keeps_the_pending_uploads(
    watcher: WatcherFactory,
    server: ServerView,
    admin: Admin,
    proxy: FaultProxy,
    watch_dir: Path,
    instrument_id: str,
) -> None:
    """Only a change of folder drops the pending uploads (the other half of that scenario)."""
    pc = watcher()
    revisions = Revisions(admin, server, pc.watcher_id)
    _start(pc, server)

    # An upload fails because no URL can be had, and stays pending.
    with proxy.fault("status", path=r"/request-upload-url$", method="POST", status=503):
        data = write_file(watch_dir / "RUN1" / "a.csv", 300)
        # The refused upload is reported at once, so the file is `upload_failed` (watcher 1.4.5).
        server.wait_for_file(instrument_id, "RUN1", "RUN1/a.csv", status="upload_failed")
        wait_until(
            lambda: _pending_upload_paths(pc) == ["RUN1/a.csv"],
            15,
            what="the file to be a pending upload",
        )

    # A revision that leaves the folder alone rebuilds the runtime, which retries the upload.
    revisions.save(pc.revision_settings(stability_period_seconds=2))
    revisions.wait_for(2, "applied")
    server.wait_for_uploaded(instrument_id, "RUN1", "RUN1/a.csv", content=data)
    wait_until(lambda: _pending_upload_paths(pc) == [], 15, what="the pending row to be cleared")
