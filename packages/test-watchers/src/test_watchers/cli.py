"""`test-watchers`: run real watchers on pretend lab PCs, and put them into any state."""

from __future__ import annotations
import subprocess
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Any
from urllib.parse import quote

import click

from test_watchers.api import Api, ApiError, shown
from test_watchers.containers import PcOff
from test_watchers.local import Local
from test_watchers.pcs import PCS
from test_watchers.states import RECIPES, Shown, State

# More than one try of the slowest recipe.
_WAIT_SECONDS = 240


def _environment(_ctx: click.Context, _param: click.Parameter, name: str) -> Local:
    if name == "staging":
        raise click.ClickException("Test watchers aren't available on staging yet.")
    return Local()


env_option = click.option(
    "--env",
    type=click.Choice(["local", "staging"]),
    required=True,
    callback=_environment,
    help="Which Data Hub the watchers report to.",
)
instrument_argument = click.argument("instrument", type=click.Choice(list(PCS)))


class _Group(click.Group):
    def invoke(self, ctx: click.Context) -> Any:
        try:
            return super().invoke(ctx)
        except ApiError as exc:
            hint = ""
            if exc.status == 401:
                hint = " Run `make db-reseed`, which adds the tokens of the test watchers."
            elif exc.status is None:
                hint = " Is the web app running?"
            raise click.ClickException(f"{exc}.{hint}") from exc
        except PcOff as exc:
            raise click.ClickException(
                f"The test watcher isn't running. Start it with `up`. ({exc})"
            ) from exc
        except FileNotFoundError as exc:
            raise click.ClickException(f"{exc.filename} isn't installed.") from exc
        except subprocess.CalledProcessError as exc:
            raise click.ClickException("Docker reported the error above.") from exc


@click.group(cls=_Group)
def cli() -> None:
    """Run real watchers on pretend lab PCs, and put them into any state."""


@cli.command()
@env_option
def up(env: Local) -> None:
    """Start the test watchers. Any that already run start over."""
    # Fails early when the app is down or doesn't know the tokens.
    env.api.instruments()
    env.up()
    click.echo("Waiting for the watchers to come online…")
    # One after another. Threads would go on waiting after Ctrl+C, or after one PC has failed.
    for pc in PCS:
        _wait(lambda pc=pc: _is_reached(env.look(pc)), env, pc)
    _print_status(env)


@cli.command()
@env_option
def down(env: Local) -> None:
    """Stop the test watchers and delete their PCs."""
    env.down()


@cli.command()
@env_option
def status(env: Local) -> None:
    """Show what Data Hub says about each watcher, and what it was asked for."""
    _print_status(env)


@cli.command("set")
@instrument_argument
@click.argument("state", type=click.Choice([state.value for state in State]))
@env_option
def set_state(instrument: str, state: str, env: Local) -> None:
    """Put the watcher of INSTRUMENT into STATE."""
    wanted = State(state)
    _request(env, instrument, {"do": "set", "state": state})
    if RECIPES[wanted].shown_after:
        _skip_wait(env, instrument, wanted)
    click.echo(f"{instrument}: {_describe(env.api.instrument(instrument), env.look(instrument))}")


@cli.command("drop-files")
@instrument_argument
@click.option("--runs", type=click.IntRange(1, 50), default=1, show_default=True)
@env_option
def drop_files(instrument: str, runs: int, env: Local) -> None:
    """Put the files of a new run into the watch folder of INSTRUMENT."""
    answer = _request(env, instrument, {"do": "drop-files", "runs": runs})
    for run in answer["runs"]:
        click.echo(f"{env.url}/instruments/{instrument}/runs/{quote(run, safe='')}")
    if PCS[instrument].upload_mode == "manual":
        click.echo("The run appears in a few seconds. Its files wait until someone requests them.")
    else:
        click.echo("The run and its files appear in a few seconds, once the watcher is online.")


def _is_reached(look: dict[str, Any]) -> bool:
    return look["reached_at"] is not None


