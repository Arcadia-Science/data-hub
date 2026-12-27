from __future__ import annotations
import fnmatch
import logging
import os
import platform
import re
import signal
import sqlite3
import sys
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, NoReturn
from urllib.parse import quote

import click
from pydantic import ValidationError

from data_hub_watcher import testing_overrides
from data_hub_watcher.api_client import ApiError, DataHubClient, is_stale_revision
from data_hub_watcher.config_io import (
    has_legacy_settings,
    legacy_settings,
    legacy_settings_dict,
    load_config,
    save_config,
)
from data_hub_watcher.constants import (
    CONFIG_EDIT_POLL_SECONDS,
    CONFIG_EDIT_WAIT_SECONDS,
    DEFAULT_CONFIG_DIR,
    DEFAULT_STABILITY_PERIOD_SECONDS,
    DEREGISTERED_EXIT_CODE,
    DEREGISTERED_MESSAGE,
    MAX_STABILITY_WAIT_SECONDS,
    RUN_DETECTION_PRESETS,
    SUPPORTED_ENVIRONMENTS,
    WATCHER_VERSION,
    ConfigEditExit,
    env_file_path,
    load_env,
    reset_state_db,
    resolve_config_path,
    resolve_state_db_path,
    save_api_key,
    state_db_dir,
    state_db_path,
)
from data_hub_watcher.events import EventReporter, EventType, WatcherEvent
from data_hub_watcher.heartbeat import WatcherCounters
from data_hub_watcher.logging_setup import keep_urllib3_at_info
from data_hub_watcher.models import (
    FILE_PATTERN_MAX_LENGTH,
    FILE_PATTERNS_MAX,
    ConfigRevisionResponse,
    InstrumentIdentity,
    RunningConfig,
    WatcherConfig,
    WatcherConfigSettings,
    watch_directory_problem,
)
from data_hub_watcher.remote_config import (
    RevisionRejected,
    applied_replaces_record,
    config_with_revision,
    folder_changed,
    format_validation_error,
    instrument_from_settings,
    same_settings,
    settings_dict,
)
from data_hub_watcher.runtime import (
    WatcherSupervisor,
    run_supervisor,
    watcher_is_deregistered,
)
from data_hub_watcher.self_update import (
    InstallMethod,
    UvExecutableNotFoundError,
    _resolve_uv_executable,
    detect_install_method,
    evaluate_update,
    run_upgrade,
)
from data_hub_watcher.state import AppliedConfig, StateDB, clean_forget_prefix
from data_hub_watcher.uploader import CantReadYet, Uploader

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Root group
# ---------------------------------------------------------------------------


@click.group()
@click.option(
    "--config",
    "config_path",
    default=None,
    type=click.Path(),
    envvar="DATA_HUB_CONFIG_PATH",
    help="Override config file path.",
)
@click.option("--verbose", is_flag=True, help="Enable debug logging.")
@click.version_option()
@click.pass_context
def cli(ctx: click.Context, config_path: str | None, verbose: bool) -> None:
    """Data Hub Watcher — file upload service for lab instrument PCs."""
    load_env()
    logging.basicConfig(
        level=logging.DEBUG if verbose else logging.INFO,
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    )
    # `--verbose` is DEBUG for everything, and at DEBUG urllib3 logs the pre-signed upload URLs.
    keep_urllib3_at_info()
    ctx.ensure_object(dict)
    ctx.obj["config_path"] = config_path


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _resolve_path(ctx: click.Context) -> Path:
    return resolve_config_path(ctx.obj.get("config_path"))


API_KEY_PREFIX = "dhub_"

# `meta` key holding the preview deployment URL the local preview DB was
# seeded against. Read on the next switch to detect a redeploy to a new URL.
PREVIEW_SEED_URL_META_KEY = "preview_api_base_url"

# Invisible characters that some Windows clipboards (Outlook, Teams, Word, etc.)
# silently inject when an operator copies an API key. Stripping them here
# avoids 401s caused by a hash mismatch on the server.
_INVISIBLE_CHARS = (
    "\u00a0",  # non-breaking space
    "\u200b",  # zero-width space
    "\u200c",  # zero-width non-joiner
    "\u200d",  # zero-width joiner
    "\ufeff",  # BOM / zero-width no-break space
)


def _clean_api_key(value: str) -> str:
    """Normalize and validate an API key entered by the operator.

    Pasting into a hidden ``click.prompt`` on Windows frequently introduces
    stray whitespace (CR, LF, NBSP) or zero-width characters from rich-text
    clipboards. We strip those defensively and then verify the value still
    looks like a Data Hub PAT before any network call so the operator sees a
    clear error instead of a confusing 401.
    """
    cleaned = value
    for ch in _INVISIBLE_CHARS:
        cleaned = cleaned.replace(ch, "")
    cleaned = cleaned.strip()

    if not cleaned:
        raise click.ClickException("API key is empty.")
    if any(c.isspace() for c in cleaned):
        raise click.ClickException(
            "API key contains whitespace. Re-copy the key — your clipboard "
            "may have included a line break or non-breaking space."
        )
    if not cleaned.startswith(API_KEY_PREFIX):
        raise click.ClickException(
            f"API key must start with '{API_KEY_PREFIX}'. Re-copy the key from "
            "the Data Hub UI; the value may have been truncated on paste."
        )
    return cleaned


def _watcher_page_url(api_base_url: str, instrument_id: str) -> str:
    """The web app page of an instrument's watcher, where an admin can deregister it.

    The CLI knows the API base URL (`https://host/api/v1`), and the page is on the same host.
    """
    server_url = api_base_url.rstrip("/").removesuffix("/api/v1")
    return f"{server_url}/instruments/{quote(instrument_id, safe='')}/watcher"


def _make_client(
    environment: str, api_key: str | None = None, api_base_url: str | None = None
) -> DataHubClient:
    # Every environment gets its URL from config now — there is no baked-in
    # default — so a missing URL is a hard error rather than a silent fall
    # through to someone else's server.
    if not api_base_url:
        raise click.ClickException(
            f"No API base URL is configured for the '{environment}' environment. "
            "Set one with `data-hub-watcher init` or "
            f"`data-hub-watcher config set-environment {environment} --api-base-url <url>`."
        )
    return DataHubClient(api_base_url, api_key=api_key)


def _load_and_client(ctx: click.Context) -> tuple[WatcherConfig, DataHubClient, Path]:
    """Load config and build a matching API client. Returns (config, client, path)."""
    path = _resolve_path(ctx)
    cfg = load_config(path)
    # Overlay the env-specific file (e.g. ``.env.staging``) so the API key
    # picked up by ``DataHubClient`` always matches the configured environment.
    load_env(cfg.environment)
    client = _make_client(cfg.environment, api_base_url=cfg.api_base_url)
    return cfg, client, path


def _setup_file_logging() -> None:
    """Add a RotatingFileHandler to the root logger (``~/.data-hub/watcher.log``).

    Delegates to the shared helper in :mod:`data_hub_watcher.logging_setup`
    so the CLI ``watch`` path and the Windows-service entry point can't
    drift on log location, rotation policy, or format.
    """
    from data_hub_watcher.logging_setup import setup_file_logging

    setup_file_logging()


def _prompted_file_patterns(value: str) -> list[str]:
    """Split typed file patterns, within the limits Data Hub accepts.

    The watcher would run with more or longer patterns, but Data Hub would
    refuse the settings.
    """
    patterns = [p.strip() for p in value.split(",") if p.strip()]
    if not patterns:
        raise click.ClickException("At least one file pattern is required.")
    if len(patterns) > FILE_PATTERNS_MAX:
        raise click.ClickException(
            f"Use at most {FILE_PATTERNS_MAX} file patterns (got {len(patterns)})."
        )
    for pattern in patterns:
        if len(pattern) > FILE_PATTERN_MAX_LENGTH:
            raise click.ClickException(
                f"File patterns can be at most {FILE_PATTERN_MAX_LENGTH} characters: "
                f"{pattern[:40]}…"
            )
    return patterns


# ---------------------------------------------------------------------------
# init command
# ---------------------------------------------------------------------------


