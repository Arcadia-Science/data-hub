"""`Program` against a small stand-in for Data Hub and the watcher, with a clock of its own."""

from __future__ import annotations
import itertools
import json
import shutil
from collections.abc import Callable
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, cast

import pytest

from data_hub_watcher.config_io import load_config
from data_hub_watcher.constants import SYSTEM_SHUTDOWN_STATUS_REASON, state_db_path
from test_watchers import program
from test_watchers.api import Api, ApiError, shown
from test_watchers.cli import help_with
from test_watchers.mailbox import ask, look, write
from test_watchers.pcs import PCS, WINDOWS_PC, Pc
from test_watchers.program import Program
from test_watchers.states import RECIPES, Shown, State

APP_URL = "http://datahub.test"
PC = PCS["jolene-fplc"]
SEEDED_SETTINGS = PC.settings(Path("C:/Users/Peanut/Documents"))

EACH_STATE = [(pc, state) for pc in (PC, WINDOWS_PC) for state in pc.recipes]
each_state = pytest.mark.parametrize(("pc", "state"), EACH_STATE)
# A Windows PC doesn't stay in `restarting`.
each_lasting_state = pytest.mark.parametrize(
    ("pc", "state"), [(pc, state) for pc, state in EACH_STATE if not pc.recipes[state].restarts_pc]
)


class CutOff(BaseException):
    """The program was killed."""


class DataHub:
    """One instrument. It has the rules of the real server that the recipes rely on."""

    def __init__(self) -> None:
        self.now = datetime(2026, 1, 1, tzinfo=timezone.utc)
        self.down = False
        self.on_call: Callable[[], None] = lambda: None
        # The heartbeat that a killed watcher left on its way: its ID, and what it says.
        self.late: tuple[str, dict[str, Any]] | None = None
        self._ids = itertools.count(1)
        self.reseed()

    def reseed(self) -> None:
        """Drop everything, and add a watcher that runs its first settings change."""
        self.watchers: dict[str, dict[str, Any]] = {}
        watcher = self.watchers[self._add_watcher()]
        watcher |= {"status": "watching", "heard": self.now}
        watcher["revisions"] = [{"revision": 1, "status": "applied", "settings": SEEDED_SETTINGS}]

    def _add_watcher(self) -> str:
        name = f"watcher-{next(self._ids)}"
        self.watchers[name] = {
            "status": "registered",
            "reason": None,
            "heard": None,
            "created": self.now,
            "deleted": False,
            "revisions": [],
        }
        return name

    def active(self) -> str | None:
        return next((name for name, each in self.watchers.items() if not each["deleted"]), None)

    def receive_late(self) -> None:
        if self.late and (row := self.watchers.get(self.late[0])) and not row["deleted"]:
            row |= {**self.late[1], "heard": self.now}
        self.late = None

    # -- the calls of `Api` --

    def _called(self) -> None:
        self.on_call()
        if self.down:
            raise ApiError("Data Hub isn't answering")

    def instrument(self, _instrument_id: str) -> dict[str, Any]:
        self._called()
        name = self.active()
        if name is None:
            return {"connection": {"state": "offline", "reason": "deregistered"}, "watcher": None}
        watcher = self.watchers[name]
        revisions = watcher["revisions"]
        return {
            "connection": self._connection(watcher),
            "watcher": {
                "id": name,
                "config_state": revisions[-1]["status"] if revisions else "none",
            },
        }

    def _connection(self, watcher: dict[str, Any]) -> dict[str, Any]:
        silent = self.now - (watcher["heard"] or watcher["created"])
        match watcher["status"]:
            case "registered":
                state, reason = (
                    ("connecting", None)
                    if silent <= timedelta(minutes=15)
                    else ("offline", "never_checked_in")
                )
            case "stopped" if watcher["reason"]:
                state, reason = (
                    ("restarting", None)
                    if silent <= timedelta(minutes=15)
                    else ("offline", "unresponsive")
                )
            case "stopped":
                state, reason = "offline", "stopped"
            case _ if silent > timedelta(minutes=5):
                state, reason = "offline", "unresponsive"
            case "watching":
                state, reason = "online", None
            case _:
                state, reason = "offline", watcher["reason"]
        return {"state": state, "reason": reason}

    def newest_revision(self, watcher_id: str) -> dict[str, Any] | None:
        self._called()
        revisions = self.watchers[watcher_id]["revisions"]
        return dict(revisions[-1]) if revisions else None

    def register(self, _instrument_id: str, _hostname: str, _os_info: str) -> str:
        self._called()
        if self.active():
            raise ApiError("already has an active watcher", 409)
        return self._add_watcher()

    def heartbeat(self, watcher_id: str, body: dict[str, Any]) -> None:
        self._called()
        watcher = self.watchers.get(watcher_id)
        if watcher is None or watcher["deleted"]:
            raise ApiError("not found", 404)
        watcher |= {
            "status": body["status"],
            "reason": body.get("status_reason"),
            "heard": self.now,
        }

    def send_settings(self, watcher_id: str, base: int | None, settings: dict[str, Any]) -> None:
        self._called()
        revisions = self.watchers[watcher_id]["revisions"]
        if base != (revisions[-1]["revision"] if revisions else None):
            raise ApiError("stale revision", 409)
        for each in revisions:
            if each["status"] == "pending":
                each["status"] = "superseded"
        number = (base or 0) + 1
        revisions.append({"revision": number, "status": "pending", "settings": settings})

    def save_settings(self, watcher_id: str, base: int | None, settings: dict[str, Any]) -> None:
        watcher = self.watchers[watcher_id]
        if watcher["heard"] is None:
            raise ApiError("update the watcher first", 409)
        newest = watcher["revisions"][-1] if watcher["revisions"] else None
        if newest and newest["revision"] == base and newest["settings"] == settings:
            raise ApiError("No changes", 400)
        self.send_settings(watcher_id, base, settings)

    def deregister(self, watcher_id: str) -> None:
        self._called()
        self.watchers[watcher_id]["deleted"] = True


