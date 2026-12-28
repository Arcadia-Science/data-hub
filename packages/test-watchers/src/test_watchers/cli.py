"""`test-watchers`: run real watchers on pretend lab PCs, and put them into any state."""

from __future__ import annotations
import subprocess
import time
from collections.abc import Callable, Mapping
from datetime import datetime, timezone
from functools import cache
from typing import Any
from urllib.parse import quote

import click

from test_watchers.api import Api, ApiError, shown
from test_watchers.aws import DOCS
from test_watchers.containers import PcOff
from test_watchers.local import Local
from test_watchers.pcs import PCS, WINDOWS_PC, Pc
from test_watchers.staging import Staging
from test_watchers.states import RECIPES, Recipe, Shown, State

# More than one try of the slowest recipe.
_WAIT_SECONDS = 240
# How long the PCs may take to come back once their machines are on.
_RESUME_SECONDS = 5 * 60


type Environment = Local | Staging


def _environment(_ctx: click.Context, _param: click.Parameter, name: str) -> Environment:
    return Staging() if name == "staging" else Local()


env_option = click.option(
    "--env",
    type=click.Choice(["local", "staging"]),
    required=True,
    callback=_environment,
    help="Which Data Hub the watchers report to.",
)
instrument_argument = click.argument(
    "instrument", type=click.Choice([*PCS, WINDOWS_PC.instrument_id])
)


class _Group(click.Group):
    def invoke(self, ctx: click.Context) -> Any:
        try:
            return super().invoke(ctx)
        except ApiError as exc:
            raise click.ClickException(f"{exc}. {exc.hint}".rstrip()) from exc
        except PcOff as exc:
            raise click.ClickException(
                f"The test watcher isn't running. Start it with `{exc.start_with}`. ({exc})"
            ) from exc
        except FileNotFoundError as exc:
            raise click.ClickException(f"{exc.filename} isn't installed.") from exc
        except subprocess.CalledProcessError as exc:
            raise click.ClickException("Docker reported the error above.") from exc


@click.group(cls=_Group)
def cli() -> None:
    """Run real watchers on pretend lab PCs, and put them into any state."""


@cli.command()
@click.option(
    "--ref",
    metavar="BRANCH",
    help="The branch on GitHub to run on staging's machines.  [default: staging]",
)
@env_option
def up(env: Environment, ref: str | None) -> None:
    """Start the test watchers. Any that already run start over."""
    # Fails early when the app is down or doesn't know the tokens.
    env.api.instruments()
    env.up(ref)
    click.echo("Waiting for the watchers to come online…")
    looks: dict[str, dict[str, Any] | None] = {}

    def all_online() -> bool:
        looks.clear()
        looks.update(env.looks())
        if off := [pc for pc, look in looks.items() if look is None]:
            raise PcOff(", ".join(off))
        # A machine that is busy can miss a look. Its PCs aren't in the answer then.
        return looks.keys() == env.pcs.keys() and not _slow_ones(looks)

    _wait(all_online, env, lambda: "; ".join(_slow_ones(looks)) or "A machine doesn't answer")
    _print_status(env)


@cli.command()
@env_option
def resume(env: Environment) -> None:
    """Turn staging's machines on again, with the files that are on the PCs."""
    if isinstance(env, Local):
        raise click.ClickException(
            "`resume` is for staging. Local test watchers come back by themselves when Docker "
            "does, unless `down` deleted them. Then run `up`."
        )
    env.api.instruments()
    env.resume()
    click.echo("Waiting for the watchers to come back…")
    not_back: list[str] = []

    @cache
    def warn_once(what: str) -> None:
        click.echo(what, err=True)

    def all_back() -> bool:
        looks = env.looks(warn_once)
        # A PC that was just switched on goes to `online`. Any other state is one that someone has
        # asked for since, and stays.
        going_online = {
            pc: look for pc, look in looks.items() if look and look["wanted"] == State.ONLINE
        }
        # Unlike after `up`, a PC that is off can still be starting.
        no_answer = [f"{pc}: no answer" for pc in env.pcs if looks.get(pc) is None]
        not_back[:] = [*no_answer, *_slow_ones(going_online)]
        if not_back:
            # After the look, so that a machine that went off during it isn't taken for a slow one.
            env.check_still_on()
        return not not_back

    _look_until(
        all_back,
        env,
        _RESUME_SECONDS,
        lambda: (
            f"Not back after {_RESUME_SECONDS // 60} minutes: {'; '.join(not_back)}. If nothing is "
            "installed, or `down` was run, run `up`, which starts with empty watch folders. "
            f"If not, {DOCS} says how to look at a machine."
        ),
    )
    _print_status(env)


@cli.command()
@env_option
def down(env: Environment) -> None:
    """Stop the test watchers, and delete their PCs or turn off their machines."""
    env.down()


@cli.command()
@env_option
def status(env: Environment) -> None:
    """Show what Data Hub says about each watcher, and what it was asked for."""
    _print_status(env)


