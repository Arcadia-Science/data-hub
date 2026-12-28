"""The states a test watcher can be put into, and how to get there.

There are two state machines, and `program.Program` runs both.

**Wanted state**: what someone asked for with `test-watchers set`. A PC starts at `online`.

==================  ======================================================  =================
State               Event                                                   Next
==================  ======================================================  =================
Any                 `set X`                                                 Baseline, then X
X                   `set X` again                                           No change, or X
                                                                            again if X expires
                                                                            or can't show any
                                                                            more
`connecting`        15 minutes                                              `never-checked-in`
`restarting`,       15 minutes                                              `unresponsive`
Linux
`restarting`,       Windows is back                                         `online`
Windows
Any, not reached    The program dies, a step fails, or the command that     No change. The recipe
                    has to help is gone                                     runs again, until
                                                                            another `set`
Any, once reached   The watcher or the program dies                         No change. A watcher
                                                                            that should run is
                                                                            started again
Any, once reached   Someone changes the settings in Data Hub                No change. `status`
                                                                            says what shows now
Any                 The PC is switched off and on                           `online`
Any, once reached   Data Hub no longer has our watcher for the instrument   `online`
                    (it was reseeded, or someone deregistered it)
`deregistered`      Data Hub has no watcher for the instrument              No change
==================  ======================================================  =================

**Enrollment**: how far a PC is from the baseline, which is online and running the settings
the program sent. Every recipe in `RECIPES` starts there, so each state needs one recipe,
whatever the PC was doing before. `enrollment` works the state out from what is true now and
nothing remembers it, so a step that was cut off is simply taken again.

==================  ======================================================  =================
State               What the program does                                   Next
==================  ======================================================  =================
`NOT_ENROLLED`      Takes over the instrument's watcher, or registers one,  `NO_SETTINGS`
                    and clears the watcher's local database
`NO_SETTINGS`       Sends its settings and starts the watcher               `BASELINE`
`BASELINE`          Nothing                                                 (stays)
==================  ======================================================  =================
"""

from __future__ import annotations
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from enum import Enum, StrEnum, auto


class State(StrEnum):
    """What someone can ask for."""

    ONLINE = "online"
    STOPPED = "stopped"
    FOLDER_MISSING = "folder-missing"
    NO_SETTINGS = "no-settings"
    SETTINGS_UNAVAILABLE = "settings-unavailable"
    CONNECTING = "connecting"
    NEVER_CHECKED_IN = "never-checked-in"
    UNRESPONSIVE = "unresponsive"
    RESTARTING = "restarting"
    DEREGISTERED = "deregistered"
    CHANGE_APPLIED = "change-applied"
    CHANGE_PENDING = "change-pending"
    CHANGE_REJECTED = "change-rejected"


class Step(Enum):
    """One thing a recipe does. `Program` has a method for each."""

    START = auto()
    STOP = auto()
    KILL = auto()
    # Clear the watcher's local database, so it has no record of its settings.
    FORGET = auto()
    HIDE_FOLDER = auto()
    # Refuse the watcher's requests for its settings, from the next start on.
    BLOCK_SETTINGS = auto()
    REGISTER = auto()
    # Tell Data Hub the PC is restarting, as a watcher does when Windows shuts down.
    SAY_RESTARTING = auto()
    # A watcher's token may not do these, so the `test-watchers` command does them.
    DEREGISTER = auto()
    SAVE_CHANGE = auto()
    SAVE_BAD_FOLDER = auto()


@dataclass(frozen=True)
class Shown:
    """What Data Hub says about an instrument, in the words of its API."""

    connection: str
    reason: str | None
    # Null for an instrument with no watcher.
    settings: str | None

    def __str__(self) -> str:
        connection = f"{self.connection} ({self.reason})" if self.reason else self.connection
        return f"{connection}, settings {self.settings or '-'}"


@dataclass(frozen=True)
class Recipe:
    steps: tuple[Step, ...]
    shows: Shown
    # Whether the watcher is left running. If it is and it dies, the program starts it again.
    watcher_runs: bool = False
    # How long after the last step Data Hub shows the state. These are the limits in
    # web/lib/api/watcher-status.ts.
    shown_after: timedelta = timedelta(0)
    # What the state turns into by itself, and when.
    becomes: tuple[timedelta, State] | None = None
    # Whether the PC restarts once whoever asked has their answer. It forgets everything then, so
    # it comes back `online`.
    restarts_pc: bool = False


_SILENT = timedelta(minutes=5)
_EXPECTED_BACK = timedelta(minutes=15)