class Watcher:
    """What the real watcher does with its config file, local database and watch folder."""

    def __init__(self, data_hub: DataHub, config_folder: Path) -> None:
        self._data_hub = data_hub
        self._config_path = config_folder / "config.yaml"
        self._database = state_db_path(config_folder, "preview")
        self._up = False
        self.starts = 0

    def running(self) -> bool:
        return self._up

    def start(self) -> None:
        self._data_hub.on_call()
        assert not self._up
        self._up = True
        self.starts += 1
        self.beat()

    def stop(self) -> None:
        self._data_hub.on_call()
        if self._up:
            self._data_hub.heartbeat(self._id(), {"status": "stopped"})
        self._up = False

    def kill(self) -> None:
        self._data_hub.on_call()
        if self._up and (row := self._data_hub.watchers.get(self._id())):
            self._data_hub.late = self._id(), {key: row[key] for key in ("status", "reason")}
        self._up = False

    def _id(self) -> str:
        watcher_id = load_config(self._config_path).watcher_id
        assert watcher_id is not None
        return watcher_id

    def record(self) -> dict[str, Any] | None:
        """The settings it runs, and the number of the last change it has seen."""
        return json.loads(self._database.read_text()) if self._database.exists() else None

    def beat(self) -> None:
        """One heartbeat, and what the watcher does with the answer."""
        row = self._data_hub.watchers.get(self._id()) if self._up else None
        if row is None:
            return
        if row["deleted"]:
            self._up = False
            return
        if load_config(self._config_path).api_base_url == f"{APP_URL}/api/v1":
            self._read_settings(row["revisions"])
            why_waiting = "no_settings"
        else:
            why_waiting = "settings_unavailable"
        record = self.record()
        if record and not Path(record["settings"]["watch_directory"]).is_dir():
            why_waiting = "folder_missing"
        elif record:
            why_waiting = None
        row |= {
            "status": "waiting" if why_waiting else "watching",
            "reason": why_waiting,
            "heard": self._data_hub.now,
        }

    def _read_settings(self, revisions: list[dict[str, Any]]) -> None:
        record = self.record()
        newest = revisions[-1] if revisions else None
        # It has seen every change up to the one it runs, so a lower number is old news.
        if newest is None or (record and newest["revision"] <= record["seen"]):
            return
        if newest["status"] == "pending":
            good = Path(newest["settings"]["watch_directory"]).is_dir()
            newest["status"] = "applied" if good else "rejected"
        if newest["status"] == "applied":
            record = {"settings": newest["settings"]}
        if record:
            self._database.write_text(json.dumps({**record, "seen": newest["revision"]}))