@cli.command("set")
@instrument_argument
@click.argument("state", type=click.Choice([state.value for state in State]))
@env_option
def set_state(instrument: str, state: str, env: Environment) -> None:
    """Put the watcher of INSTRUMENT into STATE."""
    wanted = State(state)
    recipe = _pc(env, instrument).recipes.get(wanted)
    if recipe is None:
        raise click.ClickException(f"{instrument} is a Windows PC, which has no {state}.")
    _request(env, instrument, {"do": "set", "state": state})
    if recipe.restarts_pc:
        # A look at it now could get cut off.
        click.echo(
            f"{instrument}: Windows restarts in a few seconds. The app shows Restarting, and "
            "Online again a few minutes later."
        )
        return
    # On staging it is shown when the time has come, and the line below says when that is.
    if recipe.shown_after and isinstance(env, Local):
        _skip_wait(env, instrument, wanted)
    click.echo(f"{instrument}: {_describe(env, instrument, env.api.instrument(instrument))}")


@cli.command("drop-files")
@instrument_argument
@click.option("--runs", type=click.IntRange(1, 50), default=1, show_default=True)
@env_option
def drop_files(instrument: str, runs: int, env: Environment) -> None:
    """Put the files of a new run into the watch folder of INSTRUMENT."""
    pc = _pc(env, instrument)
    answer = _request(env, instrument, {"do": "drop-files", "runs": runs})
    for run in answer["runs"]:
        click.echo(f"{env.url}/instruments/{instrument}/runs/{quote(run, safe='')}")
    if pc.upload_mode == "manual":
        click.echo("The run appears in a few seconds. Its files wait until someone requests them.")
    else:
        click.echo("The run and its files appear in a few seconds, once the watcher is online.")


def _pc(env: Environment, instrument: str) -> Pc:
    if instrument not in env.pcs:
        raise click.ClickException(f"{instrument} is only on staging.")
    return env.pcs[instrument]


def _is_reached(look: dict[str, Any]) -> bool:
    return look["reached_at"] is not None


def _slow_ones(looks: Mapping[str, dict[str, Any] | None]) -> list[str]:
    """The PCs that aren't where they should be yet, and why."""
    return [
        f"{pc}: {look['problem'] or 'it is still at it'}"
        for pc, look in looks.items()
        if look and not _is_reached(look)
    ]


def _request(env: Environment, instrument: str, request: dict[str, Any]) -> dict[str, Any]:
    """Ask the program on a PC for something, and return its answer."""
    name = env.ask(instrument, request)

    def answered() -> dict[str, Any] | None:
        look = env.follow(instrument, name)
        if (answer := look["answers"].get(name)) is not None:
            return answer
        if name not in (look["request"], *look["waiting"]):
            return {"error": "The PC was switched off and on, and forgot the request"}
        if look["request"] == name and look["needs"]:
            help_with(env.api, look["needs"])
        return None

    answer = _wait(
        answered,
        env,
        lambda: f"{instrument}: {env.look(instrument)['problem'] or 'it is still at it'}",
        is_done=lambda answer: answer is not None,
    )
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

    _wait(shows_and_stays, env, lambda: f"{instrument} doesn't show it")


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
    env: Environment,
    problem: Callable[[], str],
    *,
    is_done: Callable[[T], bool] = bool,
) -> T:
    """Wait for the program on a PC. *problem* says what keeps it."""
    return _look_until(
        look,
        env,
        _WAIT_SECONDS,
        lambda: (
            f"This took too long. {problem()}. The program on the PC keeps trying. "
            "See `test-watchers status`."
        ),
        is_done=is_done,
    )


def _look_until[T](
    look: Callable[[], T],
    env: Environment,
    seconds: float,
    error: Callable[[], str],
    *,
    is_done: Callable[[T], bool] = bool,
) -> T:
    deadline = time.monotonic() + seconds
    while not is_done(result := look()):
        if time.monotonic() >= deadline:
            raise click.ClickException(error())
        time.sleep(env.pause)
    return result


# -- status -------------------------------------------------------------------


def _print_status(env: Environment) -> None:
    instruments = {each["id"]: each for each in env.api.instruments()}
    looks = env.looks()
    width = max(map(len, env.pcs))
    for name, pc in env.pcs.items():
        what = "not in Data Hub"
        if name in instruments:
            now = shown(instruments[name])
            what = f"{now}. {note(now, looks.get(name), pc.recipes)}"
        click.echo(f"{name:<{width}}  {what}")


def _describe(env: Environment, name: str, instrument: dict[str, Any]) -> str:
    now = shown(instrument)
    return f"{now}. {note(now, env.look(name), env.pcs[name].recipes)}"


def note(now: Shown, look: dict[str, Any] | None, recipes: Mapping[State, Recipe] = RECIPES) -> str:
    """What was asked for, and what happens next."""
    if look is None:
        return "No test watcher is running for it"
    wanted = State(look["wanted"])
    asked = f"Asked for {wanted}"
    if look["reached_at"] is None:
        return f"{asked}, not there yet" + (f": {look['problem']}" if look["problem"] else "")
    recipe = recipes[wanted]
    if recipe.restarts_pc:
        return f"{asked}, " + (look["problem"] or "and Windows restarts now")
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
