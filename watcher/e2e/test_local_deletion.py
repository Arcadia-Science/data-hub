"""Deleting uploaded files from the instrument PC (watcher 1.6.0).

An admin sets an instrument's local file retention, and once a run has been quiet for that long
the watcher deletes its uploaded files, one at a time, each after the server compared the bytes
on the PC with S3. A mistake here destroys research data, so every scenario checks both sides:
what is left in the watch folder, and what the server recorded.

The server counts from the run's last activity, so a scenario uploads a run and then makes that
activity old (``ServerView.age_run``). The suite's PCs run as ``production``, where the watcher
may delete. The scenarios about the other environments say so themselves.

A check that something does *not* happen waits for more polls of the list
(``wait_for_polls``), so it takes as long as the watcher needs and no longer.
"""

from __future__ import annotations
import json
import os
import shutil
import stat
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any, Literal

import pytest

from data_hub_shared.testing_proxy import FaultProxy, RecordedRequest
from data_hub_watcher import testing_overrides
from e2e_support.admin import Admin
from e2e_support.drivers import WatcherDriver
from e2e_support.factory import WatcherFactory
from e2e_support.files import LARGE, SMALL, GrowingFile, make_readable, payload, write_file
from e2e_support.server import FileRow, LocalFileTally, ServerView
from e2e_support.waiting import wait_until

pytestmark = pytest.mark.e2e

RUN = "RUN001"
RETENTION_DAYS = 30
QUIET_DAYS = 40

# A file whose try settled nothing is tried again after ten polls, so the scenarios that wait for
# the second try poll every second.
FAST_POLLS = {testing_overrides.UPLOAD_POLL_INTERVAL_ENV_VAR: "1"}


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def start_watching(pc: WatcherDriver, server: ServerView) -> None:
    pc.start()
    server.wait_for_watcher_status(pc.watcher_id, "watching")


def upload_quiet_run(
    server: ServerView,
    pc: WatcherDriver,
    files: Mapping[str, bytes | int],
    *,
    run_id: str = RUN,
    days: float = QUIET_DAYS,
) -> dict[str, FileRow]:
    """Write a run, wait until all of it is uploaded, and make that ``days`` ago.

    Returns the server's row of each file by its name in the run folder.
    """
    contents = {
        name: write_file(pc.watch_dir / run_id / name, content) for name, content in files.items()
    }
    rows = {
        name: server.wait_for_uploaded(
            pc.instrument_id, run_id, f"{run_id}/{name}", content=content
        )
        for name, content in contents.items()
    }
    server.age_run(pc.instrument_id, run_id, days)
    return rows


def set_retention(
    admin: Admin,
    pc: WatcherDriver,
    mode: Literal["off", "dry_run", "delete"],
    *,
    days: int = RETENTION_DAYS,
) -> int:
    """Set the instrument's retention, and return the version of the policy."""
    saved = admin.set_local_retention(pc.instrument_id, mode, days=days).raise_for_status()
    return int(saved.body["policy_version"])


def file_row(server: ServerView, file_id: int) -> FileRow:
    [(instrument_id,)] = server.query(
        "SELECT r.instrument_id FROM files f JOIN instrument_runs r ON r.id = f.instrument_run_id "
        "WHERE f.id = %s",
        (file_id,),
    )
    rows = server.files(str(instrument_id), include_deleted=True)
    return next(row for row in rows if row.id == file_id)


def wait_for_copy(
    server: ServerView,
    pc: WatcherDriver,
    row: FileRow,
    state: str | None,
    reason: str | None = None,
    *,
    timeout: float = 60.0,
) -> FileRow:
    """Wait until the server says this happened to the file's copy on the PC."""

    def found() -> FileRow | None:
        now = file_row(server, row.id)
        return now if (now.local_state, now.local_kept_reason) == (state, reason) else None

    return wait_until(
        found,
        timeout,
        lambda: f"{server.dump(pc.watcher_id, pc.instrument_id)}\n{pc.log_tail()}",
        what=f"the copy of {row.relative_path} to be {state!r} ({reason})",
    )


def wait_for_tally(
    server: ServerView,
    pc: WatcherDriver,
    version: int,
    expected: LocalFileTally,
    *,
    dry_run: bool = False,
) -> None:
    """Wait until the counts of a policy version are exactly ``expected``."""
    wait_until(
        lambda: server.local_file_tally(pc.watcher_id, version, dry_run=dry_run) == expected,
        60,
        lambda: (
            f"tally: {server.local_file_tally(pc.watcher_id, version, dry_run=dry_run)}\n"
            f"{server.dump(pc.watcher_id, pc.instrument_id)}\n{pc.log_tail()}"
        ),
        what=f"the counts of policy version {version} to be {expected}",
    )


def deletion_requests(
    proxy: FaultProxy, action: Literal["list", "confirm", "results"]
) -> list[RecordedRequest]:
    """The requests the watcher made to one of the three deletion routes, oldest first."""
    return [
        r
        for r in proxy.requests
        if "/local-deletions/" in r.path and r.path.endswith(f"/{action}") and r.method == "POST"
    ]


def bodies(requests: list[RecordedRequest]) -> list[dict[str, Any]]:
    return [json.loads(r.body) for r in requests if r.body is not None]


def confirmed_ids(proxy: FaultProxy) -> list[int]:
    """The files the watcher asked to delete, in the order it asked."""
    return [int(r.path.split("/")[-2]) for r in deletion_requests(proxy, "confirm")]


def confirm_route(row: FileRow) -> str:
    return rf"/local-deletions/{row.id}/confirm$"


def wait_for_polls(proxy: FaultProxy, pc: WatcherDriver, count: int = 2) -> None:
    """Wait until the watcher has asked for the list ``count`` more times and got an answer."""
    before = len(deletion_requests(proxy, "list"))

    def polled() -> bool:
        lists = deletion_requests(proxy, "list")
        return len(lists) >= before + count and lists[before + count - 1].upstream_status == 200

    wait_until(polled, 60, pc.log_tail, what=f"{count} more poll(s) of the deletion list")


def wait_for_queue_polls(proxy: FaultProxy, pc: WatcherDriver, count: int) -> None:
    """Wait for ``count`` more polls of the upload queue. It is polled as often as the deletion
    list, so they show that a watcher that asks for no list had its chances to."""
    seen = len(proxy.requests)
    wait_until(
        lambda: sum("/upload-queue" in r.path for r in proxy.requests[seen:]) >= count,
        60,
        pc.log_tail,
        what=f"{count} poll(s) of the upload queue",
    )


def tree(folder: Path) -> set[str]:
    """Every file and folder below ``folder``."""
    return {p.relative_to(folder).as_posix() for p in folder.rglob("*")}


def wait_for_tree(pc: WatcherDriver, expected: set[str], timeout: float = 60.0) -> None:
    wait_until(
        lambda: tree(pc.watch_dir) == expected,
        timeout,
        lambda: f"on disk: {sorted(tree(pc.watch_dir))}\n{pc.log_tail()}",
        what=f"the watch folder to hold {sorted(expected)}",
    )