class Lab:
    """A PC with a program on it, and someone who runs commands."""

    def __init__(self, folder: Path, pc: Pc = PC) -> None:
        self.pc = pc
        self.data_hub = DataHub()
        self.config_folder = folder / ".data-hub"
        self.run_folder = folder / "run"
        self.watch_folder = folder / "Data"
        self.config_folder.mkdir()
        self.run_folder.mkdir()
        self.command_is_there = True
        self.restart_at: datetime | None = None
        self.switch_on()

    @property
    def api(self) -> Api:
        return cast("Api", self.data_hub)

    def start_program(self) -> None:
        """Start the program. In a container it first ends the watcher that an earlier one left.
        The Windows service goes on without the program."""
        if not (self.pc.windows and hasattr(self, "watcher")):
            self.watcher = Watcher(self.data_hub, self.config_folder)
        self.program = Program(
            self.pc,
            api=self.api,
            app_url=APP_URL,
            environment="preview",
            process=self.watcher,
            config_folder=self.config_folder,
            watch_folder=self.watch_folder,
            run_folder=self.run_folder,
            restart_pc=self.restart_pc if self.pc.windows else None,
            cancel_restart=self.cancel_restart if self.pc.windows else None,
            sleep=self.sleep,
            clock=lambda: self.data_hub.now,
        )

    def switch_on(self) -> None:
        shutil.rmtree(self.run_folder)
        self.run_folder.mkdir()
        self.watcher = Watcher(self.data_hub, self.config_folder)
        self.start_program()

    def restart_pc(self) -> None:
        """What Windows does: nothing yet, and nothing more if it is asked again."""
        self.restart_at = self.restart_at or self.data_hub.now + timedelta(seconds=15)

    def cancel_restart(self) -> None:
        self.restart_at = None

    def _restart_if_due(self) -> None:
        if self.restart_at is None or self.data_hub.now < self.restart_at:
            return
        self.restart_at = None
        body = {"status": "stopped", "status_reason": SYSTEM_SHUTDOWN_STATUS_REASON}
        if watcher_id := self.data_hub.active():
            self.data_hub.heartbeat(watcher_id, body)
            assert self.shows() == Shown("restarting", None, "applied")
        self.switch_on()

    def sleep(self, seconds: float) -> None:
        self.data_hub.on_call()
        self.data_hub.now += timedelta(seconds=seconds)
        self.data_hub.receive_late()
        self.watcher.beat()
        status = look(self.run_folder)
        # A command leaves once it has its answer.
        waiting = status["request"] and status["request"] not in status["answers"]
        if self.command_is_there and waiting and status["needs"]:
            help_with(self.api, status["needs"])

    def passes(self, seconds: float) -> None:
        """Let the program work for a while."""
        until = self.data_hub.now + timedelta(seconds=seconds)
        while self.data_hub.now < until:
            self.program.one_pass()
            self.sleep(5)
            self._restart_if_due()

    def ask(self, state: State) -> str:
        return ask(self.run_folder, {"do": "set", "state": state})

    def set(self, state: State) -> None:
        name = self.ask(state)
        self.program.one_pass()
        assert self.answer(name) == {}, look(self.run_folder)

    def answer(self, name: str) -> dict[str, Any] | None:
        return look(self.run_folder)["answers"].get(name)

    @property
    def wanted(self) -> str:
        return look(self.run_folder)["wanted"]

    def shows(self) -> Shown:
        return shown(self.data_hub.instrument(self.pc.instrument_id))

    def assert_in(self, state: State) -> None:
        """Data Hub shows *state*, now or once the time it takes has passed."""
        recipe = self.pc.recipes[state]
        now = self.data_hub.now
        if recipe.shown_after:
            assert self.shows() != recipe.shows
            self.data_hub.now += recipe.shown_after + timedelta(seconds=1)
        assert self.shows() == recipe.shows
        assert self.watcher.running() == recipe.watcher_runs
        self.data_hub.now = now


@pytest.fixture
def pc() -> Pc:
    """The PC of `lab`. A test with a parameter of this name gets that one."""
    return PC


