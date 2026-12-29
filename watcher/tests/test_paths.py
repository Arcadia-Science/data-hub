"""`paths.locate_exactly`: which relative paths may name a file that is about to be deleted."""

from __future__ import annotations
import errno
import os
import sys
from pathlib import Path

import pytest

from data_hub_watcher import paths
from data_hub_watcher.paths import locate_exactly, resolve_within

needs_symlinks = pytest.mark.skipif(
    sys.platform == "win32", reason="symlinks need privileges on Windows"
)
needs_permissions = pytest.mark.skipif(
    sys.platform == "win32" or os.geteuid() == 0,
    reason="POSIX permissions, which root and Windows don't go by",
)


@pytest.fixture()
def watch_dir(tmp_path: Path) -> Path:
    folder = tmp_path / "watch"
    (folder / "run_a").mkdir(parents=True)
    (folder / "run_a" / "img.tif").write_text("pixels")
    (tmp_path / "outside").mkdir()
    (tmp_path / "outside" / "img.tif").write_text("someone else's")
    return folder


def test_a_file_in_the_folder_is_found_whether_or_not_it_exists(watch_dir: Path) -> None:
    assert locate_exactly(watch_dir, "run_a/img.tif") == watch_dir / "run_a" / "img.tif"
    assert locate_exactly(watch_dir, "run_a/gone.tif") == watch_dir / "run_a" / "gone.tif"
    assert locate_exactly(watch_dir, "gone/gone.tif") == watch_dir / "gone" / "gone.tif"


@pytest.mark.parametrize(
    "relative",
    ["", ".", "..", "../outside/img.tif", "run_a/../../outside/img.tif", "run_a/../run_a/img.tif"],
)
def test_a_path_that_leaves_the_folder_or_names_the_folder_is_refused(
    watch_dir: Path, relative: str
) -> None:
    assert locate_exactly(watch_dir, relative) is None


def test_an_absolute_path_is_refused(watch_dir: Path, tmp_path: Path) -> None:
    assert locate_exactly(watch_dir, str(tmp_path / "outside" / "img.tif")) is None


def test_a_path_that_no_file_can_have_is_refused(watch_dir: Path) -> None:
    assert locate_exactly(watch_dir, "run_a/img\0.tif") is None


class TestAPathThatCantBeLookedAt:
    """It raises, because `None` would say that the path leads somewhere else."""

    @needs_permissions
    def test_in_a_folder_that_denies_access(self, watch_dir: Path) -> None:
        (watch_dir / "run_a").chmod(0o000)
        try:
            with pytest.raises(PermissionError):
                locate_exactly(watch_dir, "run_a/img.tif")
        finally:
            (watch_dir / "run_a").chmod(0o755)

    @pytest.mark.parametrize("name", ["resolve", "is_symlink"])
    def test_on_a_share_that_dropped(
        self, watch_dir: Path, monkeypatch: pytest.MonkeyPatch, name: str
    ) -> None:
        def fail(self: Path, *args: object, **kwargs: object) -> None:
            raise OSError(errno.EIO, "the network name is no longer available")

        monkeypatch.setattr(Path, name, fail)
        with pytest.raises(OSError, match="network name"):
            locate_exactly(watch_dir, "run_a/img.tif")


@needs_symlinks
class TestLinks:
    def test_a_link_as_the_file_is_refused(self, watch_dir: Path, tmp_path: Path) -> None:
        (watch_dir / "run_a" / "link.tif").symlink_to(tmp_path / "outside" / "img.tif")
        assert locate_exactly(watch_dir, "run_a/link.tif") is None

    def test_a_link_to_a_file_in_the_folder_is_refused_too(self, watch_dir: Path) -> None:
        # `resolve_within` lets this one through: it stays in the folder. But it is another
        # file than the one that was named.
        (watch_dir / "run_a" / "link.tif").symlink_to(watch_dir / "run_a" / "img.tif")
        assert resolve_within(watch_dir, "run_a/link.tif") == watch_dir / "run_a" / "img.tif"
        assert locate_exactly(watch_dir, "run_a/link.tif") is None

    def test_a_linked_folder_on_the_way_is_refused(self, watch_dir: Path, tmp_path: Path) -> None:
        (watch_dir / "run_b").symlink_to(tmp_path / "outside", target_is_directory=True)
        (watch_dir / "run_c").symlink_to(watch_dir / "run_a", target_is_directory=True)
        assert locate_exactly(watch_dir, "run_b/img.tif") is None
        assert locate_exactly(watch_dir, "run_c/img.tif") is None
        assert locate_exactly(watch_dir, "run_c/gone.tif") is None

    def test_a_loop_of_links_is_refused(self, watch_dir: Path) -> None:
        (watch_dir / "one").symlink_to(watch_dir / "two")
        (watch_dir / "two").symlink_to(watch_dir / "one")
        assert locate_exactly(watch_dir, "one/img.tif") is None

    def test_a_watch_folder_that_became_a_link_refuses_every_file(
        self, watch_dir: Path, tmp_path: Path
    ) -> None:
        moved = tmp_path / "moved"
        watch_dir.rename(moved)
        watch_dir.symlink_to(moved, target_is_directory=True)
        assert (watch_dir / "run_a" / "img.tif").exists()
        assert locate_exactly(watch_dir, "run_a/img.tif") is None


def test_a_junction_on_the_way_is_refused_even_when_it_does_not_resolve(
    watch_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Junctions exist only on Windows. This is one that `Path.resolve` gives back unresolved.
    junction = watch_dir / "run_a"
    monkeypatch.setattr(Path, "is_junction", lambda self: self == junction)
    assert locate_exactly(watch_dir, "run_a/img.tif") is None
    assert locate_exactly(watch_dir, "run_b/img.tif") is not None


def test_a_colon_is_refused_on_windows_only(
    watch_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # `img.tif:notes` is an alternate data stream there, and an ordinary name elsewhere.
    with monkeypatch.context() as patch:
        patch.setattr(paths.sys, "platform", "win32")
        assert locate_exactly(watch_dir, "run_a/img.tif:notes") is None
        assert locate_exactly(watch_dir, "D:/run_a/img.tif") is None
    if sys.platform != "win32":
        assert locate_exactly(watch_dir, "run_a/img.tif:notes") is not None
