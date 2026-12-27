"""`StateDB.local_deletions`: the rows that carry a local delete over a crash.

A row goes from `intent` (about to delete) to `outcome` (not acknowledged by the server) to
`acknowledged` (still to be forgotten), and is gone once the path has been forgotten.
"""

from __future__ import annotations
import sqlite3
from collections.abc import Callable, Generator
from pathlib import Path

import pytest

from data_hub_watcher.state import LocalDeletionIntent, LocalDeletionOutcome, StateDB

FOLDER = "/lab/data"


def _intent(file_id: int = 1, path: str = "run_a/a.tif") -> LocalDeletionIntent:
    return LocalDeletionIntent(file_id, path, FOLDER, 7, f"{FOLDER}/{path}", 10, 1_000_000_001)


def _outcome(
    file_id: int = 1,
    path: str = "run_a/a.tif",
    outcome: str = "deleted",
    reason: str | None = None,
    *,
    dry_run: bool = False,
    folder: str = FOLDER,
) -> LocalDeletionOutcome:
    return LocalDeletionOutcome(file_id, path, folder, 7, outcome, reason, dry_run)


@pytest.fixture()
def db(tmp_path: Path) -> Generator[StateDB, None, None]:
    state_db = StateDB(tmp_path / "state.db")
    yield state_db
    state_db.close()


def _states(db: StateDB) -> dict[int, str]:
    return dict(db._conn.execute("SELECT file_id, state FROM local_deletions"))


def test_an_intent_and_an_outcome_come_back_as_they_were_saved(db: StateDB) -> None:
    kept = _outcome(2, "run_a/b.tif", "kept", "locked", dry_run=True)
    db.save_local_deletion_intent("w-1", _intent())
    db.save_local_deletion_outcome("w-1", kept)

    assert db.local_deletion_intents("w-1") == [_intent()]
    assert db.local_deletion_outcomes("w-1") == [kept]
    assert db.local_deletion_file_ids("w-1") == {1, 2}
    assert db.local_deletion_intents("w-2") == []
    assert db.local_deletion_outcomes("w-2") == []
    assert db.local_deletion_file_ids("w-2") == set()


def test_they_survive_a_restart(tmp_path: Path) -> None:
    first = StateDB(tmp_path / "state.db")
    first.save_local_deletion_intent("w-1", _intent())
    first.close()

    second = StateDB(tmp_path / "state.db")
    assert second.local_deletion_intents("w-1") == [_intent()]
    second.close()


def test_an_outcome_takes_the_place_of_its_intent(db: StateDB) -> None:
    db.save_local_deletion_intent("w-1", _intent())
    db.save_local_deletion_outcome("w-1", _outcome())

    assert _states(db) == {1: "outcome"}


def test_discarding_an_intent_leaves_an_outcome_alone(db: StateDB) -> None:
    db.save_local_deletion_intent("w-1", _intent(1))
    db.save_local_deletion_outcome("w-1", _outcome(2, "run_a/b.tif"))

    db.discard_local_deletion_intent("w-1", 1)
    db.discard_local_deletion_intent("w-1", 2)

    assert _states(db) == {2: "outcome"}


def test_outcomes_are_listed_oldest_first(db: StateDB) -> None:
    for file_id in (5, 2, 9):
        db.save_local_deletion_outcome("w-1", _outcome(file_id, f"run_a/{file_id}.tif"))

    assert [o.file_id for o in db.local_deletion_outcomes("w-1")] == [5, 2, 9]


def test_an_acknowledged_file_stays_only_while_its_path_has_to_be_forgotten(db: StateDB) -> None:
    db.save_local_deletion_outcome("w-1", _outcome(1, "run_a/deleted.tif"))
    db.save_local_deletion_outcome("w-1", _outcome(2, "run_a/missing.tif", "not_found"))
    db.save_local_deletion_outcome("w-1", _outcome(3, "run_a/kept.tif", "kept", "locked"))
    db.save_local_deletion_outcome("w-1", _outcome(4, "run_a/dry.tif", "not_found", dry_run=True))
    db.save_local_deletion_outcome("w-1", _outcome(5, "run_a/waiting.tif"))

    db.acknowledge_local_deletions("w-1", [1, 2, 3, 4, 99])

    assert _states(db) == {1: "acknowledged", 2: "acknowledged", 5: "outcome"}
    assert db.local_deletions_to_forget() == ["run_a/deleted.tif", "run_a/missing.tif"]


def test_forgetting_a_path_ends_its_row_and_no_other(db: StateDB) -> None:
    db.save_local_deletion_outcome("w-1", _outcome(1, "run_a/a.tif"))
    db.save_local_deletion_outcome("w-1", _outcome(2, "run_a/b.tif"))
    db.acknowledge_local_deletions("w-1", [1, 2])
    # The same path again, for a file of another run that isn't acknowledged yet.
    db.save_local_deletion_outcome("w-1", _outcome(3, "run_a/a.tif", "not_found"))

    db.forget_path("run_a/a.tif")

    assert _states(db) == {2: "acknowledged", 3: "outcome"}