@cli.command()
@click.option(
    "--show-key",
    is_flag=True,
    help=(
        "Echo the API key as it is typed/pasted. Useful on Windows terminals "
        "where hidden input is unreliable for paste."
    ),
)
@click.pass_context
def init(ctx: click.Context, show_key: bool) -> None:
    """Interactive setup wizard + API registration."""
    path = _resolve_path(ctx)
    if path.exists():
        if not click.confirm(f"Config already exists at {path}. Overwrite?"):
            raise SystemExit(0)

    # 1. Environment
    environment = click.prompt(
        "Environment",
        type=click.Choice(list(SUPPORTED_ENVIRONMENTS), case_sensitive=False),
    )

    # Every environment needs its own Data Hub API base URL; there is no
    # baked-in default. Preview points at an ephemeral branch deploy, the
    # others at the operator's own staging/production host.
    url_example = (
        "https://data-hub-git-my-branch.vercel.app/api/v1"
        if environment == "preview"
        else "https://datahub.example.com/api/v1"
    )
    api_base_url: str = click.prompt(f"Data Hub API base URL (e.g. {url_example})").rstrip("/")

    # 2. API key — overlay any existing per-environment env file so the user
    # doesn't have to re-enter a key they've already saved for this target.
    load_env(environment)
    existing_key = os.environ.get("DATA_HUB_API_KEY", "")
    env_specific_path = env_file_path(environment)
    hide_input = not show_key
    if existing_key and env_specific_path.exists():
        click.echo(f"Found saved API key for {environment} at {env_specific_path}.")
        if click.confirm("Use the saved key?", default=True):
            api_key = existing_key
        else:
            api_key = click.prompt("DATA_HUB_API_KEY", hide_input=hide_input)
    elif existing_key:
        api_key = existing_key
    else:
        api_key = click.prompt("DATA_HUB_API_KEY", hide_input=hide_input)

    api_key = _clean_api_key(api_key)

    client = _make_client(environment, api_key=api_key, api_base_url=api_base_url)

    # 3. Instruments (also validates the API key before we persist it)
    click.echo("\nFetching instruments…")
    try:
        instruments = client.list_instruments()
    except ApiError as exc:
        raise click.ClickException(
            f"Failed to fetch instruments: {exc.message}\n"
            "The API key was not saved. Please re-run init with a valid key."
        ) from exc

    env_path = save_api_key(api_key, environment)
    click.echo(f"API key saved to {env_path}")

    if instruments:
        click.echo("\nExisting instruments:")
        for i, inst in enumerate(instruments, 1):
            color = "yellow" if inst.status == "pending" else "green"
            status_badge = click.style(f"[{inst.status}]", fg=color)
            click.echo(f"  {i}. {inst.id} {status_badge} — {inst.display_name}")
        click.echo(f"  {len(instruments) + 1}. Register a new instrument")

        choice = click.prompt(
            "Select",
            type=click.IntRange(1, len(instruments) + 1),
        )
        if choice <= len(instruments):
            selected = instruments[choice - 1]
        else:
            selected = _register_new_instrument(client)
    else:
        click.echo("No instruments found. Let's register one.")
        selected = _register_new_instrument(client)

    # 4. The settings: the watch folder, file patterns, run detection, stability and
    # upload mode. They go to Data Hub, not to config.yaml, once the watcher is registered.
    default_patterns = ",".join(selected.file_patterns) if selected.file_patterns else "*.*"
    settings = _prompt_settings(None, default_patterns=default_patterns, ask_all=False)
    try:
        # Data Hub's rules, checked before registering, so settings it would refuse
        # don't leave a registered watcher with none.
        WatcherConfigSettings.model_validate(settings)
    except ValidationError as exc:
        raise click.ClickException(
            f"These settings aren't valid: {format_validation_error(exc)}"
        ) from exc

    # 5. Register watcher
    click.echo("\nRegistering watcher…")
    try:
        reg = client.register_watcher(
            instrument_id=selected.id,
            hostname=platform.node(),
            os_info=f"{platform.system()} {platform.release()}",
        )
    except ApiError as exc:
        # 409 means another active watcher is already registered for this
        # instrument. Surface an actionable message pointing the operator at
        # the deregister flow rather than the raw API error text.
        if exc.status_code == 409:
            existing_id = ""
            if exc.detail and exc.detail.details:
                existing_id = str(exc.detail.details.get("existing_watcher_id") or "")
            id_suffix = f" (id: {existing_id})" if existing_id else ""
            raise click.ClickException(
                f"Instrument '{selected.id}' already has an active watcher{id_suffix}.\n"
                "If this is a replacement install, deregister the existing watcher first:\n"
                f"  - In the web app, open {_watcher_page_url(api_base_url, selected.id)}\n"
                "    and choose Deregister from its actions menu (an admin action).\n"
                f"  - Or via API: DELETE /api/v1/watchers/{existing_id or '<watcher_id>'}\n"
                "Then re-run `data-hub-watcher init`."
            ) from exc
        raise click.ClickException(f"Failed to register watcher: {exc.message}") from exc

    watcher_id = reg.watcher_id
    click.echo(f"Watcher registered: {watcher_id}")

    # 6. Save config.yaml: only how to reach Data Hub, and which instrument this is.
    config = WatcherConfig(
        version=1,
        environment=environment,
        api_base_urls={environment: api_base_url},
        watcher_ids={environment: watcher_id},
        instrument=InstrumentIdentity(id=selected.id),
    )
    save_config(config, path)
    click.echo(f"Config saved to {path}")

    # 7. Send the settings as revision 1. The watcher applies it when it starts.
    try:
        created = client.create_pc_config_revision(watcher_id, None, settings)
    except ApiError as exc:
        # Unless Data Hub refused them, the PC keeps them and the watcher's first start
        # sends them again. A successful send keeps nothing here: the first start applies
        # revision 1 from Data Hub.
        refused = exc.status_code == 400
        kept = not refused and _keep_settings_for_next_start(
            path, environment, watcher_id, settings
        )
        _warn_settings_not_sent(
            f"could not send the settings to Data Hub: {exc.message}", kept=kept, refused=refused
        )
    else:
        click.echo(f"Settings sent to Data Hub as revision {created.revision}.")

    click.echo(click.style("\n✓ Setup complete!", fg="green", bold=True))
    click.echo("  Start watching with: data-hub-watcher watch")


def _warn_settings_not_sent(problem: str, *, kept: bool, refused: bool) -> None:
    """Say that settings for a new registration didn't reach Data Hub, and what happens next.

    *kept* is whether they are stored on this PC for the watcher's next start
    (`_keep_settings_for_next_start`), and *refused* whether Data Hub refused them.
    """
    if kept:
        then = "They are saved on this PC, and the watcher sends them when it starts."
    elif refused:
        then = (
            "Run `data-hub-watcher config edit` to change them. Until then the watcher "
            "waits for settings."
        )
    else:
        then = (
            "Run `data-hub-watcher config edit` to send them again. Until then the watcher "
            "waits for settings."
        )
    click.echo(click.style(f"Warning: {problem}\n{then}", fg="yellow"))


def _register_new_instrument(client: DataHubClient) -> Any:
    """Prompt for a new instrument and register it."""
    inst_id = click.prompt("Instrument ID (kebab-case)")
    if not re.match(r"^[a-z0-9]+(-[a-z0-9]+)*$", inst_id):
        raise click.ClickException("ID must be kebab-case (lowercase letters, numbers, hyphens).")
    display_name = click.prompt("Display name", default=inst_id.replace("-", " ").title())
    try:
        return client.create_instrument(inst_id, display_name)
    except ApiError as exc:
        raise click.ClickException(f"Failed to create instrument: {exc.message}") from exc


def _prompt_run_detection(
    watch_dir: Path,
    *,
    current_pattern: str | None = None,
    current_recursive: bool | None = None,
) -> tuple[str, bool]:
    """Prompt the operator for a run-detection pattern and recursive flag.

    Returns ``(pattern, recursive)``.
    """
    click.echo("\nRun detection — how should the run ID be determined?")
    for i, (_key, desc, _pat, _rec) in enumerate(RUN_DETECTION_PRESETS, 1):
        click.echo(f"  {i}. {desc}")
    custom_idx = len(RUN_DETECTION_PRESETS) + 1
    click.echo(f"  {custom_idx}. Custom regex")

    # The preset that matches the current pattern, else "Custom regex" when there is a
    # current pattern, so pressing Enter keeps it.
    default_choice = 1
    if current_pattern is not None:
        default_choice = next(
            (
                i
                for i, (_key, _desc, pat, _rec) in enumerate(RUN_DETECTION_PRESETS, 1)
                if pat == current_pattern
            ),
            custom_idx,
        )
    choice = click.prompt("Select", type=click.IntRange(1, custom_idx), default=default_choice)

    if choice == custom_idx:
        prompt_default = current_pattern or RUN_DETECTION_PRESETS[0][2]
        while True:
            pattern = click.prompt(
                "Run detection pattern (regex with 1 capture group)",
                default=prompt_default,
            )
            try:
                compiled = re.compile(pattern)
            except re.error as exc:
                click.echo(click.style(f"  Invalid regex: {exc}", fg="red"))
                continue
            if compiled.groups != 1:
                click.echo(
                    click.style(
                        f"  Pattern must have exactly 1 capture group, got {compiled.groups}",
                        fg="red",
                    )
                )
                continue
            if "(?P<" in pattern or "(?P=" in pattern:
                # Valid in Python, but Data Hub's JavaScript can't read it.
                click.echo(
                    click.style(
                        "  Use a plain capture group, such as (…), not a named one "
                        "such as (?P<name>…)",
                        fg="red",
                    )
                )
                continue
            break
        default_rec = current_recursive if current_recursive is not None else True
    else:
        _key, _desc, pattern, default_rec = RUN_DETECTION_PRESETS[choice - 1]
        if current_pattern == pattern and current_recursive is not None:
            default_rec = current_recursive
        click.echo(f"  Pattern: {pattern}")

    recursive = click.confirm(
        "Watch subdirectories recursively?",
        default=default_rec,
    )

    _preview_run_pattern(pattern, watch_dir, recursive)
    return pattern, recursive


def _preview_run_pattern(pattern: str, directory: Path, recursive: bool) -> None:
    """Show sample matches for the run detection pattern."""
    try:
        compiled = re.compile(pattern)
    except re.error:
        click.echo(click.style("  Warning: invalid regex, skipping preview.", fg="yellow"))
        return

    samples: list[str] = []
    try:
        iterator = sorted(directory.rglob("*")) if recursive else sorted(directory.iterdir())
        for entry in iterator[:50]:
            if not entry.is_file():
                continue
            try:
                rel = entry.relative_to(directory).as_posix()
            except ValueError:
                continue
            m = compiled.search(rel)
            if m and m.group(1):
                samples.append(f"    {rel} → run: {m.group(1)}")
            if len(samples) >= 10:
                break
    except PermissionError:
        pass

    if samples:
        click.echo("  Pattern preview:")
        for s in samples:
            click.echo(s)
    else:
        click.echo("  (no matching files found for preview)")


class SettingsFolderProblem(click.ClickException):
    """The watch folder typed at a settings prompt can't be watched. Nothing was sent."""


def _prompt_settings(
    current: dict[str, Any] | None,
    *,
    default_patterns: str = "*.*",
    ask_all: bool = True,
) -> dict[str, Any]:
    """Ask for each setting, with *current*'s values as the defaults.

    Returns the settings in the shape of a config revision's settings. Raises
    `SettingsFolderProblem` as soon as the folder fails the local check. `init` asks
    for fewer settings (*ask_all* false) and leaves the rest at their defaults.
    """
    cur = current or {}
    folder_default = cur.get("watch_directory")
    if folder_default:
        watch_dir_str = click.prompt("Watch directory (absolute path)", default=folder_default)
    else:
        watch_dir_str = click.prompt("Watch directory (absolute path)")
    watch_dir = Path(watch_dir_str).expanduser().resolve()
    problem = watch_directory_problem(watch_dir)
    if problem is not None:
        raise SettingsFolderProblem(problem)
    # A folder kept with Enter stays as it was typed before, such as a mapped drive. Its
    # resolved path would look like another folder to Data Hub, which then cancels uploads
    # requested from this one.
    kept = watch_dir_str == folder_default

    current_patterns = cur.get("file_patterns")
    patterns_raw = click.prompt(
        "File patterns (comma-separated)",
        default=",".join(current_patterns) if current_patterns else default_patterns,
    )
    file_patterns = _prompted_file_patterns(patterns_raw)

    run_detection = cur.get("run_detection") or {}
    run_pattern, run_recursive = _prompt_run_detection(
        watch_dir,
        current_pattern=run_detection.get("pattern"),
        current_recursive=run_detection.get("recursive"),
    )

    # How long a file's size + mtime must remain unchanged before we consider
    # it fully written. Instruments that produce large files may need a longer
    # period to avoid uploading partial writes.
    stability = click.prompt(
        "Stability period (seconds)",
        type=click.IntRange(1, 300),
        default=cur.get("stability_period_seconds", DEFAULT_STABILITY_PERIOD_SECONDS),
    )

    # "auto": files are uploaded to S3 immediately after run detection.
    # "manual": the server decides which files to upload via a queue, polled
    # on each heartbeat tick. Useful when uploads need human approval.
    upload_mode = click.prompt(
        "Upload mode",
        type=click.Choice(["auto", "manual"], case_sensitive=False),
        default=cur.get("upload_mode", "auto"),
    )

    max_wait = max(cur.get("max_stability_wait_seconds", MAX_STABILITY_WAIT_SECONDS), stability)
    parallelism = cur.get("upload_parallelism", 4)
    if ask_all:
        max_wait = click.prompt(
            "Longest wait for a file to stop changing (seconds)",
            type=click.IntRange(stability, 86400),
            default=max_wait,
        )
        parallelism = click.prompt(
            "Parallel uploads", type=click.IntRange(1, 32), default=parallelism
        )

    return {
        "watch_directory": watch_dir_str if kept else str(watch_dir),
        "file_patterns": file_patterns,
        "run_detection": {"pattern": run_pattern, "recursive": run_recursive},
        "upload_mode": upload_mode,
        "stability_period_seconds": stability,
        "max_stability_wait_seconds": max_wait,
        "upload_parallelism": parallelism,
    }


