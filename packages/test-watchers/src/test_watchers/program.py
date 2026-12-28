"""The program on each pretend PC. It owns the PC's state, and commands only ask it for things.

It takes the requests that commands leave in its `mailbox` one at a time, so the second of two
commands waits for the first. It writes down what it was asked for before it starts on it, so a
program that was killed in the middle starts that recipe again.
"""

from __future__ import annotations
import json
import logging
import platform
import socket
import time
from collections.abc import Callable
from dataclasses import asdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from data_hub_shared.testing_proxy import FaultProxy
from data_hub_watcher.config_io import load_config, save_config
from data_hub_watcher.constants import (
    DEFAULT_CONFIG_FILENAME,
    SYSTEM_SHUTDOWN_STATUS_REASON,
    reset_state_db,
)
from data_hub_watcher.models import InstrumentIdentity, WatcherConfig
from test_watchers.api import Api, shown
from test_watchers.mailbox import Status, look, patiently, write
from test_watchers.pcs import Pc
from test_watchers.process import WatcherEnvironment, WatcherProcess
from test_watchers.states import (
    Enrollment,
    Shown,
    State,
    Step,
    enrollment,
    expired,
    lost_watcher,
)

logger = logging.getLogger(__name__)

# How often to check that Data Hub still has this PC's watcher.
CHECK_SECONDS = 60
RETRY_SECONDS = 5
# How long to wait for Data Hub to show something. The app compiles each route the first time
# it is asked for, so the first answers are slow.
WAIT_SECONDS = 90
# How long to wait for a command to do what this PC may not. Shorter, because the command can be
# gone, and the next request waits for its turn meanwhile.
HELP_SECONDS = 30
# How many answers to keep, for commands that haven't read theirs yet.
_ANSWERS_KEPT = 20


class NotReached(Exception):
    """Data Hub didn't show what a step should lead to. The program tries again."""


