from __future__ import annotations
import hashlib
import os
from pathlib import Path
from typing import Any

import click
import yaml
from pydantic import ValidationError

from data_hub_watcher.constants import DEFAULT_CONFIG_DIR
from data_hub_watcher.models import (
    LEGACY_SETTINGS_KEYS,
    InstrumentConfig,
    WatcherConfig,
    is_absolute_watch_path,
)
from data_hub_watcher.remote_config import settings_dict


def ensure_config_dir() -> Path:
    """Create `~/.data-hub/` if it does not exist and return the path."""
    DEFAULT_CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    return DEFAULT_CONFIG_DIR


def _read_mapping(path: Path) -> dict[Any, Any]:
    """*path* parsed as a YAML mapping, or a `ClickException` that says what is wrong."""
    if not path.exists():
        raise click.ClickException(f"Config file not found: {path}")

    try:
        raw = path.read_text(encoding="utf-8")
    except UnicodeDecodeError as exc:
        # Windows PowerShell 5.1 writes UTF-16 for `>` and `Out-File`, and some editors save in
        # a Windows code page, so a hand-edited config may not be UTF-8.
        raise click.ClickException(
            f"Cannot read config file {path}: it is not valid UTF-8 ({exc.reason} at byte "
            f"{exc.start}). Save it as UTF-8, not UTF-16 or a Windows code page."
        ) from exc
    except OSError as exc:
        raise click.ClickException(f"Cannot read config file: {exc}") from exc

    try:
        data = yaml.safe_load(raw)
    except yaml.YAMLError as exc:
        raise click.ClickException(f"Malformed YAML in {path}:\n{exc}") from exc

    if not isinstance(data, dict):
        raise click.ClickException(f"Expected a YAML mapping in {path}, got {type(data).__name__}")
    return data


def _validation_failed(exc: ValidationError, heading: str) -> click.ClickException:
    errors = exc.errors()
    lines = [f"{heading} ({len(errors)} error(s)):"]
    for err in errors:
        loc = " → ".join(str(line) for line in err["loc"])
        lines.append(f"  • {loc}: {err['msg']}")
    return click.ClickException("\n".join(lines))


def load_config(path: Path) -> WatcherConfig:
    """Read *path* as YAML and return a validated `WatcherConfig`.

    A file written before watcher 1.5.0 still has the settings under
    `instrument:`. It loads, and the settings are left out: read them with
    `legacy_settings`.
    """
    data = _read_mapping(path)
    try:
        # `model_validate`, not `WatcherConfig(**data)`: a top-level key that isn't a string
        # (`1:`, `on:` and `yes:` are not strings in YAML) would make the call raise TypeError.
        return WatcherConfig.model_validate(data)
    except ValidationError as exc:
        raise _validation_failed(exc, "Config validation failed") from exc


def has_legacy_settings(path: Path) -> bool:
    """Whether `config.yaml` at *path* still has the settings block of a watcher before 1.5.0."""
    instrument = _read_mapping(path).get("instrument")
    return isinstance(instrument, dict) and any(key in instrument for key in LEGACY_SETTINGS_KEYS)


def legacy_settings(path: Path) -> InstrumentConfig | None:
    """The settings in an old `config.yaml`'s `instrument:` block, or `None` if it has none.

    Watcher 1.5.0 moves them to Data Hub once (see `WatcherSupervisor.start`) and
    then removes them from the file. `enabled` is dropped: it never had an effect.
    Raises `ClickException` when the block is there but isn't valid, which an older
    watcher would have refused to start with too.
    """
    if not has_legacy_settings(path):
        return None
    instrument = _read_mapping(path)["instrument"]
    try:
        return InstrumentConfig.model_validate(instrument)
    except ValidationError as exc:
        raise _validation_failed(exc, f"The settings in {path} are not valid") from exc


def legacy_settings_dict(path: Path) -> dict[str, Any] | None:
    """`legacy_settings` in the shape of a revision's settings, with the folder as typed.

    `InstrumentConfig` resolves the folder, so a mapped drive or a link would become its
    target. Data Hub has the text an older watcher pushed from this file, and would take the
    target for a move of the folder and cancel requested uploads. Only a folder that Data Hub
    wouldn't accept as typed, such as `~/data`, is sent resolved.
    """
    inst = legacy_settings(path)
    if inst is None:
        return None
    settings = settings_dict(inst)
    typed = _read_mapping(path)["instrument"].get("watch_directory")
    if isinstance(typed, str) and is_absolute_watch_path(typed):
        settings["watch_directory"] = typed
    return settings


def save_config(config: WatcherConfig, path: Path) -> None:
    """Serialize *config* to YAML and write it to *path*, replacing the file in one step.

    A crash part-way through leaves the old file, never half of the new one.
    """
    path.parent.mkdir(parents=True, exist_ok=True)

    data = config.model_dump(mode="json")
    raw = yaml.dump(data, default_flow_style=False, sort_keys=False, allow_unicode=True)
    # Beside the file, so the replace stays on one filesystem. A plain `open` keeps the
    # permissions an ordinary save would give the file.
    tmp = path.with_name(f"{path.name}.tmp")
    try:
        tmp.write_text(raw, encoding="utf-8")
        os.replace(tmp, path)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def config_checksum(path: Path) -> str:
    """Return `sha256:<hex>` digest of the config file contents."""
    contents = path.read_bytes()
    digest = hashlib.sha256(contents).hexdigest()
    return f"sha256:{digest}"