@pytest.fixture
def lab(tmp_path: Path, pc: Pc) -> Lab:
    return Lab(tmp_path, pc)


def test_a_pc_that_is_switched_on_takes_over_the_seeded_watcher(lab: Lab) -> None:
    seeded = lab.data_hub.active()
    lab.program.one_pass()
    lab.assert_in(State.ONLINE)
    assert lab.data_hub.active() == seeded
    record = lab.watcher.record()
    assert record is not None and record["settings"] == PC.settings(lab.watch_folder)


@each_state
def test_every_state_is_reached_from_every_state(lab: Lab, pc: Pc, state: State) -> None:
    for before in pc.recipes:
        lab.set(before)
        lab.set(state)
        lab.assert_in(state)


@each_lasting_state
def test_a_state_lasts(lab: Lab, state: State) -> None:
    lab.set(state)
    shows = lab.shows()
    lab.passes(4 * 60)
    assert lab.wanted == state
    assert lab.shows() == shows


@pytest.mark.parametrize(("pc", "target"), EACH_STATE)
def test_a_program_that_is_killed_anywhere_finishes_after_a_restart(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, pc: Pc, target: State
) -> None:
    """Kill it at its first write or call to Data Hub, the watcher or the clock, then in a new lab
    at its second, and so on until it gets to the end."""
    before = State.CHANGE_REJECTED if target is not State.CHANGE_REJECTED else State.STOPPED
    for cut_at in itertools.count(1):
        folder = tmp_path / str(cut_at)
        folder.mkdir()
        lab = Lab(folder, pc)
        lab.set(before)
        name = lab.ask(target)
        calls = itertools.count(1)

        # From then on nothing works, so that no `finally` writes anything either.
        def cut(calls: itertools.count[int] = calls, cut_at: int = cut_at) -> None:
            if next(calls) >= cut_at:
                raise CutOff

        def cut_or_write(path: Path, content: dict[str, Any], lab: Lab = lab) -> None:
            lab.data_hub.on_call()
            write(path, content)

        monkeypatch.setattr(program, "write", cut_or_write)
        lab.data_hub.on_call = cut
        try:
            lab.program.one_pass()
        except CutOff:
            lab.data_hub.on_call = lambda: None
            lab.start_program()
            if pc.recipes[target].restarts_pc:
                lab.program.one_pass()
                assert lab.answer(name) == {}, cut_at
                lab.passes(60)
                assert lab.answer(name) is None, "it never restarted"
                lab.assert_in(State.ONLINE)
                continue
            lab.passes(30)
            assert lab.answer(name) == {}, cut_at
            lab.assert_in(target)
        else:
            assert cut_at > 5
            return


def test_the_second_of_two_requests_waits_and_then_wins(lab: Lab) -> None:
    first, second = lab.ask(State.STOPPED), lab.ask(State.FOLDER_MISSING)
    lab.program.one_pass()
    lab.assert_in(State.STOPPED)
    assert (lab.answer(first), lab.answer(second)) == ({}, None)
    lab.program.one_pass()
    lab.assert_in(State.FOLDER_MISSING)
    assert lab.answer(second) == {}


@each_state
def test_asking_again_starts_over_only_if_the_state_expires(lab: Lab, state: State) -> None:
    lab.set(state)
    before = lab.data_hub.active(), lab.watcher.starts, look(lab.run_folder)["reached_at"]
    lab.data_hub.now += timedelta(minutes=1)
    lab.watcher.beat()
    lab.set(state)
    after = lab.data_hub.active(), lab.watcher.starts, look(lab.run_folder)["reached_at"]
    if lab.pc.recipes[state].becomes:
        assert after != before
    else:
        assert after[:2] == before[:2]
    lab.assert_in(state)


@each_lasting_state
def test_asking_again_right_after_a_reseed_starts_over(lab: Lab, state: State) -> None:
    """Before the program has noticed that its watcher is gone."""
    lab.set(state)
    lab.data_hub.reseed()
    lab.set(state)
    lab.assert_in(state)
    lab.passes(program.CHECK_SECONDS + 30)
    assert lab.wanted == state


