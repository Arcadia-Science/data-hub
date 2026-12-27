"""Checks on the file paths that Data Hub names, before the watcher touches the file.

The server sends paths relative to the watch folder: the ones to upload (`uploader`) and the
ones to delete (`local_deletion`).
"""

from __future__ import annotations
import sys
from pathlib import Path


def resolve_within(watch_dir: Path, relative: str) -> Path | None:
    """Resolve *relative* under *watch_dir*, or ``None`` if it escapes.

    Defense-in-depth against path traversal in server-supplied queue paths:
    the server validates ``relative_path`` too, but the watcher must never
    read outside its watch directory even if a malicious or buggy
    server sends ``../`` or an absolute path. Containment is checked on the
    *resolved* paths, not the raw string, because ``..`` segments (and an
    absolute ``relative`` that discards ``watch_dir`` entirely) only collapse
    after resolution.
    """
    base = watch_dir.resolve()
    candidate = (base / relative).resolve()
    if candidate == base or base in candidate.parents:
        return candidate
    return None


def is_link(path: Path) -> bool:
    """Whether *path* itself is a symlink or a Windows junction."""
    return path.is_symlink() or path.is_junction()


def locate_exactly(watch_dir: Path, relative: str) -> Path | None:
    """Where *relative* is under *watch_dir*, or ``None`` if anything about the path is odd.

    Stricter than `resolve_within`, for a file that is about to be deleted. The path has to
    resolve to itself, so it can't escape the folder, name the folder itself, or go through a
    symlink or a junction, even one that leads back into the folder. A watch folder that is a
    link now, and wasn't when the settings were loaded (`InstrumentConfig` resolves it), gives
    ``None`` for every file. The file doesn't have to exist.

    Raises the `OSError` of a path that can't be looked at, such as one in a folder that denies
    access or on a share that dropped for a moment. That says nothing about where it leads.
    """
    if sys.platform == "win32" and ":" in relative:
        # A drive, or an alternate data stream of a file.
        return None
    path = watch_dir / relative
    try:
        if path == watch_dir or resolve_within(watch_dir, relative) != path:
            return None
        # Windows can't always resolve a junction, and then gives the path back as it was.
        for step in (path, *path.parents):
            if step == watch_dir:
                return path
            if is_link(step):
                return None
    except (RuntimeError, ValueError):
        # A loop of links, or a character that no path can have.
        return None
    return None
