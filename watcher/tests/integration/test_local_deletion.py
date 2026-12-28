"""Integration tests: deleting uploaded files from the instrument PC (watcher 1.6.0).

The watcher and the server must agree on every field and every answer of the three
``local-deletions`` routes, because a disagreement could delete a file that isn't in S3. These run
the watcher's real runtime (uploader, run detector, file monitor, state database and deletion
worker) against the real server, on this thread, one step at a time. The S3 stand-in computes its
checksums from the stored bytes.

The PC here is on `staging`, where the watcher deletes nothing unless the machine opted in, so
every test that deletes sets that variable. `watcher/e2e/test_local_deletion.py` runs the whole
program, with restarts and failing requests.
"""

from __future__ import annotations
import time
import uuid
from collections.abc import Callable, Generator, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Literal, cast

import pytest
import requests

from data_hub_shared.testing import (
    IntegrationEnv,
    db_query,
    db_update,
    seed_auth,
    seed_instruments,
)
from data_hub_watcher import local_deletion, testing_overrides
from data_hub_watcher.api_client import DataHubClient
from data_hub_watcher.constants import LOCAL_DELETION_ROUTE_MISSING_INTERVALS
from data_hub_watcher.local_deletion import Ending, LocalDeletionWorker
from data_hub_watcher.models import (
    InstrumentConfig,
    LocalDeletionFile,
    RunDetectionConfig,
    RunningConfig,
)
from data_hub_watcher.runtime import WatcherRuntime, build_runtime
from data_hub_watcher.state import LocalDeletionOutcome
from data_hub_watcher.util import file_digests

pytestmark = pytest.mark.integration

Mode = Literal["off", "dry_run", "delete"]

RUN = "RUN1"
RETENTION_DAYS = 30
# The test server uploads in parts from 1024 bytes.
SMALL = b"a few bytes"
LARGE = bytes(range(256)) * 12


@dataclass
class Tally:
    """The counts in the events of one policy version. How the server spreads them over events
    is not the watcher's business, so the tests only look at the totals."""

    deleted: int = 0
    size_bytes: int = 0
    not_deleted: dict[str, int] = field(default_factory=dict)


