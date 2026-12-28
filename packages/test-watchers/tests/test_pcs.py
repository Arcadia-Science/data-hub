from __future__ import annotations
import re
from datetime import datetime, timedelta
from pathlib import Path

import pytest
import yaml

from data_hub_watcher.remote_config import instrument_from_settings
from test_watchers.pcs import PCS, WINDOWS_PC, Pc

SEED = Path(__file__).resolve().parents[3] / "web/lib/db/seed.ts"


def _seeded_online() -> dict[str, dict]:
    """The hostname and the watcher settings of each instrument the seed shows as online."""
    source = SEED.read_text(encoding="utf-8")
    start = source.index("export const SEED_INSTRUMENTS")
    found = {}
    for entry in source[start : source.index("\n];", start)].split("\n  {\n")[1:]:
        if 'watcherStatus: "watching"' not in entry:
            continue
        hostname = re.search(r'^    hostname: "(.+)"', entry, re.MULTILINE)
        config = re.search(r"buildSeedConfigYaml\(`(.+?)`\)", entry, re.DOTALL)
        assert hostname and config
        # The YAML is in a JavaScript string, where a backslash is written twice.
        instrument = yaml.safe_load(config[1].replace("\\\\", "\\"))["instrument"]
        found[instrument["id"]] = {"hostname": hostname[1], **instrument}
    return found


def test_there_is_a_pc_for_each_instrument_the_seed_shows_online() -> None:
    seeded = _seeded_online()
    assert len(seeded) == 10
    assert set(PCS) == set(seeded)


@pytest.mark.parametrize("pc", PCS.values(), ids=lambda pc: pc.instrument_id)
def test_a_pc_is_like_its_seeded_one(pc: Pc) -> None:
    seeded = _seeded_online()[pc.instrument_id]
    assert pc.hostname == seeded["hostname"]
    ours = pc.settings(Path("/data"))
    for name in ("file_patterns", "run_detection", "upload_mode", "stability_period_seconds"):
        assert ours[name] == seeded[name], name
    assert ours["upload_parallelism"] == seeded["upload_parallelism"]


def test_the_windows_pc_is_the_instrument_that_only_staging_has() -> None:
    source = SEED.read_text(encoding="utf-8")
    start = source.index("export const STAGING_INSTRUMENTS")
    only_staging = source[start : source.index("\n];", start)]
    assert re.findall(r'^    id: "(.+)"', only_staging, re.MULTILINE) == [WINDOWS_PC.instrument_id]
    assert WINDOWS_PC.instrument_id not in PCS


def test_only_four_pcs_may_delete_files() -> None:
    """The others keep the watcher's own rule against it, so that it gets tested too."""
    assert {pc.instrument_id for pc in [*PCS.values(), WINDOWS_PC] if pc.may_delete_files} == {
        "windows-test-pc",
        "agilent-4150-tapestation",
        "shaker-incubator-e",
        "spectramax-id5-plate-reader",
    }


@pytest.mark.parametrize("pc", [*PCS.values(), WINDOWS_PC], ids=lambda pc: pc.instrument_id)
def test_the_watcher_accepts_the_settings_and_finds_the_sample_files(pc: Pc) -> None:
    instrument = instrument_from_settings(pc.instrument_id, pc.settings(Path("/data")))
    when = datetime(2026, 1, 2, 3, 4, 5)
    run, paths = pc.sample_run(when)
    for path in paths:
        assert any(Path(path).match(pattern) for pattern in instrument.file_patterns), path
        assert instrument.run_detection.recursive or "/" not in path
        match = re.search(instrument.run_detection.pattern, path)
        assert match is not None and match[1] == run
    assert pc.sample_run(when + timedelta(seconds=1))[0] != run