def saved_deletions(pc: WatcherDriver) -> list[tuple[str, str]]:
    """The watcher's own notes on local deletions, as ``(path, state)``."""
    return [
        (str(path), str(state))
        for path, state in pc.state_query(
            "SELECT relative_path, state FROM local_deletions ORDER BY relative_path"
        )
    ]


def remembered_paths(pc: WatcherDriver) -> set[str]:
    """Every path the watcher's state database knows a file at."""
    rows = pc.state_query(
        "SELECT relative_path FROM detected_files UNION "
        "SELECT relative_path FROM uploaded_files UNION "
        "SELECT relative_path FROM pending_uploads"
    )
    return {str(row[0]) for row in rows}


def wait_until_forgotten(pc: WatcherDriver, *paths: str) -> None:
    """Wait until the watcher remembers nothing about the paths and has no note left to settle."""
    wait_until(
        lambda: not remembered_paths(pc) & set(paths) and not saved_deletions(pc),
        30,
        lambda: f"{remembered_paths(pc)} {saved_deletions(pc)}\n{pc.log_tail()}",
        what=f"the watcher to forget {paths}",
    )


def records(server: ServerView, instrument_id: str) -> list[object]:
    """Every column of every file record, but the one that a dry run notes its check in."""
    rows = server.query(
        "SELECT to_jsonb(f) - 'local_checked_version' FROM files f "
        "JOIN instrument_runs r ON r.id = f.instrument_run_id "
        "WHERE r.instrument_id = %s ORDER BY f.id",
        (instrument_id,),
    )
    return [row[0] for row in rows]


def rows_at(server: ServerView, instrument_id: str, relative_path: str) -> list[FileRow]:
    """Every record of a path, oldest first. A path that was freed can have several."""
    return [
        row
        for row in server.files(instrument_id, include_deleted=True)
        if row.relative_path == relative_path
    ]


def wait_for_new_record(
    server: ServerView, pc: WatcherDriver, old: FileRow, content: bytes
) -> FileRow:
    """Wait until a file at the path of ``old`` has a record of its own and is uploaded."""
    path = str(old.relative_path)

    def found() -> FileRow | None:
        newest = rows_at(server, pc.instrument_id, path)[-1]
        return newest if newest.id != old.id else None

    new = wait_until(
        found,
        60,
        lambda: f"{server.dump(pc.watcher_id, pc.instrument_id)}\n{pc.log_tail()}",
        what=f"a record of its own for the new file at {path}",
    )
    uploaded = server.wait_for_uploaded(pc.instrument_id, old.run_id, path, content=content)
    assert uploaded.id == new.id
    return uploaded


def had_a_go(server: ServerView, row: FileRow) -> bool:
    """Whether the server told a watcher to delete the file."""
    [(confirmed_at,)] = server.query(
        "SELECT local_confirmed_at FROM files WHERE id = %s", (row.id,)
    )
    return confirmed_at is not None


def errors(server: ServerView, pc: WatcherDriver) -> list[str]:
    """The kinds of the error events, and any failed upload, including those the watcher had
    queued and not yet sent."""
    return [
        event.kind or event.event_type
        for event in server.settled_events(pc)
        if event.event_type in ("error", "upload_failed", "uploads_failed")
    ]


def puts(proxy: FaultProxy) -> int:
    """How many times anything was sent to the S3 stand-in."""
    return sum(r.method == "PUT" and "/api/local-s3/" in r.path for r in proxy.requests)


def retry_kept_file_now(server: ServerView, row: FileRow) -> None:
    """Make the day pass that the server waits before it lists a kept file again."""
    server.execute(
        "UPDATE files SET local_retry_after = now() - interval '1 minute' "
        "WHERE id = %s AND local_retry_after IS NOT NULL",
        (row.id,),
    )


# ---------------------------------------------------------------------------
# What the watcher does with the setting
# ---------------------------------------------------------------------------


@pytest.mark.covers("retention.off->nothing_checked")
def test_with_retention_off_no_file_is_looked_at(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy
) -> None:
    pc = watcher()
    start_watching(pc, server)
    row = upload_quiet_run(server, pc, {"a.csv": SMALL})["a.csv"]

    # The watcher keeps asking, and gets the mode `off` and no files.
    wait_for_polls(proxy, pc, 3)

    assert deletion_requests(proxy, "confirm") == []
    assert deletion_requests(proxy, "results") == []
    assert tree(pc.watch_dir) == {RUN, f"{RUN}/a.csv"}
    assert file_row(server, row.id).local_state is None
    # It states the folder that it reports in its heartbeats and that the upload came from.
    assert {body["watch_directory"] for body in bodies(deletion_requests(proxy, "list"))} == {
        str(pc.watch_dir)
    }
    [(running,)] = server.query(
        "SELECT running_watch_directory FROM watchers WHERE id = %s", (pc.watcher_id,)
    )
    assert running == str(pc.watch_dir)
    assert row.local_folder is not None


@pytest.mark.covers(
    "retention.dry_run->only_counted",
    "localfile.hashed->would_delete",
    "event.local_files_deleted->recorded",
    "event.local_files_kept->recorded",
    "event.local_retention_changed->recorded",
)
def test_a_dry_run_counts_the_files_and_changes_none_of_them(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin
) -> None:
    pc = watcher()
    start_watching(pc, server)
    rows = upload_quiet_run(
        server,
        pc,
        {"a.csv": SMALL, "raw/b.csv": LARGE, "changed.csv": SMALL, "gone.csv": SMALL},
    )
    # One file was changed after it was uploaded, and one is gone.
    write_file(pc.watch_dir / RUN / "changed.csv", payload(SMALL, seed=1))
    (pc.watch_dir / RUN / "gone.csv").unlink()
    on_disk = tree(pc.watch_dir)
    before = records(server, pc.instrument_id)

    version = set_retention(admin, pc, "dry_run")

    expected = LocalFileTally(2, SMALL + LARGE, {"changed": 1, "not_found": 1})
    wait_for_tally(server, pc, version, expected, dry_run=True)
    changed = server.wait_for_event(pc.watcher_id, event_type="local_retention_changed")
    assert changed.details["to"] == {"mode": "dry_run", "days": RETENTION_DAYS}
    # The files aren't listed again under the same policy, so nothing is counted twice.
    asked = len(deletion_requests(proxy, "confirm"))
    wait_for_polls(proxy, pc, 3)
    assert len(deletion_requests(proxy, "confirm")) == asked
    assert server.local_file_tally(pc.watcher_id, version, dry_run=True) == expected
    assert server.local_file_tally(pc.watcher_id, version) == LocalFileTally()

    # Nothing changed on the PC, in the records, or in what the watcher remembers.
    assert tree(pc.watch_dir) == on_disk
    assert records(server, pc.instrument_id) == before
    assert {f"{RUN}/{name}" for name in rows} <= remembered_paths(pc)
    assert saved_deletions(pc) == []
    # The watcher said it was a dry run each time, and never that it deleted anything.
    confirms = bodies(deletion_requests(proxy, "confirm"))
    assert {(c["dry_run"], c["dry_run_reason"]) for c in confirms} == {(True, None)}
    results = [r for b in bodies(deletion_requests(proxy, "results")) for r in b["results"]]
    assert [(r["file_id"], r["outcome"], r["dry_run"]) for r in results] == [
        (rows["gone.csv"].id, "not_found", True)
    ]