class Program:
    def __init__(
        self,
        pc: Pc,
        *,
        api: Api,
        app_url: str,
        environment: WatcherEnvironment,
        process: WatcherProcess,
        config_folder: Path,
        watch_folder: Path,
        run_folder: Path,
        restart_pc: Callable[[], None] | None = None,
        cancel_restart: Callable[[], None] | None = None,
        sleep: Callable[[float], None] = time.sleep,
        clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
    ) -> None:
        self._pc = pc
        self._api = api
        self._app_url = app_url
        self._environment = environment
        self._process = process
        self._restart_pc = restart_pc
        self._cancel_restart = cancel_restart
        self._config_folder = config_folder
        self._config_path = config_folder / DEFAULT_CONFIG_FILENAME
        self._watch_folder = watch_folder
        self._hidden_folder = watch_folder.with_name(f"{watch_folder.name} (moved away)")
        self._run_folder = run_folder
        self._sleep = sleep
        self._clock = clock
        self._settings = pc.settings(watch_folder)
        self._proxy: FaultProxy | None = None
        self._checked_at: datetime | None = None
        self._status = self._saved_status()
        self._steps: dict[Step, Callable[[], None]] = {
            Step.START: self._start,
            Step.STOP: self._process.stop,
            Step.KILL: self._process.kill,
            Step.FORGET: self._forget,
            Step.HIDE_FOLDER: self._hide_folder,
            Step.BLOCK_SETTINGS: self._block_settings,
            Step.REGISTER: self._register,
            Step.SAY_RESTARTING: self._say_restarting,
            Step.DEREGISTER: self._deregister,
            Step.SAVE_CHANGE: self._save_change,
            Step.SAVE_BAD_FOLDER: self._save_bad_folder,
        }

    def run(self) -> None:
        while True:
            self.one_pass()
            self._sleep(RETRY_SECONDS if self._status.problem else 1)

    def one_pass(self) -> None:
        """Take one request if there is one, and do what is left to do for the wanted state."""
        try:
            self._take_request()
            self._watch_over()
            if self._status.reached_at is None:
                self._reach(self._status.wanted)
        except Exception as exc:
            logger.warning("%s: %s", self._status.wanted, exc)
            self._update(problem=str(exc) or type(exc).__name__)
        else:
            if self._status.problem:
                self._update(problem=None)

    # -- the wanted state ---------------------------------------------------

    def _saved_status(self) -> Status:
        saved = look(self._run_folder)
        return Status(
            wanted=State(saved["wanted"]),
            request=saved["request"],
            reached_at=saved["reached_at"],
            answers=saved["answers"],
        )

    def _update(self, **changes: Any) -> None:
        for name, value in changes.items():
            setattr(self._status, name, value)
        write(self._run_folder / "status.json", asdict(self._status))

    def _answer(self, request: str | None, answer: dict[str, Any], /, **changes: Any) -> None:
        """Answer *request*, if there is one, and make *changes* to the status.

        In one write, because a command leaves once it has its answer. After a kill in between,
        the recipe would run again with nobody to help.
        """
        answers = {**self._status.answers, request: answer} if request else self._status.answers
        self._update(answers=dict(list(answers.items())[-_ANSWERS_KEPT:]), **changes)

    def _want(self, state: State, request: str | None = None) -> None:
        logger.info("Going to %s", state)
        error = {"error": f"Something else came first: {state}"}
        self._answer(self._status.request, error, wanted=state, request=request, reached_at=None)

    def _take_request(self) -> None:
        waiting = sorted((self._run_folder / "requests").glob("*.json"))
        if not waiting:
            return
        name = waiting[0].stem
        request = json.loads(waiting[0].read_text(encoding="utf-8"))
        # A program that was killed right here finds a request it has already taken.
        if name != self._status.request and name not in self._status.answers:
            if request["do"] == "drop-files":
                self._answer(name, self._drop_files(request["runs"]))
            elif request["state"] not in self._pc.recipes:
                # The command is from another checkout than this PC.
                error = f"This PC doesn't know {request['state']}. Run `up` to start a new one"
                self._answer(name, {"error": error})
            elif self._stays(state := State(request["state"])):
                self._answer(name, {})
            else:
                if self._pc.recipes[self._status.wanted].restarts_pc and self._cancel_restart:
                    # It would undo the new state after its command was told that it is reached.
                    # First, because a program that is killed right here restarts the PC again.
                    self._cancel_restart()
                self._want(state, name)
        patiently(waiting[0].unlink)

    def _stays(self, state: State) -> bool:
        """Whether asking for *state* changes nothing. `online` is always checked, because it
        also means running our settings."""
        recipe = self._pc.recipes[state]
        if state is not self._status.wanted or self._status.reached_at is None:
            return False
        if state is State.ONLINE or recipe.becomes:
            return False
        # `_watch_over` can take a minute to notice this.
        if lost_watcher(state, self._mine(), self._active_watcher()):
            return False
        now = self._shown()
        if recipe.shown_after:
            # It may not show yet. It never will once someone has saved a change in Data Hub.
            return now.settings == recipe.shows.settings
        return now == recipe.shows

    def _watch_over(self) -> None:
        """Notice what happened to a state that was reached."""
        if self._status.reached_at is None:
            return
        if self._proxy is not None:
            # It keeps every request it saw.
            self._proxy.clear_log()
        now = self._clock()
        wanted = self._status.wanted
        if self._pc.recipes[wanted].restarts_pc and self._restart_pc is not None:
            # Whoever asked has their answer by now. Each pass asks again until the PC goes down.
            self._restart_pc()
            return
        died = self._pc.recipes[wanted].watcher_runs and not self._process.running()
        due = self._checked_at is None or now - self._checked_at >= timedelta(seconds=CHECK_SECONDS)
        if died or due:
            active = self._active_watcher()
            self._checked_at = now
            if lost_watcher(wanted, self._mine(), active):
                self._want(State.ONLINE)
                return
        if died:
            # Not the recipe again: it can need a command, and there is none by now.
            if wanted is State.SETTINGS_UNAVAILABLE and self._proxy is None:
                self._block_settings()
            self._start()
        elif turned := expired(wanted, datetime.fromisoformat(self._status.reached_at), now):
            self._update(wanted=turned)

    def _reach(self, state: State) -> None:
        recipe = self._pc.recipes[state]
        self._to_baseline()
        for step in recipe.steps:
            logger.info("%s: %s", state, step.name)
            self._steps[step]()
        if not recipe.shown_after:
            self._wait_until(lambda: self._shown() == recipe.shows, f"show {recipe.shows}")
        logger.info("Reached %s", state)
        self._checked_at = self._clock()
        reached_at = self._checked_at.isoformat()
        self._answer(self._status.request, {}, request=None, reached_at=reached_at)

    # -- enrollment ---------------------------------------------------------

    def _to_baseline(self) -> None:
        """Get to the baseline from anywhere. See `states` for the table."""
        self._unblock_settings()
        self._show_folder()
        actions = {
            Enrollment.NOT_ENROLLED: self._enroll,
            Enrollment.NO_SETTINGS: self._send_settings_and_start,
        }

        def there() -> bool:
            action = actions.get(self._enrollment())
            if action is None:
                return True
            action()
            return False

        self._wait_until(there, "show the watcher online with its settings")

    def _enrollment(self) -> Enrollment:
        instrument = self._api.instrument(self._pc.instrument_id)
        mine = self._mine()
        active = instrument["watcher"]["id"] if instrument["watcher"] else None
        return enrollment(
            mine=mine,
            active=active,
            has_our_settings=mine is not None and active == mine and self._has_our_settings(mine),
            shown=shown(instrument),
        )

    def _has_our_settings(self, watcher_id: str) -> bool:
        """Whether the watcher is running and our settings are its last change. What Data Hub
        shows says whether it has applied them."""
        newest = self._api.newest_revision(watcher_id)
        return (
            self._process.running() and newest is not None and newest["settings"] == self._settings
        )

    def _enroll(self) -> None:
        if active := self._active_watcher():
            self._take_over(active)
        else:
            self._register()

    def _register(self) -> None:
        # The names a watcher gives when `data-hub-watcher init` registers it.
        os_info = f"{platform.system()} {platform.release()}"
        self._take_over(self._api.register(self._pc.instrument_id, socket.gethostname(), os_info))

    def _take_over(self, watcher_id: str) -> None:
        """Set this PC up as *watcher_id*.

        The local database goes first. It holds the settings of the last watcher and their
        revision number. Revisions start from 1 again for a new watcher, so a watcher that kept
        the database would take new settings for old ones and not run them.
        """
        self._process.kill()
        self._forget()
        self._configure(watcher_id, self._app_url)

    def _send_settings_and_start(self) -> None:
        mine = self._mine()
        assert mine is not None
        newest = self._api.newest_revision(mine)
        if (
            newest is None
            or newest["settings"] != self._settings
            or newest["status"] not in ("pending", "applied")
        ):
            base = newest["revision"] if newest else None
            self._api.send_settings(mine, base, self._settings)
        if not self._process.running():
            self._start()

    # -- steps --------------------------------------------------------------

    def _start(self) -> None:
        mine = self._mine()
        assert mine is not None
        self._configure(mine, self._proxy.base_url if self._proxy else self._app_url)
        self._process.start()

    def _forget(self) -> None:
        # A process that was just killed can hold the file for another moment.
        patiently(lambda: reset_state_db(self._config_folder, self._environment))

    def _hide_folder(self) -> None:
        patiently(lambda: self._watch_folder.rename(self._hidden_folder))

    def _show_folder(self) -> None:
        if self._hidden_folder.exists():
            patiently(lambda: self._hidden_folder.rename(self._watch_folder))
        self._watch_folder.mkdir(parents=True, exist_ok=True)

    def _block_settings(self) -> None:
        self._proxy = FaultProxy(self._app_url)
        self._proxy.start()
        # Both ways a watcher reads its settings: the latest change, and the list of them.
        self._proxy.add_fault("status", method="GET", path=r"/config-revisions(/latest)?(\?|$)")

    def _unblock_settings(self) -> None:
        if self._proxy is not None:
            self._process.kill()
            self._proxy.stop()
            self._proxy = None

    def _say_restarting(self) -> None:
        mine = self._mine()
        assert mine is not None
        # The killed watcher's last heartbeat can still be on its way, and has to arrive first.
        self._sleep(1)
        body = {"status": "stopped", "status_reason": SYSTEM_SHUTDOWN_STATUS_REASON}
        self._api.heartbeat(mine, body)

    def _deregister(self) -> None:
        mine = self._mine()
        self._have_command_do(
            {"do": "deregister", "watcher_id": mine}, lambda: self._active_watcher() != mine
        )

    def _save_change(self) -> None:
        self._save({"upload_parallelism": 2})

    def _save_bad_folder(self) -> None:
        self._save({"watch_directory": str(self._watch_folder.with_name("No such folder"))})

    def _save(self, change: dict[str, Any]) -> None:
        mine = self._mine()
        assert mine is not None
        newest = self._api.newest_revision(mine)
        assert newest is not None
        base = newest["revision"]

        def saved() -> bool:
            latest = self._api.newest_revision(mine)
            return latest is not None and latest["revision"] > base

        self._have_command_do(
            {
                "do": "save_settings",
                "watcher_id": mine,
                "base": base,
                "settings": {**self._settings, **change},
            },
            saved,
        )

    def _have_command_do(self, needs: dict[str, Any], done: Callable[[], bool]) -> None:
        """Have the command that is waiting for us do something, and wait until Data Hub shows
        it. This PC's token isn't allowed to."""
        self._update(needs=needs)
        try:
            what = f"{needs['do'].replace('_', ' ')}: run the command again"
            self._wait_until(done, what, HELP_SECONDS)
        finally:
            self._update(needs=None)

    # -- helpers ------------------------------------------------------------

    def _drop_files(self, runs: int) -> dict[str, Any]:
        if not self._watch_folder.is_dir():
            return {"error": "The watch folder is missing, so there is nowhere to put files"}
        names: list[str] = []
        when = self._clock()
        while len(names) < runs:
            name, paths = self._pc.sample_run(when)
            # Runs are named after a second, and an earlier request for several has used the
            # seconds after it too.
            if not (self._watch_folder / paths[0]).exists():
                for path in paths:
                    file = self._watch_folder / path
                    file.parent.mkdir(parents=True, exist_ok=True)
                    content = f"file,made at\n{path},{when.isoformat()}\n"
                    file.write_text(content, encoding="utf-8")
                names.append(name)
            when += timedelta(seconds=1)
        return {"runs": names}

    def _configure(self, watcher_id: str, app_url: str) -> None:
        config = WatcherConfig(
            version=1,
            environment=self._environment,
            api_base_urls={self._environment: f"{app_url}/api/v1"},
            watcher_ids={self._environment: watcher_id},
            # Files that were dropped while no watcher was set up are uploaded too.
            initial_scan="full",
            instrument=InstrumentIdentity(id=self._pc.instrument_id),
        )
        save_config(config, self._config_path)

    def _mine(self) -> str | None:
        """The watcher this PC is set up as."""
        return load_config(self._config_path).watcher_id if self._config_path.exists() else None

    def _active_watcher(self) -> str | None:
        """The watcher Data Hub has for the instrument."""
        watcher = self._api.instrument(self._pc.instrument_id)["watcher"]
        return watcher["id"] if watcher else None

    def _shown(self) -> Shown:
        return shown(self._api.instrument(self._pc.instrument_id))

    def _wait_until(
        self, done: Callable[[], bool], what: str, seconds: float = WAIT_SECONDS
    ) -> None:
        deadline = self._clock() + timedelta(seconds=seconds)
        while not done():
            if self._clock() >= deadline:
                raise NotReached(f"Data Hub didn't {what}")
            self._sleep(0.5)
