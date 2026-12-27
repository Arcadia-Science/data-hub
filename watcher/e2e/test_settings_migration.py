"""Moving the settings out of an old ``config.yaml``, at the first start of watcher 1.5.0.

A watcher before 1.5.0 kept its settings in the ``instrument:`` block of ``config.yaml`` and
pushed the file to Data Hub at each start. Watcher 1.5.0 keeps them in Data Hub and a record of
the applied ones in its state database. At its first start on such a PC it pushes the file once,
through the server's handling for older watchers, so an edit made on the PC while the watcher was
stopped is settled as before, then records the settings and saves ``config.yaml`` without them.

A scenario makes the PC look like one an older watcher ran: ``watcher(legacy_config=True)``
writes the settings into ``config.yaml``, or ``_make_legacy`` puts them back after a start and
removes the record, keeping the revision the older watcher would have applied. The rows of
table D in ``docs/developer/watcher.md`` are each a test here.
"""

from __future__ import annotations
import os
import time
from typing import Any

import pytest

from data_hub_shared.testing_proxy import FaultProxy
from data_hub_watcher.state import (
    APPLIED_CONFIG_META_KEY,
    LEGACY_CONFIG_REVISION_APPLIED_META_KEY,
    AppliedConfig,
)
from e2e_support.admin import Admin
from e2e_support.drivers import WatcherDriver
from e2e_support.factory import WatcherFactory
from e2e_support.files import write_file
from e2e_support.server import ServerView, WatcherRow

pytestmark = pytest.mark.e2e

# The routes of an old watcher's push, as the watcher calls them (the part after
# /api/v1/watchers/<id>/), and the one 1.5.0 sends settings to.
CHECKSUM_ROUTE = "config-checksum"
PUSH_ROUTE = "config"
FROM_PC_ROUTE = "config-revisions/from-pc"

# As patterns for the proxy, which searches the request path and query.
PUSH_PATH = r"/config$"


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _start(pc: WatcherDriver, server: ServerView) -> WatcherRow:
    """Start the watcher and wait until the server shows it watching."""
    pc.start()
    return server.wait_for_watcher_status(pc.watcher_id, "watching")


def _restart(pc: WatcherDriver, server: ServerView, starts: int) -> None:
    """Stop the watcher, start it again, and wait for its ``starts``-th ``watcher_started``."""
    assert pc.stop() == 0
    _start(pc, server)
    server.wait_for_events(pc.watcher_id, event_type="watcher_started", count=starts)


def _config_calls(proxy: FaultProxy, watcher_id: str) -> list[str]:
    """``METHOD route`` of each request sent to the watcher's config routes, oldest first."""
    prefix = f"/api/v1/watchers/{watcher_id}/"
    calls: list[str] = []
    for request in proxy.requests:
        path = request.path.split("?", 1)[0]
        if path.startswith(prefix) and path[len(prefix) :].startswith("config"):
            calls.append(f"{request.method} {path[len(prefix) :]}")
    return calls


def _history(admin: Admin, watcher_id: str) -> list[tuple[int, str, str]]:
    """``(number, source, status)`` of every revision, newest first."""
    return [(r["revision"], r["source"], r["status"]) for r in admin.config_revisions(watcher_id)]


def _record(pc: WatcherDriver) -> AppliedConfig:
    record = pc.applied_config()
    assert record is not None, "the watcher has no record of its settings"
    return record


def _settings_in_file(pc: WatcherDriver) -> bool:
    return "watch_directory" in pc.config_path.read_text(encoding="utf-8")


def _make_legacy(pc: WatcherDriver, *, applied: int, **changes: Any) -> None:
    """Make a PC that 1.5.0 has run look like one an older watcher ran, while it is stopped.

    The settings it runs, with ``changes``, go back into config.yaml (an edit made on the PC
    when ``changes`` are given), the record goes, and ``applied`` is the revision the older
    watcher kept as applied.
    """
    settings = {**_record(pc).settings, **changes}
    pc.write_legacy_config(pc.load_config(), settings)
    pc.state_execute("DELETE FROM meta WHERE key = ?", (APPLIED_CONFIG_META_KEY,))
    pc.state_execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
        (LEGACY_CONFIG_REVISION_APPLIED_META_KEY, str(applied)),
    )


# ---------------------------------------------------------------------------
# Table D
# ---------------------------------------------------------------------------