@pytest.mark.covers(
    "retention.delete->files_deleted",
    "localfile.hashed->deleted",
    "localfile.deleted->empty_folders_removed",
    "localfile.run_active->not_listed",
    "localpath.acknowledged->forgotten",
    "event.local_files_deleted->recorded",
)
def test_delete_mode_removes_the_files_and_the_folders_left_empty(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin
) -> None:
    pc = watcher()
    # A file the watcher doesn't collect, beside files it does.
    write_file(pc.watch_dir / "RUN002" / "notes.txt", b"mine")
    start_watching(pc, server)
    files = {"a.csv": SMALL, "raw/deep/b.csv": LARGE}
    first = upload_quiet_run(server, pc, files)
    second = upload_quiet_run(server, pc, {"raw/c.csv": SMALL}, run_id="RUN002")
    # This run is due only tomorrow.
    recent = upload_quiet_run(
        server, pc, {"d.csv": SMALL}, run_id="RUN003", days=RETENTION_DAYS - 1
    )

    version = set_retention(admin, pc, "delete")

    deleted = [*first.values(), *second.values()]
    for row in deleted:
        now = wait_for_copy(server, pc, row, "deleted")
        # Data Hub still has the file: only its copy on the PC is gone.
        assert (now.status, now.deleted_at, now.s3_key) == ("uploaded", None, row.s3_key)
    assert server.read_object(pc.instrument_id, RUN, "a.csv") == payload(SMALL)
    assert server.read_object(pc.instrument_id, RUN, "b.csv") == payload(LARGE)
    # The folders that held only deleted files are gone, and nothing else is.
    kept = {"RUN002", "RUN002/notes.txt", "RUN003", "RUN003/d.csv"}
    wait_for_tree(pc, kept)
    assert pc.watch_dir.is_dir()

    wait_until_forgotten(pc, *(str(row.relative_path) for row in deleted))
    wait_for_polls(proxy, pc)
    assert tree(pc.watch_dir) == kept
    assert file_row(server, recent["d.csv"].id).local_state is None
    assert recent["d.csv"].id not in confirmed_ids(proxy)
    assert server.local_file_tally(pc.watcher_id, version) == LocalFileTally(3, 2 * SMALL + LARGE)
    # Each file was hashed and asked about once, and a file that is gone is no failed upload.
    assert sorted(confirmed_ids(proxy)) == sorted(row.id for row in deleted)
    assert errors(server, pc) == []


@pytest.mark.covers("retention.batch_done->next_list_at_once")
def test_a_run_of_more_files_than_one_list_holds_is_worked_through_without_a_pause(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin
) -> None:
    pc = watcher()
    start_watching(pc, server)
    count = 23
    rows = upload_quiet_run(
        server, pc, {f"f{n:02}.csv": payload(SMALL, seed=n) for n in range(count)}
    )
    # Polls that are far apart, so a list that doesn't wait for the next one is easy to tell.
    pc.stop()
    poll = 15
    pc.write_env(overrides={testing_overrides.UPLOAD_POLL_INTERVAL_ENV_VAR: str(poll)})
    set_retention(admin, pc, "delete")
    proxy.clear_log()

    pc.start()

    for row in rows.values():
        wait_for_copy(server, pc, row, "deleted")
    assert tree(pc.watch_dir) == set()
    # The first list held 20 files, and the next one came right after the last of them.
    first, second = deletion_requests(proxy, "list")[:2]
    asked = [r.timestamp for r in deletion_requests(proxy, "confirm")]
    assert len(asked) == count
    assert sum(first.timestamp < at < second.timestamp for at in asked) == 20
    assert second.timestamp - asked[19] < poll


@pytest.mark.covers("retention.changed->batch_ended", "event.local_retention_changed->recorded")
def test_switching_retention_off_during_a_batch_stops_the_next_delete(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin
) -> None:
    pc = watcher()
    start_watching(pc, server)
    rows = upload_quiet_run(server, pc, {"a.csv": SMALL, "b.csv": SMALL, "c.csv": SMALL})
    # The files of a run are listed in the order the server stored them.
    first, second, third = sorted(rows.values(), key=lambda row: row.id)
    hold = proxy.add_fault("hold", path=confirm_route(second), count=1)

    set_retention(admin, pc, "delete")
    # The first file is deleted, and the watcher has just asked about the second.
    wait_until(lambda: hold.hits, 60, pc.log_tail, what="the confirm of the second file")
    assert not (pc.watch_dir / str(first.relative_path)).exists()
    set_retention(admin, pc, "off")
    hold.release()

    # The delete that had happened is still recorded, though its policy is no longer the one.
    wait_for_copy(server, pc, first, "deleted")
    wait_for_polls(proxy, pc)
    assert confirmed_ids(proxy) == [first.id, second.id]
    assert tree(pc.watch_dir) == {RUN, str(second.relative_path), str(third.relative_path)}
    for row in (second, third):
        assert file_row(server, row.id).local_state is None
        assert not had_a_go(server, row)
    changes = server.events(pc.watcher_id, event_type="local_retention_changed")
    assert [event.details["to"]["mode"] for event in changes] == ["delete", "off"]


@pytest.mark.covers("retention.outside_production->dry_run", "retention.opted_in->files_deleted")
def test_outside_production_nothing_is_deleted_unless_the_machine_opted_in(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin
) -> None:
    pc = watcher(environment="staging")
    start_watching(pc, server)
    row = upload_quiet_run(server, pc, {"a.csv": SMALL})["a.csv"]

    version = set_retention(admin, pc, "delete")

    would_delete = LocalFileTally(1, SMALL)
    wait_for_tally(server, pc, version, would_delete, dry_run=True)
    wait_for_polls(proxy, pc)
    assert (pc.watch_dir / RUN / "a.csv").read_bytes() == payload(SMALL)
    assert file_row(server, row.id).local_state is None
    assert not had_a_go(server, row)
    [confirm] = bodies(deletion_requests(proxy, "confirm"))
    assert (confirm["dry_run"], confirm["dry_run_reason"]) == (True, "environment")
    # The server knows why, for the settings page.
    reason = "SELECT local_dry_run_reason::text FROM watchers WHERE id = %s"
    assert server.query(reason, (pc.watcher_id,)) == [("environment",)]

    # Any value but 1 is no opt-in.
    pc.write_env(overrides={testing_overrides.ALLOW_LOCAL_DELETION_ENV_VAR: "true"})
    pc.restart()
    version = set_retention(admin, pc, "delete", days=RETENTION_DAYS + 1)
    wait_for_tally(server, pc, version, would_delete, dry_run=True)
    assert (pc.watch_dir / RUN / "a.csv").exists()

    # A file already checked in a dry run isn't listed again until the policy changes.
    pc.write_env(overrides={testing_overrides.ALLOW_LOCAL_DELETION_ENV_VAR: "1"})
    pc.restart()
    wait_for_polls(proxy, pc)
    assert (pc.watch_dir / RUN / "a.csv").exists()
    version = set_retention(admin, pc, "delete", days=RETENTION_DAYS)
    wait_for_copy(server, pc, row, "deleted")
    assert tree(pc.watch_dir) == set()
    wait_for_tally(server, pc, version, would_delete)
    assert server.query(reason, (pc.watcher_id,)) == [(None,)]


