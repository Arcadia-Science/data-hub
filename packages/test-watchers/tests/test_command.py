"""The `test-watchers` command: what it refuses, what it says, and what it hands to Docker."""

from __future__ import annotations
import json
from pathlib import Path
from typing import Any, cast
from unittest.mock import MagicMock

import click
import pytest
from click.testing import CliRunner

from test_watchers import containers, local
from test_watchers.api import Api, ApiError
from test_watchers.cli import cli, help_with, note
from test_watchers.containers import PcOff
from test_watchers.local import Local, database_on_this_computer, token
from test_watchers.pcs import PCS
from test_watchers.process import watcher_variables
from test_watchers.states import RECIPES, WINDOWS_RECIPES, Shown, State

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


def test_the_secret_is_the_text_in_the_env_file(
    web_env: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """The seed reads the file with Node's dotenv, which leaves `${...}` alone."""
    web_env.delenv("AUTH_SECRET")
    (tmp_path / "web").mkdir()
    (tmp_path / "web/.env").write_text("AUTH_SECRET=a-${HOME}-secret!!\n")
    assert Local()._watcher_token == token("a-${HOME}-secret!!", "watcher")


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


def test_a_watcher_that_is_in_another_database_is_an_error(web_env: pytest.MonkeyPatch) -> None:
    """The app can use another database than DATABASE_URL, and then the state would never show."""
    connection = MagicMock()
    connection.cursor.return_value.__enter__.return_value.rowcount = 0
    web_env.setattr("psycopg2.connect", lambda **_: connection)
    with pytest.raises(click.ClickException, match="Does the web app use another one"):
        Local().skip_wait(State.UNRESPONSIVE, "w")


def test_only_an_app_on_this_computer_is_local(web_env: pytest.MonkeyPatch) -> None:
    Local()
    web_env.setenv("BETTER_AUTH_URL", "https://datahub.example.org")
    with pytest.raises(click.ClickException, match="isn't this computer"):
        Local()


def test_local_has_no_windows_pc_and_no_ref(web_env: pytest.MonkeyPatch) -> None:
    result = CliRunner().invoke(cli, ["set", "windows-test-pc", "stopped", "--env", "local"])
    assert result.exit_code == 1
    assert "windows-test-pc is only on staging" in result.output
    with pytest.raises(click.ClickException, match="--ref is for staging"):
        Local().up("staging")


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


def test_a_container_reports_to_local_unless_it_is_told_otherwise() -> None:
    """`preview` is what keeps a local watcher from updating itself."""
    local = containers.compose_file(PCS.values(), "http://host.docker.internal:3000")
    staging = containers.compose_file(
        PCS.values(), "https://datahub.example.org", image="other", environment="staging"
    )
    pc = "jolene-fplc"
    assert local["services"][pc]["environment"] == {
        "TEST_WATCHER_INSTRUMENT": pc,
        "TEST_WATCHER_APP_URL": "http://host.docker.internal:3000",
    }
    assert staging["services"][pc]["environment"]["TEST_WATCHER_ENVIRONMENT"] == "staging"
    assert staging["services"][pc]["image"] == "other"
    preview_variables = watcher_variables("preview", "t", may_delete_files=False)
    staging_variables = watcher_variables("staging", "t", may_delete_files=False)
    assert "DATA_HUB_WATCHER_UPDATE_IDLE_TICKS" not in preview_variables
    assert "DATA_HUB_WATCHER_UPDATE_IDLE_TICKS" in staging_variables


def test_docker_compose_only_touches_the_test_watchers(
    docker_calls: list[tuple[Any, dict[str, Any]]], tmp_path: Path
) -> None:
    """Whatever project the developer's shell or folder names."""
    containers.up(tmp_path, PCS.values(), "http://host.docker.internal:3000", "dhub_secret")
    containers.down()
    compose = [command for command, _ in docker_calls if command[1] == "compose"]
    assert len(compose) == 2
    for command in compose:
        assert command[2:4] == ["-p", "data-hub-test-watchers"]
        assert "--remove-orphans" in command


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


def test_up_stops_waiting_when_a_pc_is_off(
    web_env: pytest.MonkeyPatch, docker_calls: list[tuple[Any, dict[str, Any]]]
) -> None:
    first, asked = next(iter(PCS)), []

    def look(_self: Local, instrument: str) -> dict[str, Any]:
        asked.append(instrument)
        if instrument == first:
            raise PcOff("no such container")
        return _look(State.ONLINE, reached_at=None)

    web_env.setattr(Local, "look", look)
    web_env.setattr(Api, "instruments", lambda _: [])
    result = CliRunner().invoke(cli, ["up", "--env", "local"])
    assert f"isn't running. Start it with `up`. ({first})" in result.output
    assert len(asked) == len(PCS)


def test_up_says_which_pc_took_too_long(
    web_env: pytest.MonkeyPatch, docker_calls: list[tuple[Any, dict[str, Any]]]
) -> None:
    slow = _look(State.ONLINE, reached_at=None, problem="no network")
    web_env.setattr(
        Local,
        "look",
        lambda _, instrument: slow if instrument == "jolene-fplc" else _look(State.ONLINE),
    )
    web_env.setattr(Api, "instruments", lambda _: [])
    web_env.setattr("test_watchers.cli._WAIT_SECONDS", 0)
    result = CliRunner().invoke(cli, ["up", "--env", "local"])
    assert "took too long. jolene-fplc: no network." in result.output


def test_resume_is_only_for_staging(
    web_env: pytest.MonkeyPatch, docker_calls: list[tuple[Any, dict[str, Any]]]
) -> None:
    result = CliRunner().invoke(cli, ["resume", "--env", "local"])
    assert result.exit_code == 1
    assert "come back by themselves when Docker does" in result.output
    assert docker_calls == []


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
            _look(State.UNRESPONSIVE, reached_at="2999-01-01T10:00:00+00:00"),
            "Asked for unresponsive, which shows at 10:05",
        ),
        (
            Shown("offline", "unresponsive", "pending"),
            _look(State.UNRESPONSIVE),
            "Asked for unresponsive, but Data Hub shows something else: "
            "expected offline (unresponsive), settings applied",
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
            RECIPES[State.ONLINE].shows,
            _look(State.CONNECTING),
            "Asked for connecting, but Data Hub shows something else: "
            "expected connecting, settings none",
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


@pytest.mark.parametrize(
    ("problem", "expected"),
    [
        (None, "Asked for restarting, and Windows restarts now"),
        ("Windows refused to restart", "Asked for restarting, Windows refused to restart"),
    ],
)
def test_the_note_of_a_windows_restart(problem: str | None, expected: str) -> None:
    look = _look(State.RESTARTING, problem=problem)
    assert note(RECIPES[State.ONLINE].shows, look, WINDOWS_RECIPES) == expected