def test_a_forget_that_fails_leaves_the_path_to_be_forgotten(db: StateDB) -> None:
    db.record_report("run_a", [("run_a/a.tif", "a.tif", 10, 1.0, 1.0)], new_run=True)
    db.save_local_deletion_outcome("w-1", _outcome())
    db.acknowledge_local_deletions("w-1", [1])
    db._conn.execute(
        "CREATE TRIGGER refuse BEFORE DELETE ON detected_files "
        "BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END"
    )
    db._conn.commit()

    with pytest.raises(sqlite3.Error):
        db.forget_path("run_a/a.tif")

    assert db.local_deletions_to_forget() == ["run_a/a.tif"]


def test_what_to_forget_can_be_limited_to_a_folder(db: StateDB) -> None:
    db.save_local_deletion_outcome("w-1", _outcome(1, "run_a/a.tif"))
    db.save_local_deletion_outcome("w-1", _outcome(2, "run_a/b.tif", folder="/lab/old"))
    db.acknowledge_local_deletions("w-1", [1, 2])

    assert db.local_deletions_to_forget(FOLDER) == ["run_a/a.tif"]
    assert db.local_deletions_to_forget() == ["run_a/a.tif", "run_a/b.tif"]


def test_another_registration_drops_the_work_but_not_what_is_left_to_forget(db: StateDB) -> None:
    db.save_local_deletion_intent("w-old", _intent(1, "run_a/a.tif"))
    db.save_local_deletion_outcome("w-old", _outcome(2, "run_a/b.tif"))
    db.save_local_deletion_outcome("w-old", _outcome(3, "run_a/c.tif"))
    db.acknowledge_local_deletions("w-old", [3])
    db.save_local_deletion_outcome("w-1", _outcome(4, "run_a/d.tif"))

    assert db.delete_local_deletions_of_other_watchers("w-1") == 2

    # The dedup rows of the file that is gone are kept across registrations too.
    assert db.local_deletions_to_forget() == ["run_a/c.tif"]
    assert _states(db) == {3: "acknowledged", 4: "outcome"}


class TestWasDeletedLocally:
    @pytest.mark.parametrize(
        ("save", "expected"),
        [
            (lambda db: db.save_local_deletion_intent("w-1", _intent()), True),
            (lambda db: db.save_local_deletion_outcome("w-1", _outcome()), True),
            (
                lambda db: db.save_local_deletion_outcome("w-1", _outcome(outcome="not_found")),
                True,
            ),
            (
                lambda db: db.save_local_deletion_outcome(
                    "w-1", _outcome(outcome="kept", reason="locked")
                ),
                False,
            ),
            (
                lambda db: db.save_local_deletion_outcome(
                    "w-1", _outcome(outcome="not_found", dry_run=True)
                ),
                False,
            ),
            (lambda db: None, False),
        ],
        ids=["intent", "deleted", "not-found", "kept", "dry-run", "nothing"],
    )
    def test_by_row(self, db: StateDB, save: Callable[[StateDB], None], expected: bool) -> None:
        save(db)
        assert db.was_deleted_locally("run_a/a.tif", FOLDER) is expected
        assert db.was_deleted_locally("run_a/a.tif", "/lab/other") is False
        assert db.was_deleted_locally("run_a/b.tif", FOLDER) is False

    def test_until_the_path_is_forgotten(self, db: StateDB) -> None:
        db.save_local_deletion_outcome("w-1", _outcome())
        db.acknowledge_local_deletions("w-1", [1])
        assert db.was_deleted_locally("run_a/a.tif", FOLDER) is True

        db.forget_path("run_a/a.tif")
        assert db.was_deleted_locally("run_a/a.tif", FOLDER) is False


@pytest.mark.parametrize(
    ("statement", "write"),
    [
        ("INSERT", lambda db: db.save_local_deletion_intent("w-1", _intent(2))),
        ("INSERT", lambda db: db.save_local_deletion_outcome("w-1", _outcome(2))),
        ("UPDATE", lambda db: db.acknowledge_local_deletions("w-1", [1])),
        ("DELETE", lambda db: db.delete_local_deletion_outcomes("w-1", [1])),
        ("DELETE", lambda db: db.delete_local_deletions_of_other_watchers("w-2")),
    ],
    ids=["intent", "outcome", "acknowledge", "delete", "delete-of-other-watchers"],
)
def test_a_write_that_fails_is_rolled_back(
    db: StateDB, statement: str, write: Callable[[StateDB], object]
) -> None:
    db.save_local_deletion_outcome("w-1", _outcome(1))
    db._conn.execute(
        f"CREATE TRIGGER refuse BEFORE {statement} ON local_deletions "
        "BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END"
    )
    db._conn.commit()

    with pytest.raises(sqlite3.IntegrityError, match="database or disk is full"):
        write(db)

    assert not db._conn.in_transaction
    assert _states(db) == {1: "outcome"}


def test_a_database_from_before_the_table_gets_it_without_losing_rows(tmp_path: Path) -> None:
    path = tmp_path / "old.db"
    old = StateDB(path)
    old.record_report("RUN1", [("RUN1/a.tif", "a.tif", 10, 1.0, 1.0)], new_run=True)
    old._conn.execute("DROP TABLE local_deletions")
    old._conn.commit()
    old.close()

    db = StateDB(path)
    assert db.get_run("RUN1") is not None
    db.save_local_deletion_intent("w-1", _intent())
    assert db.local_deletion_intents("w-1") == [_intent()]
    db.close()