@pytest.mark.covers("retention.no_routes->asked_again_later")
def test_a_server_without_the_routes_is_left_alone_for_a_while_and_then_asked_again(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin
) -> None:
    pc = watcher()
    # A server older than watcher 1.6.0 has no such route: Next.js answers with a 404 that has
    # no JSON error in it, as this fault does. So does a build that production was rolled back
    # to for a few minutes.
    missing = proxy.add_fault("status", path=r"/local-deletions/", status=404)
    start_watching(pc, server)
    row = upload_quiet_run(server, pc, {"a.csv": SMALL})["a.csv"]
    set_retention(admin, pc, "delete")

    # It asked once, and not at the polls right after.
    wait_for_queue_polls(proxy, pc, 3)
    assert len(deletion_requests(proxy, "list")) == 1
    assert (pc.watch_dir / RUN / "a.csv").exists()
    assert errors(server, pc) == []

    # The routes are there now. The watcher finds them without a restart.
    proxy.remove_fault(missing)
    wait_for_copy(server, pc, row, "deleted")
    assert not (pc.watch_dir / RUN / "a.csv").exists()


@pytest.mark.covers("retention.busy->waits_until_idle")
def test_nothing_is_deleted_while_a_file_is_being_written(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin
) -> None:
    pc = watcher(stability_period_seconds=3)
    start_watching(pc, server)
    row = upload_quiet_run(server, pc, {"a.csv": SMALL})["a.csv"]
    pc.stop()
    set_retention(admin, pc, "delete")
    proxy.clear_log()

    # The start-up scan finds a file that is still growing, so it is waiting for stability
    # before the deletion worker starts.
    with GrowingFile(pc.watch_dir / "RUN002" / "live.csv"):
        pc.start()
        wait_for_polls(proxy, pc, 3)
        assert deletion_requests(proxy, "confirm") == []
        assert (pc.watch_dir / RUN / "a.csv").exists()

    # The instrument is done. The new file goes first, and then the old one leaves.
    wait_for_copy(server, pc, row, "deleted")
    server.wait_for_uploaded(pc.instrument_id, "RUN002", "RUN002/live.csv")
    assert tree(pc.watch_dir) == {"RUN002", "RUN002/live.csv"}


@pytest.mark.platforms("cli")  # Making a link needs a privilege on Windows.
@pytest.mark.covers("retention.folder_leads_elsewhere->not_asked")
def test_a_folder_that_leads_elsewhere_since_the_start_is_not_recorded_on_older_files(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin, tmp_path: Path
) -> None:
    # The settings name a folder behind a link that isn't there when they are loaded, as a mapped
    # drive isn't when the watcher starts before the drive is connected.
    root = tmp_path.resolve()
    disk, link = root / "disk", root / "drive"
    content = write_file(disk / "watch" / RUN / "a.csv", SMALL)
    pc = watcher(watch_dir=link / "watch", create_watch_dir=False)
    pc.start()
    server.wait_for_watcher_status(pc.watcher_id, "waiting")
    link.symlink_to(disk, target_is_directory=True)
    server.wait_for_watcher_status(pc.watcher_id, "watching", timeout=60)
    row = server.wait_for_uploaded(pc.instrument_id, RUN, f"{RUN}/a.csv", content=content)
    server.age_run(pc.instrument_id, RUN, QUIET_DAYS)
    # As an older watcher left it: uploaded, with no folder on record.
    server.execute("UPDATE files SET local_folder = NULL WHERE id = %s", (row.id,))
    set_retention(admin, pc, "delete")

    wait_for_queue_polls(proxy, pc, 4)

    assert deletion_requests(proxy, "list") == []
    assert file_row(server, row.id).local_folder is None
    assert pc.log_text().count(f"now leads to {disk / 'watch'}") == 1

    # The next start loads the settings again, and finds the folder where the link leads.
    pc.restart()
    wait_for_copy(server, pc, row, "deleted")
    assert file_row(server, row.id).local_folder == str(disk / "watch")
    assert tree(disk / "watch") == set()


# ---------------------------------------------------------------------------
# Files that are not listed
# ---------------------------------------------------------------------------


@pytest.mark.covers("localfile.not_uploaded->not_listed")
def test_a_file_that_was_never_uploaded_stays_on_the_pc(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin
) -> None:
    pc = watcher(upload_mode="manual")
    start_watching(pc, server)
    for name in ("sent.csv", "unsent.csv"):
        write_file(pc.watch_dir / RUN / name, SMALL)
    sent, unsent = (
        server.wait_for_file(pc.instrument_id, RUN, f"{RUN}/{name}", status="detected")
        for name in ("sent.csv", "unsent.csv")
    )
    server.wait_for_heartbeats(pc.watcher_id)
    admin.request_upload(pc.instrument_id, RUN, [sent.id]).raise_for_status()
    server.wait_for_uploaded(pc.instrument_id, RUN, f"{RUN}/sent.csv")
    server.age_run(pc.instrument_id, RUN, QUIET_DAYS)

    set_retention(admin, pc, "delete")

    wait_for_copy(server, pc, sent, "deleted")
    wait_for_polls(proxy, pc)
    assert tree(pc.watch_dir) == {RUN, f"{RUN}/unsent.csv"}
    assert confirmed_ids(proxy) == [sent.id]
    assert file_row(server, unsent.id).local_state is None


@pytest.mark.covers("localfile.run_deleted->still_deleted")
def test_files_of_a_run_that_was_deleted_in_data_hub_leave_the_pc_too(
    watcher: WatcherFactory, server: ServerView, admin: Admin
) -> None:
    pc = watcher()
    start_watching(pc, server)
    row = upload_quiet_run(server, pc, {"a.csv": SMALL})["a.csv"]
    admin.delete_run(pc.instrument_id, RUN).raise_for_status()

    set_retention(admin, pc, "delete")

    wait_for_copy(server, pc, row, "deleted")
    assert tree(pc.watch_dir) == set()
    # The S3 copy stays, so restoring the run brings the file back.
    admin.restore_run(pc.instrument_id, RUN).raise_for_status()
    restored = server.file(pc.instrument_id, RUN, f"{RUN}/a.csv", include_deleted=False)
    assert restored is not None and restored.status == "uploaded"
    assert server.read_object(pc.instrument_id, RUN, "a.csv") == payload(SMALL)


@pytest.mark.covers("localfile.other_folder->not_listed")
def test_files_of_an_earlier_watch_folder_are_left_alone(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin, tmp_path: Path
) -> None:
    pc = watcher()
    start_watching(pc, server)
    old_folder = pc.watch_dir
    old = upload_quiet_run(server, pc, {"a.csv": SMALL})["a.csv"]
    new_folder = (tmp_path / "moved").resolve()
    new_folder.mkdir()
    admin.save_config_revision(
        pc.watcher_id, pc.revision_settings(watch_directory=str(new_folder))
    ).raise_for_status()
    server.wait_for_revision_applied(pc.watcher_id, 2, timeout=60)
    server.wait_for_watcher_status(pc.watcher_id, "watching")
    # The new folder holds a run of its own.
    content = write_file(new_folder / "RUN002" / "b.csv", SMALL)
    new = server.wait_for_uploaded(pc.instrument_id, "RUN002", "RUN002/b.csv", content=content)
    server.age_run(pc.instrument_id, "RUN002", QUIET_DAYS)

    set_retention(admin, pc, "delete")

    wait_for_copy(server, pc, new, "deleted")
    wait_for_polls(proxy, pc)
    assert tree(new_folder) == set()
    # The watcher never asked about the file in the folder it no longer runs, and the server
    # doesn't call it gone.
    assert (old_folder / RUN / "a.csv").read_bytes() == payload(SMALL)
    assert file_row(server, old.id).local_state is None
    assert confirmed_ids(proxy) == [new.id]