@dataclass
class Pc:
    """An instrument PC with a registered watcher, and the server's side of it."""

    env: IntegrationEnv
    client: DataHubClient
    admin_token: str
    instrument_id: str
    watcher_id: str
    rt: WatcherRuntime
    watch_dir: Path

    # -- what the watcher does ------------------------------------------------

    def collect(self, files: Mapping[str, bytes], *, days: float = 40) -> dict[str, int]:
        """Files appear, are reported and uploaded, and that was *days* ago. Returns their IDs.

        The top folder of each path is its run, and everything in those runs gets the new age.
        """
        self.rt.monitor._stability_period = 0
        for relative_path, content in files.items():
            path = self.watch_dir / relative_path
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
            self.rt.monitor._enqueue(path)
            self.rt.monitor._check_pending()
        ids = {path: self.file_id(path) for path in files}
        assert {self.record(file_id)["status"] for file_id in ids.values()} == {"uploaded"}
        for run_id in {path.split("/")[0] for path in files}:
            self.age(run_id, days)
        return ids

    def worker(self) -> LocalDeletionWorker:
        assert self.rt.local_deletion is not None
        return self.rt.local_deletion

    def poll(self) -> bool:
        """One poll of the deletion worker, and the monitor's next check, which forgets."""
        again = self.worker()._poll_once()
        self.rt.monitor._check_pending()
        return again

    def check(self, file_id: int, relative_path: str, *, policy_version: int) -> Ending:
        """The work on one file as if a list with the mode `delete` had just named it."""
        file = LocalDeletionFile(file_id=file_id, relative_path=relative_path)
        return self.worker()._deleter.check_and_delete(
            file, mode="delete", policy_version=policy_version
        )

    def remembered(self) -> set[str]:
        """Every path the state database knows a file at."""
        return {
            row[0]
            for table in ("detected_files", "uploaded_files", "pending_uploads")
            for row in self.rt.state_db._conn.execute(f"SELECT relative_path FROM {table}")
        }

    def on_disk(self) -> set[str]:
        return {p.relative_to(self.watch_dir).as_posix() for p in self.watch_dir.rglob("*")}

    # -- the server's side ------------------------------------------------------

    def set_retention(self, mode: Mode, days: int = RETENTION_DAYS) -> int:
        """What an admin does. Returns the version of the policy."""
        response = requests.put(
            f"{self.env.base_url}/api/v1/instruments/{self.instrument_id}/local-retention",
            headers={"Authorization": f"Bearer {self.admin_token}"},
            json={"mode": mode, "days": days},
            timeout=30,
        )
        assert response.status_code == 200, response.text
        return int(response.json()["policy_version"])

    def age(self, run_id: str, days: float) -> None:
        """Make everything that happened to the run's files *days* old."""
        db_update(
            self.env.db_dsn,
            """UPDATE files f SET detected_at = now() - %s * interval '1 day',
                      uploaded_at = CASE WHEN f.uploaded_at IS NOT NULL
                                         THEN now() - %s * interval '1 day' END
               FROM instrument_runs r
               WHERE r.id = f.instrument_run_id AND r.instrument_id = %s AND r.run_id = %s""",
            (days, days, self.instrument_id, run_id),
        )

    def file_id(self, relative_path: str) -> int:
        """The newest record of the path."""
        rows = db_query(
            self.env.db_dsn,
            """SELECT f.id FROM files f JOIN instrument_runs r ON r.id = f.instrument_run_id
               WHERE r.instrument_id = %s AND f.relative_path = %s ORDER BY f.id DESC LIMIT 1""",
            (self.instrument_id, relative_path),
        )
        assert rows, f"the server has no file at {relative_path}"
        return cast("int", rows[0][0])

    def record(self, file_id: int) -> dict[str, Any]:
        [(row,)] = db_query(
            self.env.db_dsn, "SELECT to_jsonb(f) FROM files f WHERE id = %s", (file_id,)
        )
        return cast("dict[str, Any]", row)

    def copy(self, file_id: int) -> tuple[str | None, str | None]:
        """What the server says about the file on the PC: its state, and why it was kept."""
        record = self.record(file_id)
        return record["local_state"], record["local_kept_reason"]

    def update_file(self, file_id: int, assignment: str, *params: object) -> None:
        db_update(
            self.env.db_dsn, f"UPDATE files SET {assignment} WHERE id = %s", (*params, file_id)
        )

    def stored(self, name: str, run_id: str = RUN) -> Path:
        """Where the S3 stand-in has an object of this instrument."""
        bucket = self.env.s3_mirror_root / self.env.raw_bucket
        return bucket / self.instrument_id / run_id / name

    def tally(self, policy_version: int, *, dry_run: bool = False) -> Tally:
        counts = Tally()
        for event_type, details in self._events("local_files_deleted", "local_files_kept"):
            if (details["policy_version"], details["dry_run"]) != (policy_version, dry_run):
                continue
            if event_type == "local_files_deleted":
                counts.deleted += details["file_count"]
                counts.size_bytes += details["size_bytes"]
            else:
                for reason, count in details["reasons"].items():
                    counts.not_deleted[reason] = counts.not_deleted.get(reason, 0) + count
        return counts

    def errors(self) -> set[str]:
        """The kinds of the error events about this watcher."""
        return {details["kind"] for _type, details in self._events("error")}

    def _events(self, *event_types: str) -> list[tuple[str, dict[str, Any]]]:
        rows = db_query(
            self.env.db_dsn,
            "SELECT event_type::text, details FROM watcher_events "
            "WHERE watcher_id = %s AND event_type::text = ANY(%s) ORDER BY id",
            (self.watcher_id, list(event_types)),
        )
        return [(cast("str", row[0]), cast("dict[str, Any]", row[1])) for row in rows]


@pytest.fixture(scope="session")
def admin_token(integration_env: IntegrationEnv) -> str:
    """A token that lists `watchers:admin` itself and never registered a watcher."""
    return seed_auth(integration_env.db_dsn, scopes=["watchers:read", "watchers:admin"])


@pytest.fixture()
def opted_in(monkeypatch: pytest.MonkeyPatch) -> None:
    """This machine lets a watcher outside production delete."""
    monkeypatch.setenv(testing_overrides.ALLOW_LOCAL_DELETION_ENV_VAR, "1")