def _read_applied_config(path: Path, cfg: WatcherConfig) -> AppliedConfig | None:
    """The watcher's record of the settings it runs, for *cfg*'s active watcher."""
    return _read_applied_config_and_seen(path, cfg)[0]


def _read_applied_config_and_seen(
    path: Path, cfg: WatcherConfig
) -> tuple[AppliedConfig | None, int]:
    """The record of the settings the watcher runs, and the highest revision it has seen.

    Looks in every state database a watcher on this PC opens (`_state_db_candidates`)
    and opens none that doesn't exist. With records in more than one, the one with the
    highest revision wins. As at the watcher's start, a record is ignored when config.yaml
    has the settings block again and a watcher before 1.5.0 ran after the record was
    stored: the file is newer.
    """
    watcher_id = cfg.watcher_id
    if not watcher_id:
        return None, 0
    file_has_settings = has_legacy_settings(path)
    best: AppliedConfig | None = None
    best_seen = 0
    for db_path in _state_db_candidates(path, cfg):
        if not db_path.is_file():
            continue
        try:
            db = StateDB(db_path)
            try:
                record = db.applied_config()
                seen = db.config_revision_seen() or 0
                older_watcher_ran = db.has_legacy_config_keys()
            finally:
                db.close()
        except Exception:
            logger.debug("Could not read %s", db_path, exc_info=True)
            continue
        if record is None or record.watcher_id != watcher_id:
            continue
        if file_has_settings and older_watcher_ran:
            continue
        if best is None or (record.revision or 0) > (best.revision or 0):
            best, best_seen = record, seen
    return best, best_seen


def _local_settings(path: Path, cfg: WatcherConfig) -> dict[str, Any] | None:
    """The settings this PC has: the watcher's record, else an old config.yaml's block."""
    record = _read_applied_config(path, cfg)
    return record.settings if record is not None else legacy_settings_dict(path)


def _keep_settings_for_next_start(
    path: Path, environment: str, watcher_id: str, settings: dict[str, Any]
) -> bool:
    """Store *settings* on this PC as settings that Data Hub doesn't have yet.

    The record has no revision, so the next start of the watcher sends them to Data Hub and
    runs them meanwhile (row RESEND of table D in `docs/developer/watcher.md`). It goes in
    each state database the watcher for *path* opens in *environment*. Returns whether it
    could be stored.
    """
    record = AppliedConfig(
        watcher_id, None, dict(settings), unsent_since=datetime.now(timezone.utc)
    )
    directories = [state_db_dir(path, service=False)]
    if sys.platform == "win32":
        directories.append(state_db_dir(path, service=True))
    stored: set[Path] = set()
    try:
        for directory in directories:
            db_path = resolve_state_db_path(directory, environment)
            if db_path.resolve() in stored:
                continue
            db = StateDB(db_path)
            try:
                # Drops what an earlier registration left in this database, so the watcher's
                # own claim at start keeps the record.
                db.claim_config_revisions(watcher_id)
                db.record_applied_config(record)
            finally:
                db.close()
            stored.add(db_path.resolve())
    except (OSError, sqlite3.Error) as exc:
        logger.warning("Could not store the settings on this PC: %s", exc)
        return False
    return True


def _local_running_config(path: Path, cfg: WatcherConfig) -> RunningConfig | None:
    """*cfg* with this PC's settings (`_local_settings`), or `None` when it has none."""
    settings = _local_settings(path, cfg)
    if settings is None:
        return None
    return _running_with(cfg, settings, "The settings on this PC")


def _running_with(cfg: WatcherConfig, settings: dict[str, Any], what: str) -> RunningConfig:
    """*cfg* with *settings*, or a `ClickException` that says *what* can't be read."""
    try:
        instrument = instrument_from_settings(cfg.instrument.id, settings)
    except ValidationError as exc:
        raise click.ClickException(f"{what} can't be read: {format_validation_error(exc)}") from exc
    return cfg.running(instrument)


def _latest_running_config(client: DataHubClient, cfg: WatcherConfig) -> RunningConfig | None:
    """*cfg* with the newest pending or applied settings in Data Hub, or `None`."""
    assert cfg.watcher_id is not None
    try:
        revisions = client.list_config_revisions(cfg.watcher_id)
    except ApiError as exc:
        raise click.ClickException(f"Cannot reach API: {exc.message}") from exc
    latest = next((r for r in revisions if r.status in ("pending", "applied")), None)
    if latest is None:
        return None
    return _running_with(cfg, latest.settings, f"The settings of revision {latest.revision}")


def _newest(revisions: list[ConfigRevisionResponse], status: str) -> ConfigRevisionResponse | None:
    """The newest of *revisions* (newest first, as Data Hub lists them) with *status*."""
    return next((r for r in revisions if r.status == status), None)


@dataclass(frozen=True)
class _StartSettings:
    """The settings `watch` would start with, and where they are from, for the user."""

    running: RunningConfig
    origin: str


_LEGACY_ORIGIN = "the ones in the config file, which the watcher moves to Data Hub when it starts"


def _record_origin(record: AppliedConfig) -> str:
    if record.revision is None:
        return "the ones on this PC, which are not in Data Hub"
    return f"revision {record.revision}, from this PC"


def _start_settings(
    path: Path, cfg: WatcherConfig, revisions: list[ConfigRevisionResponse]
) -> _StartSettings | None:
    """What `watch` would run now, given Data Hub's *revisions*, or `None` for no settings.

    Follows table D in `docs/developer/watcher.md`: a pending revision, if the watcher would
    accept it, else the settings `_start_settings_without_pending` finds. An old config file
    edited after a pending change was saved can win when the watcher moves it. Data Hub decides
    that, so it isn't predicted here.
    """
    current = _start_settings_without_pending(path, cfg, revisions)
    pending = _newest(revisions, "pending")
    if pending is None:
        return current
    try:
        running = config_with_revision(cfg, pending.settings, check_folder=False)
        on_pc = _local_running_config(path, cfg)
        if on_pc is not None and folder_changed(on_pc.instrument, running.instrument):
            # Like the watcher, look at the folder only when the revision changes it. A watcher
            # with no settings takes the revision and waits for the folder.
            config_with_revision(cfg, pending.settings)
    except RevisionRejected as exc:
        click.echo(
            click.style(
                f"`watch` would reject revision {pending.revision}, which is waiting in "
                f"Data Hub: {exc}",
                fg="yellow",
            )
        )
        return current
    return _StartSettings(running, f"revision {pending.revision}, which is waiting in Data Hub")


def _start_settings_without_pending(
    path: Path, cfg: WatcherConfig, revisions: list[ConfigRevisionResponse]
) -> _StartSettings | None:
    """What `watch` would run if no revision were pending.

    An old config file's settings that haven't been moved yet, else this PC's record, unless
    the newest applied revision replaces it, else that revision.
    """
    record, seen = _read_applied_config_and_seen(path, cfg)
    applied = _newest(revisions, "applied")
    if record is None:
        legacy = legacy_settings_dict(path)
        if legacy is not None:
            return _StartSettings(
                _running_with(cfg, legacy, f"The settings in {path}"), _LEGACY_ORIGIN
            )
    if applied is not None and (record is None or applied_replaces_record(applied, record, seen)):
        return _StartSettings(
            _running_with(cfg, applied.settings, f"The settings of revision {applied.revision}"),
            f"revision {applied.revision}, the newest applied one in Data Hub",
        )
    if record is None:
        return None
    return _StartSettings(
        _running_with(cfg, record.settings, "The settings on this PC"), _record_origin(record)
    )


def _register_watcher_for_switch(
    client: DataHubClient, instrument_id: str, api_base_url: str
) -> str:
    """Register a watcher for *instrument_id*, mirroring `init`'s 409 handling."""
    try:
        reg = client.register_watcher(
            instrument_id=instrument_id,
            hostname=platform.node(),
            os_info=f"{platform.system()} {platform.release()}",
        )
    except ApiError as exc:
        if exc.status_code == 409:
            existing_id = ""
            if exc.detail and exc.detail.details:
                existing_id = str(exc.detail.details.get("existing_watcher_id") or "")
            id_suffix = f" (id: {existing_id})" if existing_id else ""
            raise click.ClickException(
                f"Instrument '{instrument_id}' already has an active watcher{id_suffix} "
                "in the target environment. Deregister it there first, then retry:\n"
                f"  open {_watcher_page_url(api_base_url, instrument_id)}\n"
                "  and choose Deregister from its actions menu (an admin action)."
            ) from exc
        raise click.ClickException(f"Failed to register watcher: {exc.message}") from exc
    return reg.watcher_id


def _emit_switch_breadcrumb(old_cfg: WatcherConfig, target: str) -> None:
    """Best-effort breadcrumb in the old environment that the watcher left.

    Reuses `WATCHER_STOPPED` because the event enum has no generic INFO type;
    the matching `WATCHER_STARTED` lands in the new environment on the next
    `watch` start. Never raised — a switch must not fail on a missing key or
    an unreachable old API.
    """
    old_id = old_cfg.watcher_id
    if not old_id:
        return
    try:
        load_env(old_cfg.environment)
        old_client = _make_client(old_cfg.environment, api_base_url=old_cfg.api_base_url)
        reporter = EventReporter(old_client, old_id)
        reporter.queue_event(
            WatcherEvent(
                event_type=EventType.WATCHER_STOPPED,
                message=f"Environment switched: {old_cfg.environment} -> {target}",
                details={"from": old_cfg.environment, "to": target},
            )
        )
        reporter.flush()
    except Exception:
        logger.debug("Could not emit environment-switch breadcrumb", exc_info=True)


def _preview_seed_url(config_dir: Path) -> str | None:
    """The preview deployment URL the local preview state DB was seeded against.

    Returns None when no preview DB exists yet or the meta is absent (a DB
    predating the key). Opens the DB only when present so the lookup never
    creates an empty database as a side effect.
    """
    db_file = state_db_path(config_dir, "preview")
    if not db_file.exists():
        return None
    try:
        db = StateDB(db_file)
        try:
            return db.get_meta(PREVIEW_SEED_URL_META_KEY)
        finally:
            db.close()
    except Exception:
        logger.debug("Could not read preview seed URL", exc_info=True)
        return None