# ---------------------------------------------------------------------------
# Files that are kept
# ---------------------------------------------------------------------------


@pytest.mark.covers("localfile.hashed->kept_changed", "event.local_files_kept->recorded")
def test_a_file_that_was_changed_after_its_upload_is_kept_with_the_reason(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin
) -> None:
    pc = watcher()
    start_watching(pc, server)
    rows = upload_quiet_run(
        server, pc, {"same_size.csv": SMALL, "longer.csv": SMALL, "untouched.csv": SMALL}
    )
    edited = payload(SMALL, seed=1)
    write_file(pc.watch_dir / RUN / "same_size.csv", edited)
    with (pc.watch_dir / RUN / "longer.csv").open("ab") as handle:
        handle.write(b"one more line\n")

    version = set_retention(admin, pc, "delete")

    wait_for_copy(server, pc, rows["same_size.csv"], "kept", "changed")
    wait_for_copy(server, pc, rows["longer.csv"], "kept", "changed")
    # The file beside them went.
    wait_for_copy(server, pc, rows["untouched.csv"], "deleted")
    asked = sorted(confirmed_ids(proxy))
    wait_for_polls(proxy, pc)

    assert tree(pc.watch_dir) == {RUN, f"{RUN}/same_size.csv", f"{RUN}/longer.csv"}
    assert (pc.watch_dir / RUN / "same_size.csv").read_bytes() == edited
    # They aren't listed again under the same setting.
    assert sorted(confirmed_ids(proxy)) == asked == sorted(row.id for row in rows.values())
    wait_for_tally(server, pc, version, LocalFileTally(1, SMALL, {"changed": 2}))
    # What S3 has is the file as it was uploaded.
    assert server.read_object(pc.instrument_id, RUN, "same_size.csv") == payload(SMALL)


@pytest.mark.covers("localfile.confirmed->kept_changed_since")
def test_a_file_that_changes_after_the_server_said_go_is_kept(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin
) -> None:
    pc = watcher(overrides=FAST_POLLS)
    start_watching(pc, server)
    row = upload_quiet_run(server, pc, {"a.csv": SMALL})["a.csv"]
    target = pc.watch_dir / RUN / "a.csv"
    # The request with the hash is held on its way, and the file is rewritten meanwhile, with
    # the same size.
    hold = proxy.add_fault("hold", path=confirm_route(row), count=1)

    set_retention(admin, pc, "delete")
    wait_until(lambda: hold.hits, 60, pc.log_tail, what="the confirm to be on its way")
    edited = payload(SMALL, seed=1)
    target.write_bytes(edited)
    hold.release()

    # The server compared the hash with S3 and said go, and the watcher didn't use it.
    wait_until(lambda: had_a_go(server, row), 30, pc.log_tail, what="the server's go")
    # The next try sees the new bytes, and the server records that they differ from S3.
    wait_for_copy(server, pc, row, "kept", "changed")
    assert target.read_bytes() == edited
    assert confirmed_ids(proxy) == [row.id, row.id]
    assert saved_deletions(pc) == []


@pytest.mark.covers(
    "localfile.hashed->kept_s3_unverified",
    "localfile.kept->retried_after_a_day",
    "event.local_file_not_confirmed->recorded",
)
def test_a_file_that_s3_cant_confirm_is_kept_and_tried_again_later(
    watcher: WatcherFactory, server: ServerView, admin: Admin
) -> None:
    pc = watcher()
    start_watching(pc, server)
    row = upload_quiet_run(server, pc, {"a.csv": SMALL})["a.csv"]
    stored = server.object_path(pc.instrument_id, RUN, "a.csv")
    stored.unlink()

    version = set_retention(admin, pc, "delete")

    wait_for_copy(server, pc, row, "kept", "s3_unverified")
    assert (pc.watch_dir / RUN / "a.csv").read_bytes() == payload(SMALL)
    server.wait_for_event(pc.watcher_id, event_type="error", kind="local_file_not_confirmed")
    wait_for_tally(server, pc, version, LocalFileTally(0, 0, {"s3_unverified": 1}))

    # The object is back, and a day has passed.
    stored.write_bytes(payload(SMALL))
    retry_kept_file_now(server, row)
    wait_for_copy(server, pc, row, "deleted")
    assert tree(pc.watch_dir) == set()


@pytest.mark.covers("localfile.listed->kept_read_only")
def test_a_read_only_file_is_kept_and_doesnt_hold_up_the_next(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin
) -> None:
    pc = watcher()
    start_watching(pc, server)
    rows = upload_quiet_run(server, pc, {"a.csv": SMALL, "b.csv": SMALL})
    first, second = sorted(rows.values(), key=lambda row: row.id)
    protected = pc.watch_dir / str(first.relative_path)
    protected.chmod(stat.S_IREAD | stat.S_IRGRP | stat.S_IROTH)
    try:
        version = set_retention(admin, pc, "delete")

        wait_for_copy(server, pc, first, "kept", "read_only")
        wait_for_copy(server, pc, second, "deleted")
        wait_for_tally(server, pc, version, LocalFileTally(1, SMALL, {"read_only": 1}))
        wait_for_polls(proxy, pc)
        assert tree(pc.watch_dir) == {RUN, str(first.relative_path)}
        # It was neither hashed nor asked about.
        assert confirmed_ids(proxy) == [second.id]
    finally:
        protected.chmod(stat.S_IREAD | stat.S_IWRITE)


@pytest.mark.platforms("cli")  # A file with no permissions is a POSIX setup.
@pytest.mark.covers("localfile.listed->kept_locked", "localfile.kept->retried_after_a_day")
def test_a_file_that_cant_be_opened_is_kept_and_tried_again_after_a_day(
    watcher: WatcherFactory,
    server: ServerView,
    proxy: FaultProxy,
    admin: Admin,
    unreadable_file: Callable[[Path], None],
) -> None:
    pc = watcher()
    start_watching(pc, server)
    rows = upload_quiet_run(server, pc, {"a.csv": SMALL, "b.csv": SMALL})
    first, second = sorted(rows.values(), key=lambda row: row.id)
    in_use = pc.watch_dir / str(first.relative_path)
    unreadable_file(in_use)

    version = set_retention(admin, pc, "delete")

    wait_for_copy(server, pc, first, "kept", "locked")
    wait_for_copy(server, pc, second, "deleted")
    wait_for_tally(server, pc, version, LocalFileTally(1, SMALL, {"locked": 1}))
    # It can be read again, but its day isn't over.
    make_readable(in_use)
    wait_for_polls(proxy, pc)
    assert tree(pc.watch_dir) == {RUN, str(first.relative_path)}
    assert confirmed_ids(proxy) == [second.id]

    retry_kept_file_now(server, first)
    wait_for_copy(server, pc, first, "deleted")
    assert tree(pc.watch_dir) == set()