@pytest.mark.covers("migration.legacy_file->stripped", "event.config_synced->emitted")
def test_the_first_start_moves_the_settings_out_of_an_old_config_file(
    watcher: WatcherFactory, server: ServerView, admin: Admin, proxy: FaultProxy
) -> None:
    pc = watcher(legacy_config=True, file_patterns=["*.csv", "*.dat"])
    assert _settings_in_file(pc)
    assert admin.config_revisions(pc.watcher_id) == []

    _start(pc, server)

    # It pushed the file once, the way an older watcher did, which recorded the settings in
    # Data Hub as revision 1.
    calls = _config_calls(proxy, pc.watcher_id)
    assert calls[:2] == [f"GET {CHECKSUM_ROUTE}", f"PUT {PUSH_ROUTE}"]
    assert calls.count(f"PUT {PUSH_ROUTE}") == 1
    assert _history(admin, pc.watcher_id) == [(1, "pc", "applied")]
    first = admin.config_revision(pc.watcher_id, 1)
    assert first["settings"]["file_patterns"] == ["*.csv", "*.dat"]
    synced = server.wait_for_event(pc.watcher_id, event_type="config_synced")
    assert synced.details == {"trigger": "migration"}
    assert synced.message == "Config synced (trigger=migration)"

    # The PC keeps a record of them with the revision, and config.yaml no longer has them.
    record = _record(pc)
    assert (record.revision, record.unrecorded_reason) == (1, None)
    assert record.settings["file_patterns"] == ["*.csv", "*.dat"]
    assert not _settings_in_file(pc)
    config = pc.load_config()
    assert (config.watcher_id, config.instrument.id) == (pc.watcher_id, pc.instrument_id)

    # It watches with them.
    data = write_file(pc.watch_dir / "RUN1" / "a.dat", 300)
    server.wait_for_uploaded(pc.instrument_id, "RUN1", "RUN1/a.dat", content=data)

    # Later starts push nothing and send nothing.
    proxy.clear_log()
    _restart(pc, server, starts=2)
    assert [c for c in _config_calls(proxy, pc.watcher_id) if not c.startswith("GET")] == []
    assert _history(admin, pc.watcher_id) == [(1, "pc", "applied")]
    assert len(server.events(pc.watcher_id, event_type="config_synced")) == 1


@pytest.mark.covers("migration.offline_pc_edit->settled_by_push")
def test_an_edit_of_the_old_file_while_stopped_is_settled_by_the_push(
    watcher: WatcherFactory, server: ServerView, admin: Admin
) -> None:
    pc = watcher()
    _start(pc, server)
    assert pc.stop() == 0
    # An older watcher ran this PC and had applied revision 1, and someone added a pattern
    # to the file while it was stopped.
    _make_legacy(pc, applied=1, file_patterns=["*.csv", "*.txt"])

    _start(pc, server)

    # The push made the edit a new `pc` revision, applied, and the watcher recorded it.
    assert _history(admin, pc.watcher_id) == [(2, "pc", "applied"), (1, "pc", "applied")]
    second = admin.config_revision(pc.watcher_id, 2)
    assert second["settings"]["file_patterns"] == ["*.csv", "*.txt"]
    record = _record(pc)
    assert (record.revision, record.settings["file_patterns"]) == (2, ["*.csv", "*.txt"])
    assert not _settings_in_file(pc)

    # The edit is live.
    notes = write_file(pc.watch_dir / "RUN1" / "notes.txt", 300)
    server.wait_for_uploaded(pc.instrument_id, "RUN1", "RUN1/notes.txt", content=notes)


@pytest.mark.covers(
    "migration.pending_web_change->applied", "event.config_revision_applied->recorded"
)
def test_a_web_change_saved_while_the_old_watcher_was_stopped_wins_over_an_older_edit(
    watcher: WatcherFactory, server: ServerView, admin: Admin
) -> None:
    pc = watcher()
    _start(pc, server)
    assert pc.stop() == 0
    # Someone edited the old file an hour ago. Then an admin saved a change.
    _make_legacy(pc, applied=1, file_patterns=["*.csv", "*.dat"])
    an_hour_ago = time.time() - 3600
    os.utime(pc.config_path, (an_hour_ago, an_hour_ago))
    saved = admin.save_config_revision(
        pc.watcher_id, pc.revision_settings(file_patterns=["*.csv", "*.txt"])
    )
    assert saved.status_code == 201, saved

    _start(pc, server)

    # The newer web change won and was applied before watching started. The PC's edit is kept
    # in the history, above it, as superseded.
    assert _history(admin, pc.watcher_id) == [
        (3, "pc", "superseded"),
        (2, "web", "applied"),
        (1, "pc", "applied"),
    ]
    server.wait_for_revision_applied(pc.watcher_id, 2)
    record = _record(pc)
    assert (record.revision, record.settings["file_patterns"]) == (2, ["*.csv", "*.txt"])
    assert not _settings_in_file(pc)


