"""The `test-watchers` command: what it refuses, what it says, and what it hands to Docker."""

from __future__ import annotations
import json
from pathlib import Path
from typing import Any, cast

import click
import pytest
from click.testing import CliRunner

from test_watchers import containers, local
from test_watchers.api import Api, ApiError
from test_watchers.cli import cli, help_with, note
from test_watchers.local import Local, database_on_this_computer, token
from test_watchers.pcs import PCS
from test_watchers.states import RECIPES, Shown, State

WEB_ENV = {
    "AUTH_SECRET": "a-secret-for-this-test",
    "BETTER_AUTH_URL": "http://localhost:3000",
    "DATABASE_URL": "postgres://postgres:postgres@127.0.0.1:5432/data-hub-local",
}


@pytest.fixture(autouse=True)
def docker_calls(monkeypatch: pytest.MonkeyPatch) -> list[tuple[Any, dict[str, Any]]]:
    """What was handed to Docker, which never runs. The developer's own test watchers may."""
    calls: list[tuple[Any, dict[str, Any]]] = []
    monkeypatch.setattr(
        containers.subprocess, "run", lambda command, **options: calls.append((command, options))
    )
    return calls


@pytest.fixture
def web_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> pytest.MonkeyPatch:
    monkeypatch.setattr(local, "_REPO", tmp_path)
    for name, value in WEB_ENV.items():
        monkeypatch.setenv(name, value)
    return monkeypatch


# web/tests/unit/test-watcher-tokens.test.ts expects the same two tokens, so a change to only
# one side fails.
@pytest.mark.parametrize(
    ("role", "expected"),
    [
        ("watcher", "dhub_a75725b90dbb56274abf4d69d58fd7dc17bb328cadd60bd21ffd202cb6e6fad3"),
        ("command", "dhub_fa26af219564af569bc3c02818d2247b8f111f8ea215071bedca8fdd540fe742"),
    ],
)
def test_the_tokens_are_the_ones_the_seed_adds(role: str, expected: str) -> None:
    assert token("a-secret-for-this-test", role) == expected


@pytest.mark.parametrize("host", ["127.0.0.1", "localhost"])
def test_a_database_on_this_computer_is_fine(host: str) -> None:
    parts = database_on_this_computer(f"postgres://me:secret@{host}:5432/data-hub-local")
    assert parts["hostaddr"] == "127.0.0.1"


@pytest.mark.parametrize(
    "url",
    [
        "postgres://me:secret@db.example.org/data-hub",
        "postgres://me:secret@localhost.example.org/data-hub",
        # libpq takes the host from here and not from the address.
        "postgres://me:secret@127.0.0.1/data-hub?host=db.example.org",
        "postgres://me:secret@127.0.0.1/data-hub?hostaddr=192.0.2.1",
        # It tries each of these in turn.
        "postgres://me:secret@127.0.0.1,db.example.org/data-hub",
        "postgres:///data-hub",
    ],
)
def test_a_database_anywhere_else_is_refused(url: str) -> None:
    with pytest.raises(click.ClickException, match="isn't a database on this computer") as error:
        database_on_this_computer(url)
    assert "secret" not in error.value.message


def test_only_an_app_on_this_computer_is_local(web_env: pytest.MonkeyPatch) -> None:
    Local()
    web_env.setenv("BETTER_AUTH_URL", "https://datahub.example.org")
    with pytest.raises(click.ClickException, match="isn't this computer"):
        Local()


def test_staging_is_not_available() -> None:
    for command in (["up"], ["status"], ["set", "jolene-fplc", "stopped"], ["down"]):
        result = CliRunner().invoke(cli, [*command, "--env", "staging"])
        assert result.exit_code == 1
        assert "aren't available on staging yet" in result.output


def test_docker_never_gets_the_token_where_it_can_be_read_back(
    docker_calls: list[tuple[Any, dict[str, Any]]], tmp_path: Path
) -> None:
    containers.up(tmp_path, PCS.values(), "http://host.docker.internal:3000", "dhub_secret")
    for command, options in docker_calls:
        assert "dhub_secret" not in str(command)
        assert "dhub_secret" not in options.get("input", "")
    compose = json.loads(docker_calls[-1][1]["input"])
    assert {name: each["hostname"] for name, each in compose["services"].items()} == {
        pc.instrument_id: pc.hostname for pc in PCS.values()
    }


class _RefusingApi:
    def __init__(self, status: int) -> None:
        self._status = status

    def deregister(self, _watcher_id: str) -> None:
        raise ApiError("refused", self._status)


def test_help_ignores_a_step_that_is_already_done() -> None:
    needs = {"do": "deregister", "watcher_id": "w"}
    help_with(cast("Api", _RefusingApi(409)), needs)
    with pytest.raises(ApiError):
        help_with(cast("Api", _RefusingApi(403)), needs)


def _look(state: State, **changes: Any) -> dict[str, Any]:
    reached_at = "2026-01-01T10:00:00+00:00"
    return {"wanted": state, "reached_at": reached_at, "problem": None, **changes}


@pytest.mark.parametrize(
    ("now", "look", "expected"),
    [
        (RECIPES[State.ONLINE].shows, None, "No test watcher is running for it"),
        (RECIPES[State.STOPPED].shows, _look(State.STOPPED), "Asked for stopped"),
        (
            RECIPES[State.ONLINE].shows,
            _look(State.STOPPED, reached_at=None, problem="no answer"),
            "Asked for stopped, not there yet: no answer",
        ),
        (
            RECIPES[State.ONLINE].shows,
            _look(State.UNRESPONSIVE),
            "Asked for unresponsive, which shows at 10:05",
        ),
        (
            RECIPES[State.UNRESPONSIVE].shows,
            _look(State.UNRESPONSIVE),
            "Asked for unresponsive",
        ),
        (
            RECIPES[State.CONNECTING].shows,
            _look(State.CONNECTING),
            "Asked for connecting, turns into never-checked-in at 10:15",
        ),
        (
            Shown("offline", "stopped", "applied"),
            _look(State.ONLINE),
            "Asked for online, but Data Hub shows something else: "
            "expected online, settings applied",
        ),
    ],
)
def test_note(
    monkeypatch: pytest.MonkeyPatch, now: Shown, look: dict[str, Any] | None, expected: str
) -> None:
    monkeypatch.setattr("test_watchers.cli._clock_time", lambda when: when.strftime("%H:%M"))
    assert note(now, look) == expected