@pytest.mark.platforms("cli")  # Making a link needs a privilege on Windows.
@pytest.mark.covers("localfile.listed->kept_unsafe_path")
def test_a_file_behind_a_link_is_kept_and_the_link_stays(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin, tmp_path: Path
) -> None:
    pc = watcher()
    start_watching(pc, server)
    row = upload_quiet_run(server, pc, {"a.csv": SMALL})["a.csv"]
    # Someone moved the run to another drive and left a link in its place.
    archive = tmp_path / "archive" / RUN
    archive.parent.mkdir()
    shutil.move(pc.watch_dir / RUN, archive)
    (pc.watch_dir / RUN).symlink_to(archive, target_is_directory=True)

    version = set_retention(admin, pc, "delete")

    wait_for_copy(server, pc, row, "kept", "unsafe_path")
    wait_for_polls(proxy, pc)
    assert (archive / "a.csv").read_bytes() == payload(SMALL)
    assert (pc.watch_dir / RUN).is_symlink()
    assert deletion_requests(proxy, "confirm") == []
    wait_for_tally(server, pc, version, LocalFileTally(0, 0, {"unsafe_path": 1}))


# ---------------------------------------------------------------------------
# No answer, or no go to be had
# ---------------------------------------------------------------------------


@pytest.mark.covers("localfile.hashed->no_answer_kept")
@pytest.mark.parametrize("fault", ["status", "drop_response"])
def test_without_an_answer_from_the_server_nothing_is_deleted(
    fault: Literal["status", "drop_response"],
    watcher: WatcherFactory,
    server: ServerView,
    proxy: FaultProxy,
    admin: Admin,
) -> None:
    pc = watcher(overrides=FAST_POLLS)
    start_watching(pc, server)
    rows = upload_quiet_run(server, pc, {"a.csv": SMALL, "b.csv": SMALL})
    first, second = sorted(rows.values(), key=lambda row: row.id)
    # `status`: the server fails with a 503. `drop_response`: the server says go, and the
    # answer gets lost, so the watcher can't know.
    proxy.add_fault(fault, path=confirm_route(first), status=503, count=1)

    set_retention(admin, pc, "delete")
    wait_until(
        lambda: confirmed_ids(proxy)[:1] == [first.id], 60, pc.log_tail, what="the first confirm"
    )
    wait_for_polls(proxy, pc, 1)

    # The batch ended there, and the file stays. A later poll asks again, and the watcher uses
    # only the go it gets then.
    assert (pc.watch_dir / str(first.relative_path)).exists()
    assert had_a_go(server, first) == (fault == "drop_response")
    for row in (first, second):
        wait_for_copy(server, pc, row, "deleted")
    assert confirmed_ids(proxy).count(first.id) == 2
    assert tree(pc.watch_dir) == set()


@pytest.mark.covers("localfile.intent->not_saved_kept")
def test_a_file_is_not_deleted_when_the_watcher_cant_note_that_it_will(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin
) -> None:
    pc = watcher(overrides=FAST_POLLS)
    start_watching(pc, server)
    row = upload_quiet_run(server, pc, {"a.csv": SMALL})["a.csv"]

    with pc.fail_writes("local_deletions", "disk or database is full"):
        set_retention(admin, pc, "delete")
        wait_until(lambda: had_a_go(server, row), 60, pc.log_tail, what="the server's go")
        pc.wait_for_log("disk or database is full")
        wait_for_polls(proxy, pc)
        assert (pc.watch_dir / RUN / "a.csv").exists()
        assert file_row(server, row.id).local_state is None

    # There is room again.
    wait_for_copy(server, pc, row, "deleted")
    assert tree(pc.watch_dir) == set()


@pytest.mark.platforms("cli")  # On Windows a watched folder can't be counted on to be movable.
@pytest.mark.covers("localfile.folder_gone->nothing_reported")
def test_a_watch_folder_that_goes_away_says_nothing_about_its_files(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin, tmp_path: Path
) -> None:
    pc = watcher()
    start_watching(pc, server)
    rows = upload_quiet_run(server, pc, {"a.csv": SMALL, "b.csv": SMALL})
    unplugged = tmp_path / "unplugged"
    # The next request for the list is held until the folder is gone. So the watcher gets a list
    # of files that it can't see, possibly before it has noticed why.
    hold = proxy.add_fault("hold", path=r"/local-deletions/list$", count=1)
    wait_until(lambda: hold.hits, 60, pc.log_tail, what="a request for the list", interval=0.05)
    pc.watch_dir.rename(unplugged)
    set_retention(admin, pc, "delete")
    hold.release()
    server.wait_for_watcher_status(pc.watcher_id, "waiting", timeout=60)
    server.wait_for_heartbeats(
        pc.watcher_id, count=3, after_id=server.last_heartbeat_id(pc.watcher_id)
    )

    # Not one of the files that can't be seen now was called missing.
    assert deletion_requests(proxy, "results") == []
    assert {file_row(server, row.id).local_state for row in rows.values()} == {None}

    unplugged.rename(pc.watch_dir)
    for row in rows.values():
        wait_for_copy(server, pc, row, "deleted")
    assert tree(pc.watch_dir) == set()


@pytest.mark.covers("process.stop->no_delete_after_stop")
def test_a_stop_while_the_watcher_asks_for_the_go_deletes_nothing(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin
) -> None:
    pc = watcher()
    start_watching(pc, server)
    row = upload_quiet_run(server, pc, {"a.csv": SMALL})["a.csv"]
    hold = proxy.add_fault("hold", path=confirm_route(row), count=1)

    set_retention(admin, pc, "delete")
    wait_until(lambda: hold.hits, 60, pc.log_tail, what="the confirm to be on its way")
    asked_to_stop = pc.mark_logs()
    pc.request_stop()
    # The watcher logs this once the stop has begun, so the go arrives after the stop.
    pc.wait_for_log("FileMonitor stopp", since=asked_to_stop)
    hold.release()

    assert pc.wait_exit(25) == 0
    # The stop waited for the request in progress, and the go that came with it wasn't used.
    assert had_a_go(server, row)
    assert (pc.watch_dir / RUN / "a.csv").read_bytes() == payload(SMALL)
    assert file_row(server, row.id).local_state is None
    assert saved_deletions(pc) == []

    pc.start()
    wait_for_copy(server, pc, row, "deleted")
    assert confirmed_ids(proxy) == [row.id, row.id]


# ---------------------------------------------------------------------------
# Restarts, and reports that get lost
# ---------------------------------------------------------------------------


