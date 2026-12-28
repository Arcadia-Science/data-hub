"""The two state machines, against the tables in the docstring of `test_watchers.states`."""

from __future__ import annotations
from datetime import datetime, timedelta, timezone

import pytest

from test_watchers.states import (
    RECIPES,
    WINDOWS_RECIPES,
    Enrollment,
    Shown,
    State,
    enrollment,
    expired,
    lost_watcher,
)

NOW = datetime(2026, 1, 1, tzinfo=timezone.utc)
ONLINE = RECIPES[State.ONLINE].shows


def test_every_state_has_a_recipe() -> None:
    assert set(RECIPES) == set(State)


def test_windows_differs_in_two_states() -> None:
    assert set(State) - set(WINDOWS_RECIPES) == {State.SETTINGS_UNAVAILABLE}
    different = {state for state in WINDOWS_RECIPES if WINDOWS_RECIPES[state] != RECIPES[state]}
    assert different == {State.RESTARTING}
    assert [state for state in WINDOWS_RECIPES if WINDOWS_RECIPES[state].restarts_pc] == [
        State.RESTARTING
    ]
    assert not any(recipe.restarts_pc for recipe in RECIPES.values())


@pytest.mark.parametrize("state", State)
def test_only_two_states_expire_and_only_after_15_minutes(state: State) -> None:
    turns_into = {
        State.CONNECTING: State.NEVER_CHECKED_IN,
        State.RESTARTING: State.UNRESPONSIVE,
    }
    limit = timedelta(minutes=15)
    assert expired(state, NOW, NOW + limit - timedelta(seconds=1)) is None
    assert expired(state, NOW, NOW + limit) == turns_into.get(state)


@pytest.mark.parametrize("state", State)
def test_another_watcher_or_none_means_ours_is_lost(state: State) -> None:
    assert not lost_watcher(state, "ours", "ours")
    assert lost_watcher(state, "ours", "another")
    assert lost_watcher(state, "ours", None) == (state is not State.DEREGISTERED)


@pytest.mark.parametrize(
    ("mine", "active", "has_our_settings", "shown", "expected"),
    [
        (None, None, False, Shown("offline", "deregistered", None), Enrollment.NOT_ENROLLED),
        (None, "seeded", True, ONLINE, Enrollment.NOT_ENROLLED),
        ("old", None, True, ONLINE, Enrollment.NOT_ENROLLED),
        ("old", "seeded", True, ONLINE, Enrollment.NOT_ENROLLED),
        ("ours", "ours", False, Shown("connecting", None, "none"), Enrollment.NO_SETTINGS),
        ("ours", "ours", False, ONLINE, Enrollment.NO_SETTINGS),
        ("ours", "ours", True, Shown("offline", "stopped", "applied"), Enrollment.NO_SETTINGS),
        ("ours", "ours", True, Shown("online", None, "pending"), Enrollment.NO_SETTINGS),
        ("ours", "ours", True, ONLINE, Enrollment.BASELINE),
    ],
)
def test_enrollment(
    mine: str | None,
    active: str | None,
    has_our_settings: bool,
    shown: Shown,
    expected: Enrollment,
) -> None:
    found = enrollment(mine=mine, active=active, has_our_settings=has_our_settings, shown=shown)
    assert found is expected