@pytest.mark.covers(
    "migration.no_server_revision->revision_1_created", "event.config_sync_failed->emitted"
)
def test_when_the_push_fails_the_settings_are_sent_as_revision_1(
    watcher: WatcherFactory, server: ServerView, admin: Admin, proxy: FaultProxy
) -> None:
    pc = watcher(legacy_config=True)

    with proxy.fault("status", path=PUSH_PATH, method="PUT", status=503):
        _start(pc, server)

    # The push failed and said so.
    failed = server.wait_for_event(pc.watcher_id, event_type="error", kind="config_sync_failed")
    assert failed.message.startswith("Could not push config to API")
    assert server.watcher(pc.watcher_id).config_yaml is None

    # Data Hub had no revisions, so the watcher sent the settings as revision 1 and applied it.
    assert f"POST {FROM_PC_ROUTE}" in _config_calls(proxy, pc.watcher_id)
    assert _history(admin, pc.watcher_id) == [(1, "pc", "applied")]
    first = admin.config_revision(pc.watcher_id, 1)
    assert first["settings"]["watch_directory"] == str(pc.watch_dir)
    record = _record(pc)
    assert (record.revision, record.unrecorded_reason) == (1, None)
    assert not _settings_in_file(pc)


@pytest.mark.covers(
    "migration.server_refused->runs_on_local_settings", "event.settings_not_recorded->emitted"
)
def test_settings_data_hub_refuses_still_run_and_are_reported(
    watcher: WatcherFactory, server: ServerView, admin: Admin, proxy: FaultProxy
) -> None:
    # A named group in the Python style. The watcher can run it, but Data Hub's JavaScript
    # can't read it, so Data Hub refuses the settings.
    pc = watcher(legacy_config=True, run_pattern=r"^(?P<run>[^/]+)/")

    _start(pc, server)

    # Data Hub refused them and has no revision. The watcher says so and runs them anyway.
    event = server.wait_for_event(pc.watcher_id, event_type="error", kind="settings_not_recorded")
    assert admin.config_revisions(pc.watcher_id) == []
    record = _record(pc)
    assert record.revision is None
    assert record.unrecorded_reason
    assert event.details["reason"] == record.unrecorded_reason
    assert record.settings["run_detection"]["pattern"] == r"^(?P<run>[^/]+)/"
    assert not _settings_in_file(pc)

    data = write_file(pc.watch_dir / "RUN1" / "a.csv", 300)
    server.wait_for_uploaded(pc.instrument_id, "RUN1", "RUN1/a.csv", content=data)

    # A restart doesn't send them again.
    proxy.clear_log()
    _restart(pc, server, starts=2)
    assert f"POST {FROM_PC_ROUTE}" not in _config_calls(proxy, pc.watcher_id)
    assert admin.config_revisions(pc.watcher_id) == []


@pytest.mark.covers("migration.revision_not_recorded->retried_next_start")
def test_settings_that_could_not_be_sent_are_sent_at_the_next_start(
    watcher: WatcherFactory, server: ServerView, admin: Admin, proxy: FaultProxy
) -> None:
    pc = watcher(legacy_config=True)

    # Every config route fails at the first start. Heartbeats still get through.
    config_routes = rf"/watchers/{pc.watcher_id}/config"
    with proxy.fault("status", path=config_routes, status=503):
        _start(pc, server)
        server.wait_for_event(pc.watcher_id, event_type="error", kind="config_sync_failed")

        # It watches with the file's settings, keeps a record of them without a revision,
        # and strips the file.
        record = _record(pc)
        assert (record.revision, record.unrecorded_reason) == (None, None)
        assert not _settings_in_file(pc)
        assert admin.config_revisions(pc.watcher_id) == []
        assert pc.stop() == 0

    # The next start sends them and records the revision.
    _start(pc, server)
    assert _history(admin, pc.watcher_id) == [(1, "pc", "applied")]
    assert _record(pc).revision == 1


@pytest.mark.covers("migration.crash_after_store->strip_only")
def test_a_file_that_still_has_the_settings_next_to_a_record_is_only_stripped(
    watcher: WatcherFactory, server: ServerView, admin: Admin, proxy: FaultProxy
) -> None:
    pc = watcher()
    _start(pc, server)
    assert pc.stop() == 0
    record = _record(pc)
    # The watcher stopped after it stored the record and before it saved config.yaml without
    # the settings, so the file still has them.
    pc.write_legacy_config(pc.load_config(), record.settings)
    proxy.clear_log()

    _start(pc, server)
    server.wait_for_events(pc.watcher_id, event_type="watcher_started", count=2)

    # It only stripped the file: nothing was pushed or sent, and the history is unchanged.
    assert not _settings_in_file(pc)
    calls = _config_calls(proxy, pc.watcher_id)
    assert f"PUT {PUSH_ROUTE}" not in calls
    assert f"GET {CHECKSUM_ROUTE}" not in calls
    assert f"POST {FROM_PC_ROUTE}" not in calls
    assert _history(admin, pc.watcher_id) == [(1, "pc", "applied")]
    assert _record(pc) == record
    pushes = [
        e
        for e in server.events(pc.watcher_id, event_type="config_synced")
        if "trigger" in e.details
    ]
    assert pushes == []