def _switch_environment(
    path: Path,
    cfg: WatcherConfig,
    target: str,
    *,
    api_base_url: str | None = None,
    api_key: str | None = None,
    show_key: bool = False,
    no_register: bool = False,
) -> WatcherConfig:
    """Switch the active environment, registering for the target if needed.

    Returns the persisted config for *target* (so `config edit` can continue
    editing from it). Raises `ClickException` and leaves the on-disk config
    untouched on any validation or registration failure.

    Each environment has its own settings, in Data Hub (machine H in
    `docs/developer/watcher.md`). A target registration that has config
    revisions keeps them, and the watcher uses them at its next start. One that
    has none, new or reused, gets the current environment's settings as its
    revision 1. Sending them is not fatal: a failure is a warning, and unless
    Data Hub refused them, they stay on this PC for the watcher to send when it
    starts. Settings still in an old config.yaml are also kept for the
    environment being left, before the file is saved without them.
    """
    inst = cfg.instrument
    config_dir = path.parent
    # Read before anything else: a preview redeploy resets the state database below.
    current_settings = _local_settings(path, cfg)
    # A watcher before 1.5.0 wrote this file, and this version hasn't started since it was
    # installed, so the settings are only in the file. Saving the switch removes them from
    # it, so they are stored for the environment being left first.
    settings_only_in_file = has_legacy_settings(path) and _read_applied_config(path, cfg) is None

    # Resolve the target environment's API base URL: an explicit --api-base-url
    # wins, otherwise reuse the URL already stored for that environment so
    # switching back never re-prompts. With neither available we can't build a
    # client, so fail before any network or credential work.
    stored_url = cfg.api_base_urls.get(target)
    if api_base_url:
        target_url = api_base_url.rstrip("/")
    elif stored_url:
        target_url = stored_url
    else:
        raise click.ClickException(
            f"--api-base-url is required to switch to '{target}': "
            "no API base URL is stored for it yet."
        )

    # A preview redeploy points at a new database server-side, so the stored
    # registration won't exist and local state must be reset. Compare against
    # the URL the DB was seeded against (`meta`), falling back to the config.
    preview_redeploy = False
    if target == "preview" and cfg.environment == "preview":
        seeded_url = _preview_seed_url(config_dir) or stored_url
        preview_redeploy = seeded_url is not None and target_url != seeded_url

    if cfg.environment == target and target_url == stored_url and not preview_redeploy:
        click.echo(f"Already on environment '{target}'.")
        return cfg

    load_env(target)
    if api_key is not None:
        api_key = _clean_api_key(api_key)
        save_api_key(api_key, target)
    else:
        existing = os.environ.get("DATA_HUB_API_KEY", "")
        if existing:
            api_key = existing
        else:
            api_key = _clean_api_key(click.prompt("DATA_HUB_API_KEY", hide_input=not show_key))
            save_api_key(api_key, target)

    client = _make_client(target, api_key=api_key, api_base_url=target_url)
    try:
        client.list_instruments()
    except ApiError as exc:
        raise click.ClickException(
            f"Could not reach the {target} API with the provided key: {exc.message}\n"
            "The environment was not switched."
        ) from exc

    watcher_ids = dict(cfg.watcher_ids)
    if preview_redeploy:
        watcher_ids.pop(target, None)
        reset_state_db(config_dir, target)

    existing_id = watcher_ids.get(target)
    if existing_id:
        # No per-watcher GET exists, so validate indirectly: a reachable
        # instrument confirms credentials and target. A watcher deregistered
        # server-side isn't caught here; re-registering is the recovery.
        try:
            client.get_instrument(inst.id)
        except ApiError as exc:
            raise click.ClickException(
                f"Stored {target} watcher_id is no longer valid: {exc.message}"
            ) from exc
        watcher_id = existing_id
    elif no_register:
        raise click.ClickException(
            f"No watcher is registered for '{target}' and --no-register was set."
        )
    else:
        watcher_id = _register_watcher_for_switch(client, inst.id, target_url)
        watcher_ids[target] = watcher_id
        click.echo(f"Registered watcher for {target}: {watcher_id}")

    # Preserve every other environment's stored URL; only (re)set the target's.
    api_base_urls = {**cfg.api_base_urls, target: target_url}

    new_cfg = WatcherConfig(
        version=cfg.version,
        environment=target,  # ty: ignore[invalid-argument-type]  # validated by click.Choice
        api_base_urls=api_base_urls,
        watcher_ids=watcher_ids,
        initial_scan=cfg.initial_scan,
        instrument=InstrumentIdentity(id=inst.id),
    )
    old_id = cfg.watcher_id
    if settings_only_in_file and old_id and current_settings is not None and not preview_redeploy:
        # Saving the switch removes the settings from config.yaml. The watcher sends them
        # to Data Hub when it next starts in the environment being left.
        if not _keep_settings_for_next_start(path, cfg.environment, old_id, current_settings):
            raise click.ClickException(
                f"Could not store the settings from {path} on this PC, so the environment "
                "was not switched."
            )
    save_config(new_cfg, path)
    click.echo(f"Config saved to {path}")

    # Record which preview deployment this state DB was seeded against; the
    # next switch reads it back via `_preview_seed_url` to decide whether the
    # URL changed and the DB must be reset (see `preview_redeploy`).
    if target == "preview":
        try:
            db = StateDB(state_db_path(config_dir, target))
            db.set_meta(PREVIEW_SEED_URL_META_KEY, target_url)
            db.close()
        except Exception:
            logger.debug("Could not record preview deployment URL", exc_info=True)

    _seed_target_settings(client, path, watcher_id, target, cfg.environment, current_settings)
    _emit_switch_breadcrumb(cfg, target)
    # The breadcrumb reloads the old env's `.env` with override, so restore the
    # target key; otherwise a same-process follow-up like `config edit`'s
    # requests would hit the new env with the old key.
    os.environ["DATA_HUB_API_KEY"] = api_key

    if sys.platform == "win32":
        from data_hub_watcher.service import _rewrite_service_env_path

        _rewrite_service_env_path(env_file_path(target))
        click.echo(
            "Service env-file updated. Restart to apply: "
            "`data-hub-watcher service stop && data-hub-watcher service start`."
        )
    else:
        click.echo("Restart the running `watch` process to apply the new environment.")

    click.echo(click.style(f"\n✓ Switched to '{target}'.", fg="green", bold=True))
    return new_cfg


def _seed_target_settings(
    client: DataHubClient,
    path: Path,
    watcher_id: str,
    target: str,
    source: str,
    current_settings: dict[str, Any] | None,
) -> None:
    """Give a target registration with no config revisions the current settings (machine H).

    When they can't be sent, they are stored on this PC for the target, and the watcher
    sends them when it starts there. Not when the target's revisions couldn't be read: it
    may have settings of its own, which must win.
    """
    try:
        revisions = client.list_config_revisions(watcher_id, limit=1)
    except ApiError as exc:
        click.echo(
            click.style(
                f"Warning: could not read the {target} watcher's settings: {exc.message}\n"
                "If it has none, run `data-hub-watcher config edit` after the switch.",
                fg="yellow",
            )
        )
        return
    if revisions:
        click.echo(
            f"The {target} watcher has its own settings (revision {revisions[0].revision}). "
            "The watcher uses them when it starts."
        )
        return
    if current_settings is None:
        click.echo(
            f"The {target} watcher has no settings yet, and neither does {source} on this PC. "
            "Run `data-hub-watcher config edit` to set them."
        )
        return
    try:
        created = client.create_pc_config_revision(watcher_id, None, current_settings)
    except ApiError as exc:
        refused = exc.status_code == 400
        kept = not refused and _keep_settings_for_next_start(
            path, target, watcher_id, current_settings
        )
        _warn_settings_not_sent(
            f"could not copy the {source} settings to {target}: {exc.message}",
            kept=kept,
            refused=refused,
        )
        return
    click.echo(
        f"Copied the {source} settings to the {target} watcher as revision {created.revision}."
    )


def _dry_run_scan(cfg: RunningConfig) -> None:
    """Scan the watch directory and log what `watch` would do, without side effects."""
    inst = cfg.instrument
    problem = watch_directory_problem(inst.watch_directory)
    if problem is not None:
        click.echo(click.style(f"\n{problem}. `watch` would wait for the folder.", fg="yellow"))
        return
    is_auto = inst.upload_mode == "auto"
    is_recursive = inst.run_detection.recursive
    watch_dir = inst.watch_directory
    pattern_re = re.compile(inst.run_detection.pattern)

    iterator = watch_dir.rglob("*") if is_recursive else watch_dir.iterdir()
    matched: list[Path] = []
    for entry in sorted(iterator):
        if not entry.is_file():
            continue
        if not any(fnmatch.fnmatch(entry.name, pat) for pat in inst.file_patterns):
            continue
        matched.append(entry)

    if not matched:
        click.echo(f"\nNo matching files found in {watch_dir}")
        return

    runs: dict[str, list[Path]] = {}
    unmatched: list[Path] = []
    for path in matched:
        run_id = _extract_run_id_for_dry_run(path, pattern_re, watch_dir)
        if run_id is None:
            unmatched.append(path)
        else:
            runs.setdefault(run_id, []).append(path)

    click.echo(f"\nDetected {len(matched)} file(s) in {watch_dir}:")

    for run_id in sorted(runs):
        files = runs[run_id]
        click.echo(f"\n  Run {click.style(run_id, bold=True)} ({len(files)} file(s)):")
        for path in files:
            s3_key = f"{inst.id}/{run_id}/{path.name}"
            click.echo(f"    {path.name}")
            click.echo(f"      → {s3_key}")

    if unmatched:
        click.echo(f"\n  {len(unmatched)} file(s) did not match any run pattern:")
        for path in unmatched:
            click.echo(f"    {path.name}")

    mode_label = (
        "auto (files would be uploaded immediately)"
        if is_auto
        else "manual (runs would be reported without uploading)"
    )
    click.echo(f"\nUpload mode: {mode_label}")
    click.echo(f"Total: {len(runs)} run(s), {sum(len(f) for f in runs.values())} grouped file(s)")


def _extract_run_id_for_dry_run(
    path: Path, pattern_re: re.Pattern[str], watch_dir: Path
) -> str | None:
    """Extract a run ID from *path* using the same logic as `RunDetector`."""
    try:
        rel = path.relative_to(watch_dir).as_posix()
    except ValueError:
        return None
    m = pattern_re.search(rel)
    if m and m.group(1):
        return m.group(1)
    return None


# ---------------------------------------------------------------------------
# state group
# ---------------------------------------------------------------------------


@cli.group()
def state() -> None:
    """Inspect or reset the local upload history."""