@each_state
def test_asking_again_after_a_change_in_the_app_gets_there(lab: Lab, state: State) -> None:
    """A saved change shows as pending until a watcher takes it, and here none may be running."""
    lab.set(state)
    watcher_id = lab.data_hub.active()
    if watcher_id is None or lab.data_hub.watchers[watcher_id]["heard"] is None:
        return
    newest = lab.data_hub.newest_revision(watcher_id)
    changed = {**lab.pc.settings(lab.watch_folder), "upload_parallelism": 9}
    lab.data_hub.save_settings(watcher_id, newest["revision"] if newest else None, changed)
    lab.set(state)
    lab.assert_in(state)


def test_online_brings_back_our_settings(lab: Lab) -> None:
    lab.set(State.ONLINE)
    watcher_id = lab.data_hub.active()
    assert watcher_id is not None
    changed = {**lab.pc.settings(lab.watch_folder), "upload_parallelism": 9}
    lab.data_hub.save_settings(watcher_id, 2, changed)
    lab.watcher.beat()
    assert (lab.watcher.record() or {})["settings"] == changed
    lab.set(State.ONLINE)
    assert (lab.watcher.record() or {})["settings"] == PC.settings(lab.watch_folder)


def test_a_state_the_pc_does_not_know_is_refused(lab: Lab) -> None:
    """The command can be from a newer checkout. The requests after it still get their turn."""
    lab.set(State.ONLINE)
    unknown = ask(lab.run_folder, {"do": "set", "state": "a-newer-state"})
    lab.program.one_pass()
    assert "a-newer-state" in (lab.answer(unknown) or {})["error"]
    lab.set(State.STOPPED)
    lab.assert_in(State.STOPPED)


def test_a_request_is_taken_once(lab: Lab) -> None:
    """The program can be killed after it wrote down a request, and before it removed it."""
    name = lab.ask(State.CONNECTING)
    request = lab.run_folder / "requests" / f"{name}.json"
    content = request.read_text()
    lab.program.one_pass()
    registered = lab.data_hub.active()
    request.write_text(content)
    lab.program.one_pass()
    assert lab.data_hub.active() == registered
    assert not request.exists()


@each_state
def test_a_reseed_brings_every_state_back_online(lab: Lab, state: State) -> None:
    lab.set(state)
    lab.data_hub.reseed()
    lab.passes(program.CHECK_SECONDS + 30)
    assert lab.wanted == State.ONLINE
    lab.assert_in(State.ONLINE)

    # A watcher that kept its database would say it applied this, and not run it.
    lab.set(State.CHANGE_APPLIED)
    record = lab.watcher.record()
    assert record is not None and record["settings"]["upload_parallelism"] == 2


@each_state
def test_a_deregistered_watcher_enrolls_again_unless_that_is_wanted(lab: Lab, state: State) -> None:
    lab.set(state)
    if watcher_id := lab.data_hub.active():
        lab.data_hub.deregister(watcher_id)
    lab.passes(program.CHECK_SECONDS + 30)
    lab.assert_in(State.DEREGISTERED if state is State.DEREGISTERED else State.ONLINE)


@each_state
def test_a_pc_that_is_switched_off_and_on_goes_online(lab: Lab, state: State) -> None:
    lab.set(state)
    lab.switch_on()
    lab.program.one_pass()
    assert lab.wanted == State.ONLINE
    lab.assert_in(State.ONLINE)


@pytest.mark.parametrize(
    ("state", "next_state"),
    [(State.CONNECTING, State.NEVER_CHECKED_IN), (State.RESTARTING, State.UNRESPONSIVE)],
)
def test_a_state_that_expires_turns_into_the_next(
    lab: Lab, state: State, next_state: State
) -> None:
    lab.set(state)
    lab.passes(14 * 60)
    assert (lab.wanted, lab.shows()) == (state, RECIPES[state].shows)
    lab.passes(2 * 60)
    assert (lab.wanted, lab.shows()) == (next_state, RECIPES[next_state].shows)


@each_lasting_state
def test_a_state_lasts_when_the_watcher_or_the_program_dies(lab: Lab, state: State) -> None:
    lab.set(state)
    before = lab.data_hub.active(), lab.shows()
    lab.watcher.kill()
    lab.passes(10)
    lab.assert_in(state)
    lab.start_program()
    lab.passes(10)
    lab.assert_in(state)
    assert (lab.data_hub.active(), lab.shows()) == before