@pytest.mark.covers("localfile.intent->recovered_as_deleted")
def test_a_kill_between_the_delete_and_its_record_is_reported_after_the_restart(
    watcher: WatcherFactory, server: ServerView, admin: Admin
) -> None:
    pc = watcher()
    start_watching(pc, server)
    row = upload_quiet_run(server, pc, {"a.csv": SMALL})["a.csv"]

    # Saving what became of the file is made to take minutes, which is right after the delete.
    with pc.stall_writes("local_deletions", when="NEW.state = 'outcome'"):
        version = set_retention(admin, pc, "delete")
        pc.wait_for_state_db_busy(hold_seconds=1.0, timeout=60)
        pc.kill()
    assert not (pc.watch_dir / RUN / "a.csv").exists()
    assert saved_deletions(pc) == [(f"{RUN}/a.csv", "intent")]
    assert file_row(server, row.id).local_state is None

    pc.start()

    wait_for_copy(server, pc, row, "deleted")
    wait_for_tally(server, pc, version, LocalFileTally(1, SMALL))
    wait_until_forgotten(pc, f"{RUN}/a.csv")
    assert errors(server, pc) == []


@pytest.mark.covers("localfile.intent->discarded_file_there")
def test_a_go_from_before_a_restart_is_not_used_after_it(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin
) -> None:
    pc = watcher()
    start_watching(pc, server)
    row = upload_quiet_run(server, pc, {"a.csv": SMALL})["a.csv"]
    target = pc.watch_dir / RUN / "a.csv"
    pc.stop()
    # What a kill in the moment between the note and the delete leaves: the note, and the file.
    status = target.stat()
    pc.state_execute(
        "INSERT INTO local_deletions (watcher_id, file_id, state, relative_path, watch_directory, "
        "policy_version, path, size_bytes, mtime_ns) VALUES (?, ?, 'intent', ?, ?, 1, ?, ?, ?)",
        (
            pc.watcher_id,
            row.id,
            row.relative_path,
            str(pc.watch_dir),
            str(target),
            status.st_size,
            status.st_mtime_ns,
        ),
    )

    pc.start()
    wait_for_polls(proxy, pc)

    # The note is dropped, and the file is neither deleted nor reported.
    assert saved_deletions(pc) == []
    assert target.read_bytes() == payload(SMALL)
    assert deletion_requests(proxy, "results") == []
    # It leaves the PC only once the server says so again.
    set_retention(admin, pc, "delete")
    wait_for_copy(server, pc, row, "deleted")
    assert confirmed_ids(proxy) == [row.id]


@pytest.mark.covers("localfile.outcome->reported_after_restart")
def test_a_restart_between_the_delete_and_its_report_reports_it_once(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin
) -> None:
    pc = watcher()
    start_watching(pc, server)
    row = upload_quiet_run(server, pc, {"a.csv": SMALL})["a.csv"]
    refused = proxy.add_fault("status", path=r"/local-deletions/results$", status=503)

    version = set_retention(admin, pc, "delete")
    # It is sent again at each poll for as long as the server fails.
    wait_until(lambda: refused.hits >= 2, 60, pc.log_tail, what="two refused reports")
    assert not (pc.watch_dir / RUN / "a.csv").exists()
    assert file_row(server, row.id).local_state is None
    pc.kill()
    assert saved_deletions(pc) == [(f"{RUN}/a.csv", "outcome")]
    assert f"{RUN}/a.csv" in remembered_paths(pc)

    proxy.remove_fault(refused)
    pc.start()

    wait_for_copy(server, pc, row, "deleted")
    wait_until_forgotten(pc, f"{RUN}/a.csv")
    wait_for_polls(proxy, pc)
    assert server.local_file_tally(pc.watcher_id, version) == LocalFileTally(1, SMALL)
    # A file that is missing because the watcher deleted it is no failed upload.
    assert errors(server, pc) == []


@pytest.mark.covers("localfile.outcome->repeat_not_counted_twice")
def test_a_report_whose_answer_got_lost_is_sent_again_and_counted_once(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin
) -> None:
    pc = watcher()
    start_watching(pc, server)
    row = upload_quiet_run(server, pc, {"a.csv": SMALL})["a.csv"]
    lost = proxy.add_fault("drop_response", path=r"/local-deletions/results$")

    version = set_retention(admin, pc, "delete")
    # The server has it, and the watcher can't know that.
    wait_for_copy(server, pc, row, "deleted")
    wait_until(lambda: lost.hits >= 2, 60, pc.log_tail, what="the report to be sent again")
    assert saved_deletions(pc) == [(f"{RUN}/a.csv", "outcome")]
    assert f"{RUN}/a.csv" in remembered_paths(pc)

    proxy.remove_fault(lost)
    wait_until_forgotten(pc, f"{RUN}/a.csv")
    assert server.local_file_tally(pc.watcher_id, version) == LocalFileTally(1, SMALL)


@pytest.mark.covers("localfile.outcome->refused_and_listed_again")
def test_a_report_the_server_refuses_is_dropped_and_the_file_is_looked_for_again(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin
) -> None:
    pc = watcher()
    start_watching(pc, server)
    row = upload_quiet_run(server, pc, {"a.csv": SMALL})["a.csv"]
    proxy.add_fault("status", path=r"/local-deletions/results$", status=400, count=1)

    version = set_retention(admin, pc, "delete")

    # The server lists the file again, the watcher finds nothing there, and the server knows
    # from the go it gave that the watcher deleted it.
    wait_for_copy(server, pc, row, "deleted")
    results = [r for b in bodies(deletion_requests(proxy, "results")) for r in b["results"]]
    assert [(r["file_id"], r["outcome"]) for r in results] == [
        (row.id, "deleted"),
        (row.id, "not_found"),
    ]
    wait_for_tally(server, pc, version, LocalFileTally(1, SMALL))
    wait_until_forgotten(pc, f"{RUN}/a.csv")


@pytest.mark.covers(
    "localpath.acknowledged->forgotten_after_restart", "localpath.forgotten->new_file_reported"
)
def test_a_kill_between_the_report_and_the_forget_doesnt_hide_a_new_file_at_the_path(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin
) -> None:
    pc = watcher()
    start_watching(pc, server)
    row = upload_quiet_run(server, pc, {"a.csv": SMALL})["a.csv"]

    # Forgetting the path is made to take minutes, which is right after the server knows.
    with pc.stall_writes("detected_files", operation="DELETE"):
        set_retention(admin, pc, "delete")
        wait_for_copy(server, pc, row, "deleted")
        pc.wait_for_state_db_busy(hold_seconds=1.0, timeout=30)
        pc.kill()
    assert saved_deletions(pc) == [(f"{RUN}/a.csv", "acknowledged")]
    assert f"{RUN}/a.csv" in remembered_paths(pc)
    # The instrument writes a new file under the old name while the watcher is down.
    content = write_file(pc.watch_dir / RUN / "a.csv", payload(LARGE, seed=1))

    pc.start()

    new = wait_for_new_record(server, pc, row, content)
    assert new.local_state is None
    assert file_row(server, row.id).local_state == "deleted"
    assert saved_deletions(pc) == []


# ---------------------------------------------------------------------------
# What the watcher remembers of a path
# ---------------------------------------------------------------------------