@state.command("forget")
@click.option(
    "--prefix",
    required=True,
    help="Folder under the watch directory to forget, e.g. alice/.",
)
@click.option("--yes", is_flag=True, help="Skip the confirmation prompt.")
@click.pass_context
def state_forget(ctx: click.Context, prefix: str, yes: bool) -> None:
    """Forget upload history under a folder so those files are reported again.

    Clears every state database a watcher on this PC can open: the one
    `watch` uses and the one the Windows service uses. Stop the watcher
    first. It only scans the disk when it starts, so a running watcher
    will not pick the forgotten files back up.
    """
    try:
        clean_forget_prefix(prefix)
    except ValueError as exc:
        raise click.ClickException(str(exc)) from exc
    path = _resolve_path(ctx)
    cfg = load_config(path)
    checked = _state_db_candidates(path, cfg)
    db_paths = [candidate for candidate in checked if candidate.is_file()]
    if not db_paths:
        looked_for = "\n".join(f"  {candidate}" for candidate in checked)
        raise click.ClickException(
            f"No upload history found. Looked for:\n{looked_for}\n"
            "Pass --config if the watcher uses a different config file."
        )

    click.echo(f"Forgetting upload history under {prefix!r} in:")
    for db_path in db_paths:
        click.echo(f"  {db_path}")
    if not yes and not click.confirm("Continue?", default=False):
        raise click.Abort()

    removed_total = 0
    for db_path in db_paths:
        db = StateDB(db_path)
        try:
            counts = db.forget_prefix(prefix)
        finally:
            db.close()
        click.echo(str(db_path))
        for table, removed in counts.items():
            click.echo(f"  {table}: {removed}")
        removed_total += sum(counts.values())
    if removed_total == 0:
        click.echo(
            "Warning: nothing matched. Paths are case-sensitive "
            "and relative to the watch directory."
        )
    click.echo("Start the watcher again so it reports those files.")


def _state_db_candidates(path: Path, cfg: WatcherConfig) -> list[Path]:
    """Every state DB a watcher on this PC may open, without duplicates.

    Discovery only: unlike `resolve_state_db_path`, this never renames a
    legacy `watcher.db` before the user confirms.
    """
    candidates = [
        state_db_path(state_db_dir(path, service=False), cfg.environment),
        state_db_path(state_db_dir(path, service=True), cfg.environment),
    ]
    service_config = _installed_service_config()
    if service_config is not None:
        try:
            service_environment = load_config(service_config).environment
        except click.ClickException:
            service_environment = None
        if service_environment:
            service_dir = state_db_dir(service_config, service=True)
            candidates.append(state_db_path(service_dir, service_environment))
    unique: dict[Path, Path] = {}
    for candidate in candidates:
        unique.setdefault(candidate.resolve(), candidate)
    return list(unique.values())


def _installed_service_config() -> Path | None:
    """Config path the Windows service was installed with, or None."""
    if sys.platform != "win32":
        return None
    from data_hub_watcher.service import _read_paths_from_registry

    try:
        config_path, _ = _read_paths_from_registry()
    except OSError:
        return None
    return config_path


# ---------------------------------------------------------------------------
# config group
# ---------------------------------------------------------------------------


@cli.group()
def config() -> None:
    """View and change the watcher's settings and config file."""


def _echo_settings(settings: dict[str, Any]) -> None:
    run_detection = settings.get("run_detection") or {}
    click.echo(f"    Watch directory: {settings.get('watch_directory')}")
    click.echo(f"    File patterns:   {', '.join(settings.get('file_patterns') or [])}")
    click.echo(f"    Upload mode:     {settings.get('upload_mode')}")
    click.echo(f"    Stability (s):   {settings.get('stability_period_seconds')}")
    click.echo(f"    Max wait (s):    {settings.get('max_stability_wait_seconds')}")
    click.echo(f"    Parallel uploads: {settings.get('upload_parallelism')}")
    click.echo(f"    Run pattern:     {run_detection.get('pattern')}")
    click.echo(f"    Recursive:       {run_detection.get('recursive')}")


@config.command("show")
@click.pass_context
def config_show(ctx: click.Context) -> None:
    """Print the config file and the settings the watcher runs.

    The settings are the watcher's own record of the ones it last applied, kept in
    its state database. Data Hub holds every change as a config revision.
    """
    path = _resolve_path(ctx)
    cfg = load_config(path)

    click.echo(f"Config: {path}")
    click.echo(f"  Version:     {cfg.version}")
    click.echo(f"  Environment: {cfg.environment}")
    if cfg.api_base_url:
        click.echo(f"  API base URL: {cfg.api_base_url}")
    click.echo(f"  Watcher ID:  {cfg.watcher_id or '(not registered)'}")
    click.echo(f"  Instrument:  {cfg.instrument.id}")

    record = _read_applied_config(path, cfg)
    if record is not None:
        if record.revision is not None:
            click.echo(f"  Settings (config revision {record.revision}):")
        elif record.unrecorded_reason is not None:
            click.echo("  Settings (not in Data Hub: it refused them):")
            click.echo(f"    Reason:          {record.unrecorded_reason}")
        else:
            click.echo("  Settings (not in Data Hub yet: the watcher sends them when it starts):")
        _echo_settings(record.settings)
        return
    legacy = legacy_settings(path)
    if legacy is not None:
        click.echo(
            "  Settings (still in the config file: the watcher moves them to Data Hub "
            "when it starts):"
        )
        _echo_settings(settings_dict(legacy))
        return
    click.echo("  Settings:    none on this PC yet. Run `data-hub-watcher config edit`.")


@config.command("validate")
@click.pass_context
def config_validate(ctx: click.Context) -> None:
    """Check the config file and the watch folder (offline, no network calls).

    Checks the settings on this PC, so not a change that is still waiting in Data Hub.
    """
    path = _resolve_path(ctx)
    cfg = load_config(path)  # raises on validation error
    running = _local_running_config(path, cfg)
    if running is None:
        raise click.ClickException(
            "There are no settings on this PC yet. The watcher will start and take them "
            "from Data Hub, or wait for them. Run `data-hub-watcher config edit` to set them."
        )
    record = _read_applied_config(path, cfg)
    origin = _record_origin(record) if record is not None else _LEGACY_ORIGIN
    click.echo(f"Settings checked: {origin}. A change still waiting in Data Hub isn't checked.")
    # A missing folder doesn't stop the watcher from starting (it waits for it
    # instead), so check it here where an operator will see it.
    problem = watch_directory_problem(running.instrument.watch_directory)
    if problem is not None:
        raise click.ClickException(
            f"{problem}\nThe watcher will start but wait until the folder exists "
            "or its settings are fixed."
        )
    click.echo(click.style(f"✓ Config is valid: {path}", fg="green"))
    if record is not None and record.unrecorded_reason is not None:
        # The watcher runs these settings, so it isn't an error.
        click.echo(
            click.style(
                f"Warning: Data Hub refused these settings ({record.unrecorded_reason}). "
                "Run `data-hub-watcher config edit` to fix them.",
                fg="yellow",
            )
        )


@config.command("set-environment")
@click.argument(
    "environment",
    type=click.Choice(list(SUPPORTED_ENVIRONMENTS), case_sensitive=False),
)
@click.option(
    "--api-base-url",
    default=None,
    help="API base URL for the target environment. Required the first time you "
    "switch to an environment; reused from config on later switches.",
)
@click.option("--api-key", default=None, help="API key for the target environment.")
@click.option(
    "--show-key",
    is_flag=True,
    help="Echo the API key as typed (useful on Windows terminals).",
)
@click.option(
    "--no-register",
    is_flag=True,
    help="Fail instead of registering a new watcher if none is stored for the target env.",
)
@click.pass_context
def config_set_environment(
    ctx: click.Context,
    environment: str,
    api_base_url: str | None,
    api_key: str | None,
    show_key: bool,
    no_register: bool,
) -> None:
    """Switch the watcher to a different API environment."""
    path = _resolve_path(ctx)
    cfg = load_config(path)
    _switch_environment(
        path,
        cfg,
        environment,
        api_base_url=api_base_url,
        api_key=api_key,
        show_key=show_key,
        no_register=no_register,
    )


@config.command("edit")
@click.pass_context
def config_edit(ctx: click.Context) -> None:
    """Change the watcher's settings and send them to Data Hub.

    Asks for each setting, starting from the latest settings in Data Hub, or from the ones
    on this PC when Data Hub doesn't have them, and sends the change as a new config
    revision. A running watcher applies it within about a minute, without a restart; the
    command waits up to two minutes to say how it went. A change of environment switches
    first, as `config set-environment` does.

    Exit codes: 0 the watcher applied the change, or nothing changed; 4 saved, and the
    watcher applies it when it next starts; 5 still waiting for the watcher; 6 a newer
    change replaced it; 7 the watcher rejected it; 8 someone changed the settings
    first, so nothing was saved; 9 Data Hub refused the settings; 10 the watch folder
    can't be watched, so nothing was sent; 1 any other error.
    """
    path = _resolve_path(ctx)
    cfg = load_config(path)

    # Re-prompt for environment first; a change delegates to the full switch
    # flow (re-registration, key resolution, state reset) before the rest of
    # the edit runs against the target's settings. The switch reuses the
    # target env's stored URL, prompting via --api-base-url only when none is
    # saved yet, so no URL prompt is needed here.
    target_env = click.prompt(
        "Environment",
        type=click.Choice(list(SUPPORTED_ENVIRONMENTS), case_sensitive=False),
        default=cfg.environment,
    )
    if target_env != cfg.environment:
        stored_url = cfg.api_base_urls.get(target_env)
        api_base_url = None
        if not stored_url:
            api_base_url = click.prompt(f"Data Hub API base URL for {target_env}").rstrip("/")
        cfg = _switch_environment(path, cfg, target_env, api_base_url=api_base_url)

    watcher_id = cfg.watcher_id
    if not watcher_id:
        raise click.ClickException("No watcher_id in config. Run 'data-hub-watcher init' first.")
    load_env(cfg.environment)
    client = _make_client(cfg.environment, api_base_url=cfg.api_base_url)

    # The edit is based on the highest revision, whatever its status, as Data Hub requires.
    try:
        revisions = client.list_config_revisions(watcher_id)
    except ApiError as exc:
        raise click.ClickException(f"Cannot reach Data Hub: {exc.message}") from exc
    base = revisions[0].revision if revisions else None
    current, in_data_hub = _settings_to_edit(path, cfg, revisions)

    try:
        settings = _prompt_settings(current)
    except SettingsFolderProblem as exc:
        _end_edit(
            ConfigEditExit.FOLDER_MISSING,
            f"{exc.format_message()}. Nothing was sent to Data Hub.",
            error=True,
        )
    except click.ClickException as exc:
        # A typed value Data Hub wouldn't accept, such as too many file patterns.
        _end_edit(
            ConfigEditExit.INVALID,
            f"{exc.format_message()} Nothing was sent to Data Hub.",
            error=True,
        )
    try:
        WatcherConfigSettings.model_validate(settings)
    except ValidationError as exc:
        _end_edit(
            ConfigEditExit.INVALID,
            f"These settings aren't valid: {format_validation_error(exc)}",
            error=True,
        )
    if in_data_hub and current is not None and same_settings(settings, current):
        _end_edit(ConfigEditExit.APPLIED, "Nothing changed, so nothing was sent to Data Hub.")

    try:
        created = client.create_pc_config_revision(watcher_id, base, settings)
    except ApiError as exc:
        if is_stale_revision(exc):
            latest = (exc.detail.details or {}).get("latest_revision") if exc.detail else None
            latest_text = f" (revision {latest} is the latest now)" if latest else ""
            _end_edit(
                ConfigEditExit.STALE_BASE,
                f"Someone changed the settings while you were editing them{latest_text}. "
                "Nothing was saved. Run `data-hub-watcher config edit` again to start from "
                "the latest settings.",
                error=True,
            )
        if exc.status_code == 400:
            _end_edit(
                ConfigEditExit.INVALID,
                f"Data Hub refused the settings: {exc.message}. Nothing was saved.",
                error=True,
            )
        if not exc.is_transient:
            raise click.ClickException(
                f"Could not send the settings to Data Hub: {exc.message}"
            ) from exc
        number, watcher_status = _find_lost_save(client, watcher_id, base, settings, exc)
    except ValueError as exc:
        # An answer that isn't JSON, or not the JSON it should be, such as a proxy's page.
        number, watcher_status = _find_lost_save(client, watcher_id, base, settings, exc)
    else:
        number, watcher_status = created.revision, created.watcher_status

    if watcher_status not in ("watching", "waiting"):
        _end_edit(
            ConfigEditExit.WATCHER_NOT_RUNNING,
            f"Saved as revision {number}. The watcher isn't running "
            f"(Data Hub shows it as {watcher_status}), so it applies the change when "
            "it next starts.",
        )
    click.echo(f"Saved as revision {number}. Waiting for the watcher to apply it…")
    _report_edit_result(client, watcher_id, number)