RECIPES: dict[State, Recipe] = {
    State.ONLINE: Recipe(
        steps=(),
        shows=Shown("online", None, "applied"),
        watcher_runs=True,
    ),
    State.STOPPED: Recipe(
        steps=(Step.STOP,),
        shows=Shown("offline", "stopped", "applied"),
    ),
    State.FOLDER_MISSING: Recipe(
        steps=(Step.HIDE_FOLDER,),
        shows=Shown("offline", "folder_missing", "applied"),
        watcher_runs=True,
    ),
    State.NO_SETTINGS: Recipe(
        steps=(Step.DEREGISTER, Step.REGISTER, Step.START),
        shows=Shown("offline", "no_settings", "none"),
        watcher_runs=True,
    ),
    State.SETTINGS_UNAVAILABLE: Recipe(
        # A watcher with a record of its settings runs on it, so the record has to go too.
        steps=(Step.STOP, Step.FORGET, Step.BLOCK_SETTINGS, Step.START),
        shows=Shown("offline", "settings_unavailable", "applied"),
        watcher_runs=True,
    ),
    State.CONNECTING: Recipe(
        steps=(Step.DEREGISTER, Step.REGISTER),
        shows=Shown("connecting", None, "none"),
        becomes=(_EXPECTED_BACK, State.NEVER_CHECKED_IN),
    ),
    State.NEVER_CHECKED_IN: Recipe(
        steps=(Step.DEREGISTER, Step.REGISTER),
        shows=Shown("offline", "never_checked_in", "none"),
        shown_after=_EXPECTED_BACK,
    ),
    State.UNRESPONSIVE: Recipe(
        steps=(Step.KILL,),
        shows=Shown("offline", "unresponsive", "applied"),
        shown_after=_SILENT,
    ),
    State.RESTARTING: Recipe(
        # A normal stop would cancel the uploads people requested. A restart doesn't.
        steps=(Step.KILL, Step.SAY_RESTARTING),
        shows=Shown("restarting", None, "applied"),
        becomes=(_EXPECTED_BACK, State.UNRESPONSIVE),
    ),
    State.DEREGISTERED: Recipe(
        steps=(Step.DEREGISTER, Step.KILL),
        shows=Shown("offline", "deregistered", None),
    ),
    State.CHANGE_APPLIED: Recipe(
        steps=(Step.SAVE_CHANGE,),
        shows=Shown("online", None, "applied"),
        watcher_runs=True,
    ),
    State.CHANGE_PENDING: Recipe(
        steps=(Step.STOP, Step.SAVE_CHANGE),
        shows=Shown("offline", "stopped", "pending"),
    ),
    State.CHANGE_REJECTED: Recipe(
        steps=(Step.SAVE_BAD_FOLDER,),
        shows=Shown("online", None, "rejected"),
        watcher_runs=True,
    ),
}


# A Windows PC really restarts. Nothing blocks a service's requests for its settings, because the
# proxy that does it lives in the program, and the service starts without the program.
WINDOWS_RECIPES: dict[State, Recipe] = {
    state: recipe for state, recipe in RECIPES.items() if state is not State.SETTINGS_UNAVAILABLE
} | {State.RESTARTING: replace(RECIPES[State.ONLINE], restarts_pc=True)}


def expired(state: State, reached_at: datetime, now: datetime) -> State | None:
    """The state that *state* has turned into by itself since *reached_at*, if any."""
    becomes = RECIPES[state].becomes
    if becomes is None or now - reached_at < becomes[0]:
        return None
    return becomes[1]


def lost_watcher(state: State, mine: str | None, active: str | None) -> bool:
    """Whether Data Hub stopped having our watcher (*mine*) for the instrument.

    *active* is the watcher it has now. For `deregistered`, none is what was asked for.
    """
    if state is State.DEREGISTERED and active is None:
        return False
    return active != mine


class Enrollment(Enum):
    NOT_ENROLLED = auto()
    NO_SETTINGS = auto()
    BASELINE = auto()


def enrollment(
    *, mine: str | None, active: str | None, has_our_settings: bool, shown: Shown
) -> Enrollment:
    """How far the PC is from the baseline.

    *mine* is the watcher this PC is set up as, and *active* the one Data Hub has for the
    instrument. *has_our_settings* is whether the watcher is running and the settings the program
    sent are its last change.
    """
    if active is None or active != mine:
        return Enrollment.NOT_ENROLLED
    if not has_our_settings or shown != RECIPES[State.ONLINE].shows:
        return Enrollment.NO_SETTINGS
    return Enrollment.BASELINE