@pytest.mark.covers(
    "localpath.forgotten->new_file_reported",
    "file.freed_path->stored_as_new",
    "run.file_forgotten->next_file_added",
)
def test_a_different_file_at_a_deleted_path_is_uploaded_as_a_new_file(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin
) -> None:
    pc = watcher()
    start_watching(pc, server)
    row = upload_quiet_run(server, pc, {"a.csv": SMALL})["a.csv"]
    set_retention(admin, pc, "delete")
    wait_for_copy(server, pc, row, "deleted")
    wait_until_forgotten(pc, f"{RUN}/a.csv")
    proxy.clear_log()

    content = write_file(pc.watch_dir / RUN / "a.csv", payload(LARGE, seed=1))

    new = wait_for_new_record(server, pc, row, content)
    assert [r.id for r in rows_at(server, pc.instrument_id, f"{RUN}/a.csv")] == [row.id, new.id]
    # It has a name and an object of its own, so the old bytes are still in S3.
    assert new.filename != "a.csv"
    assert new.filename.startswith("a~") and new.filename.endswith(".csv")
    assert server.read_object(pc.instrument_id, RUN, "a.csv") == payload(SMALL)
    assert file_row(server, row.id).local_state == "deleted"
    # Its run is active again, so it isn't due.
    wait_for_polls(proxy, pc)
    assert (pc.watch_dir / RUN / "a.csv").exists()

    # The run still takes the next new file, in an update that carries only that one.
    more = write_file(pc.watch_dir / RUN / "b.csv", SMALL)
    server.wait_for_uploaded(pc.instrument_id, RUN, f"{RUN}/b.csv", content=more)
    updates = [
        [f["relative_path"] for f in json.loads(r.body)["detected_files"]]
        for r in proxy.requests
        if r.method == "PATCH" and r.path.endswith(f"/runs/{RUN}") and r.body is not None
    ]
    assert updates == [[f"{RUN}/a.csv"], [f"{RUN}/b.csv"]]
    assert errors(server, pc) == []


@pytest.mark.covers("localpath.new_file_before_forget->reported_after_it")
def test_a_file_that_lands_before_the_path_is_forgotten_is_picked_up_after_it(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin
) -> None:
    pc = watcher()
    start_watching(pc, server)
    row = upload_quiet_run(server, pc, {"a.csv": SMALL})["a.csv"]
    # The server can't take the report, so the watcher still has the path in its memory.
    refused = proxy.add_fault("status", path=r"/local-deletions/results$", status=503)
    set_retention(admin, pc, "delete")
    target = pc.watch_dir / RUN / "a.csv"
    wait_until(lambda: refused.hits, 60, pc.log_tail, what="the refused report")
    assert not target.exists()

    content = write_file(target, payload(LARGE, seed=1))
    # It becomes stable, and the watcher takes it for the file it knows. The server lists the
    # path all this time, and the watcher asks for no go: the new file isn't the listed one.
    wait_for_polls(proxy, pc, 3)
    assert target.read_bytes() == content
    assert confirmed_ids(proxy) == [row.id]
    assert len(rows_at(server, pc.instrument_id, f"{RUN}/a.csv")) == 1

    proxy.remove_fault(refused)
    wait_for_copy(server, pc, row, "deleted")
    wait_for_new_record(server, pc, row, content)
    assert target.read_bytes() == content


@pytest.mark.covers("localpath.forgotten->same_file_maps_back", "file.freed_path->maps_back")
def test_the_same_file_put_back_maps_to_its_old_record_without_an_upload(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin, tmp_path: Path
) -> None:
    pc = watcher()
    start_watching(pc, server)
    row = upload_quiet_run(server, pc, {"a.csv": SMALL})["a.csv"]
    target = pc.watch_dir / RUN / "a.csv"
    # A second name for the same file, outside the watch folder. Once it is moved back, the file
    # has the size and the creation time it had, as after a restore that keeps a file's times.
    spare = tmp_path / "spare.csv"
    os.link(target, spare)
    set_retention(admin, pc, "delete")
    wait_for_copy(server, pc, row, "deleted")
    wait_until_forgotten(pc, f"{RUN}/a.csv")
    proxy.clear_log()

    target.parent.mkdir(exist_ok=True)
    spare.rename(target)

    wait_for_copy(server, pc, row, None)
    wait_until(
        lambda: (
            f"{RUN}/a.csv" in remembered_paths(pc)
            and not pc.state_query("SELECT 1 FROM pending_uploads")
        ),
        30,
        pc.log_tail,
        what="the watcher to be done with the file",
    )
    assert [r.id for r in rows_at(server, pc.instrument_id, f"{RUN}/a.csv")] == [row.id]
    assert puts(proxy) == 0
    # The run counts as active from the moment the file was seen again, so it isn't deleted
    # at once.
    wait_for_polls(proxy, pc)
    assert target.read_bytes() == payload(SMALL)
    assert confirmed_ids(proxy) == []

    # Once the run has been quiet for long enough again, the file leaves again.
    server.age_run(pc.instrument_id, RUN, QUIET_DAYS)
    wait_for_copy(server, pc, row, "deleted")
    assert tree(pc.watch_dir) == set()


@pytest.mark.covers("localfile.listed->not_found", "localpath.acknowledged->forgotten")
def test_a_file_someone_else_removed_is_recorded_as_not_found(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin
) -> None:
    pc = watcher()
    start_watching(pc, server)
    rows = upload_quiet_run(server, pc, {"gone.csv": SMALL, "there.csv": SMALL})
    (pc.watch_dir / RUN / "gone.csv").unlink()

    version = set_retention(admin, pc, "delete")

    wait_for_copy(server, pc, rows["gone.csv"], "not_found")
    wait_for_copy(server, pc, rows["there.csv"], "deleted")
    wait_for_tally(server, pc, version, LocalFileTally(1, SMALL, {"not_found": 1}))
    assert confirmed_ids(proxy) == [rows["there.csv"].id]
    # Its path is free as well.
    wait_until_forgotten(pc, f"{RUN}/gone.csv", f"{RUN}/there.csv")
    content = write_file(pc.watch_dir / RUN / "gone.csv", payload(LARGE, seed=1))
    wait_for_new_record(server, pc, rows["gone.csv"], content)


@pytest.mark.covers("localpath.forgotten->restart_remembers_nothing")
def test_a_restart_after_files_were_deleted_reports_nothing_about_them(
    watcher: WatcherFactory, server: ServerView, proxy: FaultProxy, admin: Admin
) -> None:
    pc = watcher()
    start_watching(pc, server)
    rows = upload_quiet_run(server, pc, {"a.csv": SMALL, "b.csv": LARGE})
    # A file of the run that stays, because it was changed.
    write_file(pc.watch_dir / RUN / "b.csv", payload(LARGE, seed=1))
    set_retention(admin, pc, "delete")
    wait_for_copy(server, pc, rows["a.csv"], "deleted")
    wait_for_copy(server, pc, rows["b.csv"], "kept", "changed")
    wait_until_forgotten(pc, f"{RUN}/a.csv")
    before = records(server, pc.instrument_id)

    pc.stop()
    proxy.clear_log()
    pc.start()
    wait_for_polls(proxy, pc, 3)

    assert records(server, pc.instrument_id) == before
    assert not [r for r in proxy.requests if "/runs" in r.path], "nothing about the run is sent"
    assert errors(server, pc) == []
    assert remembered_paths(pc) == {f"{RUN}/b.csv"}