def _request(env: Local, instrument: str, request: dict[str, Any]) -> dict[str, Any]:
    """Ask the program on a PC for something, and return its answer."""
    name = env.ask(instrument, request)

    def answered() -> dict[str, Any] | None:
        look = env.look(instrument)
        if (answer := look["answers"].get(name)) is not None:
            return answer
        if name not in (look["request"], *look["waiting"]):
            return {"error": "The PC was switched off and on, and forgot the request"}
        if look["request"] == name and look["needs"]:
            help_with(env.api, look["needs"])
        return None

    answer = _wait(answered, env, instrument, is_done=lambda answer: answer is not None)
    assert answer is not None
    if "error" in answer:
        raise click.ClickException(answer["error"])
    return answer


def _skip_wait(env: Local, instrument: str, state: State) -> None:
    """Have Data Hub show *state* now and not in a few minutes."""

    def shows() -> bool:
        return shown(env.api.instrument(instrument)) == RECIPES[state].shows

    def shows_and_stays() -> bool:
        look = env.look(instrument)
        if look["wanted"] != state or not _is_reached(look):
            raise click.ClickException("Someone has already asked for something else.")
        if not shows():
            env.skip_wait(state, env.api.instrument(instrument)["watcher"]["id"])
        # A heartbeat that was on its way can still arrive.
        time.sleep(1)
        return shows()

    _wait(shows_and_stays, env, instrument)


def help_with(api: Api, needs: dict[str, Any]) -> None:
    """Do what the program on a PC may not do itself."""
    try:
        if needs["do"] == "deregister":
            api.deregister(needs["watcher_id"])
        else:
            api.save_settings(needs["watcher_id"], needs["base"], needs["settings"])
    except ApiError as exc:
        # The program can still be asking for something we have just done.
        if exc.status not in (404, 409):
            raise


def _wait[T](
    look: Callable[[], T],
    env: Local,
    instrument: str,
    *,
    is_done: Callable[[T], bool] = bool,
) -> T:
    deadline = time.monotonic() + _WAIT_SECONDS
    while not is_done(result := look()):
        if time.monotonic() >= deadline:
            problem = env.look(instrument)["problem"] or "it is still at it"
            raise click.ClickException(
                f"{instrument} took too long: {problem}. The program on the PC keeps trying. "
                "See `test-watchers status`."
            )
        time.sleep(0.5)
    return result


# -- status -------------------------------------------------------------------


def _print_status(env: Local) -> None:
    instruments = {each["id"]: each for each in env.api.instruments()}

    def look(instrument: str) -> dict[str, Any] | None:
        try:
            return env.look(instrument)
        except PcOff:
            return None

    with ThreadPoolExecutor(len(PCS)) as pool:
        looks = dict(zip(PCS, pool.map(look, PCS), strict=True))
    width = max(map(len, PCS))
    for instrument in PCS:
        if instrument not in instruments:
            click.echo(f"{instrument:<{width}}  not in Data Hub")
        else:
            click.echo(
                f"{instrument:<{width}}  {_describe(instruments[instrument], looks[instrument])}"
            )


def _describe(instrument: dict[str, Any], look: dict[str, Any] | None) -> str:
    now = shown(instrument)
    return f"{now}. {note(now, look)}"


def note(now: Shown, look: dict[str, Any] | None) -> str:
    """What was asked for, and what happens next."""
    if look is None:
        return "No test watcher is running for it"
    wanted = State(look["wanted"])
    asked = f"Asked for {wanted}"
    if look["reached_at"] is None:
        return f"{asked}, not there yet" + (f": {look['problem']}" if look["problem"] else "")
    recipe = RECIPES[wanted]
    reached_at = datetime.fromisoformat(look["reached_at"])
    if now != recipe.shows:
        shown_at = reached_at + recipe.shown_after
        if datetime.now(timezone.utc) < shown_at:
            return f"{asked}, which shows at {_clock_time(shown_at)}"
        problem = look["problem"] or f"expected {recipe.shows}"
        return f"{asked}, but Data Hub shows something else: {problem}"
    if recipe.becomes:
        after, next_state = recipe.becomes
        return f"{asked}, turns into {next_state} at {_clock_time(reached_at + after)}"
    return asked


def _clock_time(when: datetime) -> str:
    return when.astimezone().strftime("%H:%M")