@pytest.fixture()
def new_pc(
    integration_env: IntegrationEnv,
    reset_watcher_data: None,
    client: DataHubClient,
    admin_token: str,
    tmp_path: Path,
) -> Generator[Callable[..., Pc], None, None]:
    """Makes PCs for one instrument, each in place of the one before it, whose watcher is
    deregistered. The runtime reads the opt-in when it is built, so a test asks for `opted_in`
    before this."""
    instrument_id = f"local-deletion-{uuid.uuid4().hex[:8]}"
    seed_instruments(integration_env.db_dsn, {instrument_id: "Local Deletion Test"})
    made: list[WatcherRuntime] = []
    watcher_ids: list[str] = []

    def make(folder: str = "watch") -> Pc:
        home = tmp_path / f"pc-{len(made) + 1}"
        watch_dir = (tmp_path / folder).resolve()
        watch_dir.mkdir(exist_ok=True)
        home.mkdir()
        if made:
            deregistered = requests.delete(
                f"{integration_env.base_url}/api/v1/watchers/{watcher_ids[-1]}",
                headers={"Authorization": f"Bearer {admin_token}"},
                timeout=30,
            )
            assert deregistered.ok, deregistered.text
        watcher_id = client.register_watcher(instrument_id).watcher_id
        watcher_ids.append(watcher_id)
        rt = build_runtime(
            client=client,
            cfg=RunningConfig(
                version=1,
                environment="staging",
                api_base_urls={"staging": f"{integration_env.base_url}/api/v1"},
                watcher_ids={"staging": watcher_id},
                initial_scan="full",
                instrument=InstrumentConfig(
                    id=instrument_id,
                    watch_directory=watch_dir,
                    file_patterns=["*.csv"],
                    stability_period_seconds=1,
                    run_detection=RunDetectionConfig(pattern=r"^([^/]+)/"),
                ),
            ),
            db_path=home / "state.db",
            config_dir=home,
        )
        made.append(rt)
        # A watcher's first request. It says which version it is, and an admin can switch dry run
        # or delete on only for one that has the feature.
        client.send_heartbeat(watcher_id, rt.heartbeat._build_payload("watching"))
        return Pc(integration_env, client, admin_token, instrument_id, watcher_id, rt, watch_dir)

    yield make
    for rt in made:
        rt.uploader.request_stop()
        if rt.local_deletion is not None:
            rt.local_deletion.stop(5)
        rt.monitor.stop()
        rt.heartbeat.stop_loop(join_timeout=5)
        rt.state_db.close()


@pytest.fixture()
def pc(opted_in: None, new_pc: Callable[..., Pc]) -> Pc:
    """A PC whose watcher may delete."""
    return new_pc()


# ---------------------------------------------------------------------------
# The folder on upload requests
# ---------------------------------------------------------------------------


class TestFolderOnUploadRequests:
    def test_a_file_carries_the_folder_that_the_heartbeat_reports(self, pc: Pc) -> None:
        # One file in one request, and one in parts.
        ids = pc.collect({f"{RUN}/small.csv": SMALL, f"{RUN}/large.csv": LARGE})

        [(reported,)] = db_query(
            pc.env.db_dsn,
            "SELECT running_watch_directory FROM watchers WHERE id = %s",
            (pc.watcher_id,),
        )
        assert reported == str(pc.watch_dir)
        assert {pc.record(i)["local_folder"] for i in ids.values()} == {reported}

    def test_a_request_without_the_folder_clears_it(self, pc: Pc) -> None:
        pc.client.report_run(
            pc.instrument_id,
            {
                "run_id": RUN,
                "source": "watcher",
                "watcher_id": pc.watcher_id,
                "detected_files": [{"filename": "a.csv", "relative_path": f"{RUN}/a.csv"}],
            },
        )
        path = f"{RUN}/a.csv"
        pc.client.request_upload_url(
            pc.instrument_id, RUN, "a.csv", relative_path=path, watch_directory=str(pc.watch_dir)
        )
        file_id = pc.file_id(path)
        assert pc.record(file_id)["local_folder"] == str(pc.watch_dir)

        pc.client.request_upload_url(pc.instrument_id, RUN, "a.csv", relative_path=path)

        assert pc.record(file_id)["local_folder"] is None

    def test_files_from_before_1_6_0_get_the_folder_of_the_first_list(self, pc: Pc) -> None:
        [file_id] = pc.collect({f"{RUN}/a.csv": SMALL}).values()
        # As an older watcher leaves it.
        pc.update_file(file_id, "local_folder = NULL")
        pc.set_retention("delete")

        pc.poll()

        assert pc.record(file_id)["local_folder"] == str(pc.watch_dir)
        assert pc.copy(file_id) == ("deleted", None)
        assert pc.on_disk() == set()