def _settings_to_edit(
    path: Path, cfg: WatcherConfig, revisions: list[ConfigRevisionResponse]
) -> tuple[dict[str, Any] | None, bool]:
    """The settings `config edit` starts from, and whether they come from Data Hub.

    In this order: a pending revision; the watcher's record when Data Hub doesn't have it as a
    revision, because the watcher runs those settings; the newest applied revision; and what
    else is on this PC. Settings that aren't from Data Hub are sent even when nothing is
    changed. Says so when Data Hub refused the ones it returns.
    """
    pending = _newest(revisions, "pending")
    if pending is not None:
        return pending.settings, True
    applied = _newest(revisions, "applied")
    record, seen = _read_applied_config_and_seen(path, cfg)
    if (
        record is not None
        and record.revision is None
        and not (applied is not None and applied_replaces_record(applied, record, seen))
    ):
        if record.unrecorded_reason is not None:
            click.echo(
                click.style(
                    "Data Hub refused the settings on this PC, which the watcher runs: "
                    f"{record.unrecorded_reason}\nChange them below so Data Hub accepts them.",
                    fg="yellow",
                )
            )
        return record.settings, False
    if applied is not None:
        return applied.settings, True
    return _local_settings(path, cfg), False


def _find_lost_save(
    client: DataHubClient,
    watcher_id: str,
    base: int | None,
    settings: dict[str, Any],
    error: ApiError | ValueError,
) -> tuple[int, str]:
    """The revision that a save made although its reply was lost, and the watcher's status.

    A `pc` revision above *base* with the same *settings* is that revision. Without one, this
    ends the command with an error that says whether the change can still have been saved.
    """
    check_first = (
        "Before you try again, check `data-hub-watcher config show` or the watcher's Settings "
        "tab in Data Hub."
    )
    if isinstance(error, ApiError):
        problem = error.message
    else:
        problem = "its reply could not be read"
    try:
        revisions = client.list_config_revisions(watcher_id)
    except (ApiError, ValueError) as exc:
        raise click.ClickException(
            f"Data Hub didn't confirm the change: {problem}. It may have been saved. {check_first}"
        ) from exc
    saved = next(
        (
            r
            for r in revisions
            if r.source == "pc" and r.revision > (base or 0) and same_settings(r.settings, settings)
        ),
        None,
    )
    if saved is None:
        if isinstance(error, ApiError) and error.read_timed_out:
            raise click.ClickException(
                f"Data Hub didn't answer in time: {problem}. The change isn't saved yet, but "
                f"Data Hub may still save it. {check_first}"
            )
        raise click.ClickException(
            f"Could not send the settings to Data Hub: {problem}. Nothing was saved."
        )
    if saved.status != "pending":
        # It has its result already, so the wait reports it at once.
        return saved.revision, "watching"
    try:
        status = client.get_watcher_status(watcher_id)
    except (ApiError, ValueError) as exc:
        logger.debug("Could not read the watcher's status: %s", exc)
        status = None
    # Without a status, wait for the result: the wait ends by itself.
    return saved.revision, status or "watching"


def _end_edit(outcome: ConfigEditExit, message: str, *, error: bool = False) -> NoReturn:
    """End `config edit` with *outcome*'s exit code, after saying *message*."""
    if error:
        click.echo(click.style(f"Error: {message}", fg="red"), err=True)
    else:
        click.echo(message)
    raise SystemExit(int(outcome))


def _wait_for_result(
    client: DataHubClient, watcher_id: str, number: int
) -> tuple[ConfigRevisionResponse | None, list[ConfigRevisionResponse]]:
    """Revision *number* once it is no longer pending, with the revisions read then.

    Asks Data Hub every `CONFIG_EDIT_POLL_SECONDS` for up to `CONFIG_EDIT_WAIT_SECONDS`.
    Returns `None` for the revision when it is still pending at the end. A failed request,
    or a reply that can't be read, is tried again at the next poll.
    """
    deadline = time.monotonic() + CONFIG_EDIT_WAIT_SECONDS
    revisions: list[ConfigRevisionResponse] = []
    while True:
        time.sleep(CONFIG_EDIT_POLL_SECONDS)
        try:
            revisions = client.list_config_revisions(watcher_id)
        except (ApiError, ValueError) as exc:
            # A reply that isn't JSON, or not the JSON it should be, is a `ValueError`.
            logger.debug("Could not read the revisions: %s", exc)
        else:
            mine = next((r for r in revisions if r.revision == number), None)
            if mine is not None and mine.status != "pending":
                return mine, revisions
        if time.monotonic() >= deadline:
            return None, revisions


def _report_edit_result(client: DataHubClient, watcher_id: str, number: int) -> NoReturn:
    """Wait for revision *number*'s result and end `config edit` with its outcome."""
    mine, revisions = _wait_for_result(client, watcher_id, number)
    if mine is None:
        _end_edit(
            ConfigEditExit.STILL_PENDING,
            f"Revision {number} is still waiting for the watcher after "
            f"{CONFIG_EDIT_WAIT_SECONDS // 60} minutes. Check later with "
            "`data-hub-watcher config show`, or on the watcher's Settings tab in Data Hub.",
        )
    if mine.status == "applied":
        _end_edit(ConfigEditExit.APPLIED, f"✓ The watcher applied revision {number}.")
    if mine.status == "rejected":
        reason = mine.status_reason or "no reason given"
        _end_edit(
            ConfigEditExit.REJECTED,
            f"The watcher rejected revision {number}: {reason}. It keeps running with its "
            "previous settings.",
            error=True,
        )
    newer = [r for r in revisions if r.revision > number]
    if newer:
        replacement = max(newer, key=lambda r: r.revision)
        author = "a change saved in Data Hub" if replacement.source == "web" else "another change"
        replaced_by = f"revision {replacement.revision} ({author})"
    else:
        replaced_by = "a newer revision"
    _end_edit(
        ConfigEditExit.SUPERSEDED,
        f"Revision {number} was replaced by {replaced_by} before the watcher picked it up. "
        "Run `data-hub-watcher config show` to see the settings it runs.",
    )


@config.command("path")
@click.pass_context
def config_path_cmd(ctx: click.Context) -> None:
    """Print the resolved config file path."""
    click.echo(str(_resolve_path(ctx)))


# ---------------------------------------------------------------------------
# watch command
# ---------------------------------------------------------------------------


class DeregisteredStartError(click.ClickException):
    """A start that is refused because the watcher's registration was deleted on Data Hub.

    It exits with `DEREGISTERED_EXIT_CODE`, as a running watcher that finds out does, and
    not with the 1 of any other `ClickException`. 1 is also the code of "an update was
    installed, start again", so a systemd unit that restarts the watcher on 1 and lists 3 in
    `RestartPreventExitStatus` would restart a deregistered watcher in a loop, from every
    boot until someone runs `init`.
    """

    exit_code = DEREGISTERED_EXIT_CODE


