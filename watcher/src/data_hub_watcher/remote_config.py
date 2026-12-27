"""Turn a config revision's settings into a `RunningConfig`.

Pure helpers used by `runtime.WatcherSupervisor` and the CLI: validating a
revision's settings, joining them with `config.yaml`'s connection fields,
comparing settings, and working out whether a change widens what the watcher
sees. Nothing here talks to the API or touches the runtime.
"""

from __future__ import annotations
import os
import re
from collections.abc import Callable
from datetime import timezone
from pathlib import Path
from typing import Any

from pydantic import ValidationError

from data_hub_watcher.models import (
    ConfigRevisionResponse,
    InstrumentConfig,
    RunDetectionConfig,
    RunDetectionSettings,
    RunningConfig,
    WatcherConfig,
    WatcherConfigSettings,
    watch_directory_problem,
)
from data_hub_watcher.monitor import _compile_pattern_matcher
from data_hub_watcher.state import AppliedConfig


class RevisionRejected(Exception):
    """A config revision failed validation. The message is the reason sent to the server."""


def format_validation_error(exc: ValidationError) -> str:
    """One-line summary of a pydantic error, for a rejected revision's reason."""
    parts = []
    for err in exc.errors():
        loc = ".".join(str(part) for part in err["loc"])
        msg = err["msg"]
        parts.append(f"{loc}: {msg}" if loc else msg)
    return "; ".join(parts)


def settings_from_config(inst: InstrumentConfig) -> WatcherConfigSettings:
    """The editable settings of *inst*, in the wire-contract shape."""
    return WatcherConfigSettings.model_construct(
        watch_directory=str(inst.watch_directory),
        file_patterns=list(inst.file_patterns),
        run_detection=RunDetectionSettings.model_construct(
            pattern=inst.run_detection.pattern,
            recursive=inst.run_detection.recursive,
        ),
        upload_mode=inst.upload_mode,
        stability_period_seconds=inst.stability_period_seconds,
        max_stability_wait_seconds=inst.max_stability_wait_seconds,
        upload_parallelism=inst.upload_parallelism,
    )


def settings_dict(inst: InstrumentConfig) -> dict[str, Any]:
    """The editable settings of *inst* as a plain dict, as a revision carries them."""
    return settings_from_config(inst).model_dump(mode="json")


def instrument_from_settings(instrument_id: str, raw_settings: dict[str, Any]) -> InstrumentConfig:
    """The `InstrumentConfig` for *raw_settings*, checked by the watcher's own rules only.

    For settings the watcher already runs (its record of them, or an applied
    revision): Data Hub's limits and the folder check don't apply, so a missing
    folder still loads and the watcher waits for it. Raises `ValidationError`.
    """
    data = {key: value for key, value in raw_settings.items() if key != "enabled"}
    return InstrumentConfig.model_validate({**data, "id": instrument_id})


def _normalized_dir(path: str | Path) -> str:
    # The web app stores the folder as typed, and the watcher stores it
    # resolved, so `D:/Exports` and `D:\\Exports` must compare equal.
    return os.path.normcase(os.path.normpath(str(path)))


def _comparable(settings: WatcherConfigSettings) -> dict[str, Any]:
    data = settings.model_dump()
    data["watch_directory"] = _normalized_dir(settings.watch_directory)
    return data


def settings_match(inst: InstrumentConfig, raw_settings: dict[str, Any]) -> bool:
    """Whether *raw_settings* (from a revision) equal the editable fields of *inst*."""
    try:
        settings = WatcherConfigSettings.model_validate(raw_settings)
    except ValidationError:
        return False
    return _comparable(settings) == _comparable(settings_from_config(inst))


def runs_same_settings(inst: InstrumentConfig, raw_settings: dict[str, Any]) -> bool:
    """Whether the watcher running *inst* would run *raw_settings* (from a revision) unchanged.

    Like `settings_match`, but the revision's folder is also resolved the way the watcher
    resolves the one it runs, so a folder typed as a mapped drive or a link matches its
    target. An older watcher kept the folder in config.yaml as typed, and Data Hub stored
    that text when it pushed the file.
    """
    if settings_match(inst, raw_settings):
        return True
    try:
        other = instrument_from_settings(inst.id, raw_settings)
    except (ValueError, OSError):
        # Settings it can't read (`ValidationError` is a `ValueError`), or a folder that
        # can't be resolved.
        return False
    return _comparable(settings_from_config(other)) == _comparable(settings_from_config(inst))


def same_folder_text(a: Any, b: Any) -> bool:
    """Whether two folders are spelled alike, without looking at what they resolve to."""
    return isinstance(a, str) and isinstance(b, str) and _normalized_dir(a) == _normalized_dir(b)