# ---------------------------------------------------------------------------
# List, confirm and results
# ---------------------------------------------------------------------------


class TestTheList:
    def test_names_the_due_files_of_this_folder(self, pc: Pc) -> None:
        ids = pc.collect({f"{RUN}/a.csv": SMALL, f"{RUN}/raw/b.csv": LARGE})
        # One day short of being due.
        [recent] = pc.collect({"RUN2/c.csv": SMALL}, days=RETENTION_DAYS - 1).values()

        for mode in ("dry_run", "delete"):
            version = pc.set_retention(cast("Mode", mode))
            listing = pc.client.list_local_deletions(pc.watcher_id, str(pc.watch_dir))
            assert (listing.mode, listing.policy_version) == (mode, version)
            assert {f.file_id: f.relative_path for f in listing.files} == {
                file_id: path for path, file_id in ids.items()
            }
            assert recent not in {f.file_id for f in listing.files}
        elsewhere = pc.client.list_local_deletions(pc.watcher_id, str(pc.watch_dir / "other"))
        assert (elsewhere.mode, elsewhere.files) == ("delete", [])

        version = pc.set_retention("off")
        listing = pc.client.list_local_deletions(pc.watcher_id, str(pc.watch_dir))
        assert (listing.mode, listing.policy_version, listing.files) == ("off", version, [])

    def test_a_new_registration_steps_delete_down_to_a_dry_run(
        self, pc: Pc, new_pc: Callable[..., Pc]
    ) -> None:
        [file_id] = pc.collect({f"{RUN}/a.csv": SMALL}).values()
        version = pc.set_retention("delete")

        # The PC was replaced, and the drive was copied over.
        replacement = new_pc()
        replacement.poll()

        assert replacement.on_disk() == {RUN, f"{RUN}/a.csv"}
        assert pc.copy(file_id) == (None, None)
        assert replacement.tally(version + 1, dry_run=True) == Tally(1, len(SMALL))


class TestADryRun:
    def test_counts_what_it_would_do_and_changes_nothing(self, pc: Pc) -> None:
        ids = pc.collect(
            {
                f"{RUN}/a.csv": SMALL,
                f"{RUN}/b.csv": LARGE,
                f"{RUN}/changed.csv": SMALL,
                f"{RUN}/gone.csv": SMALL,
                f"{RUN}/protected.csv": SMALL,
            }
        )
        (pc.watch_dir / RUN / "changed.csv").write_bytes(b"other bytes")
        (pc.watch_dir / RUN / "gone.csv").unlink()
        (pc.watch_dir / RUN / "protected.csv").chmod(0o444)
        on_disk, remembered = pc.on_disk(), pc.remembered()

        def unmarked(file_id: int) -> dict[str, Any]:
            record = pc.record(file_id)
            del record["local_checked_version"]
            return record

        before = {file_id: unmarked(file_id) for file_id in ids.values()}

        version = pc.set_retention("dry_run")
        pc.poll()
        expected = Tally(2, len(SMALL) + len(LARGE), {"changed": 1, "not_found": 1, "read_only": 1})
        assert pc.tally(version, dry_run=True) == expected
        # A second poll has nothing to look at, so nothing is counted twice.
        pc.poll()
        assert pc.tally(version, dry_run=True) == expected
        assert pc.tally(version) == Tally()

        assert {file_id: unmarked(file_id) for file_id in ids.values()} == before
        assert pc.on_disk() == on_disk
        assert pc.remembered() == remembered
        assert pc.rt.state_db.local_deletion_file_ids(pc.watcher_id) == set()

    def test_is_all_that_happens_without_the_opt_in(self, new_pc: Callable[..., Pc]) -> None:
        pc = new_pc()
        [file_id] = pc.collect({f"{RUN}/a.csv": SMALL}).values()
        version = pc.set_retention("delete")

        pc.poll()

        assert pc.on_disk() == {RUN, f"{RUN}/a.csv"}
        assert pc.copy(file_id) == (None, None)
        assert pc.record(file_id)["local_confirmed_at"] is None
        assert pc.tally(version, dry_run=True) == Tally(1, len(SMALL))
        [(reason,)] = db_query(
            pc.env.db_dsn,
            "SELECT local_dry_run_reason::text FROM watchers WHERE id = %s",
            (pc.watcher_id,),
        )
        assert reason == "environment"