@pytest.mark.parametrize("pc", [WINDOWS_PC])
def test_a_windows_restart_is_answered_first_and_ends_online(lab: Lab) -> None:
    """The restart takes the mailbox with it, so an answer that isn't out by then is lost."""
    lab.set(State.CHANGE_APPLIED)
    name = lab.ask(State.RESTARTING)
    lab.program.one_pass()
    assert (lab.answer(name), lab.restart_at) == ({}, None)
    lab.program.one_pass()
    assert lab.restart_at is not None
    lab.passes(60)
    assert lab.answer(name) is None
    assert lab.wanted == State.ONLINE
    lab.assert_in(State.ONLINE)
    lab.passes(4 * 60)
    assert lab.restart_at is None


@pytest.mark.parametrize("pc", [WINDOWS_PC])
def test_a_state_that_is_asked_for_before_windows_goes_down_lasts(lab: Lab) -> None:
    lab.set(State.RESTARTING)
    lab.program.one_pass()
    assert lab.restart_at is not None
    lab.set(State.STOPPED)
    lab.passes(60)
    assert lab.wanted == State.STOPPED
    lab.assert_in(State.STOPPED)


@pytest.mark.parametrize("pc", [WINDOWS_PC])
def test_a_state_that_windows_does_not_have_is_refused(lab: Lab) -> None:
    lab.set(State.ONLINE)
    name = lab.ask(State.SETTINGS_UNAVAILABLE)
    lab.program.one_pass()
    assert "settings-unavailable" in (lab.answer(name) or {})["error"]
    lab.assert_in(State.ONLINE)


def test_a_late_heartbeat_does_not_undo_a_restart(lab: Lab) -> None:
    """A killed watcher's last heartbeat can arrive after it is dead."""
    lab.set(State.RESTARTING)
    lab.sleep(1)
    lab.assert_in(State.RESTARTING)


def test_the_program_waits_out_an_outage(lab: Lab) -> None:
    name = lab.ask(State.STOPPED)
    lab.data_hub.down = True
    lab.passes(30)
    assert look(lab.run_folder)["problem"] == "Data Hub isn't answering"
    lab.data_hub.down = False
    lab.passes(10)
    assert lab.answer(name) == {}
    assert look(lab.run_folder)["problem"] is None


def test_a_step_for_the_command_waits_until_there_is_one(lab: Lab) -> None:
    lab.command_is_there = False
    asked_at = lab.data_hub.now
    name = lab.ask(State.DEREGISTERED)
    lab.program.one_pass()
    status = look(lab.run_folder)
    assert (lab.answer(name), status["needs"]) == (None, None)
    assert "deregister" in status["problem"]
    lab.assert_in(State.ONLINE)
    # Whoever asks next has waited this long for a command that isn't there.
    assert lab.data_hub.now - asked_at < timedelta(seconds=60)

    # The next command gets it done, and the one that went away is told.
    lab.command_is_there = True
    lab.set(State.DEREGISTERED)
    assert "error" in (lab.answer(name) or {})


def test_drop_files_puts_one_run_after_another_in_the_watch_folder(lab: Lab) -> None:
    lab.set(State.ONLINE)
    name = ask(lab.run_folder, {"do": "drop-files", "runs": 2})
    lab.program.one_pass()
    answer = lab.answer(name)
    assert answer is not None and len(set(answer["runs"])) == 2
    files = [path for path in lab.watch_folder.rglob("*") if path.is_file()]
    assert len(files) == 2 * len(PC.sample_files)
    lab.assert_in(State.ONLINE)


def test_dropping_files_twice_in_a_row_makes_different_runs(lab: Lab) -> None:
    lab.set(State.ONLINE)
    runs = []
    for _ in range(2):
        name = ask(lab.run_folder, {"do": "drop-files", "runs": 5})
        lab.program.one_pass()
        runs += (lab.answer(name) or {})["runs"]
        lab.sleep(1)
    assert len(set(runs)) == 10


def test_drop_files_needs_a_watch_folder(lab: Lab) -> None:
    lab.set(State.FOLDER_MISSING)
    name = ask(lab.run_folder, {"do": "drop-files", "runs": 1})
    lab.program.one_pass()
    assert "error" in (lab.answer(name) or {})
    lab.assert_in(State.FOLDER_MISSING)