def same_settings(a: dict[str, Any], b: dict[str, Any]) -> bool:
    """Whether two settings dicts are the same change, treating folder spellings alike."""

    def comparable(settings: dict[str, Any]) -> dict[str, Any]:
        folder = settings.get("watch_directory")
        return {**settings, "watch_directory": _normalized_dir(folder) if folder else folder}

    return comparable(a) == comparable(b)


def applied_replaces_record(
    applied: ConfigRevisionResponse, record: AppliedConfig, seen: int
) -> bool:
    """Whether the watcher switches from *record* to *applied*, a revision with other settings.

    It runs the newer of the two. A record with a revision gives way to a higher one. Unsent
    settings give way to a revision saved after they were first stored (`unsent_since`).
    Settings that Data Hub refused give way to a revision above *seen*, the highest number
    this PC has seen, because it was saved after them.
    """
    if record.revision is not None:
        return applied.revision > record.revision
    if record.unrecorded_reason is not None:
        return applied.revision > seen
    created_at = applied.created_at
    if record.unsent_since is None or created_at is None:
        return False
    if created_at.tzinfo is None:
        created_at = created_at.replace(tzinfo=timezone.utc)
    return created_at > record.unsent_since


def config_with_revision(
    connection: WatcherConfig, raw_settings: dict[str, Any], *, check_folder: bool = True
) -> RunningConfig:
    """Return *connection* with a revision's settings, or raise `RevisionRejected`.

    The environment, API URLs, watcher IDs, `initial_scan` and the instrument ID
    always come from *connection* (`config.yaml`). Checks the same rules as the
    server, plus, with *check_folder*, that the folder exists and can be listed,
    which only the PC can check.
    """
    try:
        settings = WatcherConfigSettings.model_validate(raw_settings)
    except ValidationError as exc:
        raise RevisionRejected(format_validation_error(exc)) from exc

    try:
        new_inst = InstrumentConfig(
            id=connection.instrument.id,
            watch_directory=Path(settings.watch_directory),
            file_patterns=list(settings.file_patterns),
            upload_mode=settings.upload_mode,
            stability_period_seconds=settings.stability_period_seconds,
            max_stability_wait_seconds=settings.max_stability_wait_seconds,
            upload_parallelism=settings.upload_parallelism,
            run_detection=RunDetectionConfig(
                pattern=settings.run_detection.pattern,
                recursive=settings.run_detection.recursive,
            ),
        )
    except ValidationError as exc:
        raise RevisionRejected(format_validation_error(exc)) from exc

    if check_folder:
        problem = watch_directory_problem(new_inst.watch_directory)
        if problem is not None:
            raise RevisionRejected(problem)

    return connection.running(new_inst)


def folder_changed(old: InstrumentConfig, new: InstrumentConfig) -> bool:
    return _normalized_dir(old.watch_directory) != _normalized_dir(new.watch_directory)


def widens_scope(old: InstrumentConfig, new: InstrumentConfig) -> bool:
    """Whether *new* can match files on disk that *old* never handled.

    True for a new folder, a new file pattern, recursion turned on, or a new
    run-detection regex (a file the old regex didn't match was never reported,
    so the new one may pick it up).
    """
    return (
        folder_changed(old, new)
        or bool(set(new.file_patterns) - set(old.file_patterns))
        or (new.run_detection.recursive and not old.run_detection.recursive)
        or new.run_detection.pattern != old.run_detection.pattern
    )


def _handled_by(inst: InstrumentConfig) -> Callable[[str], bool]:
    """``relative_path -> bool``: whether *inst* would have reported the file."""
    matches_name = _compile_pattern_matcher(inst.file_patterns)
    run_regex = re.compile(inst.run_detection.pattern)
    recursive = inst.run_detection.recursive

    def handled(relative_path: str) -> bool:
        if not recursive and "/" in relative_path:
            return False
        if not matches_name(relative_path.rsplit("/", 1)[-1]):
            return False
        match = run_regex.search(relative_path)
        return bool(match and match.group(1))

    return handled


def report_only_predicate(
    old: InstrumentConfig, new: InstrumentConfig, *, cutoff: float
) -> Callable[[str, float], bool]:
    """Build the `FileMonitor` ``report_only`` predicate for a widening change.

    A file is reported without uploading when it was last modified before
    *cutoff* (the moment the change was applied) and the old config would not
    have reported it. Everything else follows `upload_mode` as usual: files
    written after the change, and files the old config also matched that are
    missing from the local state, such as a file that arrived while the
    runtime was being rebuilt.

    State rows are keyed by the path relative to the watch folder, so after a
    folder change a file is still skipped when an old row has the same
    relative path, size and modification time. That only happens when the new
    folder holds a copy of the old one's files, where skipping is what we want.
    """
    if folder_changed(old, new):
        return lambda _relative_path, mtime: mtime < cutoff

    handled_before = _handled_by(old)

    def report_only(relative_path: str, mtime: float) -> bool:
        return mtime < cutoff and not handled_before(relative_path)

    return report_only