class TestADelete:
    def test_with_the_opt_in_the_file_is_deleted_recorded_and_forgotten(self, pc: Pc) -> None:
        ids = pc.collect({f"{RUN}/a.csv": SMALL, f"{RUN}/raw/b.csv": LARGE})
        (pc.watch_dir / RUN / "notes.txt").write_text("not collected")
        version = pc.set_retention("delete")

        again = pc.poll()

        assert again is True
        assert pc.on_disk() == {RUN, f"{RUN}/notes.txt"}
        for file_id in ids.values():
            assert pc.copy(file_id) == ("deleted", None)
            assert pc.record(file_id)["status"] == "uploaded"
        assert pc.tally(version) == Tally(2, len(SMALL) + len(LARGE))
        assert pc.stored("a.csv").read_bytes() == SMALL
        assert pc.stored("b.csv").read_bytes() == LARGE
        # Acknowledged, so the watcher forgot both paths.
        assert pc.remembered() == set()
        assert pc.rt.state_db.local_deletion_file_ids(pc.watcher_id) == set()
        assert pc.poll() is False
        assert pc.errors() == set()

    def test_every_file_name_means_the_same_to_both_sides(self, pc: Pc) -> None:
        # A name that came back different from the server would read as a missing file.
        files = {
            f"{RUN}/scan 01 #3 (50%).csv": SMALL,
            f"{RUN}/ a space first.csv": SMALL,
            f"{RUN}/Probe µ.csv": SMALL,
            # The same letter as one character, and as a letter with a mark after it.
            f"{RUN}/composed \u00e9.csv": SMALL,
            f"{RUN}/decomposed e\u0301.csv": SMALL,
            f"{RUN}/empty.csv": b"",
        }
        ids = pc.collect(files)
        version = pc.set_retention("delete")

        pc.poll()

        assert {pc.copy(file_id) for file_id in ids.values()} == {("deleted", None)}
        assert pc.on_disk() == set()
        assert pc.tally(version) == Tally(6, 5 * len(SMALL))

    def test_a_new_file_at_the_path_gets_a_record_and_an_object_of_its_own(self, pc: Pc) -> None:
        [old] = pc.collect({f"{RUN}/a.csv": SMALL}).values()
        pc.set_retention("delete")
        pc.poll()

        [new] = pc.collect({f"{RUN}/a.csv": LARGE}).values()

        assert new != old
        name = pc.record(new)["filename"]
        assert name != "a.csv"
        assert pc.stored("a.csv").read_bytes() == SMALL
        assert pc.stored(name).read_bytes() == LARGE
        assert pc.copy(old) == ("deleted", None)
        # It leaves the PC in its turn, checked against its own object.
        pc.poll()
        assert pc.copy(new) == ("deleted", None)
        assert pc.on_disk() == set()