@cli.command()
@click.option("--dry-run", is_flag=True, help="Validate and log but don't start monitoring.")
@click.pass_context
def watch(ctx: click.Context, dry_run: bool) -> None:
    """Start watching for new files.

    If the watcher's registration was deleted on Data Hub, a running watcher stops and
    exits with code 3, and one that is started refuses to start and exits with code 3 as
    well. Either way it says to run 'data-hub-watcher init' to register again.
    """
    cfg, client, path = _load_and_client(ctx)
    inst = cfg.instrument

    if not cfg.watcher_id:
        raise click.ClickException("No watcher_id in config. Run 'data-hub-watcher init' first.")

    # Step 1: Check instrument status
    click.echo(f"Checking instrument {inst.id}…")
    try:
        detail = client.get_instrument(inst.id)
    except ApiError as exc:
        raise click.ClickException(f"Cannot reach API: {exc.message}") from exc

    if detail.status == "pending":
        raise click.ClickException(
            f"Instrument {inst.id!r} is still pending activation. "
            "Please wait for it to be activated before starting the watcher."
        )

    # A watcher that was deregistered while it was stopped would run on with 404s, so it
    # refuses to start and says how to register it again. It exits with the code of a
    # deregistered stop, so a systemd unit with `RestartPreventExitStatus=3` doesn't start it
    # in a loop. Any other failure of this check lets the watcher start as before.
    if watcher_is_deregistered(client, cfg.watcher_id):
        raise DeregisteredStartError(DEREGISTERED_MESSAGE)

    # Step 2 (dry-run only): scan with the settings `watch` would start with. Sends nothing.
    if dry_run:
        try:
            revisions = client.list_config_revisions(cfg.watcher_id)
        except (ApiError, ValueError) as exc:
            problem = exc.message if isinstance(exc, ApiError) else "its reply can't be read"
            start = _start_settings_without_pending(path, cfg, [])
            if start is None:
                raise click.ClickException(
                    f"There are no settings on this PC, and the ones in Data Hub could not be "
                    f"read: {problem}"
                ) from exc
            click.echo(
                click.style(
                    f"Could not read the settings in Data Hub ({problem}), so a change saved "
                    "there isn't included.",
                    fg="yellow",
                )
            )
        else:
            start = _start_settings(path, cfg, revisions)
        if start is None:
            click.echo(
                click.style(
                    "\nThere are no settings on this PC or in Data Hub yet. `watch` would "
                    "wait for them.",
                    fg="yellow",
                )
            )
        else:
            click.echo(f"Settings used: {start.origin}.")
            _dry_run_scan(start.running)
        click.echo(
            click.style(
                "\n✓ Dry run complete. Config is valid, API reachable, instrument active.",
                fg="green",
            )
        )
        return

    # Step 3: File logging
    _setup_file_logging()

    # Step 4: Start the supervisor. It settles the settings (it moves them out of an
    # old config.yaml once, and applies a config revision saved in Data Hub while the
    # watcher was stopped), then builds and starts the runtime (state DB, uploader,
    # detector, monitor, heartbeat), wired identically to the Windows-service path. A
    # missing watch folder, or no settings at all, starts the waiting state instead.
    db_path = resolve_state_db_path(state_db_dir(path, service=False), cfg.environment)
    supervisor = WatcherSupervisor(
        client=client,
        cfg=cfg,
        config_path=path,
        db_path=db_path,
        role="Watcher",
        host=platform.node(),
    )
    # Installed before `start`, so a stop during start-up is recorded and acted on as soon
    # as `start` returns, as any other stop is. With the default handlers, SIGTERM would end
    # the process at once and Ctrl+C would raise KeyboardInterrupt, and neither would send
    # the final `stopped` heartbeat or the `watcher_stopped` event. `request_stop` is the
    # supervisor's one stop signal: it also ends the start-up scan early, so `start` returns
    # within moments instead of when a large folder has been scanned.
    stop_requested = supervisor.stop_requested

    def _shutdown(signum: int, frame: Any) -> None:
        click.echo("\nShutting down…")
        supervisor.request_stop()

    signal.signal(signal.SIGINT, _shutdown)
    signal.signal(signal.SIGTERM, _shutdown)

    click.echo("Checking the settings with Data Hub and scanning for existing files…")
    supervisor.start()

    # A stop during start-up makes these status lines untrue, so they are skipped.
    if not stop_requested.is_set():
        if supervisor.waiting_reason is not None and supervisor.cfg is None:
            # No settings anywhere, or settings that couldn't be loaded.
            click.echo(
                click.style(
                    f"Waiting: {supervisor.waiting_reason.rstrip('.')}. Heartbeats continue, and "
                    "watching starts once the watcher has its settings.",
                    fg="yellow",
                )
            )
        elif supervisor.waiting_reason is not None:
            click.echo(
                click.style(
                    f"Waiting: {supervisor.waiting_reason}. Heartbeats continue, and watching "
                    "starts once the folder exists or a config change from Data Hub fixes it.",
                    fg="yellow",
                )
            )
        else:
            assert supervisor.cfg is not None
            running = supervisor.cfg.instrument
            click.echo(
                f"Watcher is running (instrument={running.id}, dir={running.watch_directory})…"
            )
        click.echo("Press Ctrl+C to stop.")

    # Poll until Ctrl+C or until the runtime asks to shut down (the in-process
    # auto-updater requests a restart from the heartbeat thread). Each poll
    # also applies config revisions from Data Hub by rebuilding the runtime
    # in this process, so a config change never exits `watch`.
    run_supervisor(supervisor, stop_requested)

    if stop_requested.is_set():
        # The operator asked for this stop, so it is never marked as an update stop,
        # even if an update was installed or handed off while they pressed Ctrl+C.
        supervisor.stop(stopped_message="Watcher stopped by user", operator_stop=True)
        raise SystemExit(0)

    # Distinguish an upgrade-driven shutdown from a generic one by
    # delegating to `classify_shutdown` — the same helper used by the
    # Windows service path in `service._run_service_loop`, so the two
    # entrypoints can't drift on the WATCHER_STOPPED message text.
    decision = supervisor.classify_shutdown()
    if decision.is_deregistered:
        # The error that says why was logged when the heartbeats showed it. The stop sends
        # nothing to Data Hub. Exit with a code of its own: restarting the watcher is no use,
        # it needs `init` first.
        supervisor.stop(stopped_message=decision.stopped_message)
        raise SystemExit(DEREGISTERED_EXIT_CODE)
    if decision.is_upgrade_restart:
        # Foreground `data-hub-watcher watch` doesn't have an SCM to
        # auto-restart it, so the message has to cover both audiences:
        # Windows-service operators (whose SCM picks the new wheel up
        # via the failure-actions policy on the non-zero exit below)
        # and console / macOS / Linux operators (who need to re-run
        # the command manually). The previous "restarting…" wording
        # was only accurate under the SCM.
        click.echo(
            "\nUpgrade installed. Re-run data-hub-watcher watch to load the new "
            "version (or install the service for automatic restart)."
        )
    supervisor.stop(stopped_message=decision.stopped_message)
    # Exit non-zero on upgrade restart so any supervisor (or the
    # operator's wrapper script) restarts us. The `data-hub-watcher
    # service` Windows path uses the SCM's failure-actions config to
    # do this automatically.
    raise SystemExit(1 if decision.is_upgrade_restart else 0)


# ---------------------------------------------------------------------------
# upload command
# ---------------------------------------------------------------------------


@cli.command()
@click.option("--file", "file_path", type=click.Path(exists=True), help="Specific file to upload.")
@click.option("--run-id", default=None, help="Associate upload with a specific run.")
@click.option("--dry-run", is_flag=True, help="Log what would be uploaded without uploading.")
@click.pass_context
def upload(ctx: click.Context, file_path: str | None, run_id: str | None, dry_run: bool) -> None:
    """Upload files to Data Hub (manual trigger).

    One-shot mode: pass both --file and --run-id to upload a single file.
    Queue mode:    omit both to process the server-side upload queue.
    """
    if file_path and not run_id:
        raise click.ClickException("--run-id is required when --file is specified.")
    if run_id and not file_path:
        raise click.ClickException("--file is required when --run-id is specified.")

    cfg, client, path = _load_and_client(ctx)

    if not cfg.watcher_id:
        raise click.ClickException("No watcher_id in config. Run 'data-hub-watcher init' first.")
    running = _local_running_config(path, cfg)
    if running is None:
        # `init` sent the settings to Data Hub, and the watcher hasn't started since.
        running = _latest_running_config(client, cfg)
    if running is None:
        raise click.ClickException(
            "There are no settings on this PC or in Data Hub yet. Run "
            "`data-hub-watcher config edit` to set them."
        )
    inst = running.instrument

    # Check instrument status
    try:
        detail = client.get_instrument(inst.id)
    except ApiError as exc:
        raise click.ClickException(f"Cannot reach API: {exc.message}") from exc

    if detail.status == "pending":
        raise click.ClickException(f"Instrument {inst.id!r} is pending. Cannot upload yet.")

    db_path = resolve_state_db_path(state_db_dir(path, service=False), cfg.environment)
    state_db = StateDB(db_path)
    counters = WatcherCounters()
    # Memory only, unlike the supervisor's reporter: this command can run while the
    # watcher is running and has the same database open, and two processes that each
    # sent the saved events would send them twice.
    reporter = EventReporter(client, cfg.watcher_id)
    # Set on Ctrl-C, so upload threads that are still running start no more
    # files or parts before the process exits.
    stop_event = threading.Event()
    uploader = Uploader(
        client=client,
        state_db=state_db,
        event_reporter=reporter,
        counters=counters,
        instrument_id=inst.id,
        watcher_id=cfg.watcher_id,
        watch_directory=inst.watch_directory,
        upload_parallelism=inst.upload_parallelism,
        stop_event=stop_event,
    )

    if file_path:
        assert run_id is not None  # guaranteed by the guard above
        fp = Path(file_path).resolve()
        s3_key_preview = f"{inst.id}/{run_id}/{fp.name}"

        if dry_run:
            click.echo(f"[dry-run] Would upload {fp}")
            click.echo(f"  → {s3_key_preview}")
            state_db.close()
            return

        click.echo(f"Uploading {fp.name}…")
        try:
            ok = uploader._upload_single(fp, run_id)
        except CantReadYet as exc:
            # Nothing waits and retries in a one-shot upload, so say why it stopped.
            state_db.close()
            raise click.ClickException(
                f"Can't read {fp.name} yet: {exc.error}. Try again once it can be read."
            ) from exc
        except KeyboardInterrupt:
            stop_event.set()
            raise
        state_db.close()
        if not ok:
            raise click.ClickException(f"Upload failed for {fp.name}")
        click.echo(click.style("✓ Upload complete.", fg="green"))
    else:
        click.echo("Fetching upload queue…")
        try:
            queue = client.get_upload_queue(cfg.watcher_id)
        except ApiError as exc:
            state_db.close()
            raise click.ClickException(f"Failed to fetch upload queue: {exc.message}") from exc

        if not queue.files:
            click.echo("Upload queue is empty.")
            state_db.close()
            return

        click.echo(f"{len(queue.files)} file(s) in queue:")
        for f in queue.files:
            click.echo(f"  • {f.filename} (run: {f.run_id}, {f.size_bytes or '?'} bytes)")

        if dry_run:
            click.echo("[dry-run] No files uploaded.")
            state_db.close()
            return

        try:
            uploader.poll_upload_queue()
        except KeyboardInterrupt:
            stop_event.set()
            raise
        reporter.flush()
        click.echo(click.style(f"✓ Processed {len(queue.files)} file(s).", fg="green"))
        state_db.close()


# ---------------------------------------------------------------------------
# self-update command
# ---------------------------------------------------------------------------


@cli.command("self-update")
@click.option(
    "--check",
    is_flag=True,
    help="Print the server-reported target version without performing the upgrade.",
)
@click.option(
    "--force",
    is_flag=True,
    help="Run the upgrade subprocess even if the local version already matches the target.",
)
@click.pass_context
def self_update(ctx: click.Context, check: bool, force: bool) -> None:
    """Check the server for a newer watcher release and upgrade in place.

    Designed for unattended use — schedule via Windows Task Scheduler
    (e.g. weekly) so lab PCs converge on the latest published version
    without operator intervention.
    """
    cfg, client, _path = _load_and_client(ctx)
    if not cfg.watcher_id:
        raise click.ClickException("No watcher_id in config. Run 'data-hub-watcher init' first.")

    click.echo(f"Current version: {WATCHER_VERSION}")

    try:
        info = client.get_update_info(cfg.watcher_id)
    except ApiError as exc:
        raise click.ClickException(f"Failed to fetch update info: {exc.message}") from exc

    target_label = info.latest_version or "(none configured)"
    mandatory_label = " [mandatory]" if info.mandatory else ""
    click.echo(f"Server target:   {target_label}{mandatory_label}")

    decision = evaluate_update(info, force=force)

    if check:
        verb = "Would upgrade" if decision.should_update else "No upgrade needed"
        click.echo(f"{verb}: {decision.reason}.")
        return

    if not decision.should_update:
        click.echo(f"Already up to date: {decision.reason}.")
        return

    method = detect_install_method()
    click.echo(f"Install method:  {method.value}")
    if method in (InstallMethod.EDITABLE, InstallMethod.UNKNOWN):
        raise click.ClickException(
            "Refusing to self-update an editable / unknown install. "
            "Upgrade manually with 'git pull && uv sync' from your checkout."
        )

    # Windows uv-tool installs cannot reinstall in-process: the
    # operator's own ``data-hub-watcher.exe`` shim has loaded the
    # venv's ``Scripts\\python.exe`` into the parent process, so
    # ``uv tool install --reinstall`` would fail with
    # ``Access is denied. (os error 5)`` when it tries to remove
    # ``Scripts\\``. Route through the SYSTEM-owned scheduled task
    # instead, which stops the service before invoking ``uv``.
    if sys.platform == "win32" and method is InstallMethod.UV_TOOL:
        _dispatch_self_update_via_worker(
            target_version=decision.target_version,
            current_version=decision.current_version,
        )
        return

    click.echo(f"Upgrading {decision.current_version} -> {decision.target_version}…")
    try:
        result = run_upgrade(method, target_version=decision.target_version)
    except RuntimeError as exc:
        raise click.ClickException(str(exc)) from exc

    if result.stdout:
        click.echo(result.stdout.rstrip())
    if result.stderr:
        click.echo(result.stderr.rstrip(), err=True)

    if result.returncode != 0:
        raise click.ClickException(
            f"Upgrade subprocess exited with code {result.returncode}. "
            "The previous installation should still be functional; review "
            "the output above and try again."
        )

    click.echo(
        click.style(
            f"\u2713 Upgrade to {decision.target_version} complete. "
            "Restart the watcher (or the Windows service) to load the new code.",
            fg="green",
        )
    )