class TestANoGo:
    """The answers that aren't a go. The file stays in each case, and is asked about for real."""

    def test_changed(self, pc: Pc) -> None:
        [file_id] = pc.collect({f"{RUN}/a.csv": SMALL}).values()
        path = pc.watch_dir / RUN / "a.csv"
        path.write_bytes(SMALL[::-1])
        version = pc.set_retention("delete")

        assert pc.check(file_id, f"{RUN}/a.csv", policy_version=version) is Ending.SETTLED

        assert path.read_bytes() == SMALL[::-1]
        assert pc.copy(file_id) == ("kept", "changed")
        assert pc.tally(version) == Tally(not_deleted={"changed": 1})
        # The server doesn't list it again.
        assert pc.client.list_local_deletions(pc.watcher_id, str(pc.watch_dir)).files == []

    def test_s3_unverified(self, pc: Pc) -> None:
        [file_id] = pc.collect({f"{RUN}/a.csv": SMALL}).values()
        pc.stored("a.csv").unlink()
        version = pc.set_retention("delete")

        assert pc.check(file_id, f"{RUN}/a.csv", policy_version=version) is Ending.SETTLED

        assert pc.on_disk() == {RUN, f"{RUN}/a.csv"}
        assert pc.copy(file_id) == ("kept", "s3_unverified")
        assert pc.errors() == {"local_file_not_confirmed"}
        assert pc.client.list_local_deletions(pc.watcher_id, str(pc.watch_dir)).files == []

    def test_waiting_upload(self, pc: Pc) -> None:
        [file_id] = pc.collect({f"{RUN}/a.csv": SMALL}).values()
        version = pc.set_retention("delete")
        # Another run has the same path, and its record isn't uploaded. It comes after the list.
        pc.client.report_run(
            pc.instrument_id,
            {
                "run_id": "RUN1-again",
                "source": "watcher",
                "watcher_id": pc.watcher_id,
                "detected_files": [{"filename": "a.csv", "relative_path": f"{RUN}/a.csv"}],
            },
        )

        assert pc.check(file_id, f"{RUN}/a.csv", policy_version=version) is Ending.NO_GO

        assert pc.on_disk() == {RUN, f"{RUN}/a.csv"}
        assert pc.copy(file_id) == (None, None)
        assert pc.record(file_id)["local_confirmed_at"] is None
        # The next list leaves it out.
        assert pc.client.list_local_deletions(pc.watcher_id, str(pc.watch_dir)).files == []

    def test_folder_mismatch(self, pc: Pc, new_pc: Callable[..., Pc]) -> None:
        [file_id] = pc.collect({f"{RUN}/a.csv": SMALL}).values()
        # A copy of the run in another folder, with the same bytes at the same path.
        other = new_pc("elsewhere")
        twin = other.watch_dir / RUN / "a.csv"
        twin.parent.mkdir()
        twin.write_bytes(SMALL)
        version = other.set_retention("delete")

        ending = other.check(file_id, f"{RUN}/a.csv", policy_version=version)

        assert ending is Ending.NO_GO
        assert twin.exists()
        assert (pc.watch_dir / RUN / "a.csv").exists()
        assert pc.copy(file_id) == (None, None)

    @pytest.mark.parametrize("change", ["off", "days", "active_again"])
    def test_policy_changed(self, pc: Pc, change: str) -> None:
        [file_id] = pc.collect({f"{RUN}/a.csv": SMALL}).values()
        version = pc.set_retention("delete")
        if change == "off":
            pc.set_retention("off")
        elif change == "days":
            pc.set_retention("delete", RETENTION_DAYS + 1)
        else:
            # The run gets another file, so it isn't due any more.
            [late] = pc.collect({f"{RUN}/late.csv": SMALL}).values()
            pc.update_file(late, "detected_at = now()")

        ending = pc.check(file_id, f"{RUN}/a.csv", policy_version=version)

        assert ending is Ending.POLICY_CHANGED
        assert (pc.watch_dir / RUN / "a.csv").exists()
        assert pc.copy(file_id) == (None, None)
        assert pc.record(file_id)["local_confirmed_at"] is None

    def test_the_go_is_for_the_bytes_that_were_hashed(self, pc: Pc) -> None:
        """The size and the checksum of the file on the PC decide, both of them."""
        [file_id] = pc.collect({f"{RUN}/a.csv": SMALL}).values()
        version = pc.set_retention("delete")
        _sha256, crc64nvme = file_digests(pc.watch_dir / RUN / "a.csv")

        def ask(*, size_bytes: int, crc64nvme: str) -> tuple[bool, str | None]:
            # As if nobody had asked before.
            pc.update_file(
                file_id,
                "local_state = NULL, local_kept_reason = NULL, local_retry_after = NULL, "
                "local_state_at = NULL",
            )
            reply = pc.client.confirm_local_deletion(
                pc.watcher_id,
                file_id,
                watch_directory=str(pc.watch_dir),
                policy_version=version,
                size_bytes=size_bytes,
                crc64nvme=crc64nvme,
                dry_run=False,
                dry_run_reason=None,
            )
            return reply.go, reply.reason

        assert ask(size_bytes=len(SMALL) + 1, crc64nvme=crc64nvme) == (False, "changed")
        assert ask(size_bytes=len(SMALL), crc64nvme="AAAAAAAAAAA=") == (False, "changed")
        assert ask(size_bytes=len(SMALL), crc64nvme=crc64nvme) == (True, None)


class TestResults:
    def _outcome(
        self,
        pc: Pc,
        file_id: int,
        outcome: str,
        *,
        reason: str | None = None,
        folder: str | None = None,
    ) -> LocalDeletionOutcome:
        return LocalDeletionOutcome(
            file_id=file_id,
            relative_path=f"{RUN}/a.csv",
            watch_directory=folder or str(pc.watch_dir),
            policy_version=pc.set_retention("delete"),
            outcome=outcome,
            reason=reason,
        )

    def test_a_missing_file_is_acknowledged_and_its_path_forgotten(self, pc: Pc) -> None:
        [file_id] = pc.collect({f"{RUN}/a.csv": SMALL}).values()
        (pc.watch_dir / RUN / "a.csv").unlink()
        version = pc.set_retention("delete")

        pc.poll()

        assert pc.copy(file_id) == ("not_found", None)
        assert pc.tally(version) == Tally(not_deleted={"not_found": 1})
        assert pc.remembered() == set()

    def test_a_kept_file_leaves_once_its_cause_is_fixed_and_the_setting_changes(
        self, pc: Pc
    ) -> None:
        ids = pc.collect({f"{RUN}/protected.csv": SMALL, f"{RUN}/edited.csv": LARGE})
        protected = pc.watch_dir / RUN / "protected.csv"
        edited = pc.watch_dir / RUN / "edited.csv"
        protected.chmod(0o444)
        edited.write_bytes(LARGE[::-1])
        pc.set_retention("delete")
        pc.poll()
        assert pc.copy(ids[f"{RUN}/protected.csv"]) == ("kept", "read_only")
        assert pc.copy(ids[f"{RUN}/edited.csv"]) == ("kept", "changed")

        # Fixing the cause isn't enough: the same setting doesn't list them again.
        protected.chmod(0o644)
        edited.write_bytes(LARGE)
        pc.poll()
        assert protected.exists() and edited.exists()

        version = pc.set_retention("delete", RETENTION_DAYS + 1)
        pc.poll()
        assert {pc.copy(file_id) for file_id in ids.values()} == {("deleted", None)}
        assert pc.on_disk() == set()
        assert pc.tally(version) == Tally(2, len(SMALL) + len(LARGE))

    def test_a_kept_file_is_acknowledged_and_remembered(self, pc: Pc) -> None:
        [file_id] = pc.collect({f"{RUN}/a.csv": SMALL}).values()
        (pc.watch_dir / RUN / "a.csv").chmod(0o444)
        version = pc.set_retention("delete")

        pc.poll()

        assert pc.copy(file_id) == ("kept", "read_only")
        assert pc.tally(version) == Tally(not_deleted={"read_only": 1})
        assert pc.remembered() == {f"{RUN}/a.csv"}
        assert pc.rt.state_db.local_deletion_file_ids(pc.watcher_id) == set()

    @pytest.mark.parametrize("reason", ["locked", "read_only", "unsafe_path"])
    def test_the_server_takes_every_reason_the_watcher_gives(self, pc: Pc, reason: str) -> None:
        [file_id] = pc.collect({f"{RUN}/a.csv": SMALL}).values()
        outcome = self._outcome(pc, file_id, "kept", reason=reason)

        assert pc.client.report_local_deletion_results(pc.watcher_id, [outcome]) == [file_id]

        assert pc.copy(file_id) == ("kept", reason)
        # Only a locked file is tried again, a day later.
        retried = pc.record(file_id)["local_retry_after"] is not None
        assert retried == (reason == "locked")

    def test_a_result_sent_twice_is_acknowledged_twice_and_counted_once(self, pc: Pc) -> None:
        [file_id] = pc.collect({f"{RUN}/a.csv": SMALL}).values()
        version = pc.set_retention("delete")
        # A go, whose answer the watcher used.
        pc.update_file(file_id, "local_confirmed_at = now()")
        outcome = self._outcome(pc, file_id, "deleted")

        for _ in range(2):
            assert pc.client.report_local_deletion_results(pc.watcher_id, [outcome]) == [file_id]

        assert pc.copy(file_id) == ("deleted", None)
        assert pc.tally(version) == Tally(1, len(SMALL))

    def test_a_missing_file_with_a_recent_go_was_deleted(self, pc: Pc) -> None:
        # The watcher deleted it and stopped before it could say so.
        [file_id] = pc.collect({f"{RUN}/a.csv": SMALL}).values()
        pc.update_file(file_id, "local_confirmed_at = now()")

        outcome = self._outcome(pc, file_id, "not_found")
        assert pc.client.report_local_deletion_results(pc.watcher_id, [outcome]) == [file_id]

        assert pc.copy(file_id) == ("deleted", None)

    def test_a_missing_file_says_nothing_about_another_folder(self, pc: Pc) -> None:
        [file_id] = pc.collect({f"{RUN}/a.csv": SMALL}).values()

        outcome = self._outcome(pc, file_id, "not_found", folder=str(pc.watch_dir / "other"))
        assert pc.client.report_local_deletion_results(pc.watcher_id, [outcome]) == [file_id]

        assert pc.copy(file_id) == (None, None)

    def test_a_delete_without_a_go_is_an_error_and_changes_nothing(self, pc: Pc) -> None:
        [file_id] = pc.collect({f"{RUN}/a.csv": SMALL}).values()

        outcome = self._outcome(pc, file_id, "deleted")
        assert pc.client.report_local_deletion_results(pc.watcher_id, [outcome]) == [file_id]

        assert pc.copy(file_id) == (None, None)
        assert pc.errors() == {"local_deletion_without_go"}

    def test_a_file_the_server_doesnt_know_is_acknowledged(self, pc: Pc) -> None:
        outcome = self._outcome(pc, 999_999_999, "kept", reason="locked")

        assert pc.client.report_local_deletion_results(pc.watcher_id, [outcome]) == [999_999_999]