def _dispatch_self_update_via_worker(
    *,
    target_version: str | None,
    current_version: str,
) -> None:
    """Trigger the SYSTEM-owned upgrade worker on Windows uv-tool installs.

    Writes the request sentinel + on-disk marker (so the post-restart
    event evaluation has something to merge) and asks Task Scheduler
    to run the worker. The CLI then exits — the worker stops the
    service, runs ``uv``, drops a result sentinel, and starts the
    service again. The operator watches via ``data-hub-watcher
    service status`` or by tailing
    ``~/.data-hub/upgrade-worker.log``.

    Pre-flight failures (no ``uv`` on disk, no scheduled task
    registered) raise :class:`click.ClickException` with an
    actionable next step rather than silently returning success.
    """
    from data_hub_watcher.scheduled_task import (
        ScheduledTaskError,
        task_exists,
        trigger_upgrade_task,
    )
    from data_hub_watcher.updater import write_upgrade_marker
    from data_hub_watcher.upgrade_worker import (
        build_pkg_spec,
        clear_upgrade_request,
        clear_upgrade_result,
        detect_installed_extras,
        upgrade_worker_log_path,
        write_upgrade_request,
    )

    if target_version is None:  # pragma: no cover - guarded upstream
        raise click.ClickException("No target version available for upgrade dispatch.")

    try:
        uv_path, candidates = _resolve_uv_executable()
    except UvExecutableNotFoundError as exc:  # pragma: no cover - defensive
        raise click.ClickException(str(exc)) from exc
    if uv_path is None:
        raise click.ClickException(
            "Could not locate `uv` executable for the upgrade worker. "
            "Install uv for the service account or pin a known path. "
            f"Probed: {', '.join(candidates) if candidates else '(none)'}."
        )

    if not task_exists():
        # Most likely cause: this PC was upgraded into worker-aware
        # code from auto-update without re-running ``service install``.
        raise click.ClickException(
            "Upgrade scheduled task 'DataHubWatcherUpgrade' is not registered. "
            "Run 'data-hub-watcher service reinstall' as Administrator (or "
            "'data-hub-watcher service install' if no service is currently "
            "registered) and then retry 'data-hub-watcher self-update'."
        )

    extras = detect_installed_extras()
    pkg_spec = build_pkg_spec(InstallMethod.UV_TOOL, target_version=target_version, extras=extras)

    # Defensively clear any stale result sentinel from a prior
    # upgrade so the post-restart evaluation can't misattribute an
    # old result to this dispatch.
    clear_upgrade_result(DEFAULT_CONFIG_DIR)

    write_upgrade_marker(
        DEFAULT_CONFIG_DIR,
        target_version=target_version,
        previous_version=current_version,
    )
    req = write_upgrade_request(
        DEFAULT_CONFIG_DIR,
        target_version=target_version,
        pkg_spec=pkg_spec,
        uv_executable=uv_path,
        index_url=testing_overrides.index_url(),
        previous_version=current_version,
        install_method=InstallMethod.UV_TOOL.value,
    )

    click.echo(
        f"Dispatching upgrade {current_version} -> {target_version} via worker "
        f"(request_id={req.request_id})..."
    )
    try:
        trigger_upgrade_task()
    except ScheduledTaskError as exc:
        # Roll back the sentinels so a follow-up retry doesn't see a
        # stale request lying around.
        from data_hub_watcher.updater import clear_upgrade_marker

        clear_upgrade_marker(DEFAULT_CONFIG_DIR)
        clear_upgrade_request(DEFAULT_CONFIG_DIR)
        raise click.ClickException(
            f"Could not trigger the upgrade scheduled task: {exc}. "
            "Run 'data-hub-watcher service reinstall' as Administrator and retry."
        ) from exc

    click.echo(
        click.style(
            f"\u2713 Upgrade dispatched. The service will stop, install "
            f"{target_version}, and restart automatically.",
            fg="green",
        )
    )
    click.echo(
        f"  Watch: data-hub-watcher service status\n"
        f"  Tail:  {upgrade_worker_log_path(DEFAULT_CONFIG_DIR)}"
    )


# ---------------------------------------------------------------------------
# service group (Windows placeholder)
# ---------------------------------------------------------------------------


@cli.group()
def service() -> None:
    """Windows service management."""


def _windows_only() -> None:
    if sys.platform != "win32":
        click.echo("Error: Windows Service management is only available on Windows.", err=True)
        raise SystemExit(1)


@service.command("install")
@click.option(
    "--env-path",
    "env_path_override",
    type=click.Path(dir_okay=False),
    default=None,
    help="Path to the .env file. Defaults to ~/.data-hub/.env.<environment>.",
)
@click.pass_context
def service_install(ctx: click.Context, env_path_override: str | None) -> None:
    """Install the watcher as a Windows service."""
    _windows_only()
    path = _resolve_path(ctx)
    cfg = load_config(path)

    from data_hub_watcher.service import install_service

    if env_path_override is not None:
        env_path = Path(env_path_override).resolve()
    else:
        env_path = env_file_path(cfg.environment).resolve()

    if not env_path.exists():
        click.echo(
            click.style(
                f"⚠ Warning: {env_path} does not exist. "
                "Run 'data-hub-watcher init' first or pass --env-path.",
                fg="yellow",
            ),
            err=True,
        )

    try:
        install_service(config_path=path.resolve(), env_path=env_path)
        click.echo(click.style("✓ Service installed.", fg="green"))
    except Exception as exc:
        raise click.ClickException(f"Failed to install service: {exc}") from exc


@service.command("uninstall")
def service_uninstall() -> None:
    """Uninstall the watcher Windows service."""
    _windows_only()

    from data_hub_watcher.service import uninstall_service

    try:
        uninstall_service()
        click.echo(click.style("✓ Service removed.", fg="green"))
    except Exception as exc:
        raise click.ClickException(f"Failed to remove service: {exc}") from exc


@service.command("start")
def service_start_cmd() -> None:
    """Start the watcher Windows service."""
    _windows_only()

    from data_hub_watcher.service import start_service

    try:
        start_service()
        click.echo(click.style("✓ Service started.", fg="green"))
    except Exception as exc:
        raise click.ClickException(f"Failed to start service: {exc}") from exc


@service.command("stop")
def service_stop_cmd() -> None:
    """Stop the watcher Windows service."""
    _windows_only()

    from data_hub_watcher.service import stop_service

    try:
        stop_service()
        click.echo(click.style("✓ Service stopped.", fg="green"))
    except Exception as exc:
        raise click.ClickException(f"Failed to stop service: {exc}") from exc


@service.command("status")
def service_status_cmd() -> None:
    """Show the watcher Windows service status."""
    _windows_only()

    from data_hub_watcher.service import query_service_status

    try:
        info = query_service_status()
        click.echo(f"Service: {info['service_name']}")
        click.echo(f"  State: {info['state']}")
        if info.get("pid"):
            click.echo(f"  PID:   {info['pid']}")
    except Exception as exc:
        raise click.ClickException(f"Failed to query service status: {exc}") from exc


@service.command("reinstall")
@click.option(
    "--env-path",
    "env_path_override",
    type=click.Path(dir_okay=False),
    default=None,
    help="Path to the .env file. Defaults to ~/.data-hub/.env.<environment>.",
)
@click.pass_context
def service_reinstall(ctx: click.Context, env_path_override: str | None) -> None:
    """Stop, uninstall, install, and start the watcher Windows service.

    Useful after upgrading the watcher wheel from an Administrator shell so
    the SCM picks up the new ``data_hub_watcher.service`` entrypoint without
    needing four separate ``service`` invocations.
    """
    _windows_only()
    path = _resolve_path(ctx)
    cfg = load_config(path)

    from data_hub_watcher.service import (
        install_service,
        start_service,
        stop_service,
        uninstall_service,
        wait_for_service_removed,
    )

    if env_path_override is not None:
        env_path = Path(env_path_override).resolve()
    else:
        env_path = env_file_path(cfg.environment).resolve()

    if not env_path.exists():
        click.echo(
            click.style(
                f"⚠ Warning: {env_path} does not exist. "
                "Run 'data-hub-watcher init' first or pass --env-path.",
                fg="yellow",
            ),
            err=True,
        )

    # Stop and uninstall are best-effort: a fresh install (or a half-uninstalled
    # service) shouldn't block the reinstall from progressing to install+start.
    # ``uninstall_service`` already swallows StopService errors internally, but
    # we still call ``stop_service`` first so the operator gets a clear log
    # line about which step succeeded.
    try:
        stop_service()
        click.echo(click.style("✓ Service stopped.", fg="green"))
    except Exception as exc:
        click.echo(f"  (stop skipped: {exc})")

    try:
        uninstall_service()
        click.echo(click.style("✓ Service uninstalled.", fg="green"))
    except Exception as exc:
        click.echo(f"  (uninstall skipped: {exc})")

    # ``RemoveService`` only marks the service for deletion; the SCM
    # finalises the delete asynchronously once every open handle is
    # closed. Polling here turns the otherwise inscrutable
    # ``(1072, 'CreateService', 'The specified service has been marked
    # for deletion.')`` error into either (a) a transparent retry that
    # succeeds within a few seconds in the common case, or (b) a clear,
    # actionable message when something is genuinely holding a handle.
    if not wait_for_service_removed(timeout_seconds=30.0):
        raise click.ClickException(
            "Service is still marked for deletion after 30 s. Close any open "
            "Services consoles (services.msc), Event Viewer windows, or "
            "Task Manager 'Services' tabs, then re-run "
            "'data-hub-watcher service install && data-hub-watcher service start'. "
            "If that doesn't help, reboot to force-clear the SCM handle."
        )

    try:
        install_service(config_path=path.resolve(), env_path=env_path)
        click.echo(click.style("✓ Service installed.", fg="green"))
    except Exception as exc:
        raise click.ClickException(f"Failed to install service: {exc}") from exc

    try:
        start_service()
        click.echo(click.style("✓ Service started.", fg="green"))
    except Exception as exc:
        raise click.ClickException(f"Failed to start service: {exc}") from exc