# ---------------------------------------------------------------------------
# A server without the feature
# ---------------------------------------------------------------------------


class TestAnOlderServer:
    def test_a_missing_route_is_left_alone_for_a_while_and_then_asked_about_again(
        self, pc: Pc, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # The real server has no routes under this name, and answers as an older one does to the
        # deletion routes. So does a build that production is rolled back to for a few minutes.
        requested: list[str] = []
        send = pc.client._request
        missing = True

        def request(method: str, path: str, **kwargs: Any) -> requests.Response:
            requested.append(path)
            if missing:
                path = path.replace("/local-deletions/", "/no-such-route/")
            return send(method, path, **kwargs)

        monkeypatch.setattr(pc.client, "_request", request)
        # The worker's clock, which stands still until the test moves it.
        now = [time.monotonic()]
        monkeypatch.setattr(local_deletion, "time", SimpleNamespace(monotonic=lambda: now[0]))
        worker = pc.worker()
        the_list = f"/watchers/{pc.watcher_id}/local-deletions/list"

        for _ in range(3):
            assert worker._poll_once() is False
        assert requested == [the_list]

        # The routes are back. The worker asks again by itself, and gets an answer.
        missing = False
        now[0] += worker._interval * LOCAL_DELETION_ROUTE_MISSING_INTERVALS + 1
        worker._poll_once()
        assert requested == [the_list, the_list]
        assert worker._ask_again_at is None

    def test_a_watcher_before_1_6_0_is_told_off(self, pc: Pc) -> None:
        [file_id] = pc.collect({f"{RUN}/a.csv": SMALL}).values()
        version = pc.set_retention("delete")
        older = DataHubClient(f"{pc.env.base_url}/api/v1", api_key=pc.env.api_token)
        older._session.headers["X-Data-Hub-Watcher-Version"] = "1.5.0"

        listing = older.list_local_deletions(pc.watcher_id, str(pc.watch_dir))
        assert (listing.mode, listing.files) == ("off", [])
        reply = older.confirm_local_deletion(
            pc.watcher_id,
            file_id,
            watch_directory=str(pc.watch_dir),
            policy_version=version,
            size_bytes=len(SMALL),
            crc64nvme=file_digests(pc.watch_dir / RUN / "a.csv")[1],
            dry_run=False,
            dry_run_reason=None,
        )
        assert (reply.go, reply.reason) == (False, "policy_changed")
        # The version this package reports does have the feature.
        assert pc.client.list_local_deletions(pc.watcher_id, str(pc.watch_dir)).mode == "delete"


def test_the_two_sides_name_the_same_modes_and_reasons(integration_env: IntegrationEnv) -> None:
    """The enums the server stores hold every value the watcher sends or compares with."""

    def values(enum: str) -> set[str]:
        rows = db_query(integration_env.db_dsn, f"SELECT unnest(enum_range(NULL::{enum}))::text")
        return {cast("str", row[0]) for row in rows}

    assert {local_deletion._DRY_RUN, local_deletion._DELETE, "off"} == values(
        "local_retention_mode"
    )
    sent = {
        local_deletion.LOCAL_KEPT_LOCKED,
        local_deletion.LOCAL_KEPT_READ_ONLY,
        local_deletion.LOCAL_KEPT_UNSAFE_PATH,
    }
    assert sent <= values("file_local_kept_reason")
    assert {local_deletion._ENVIRONMENT_REASON} == values("watcher_dry_run_reason")
