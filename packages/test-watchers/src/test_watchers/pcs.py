"""The pretend lab PCs: one for each instrument that the seed shows as online, and on staging a
Windows one."""

from __future__ import annotations
import re
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

from test_watchers.states import RECIPES, WINDOWS_RECIPES, Recipe, State

# A run is named after its file, without the extension.
_FILE_IS_RUN = r"^(?:.+/)?([^/]+?)\.[^/.]+$"
# A run is named after the folder its files are in.
_FOLDER_IS_RUN = r"([^/]+)/[^/]+$"


@dataclass(frozen=True)
class Pc:
    """A PC. Everything but `sample_files`, `windows` and `may_delete_files` is copied from the
    instrument's entry in `SEED_INSTRUMENTS` (web/lib/db/seed.ts), and a unit test compares the
    two."""

    instrument_id: str
    hostname: str
    file_patterns: tuple[str, ...]
    run_pattern: str
    # The files of one run, as `strftime` formats, so that each run gets its own name.
    sample_files: tuple[str, ...]
    recursive: bool = True
    upload_mode: str = "auto"
    stability_period_seconds: int = 5
    windows: bool = False
    # Whether its watcher may really delete uploaded files, once the instrument is set to Delete.
    # Without this, a watcher outside production only does a dry run. Most PCs leave it at that,
    # so that this rule gets tested too.
    may_delete_files: bool = False

    @property
    def recipes(self) -> Mapping[State, Recipe]:
        """The states this PC can be put into, and how."""
        return WINDOWS_RECIPES if self.windows else RECIPES

    def settings(self, watch_folder: Path) -> dict[str, Any]:
        """The settings the watcher runs at the baseline, as a config revision has them."""
        return {
            "watch_directory": str(watch_folder),
            "file_patterns": list(self.file_patterns),
            "run_detection": {"pattern": self.run_pattern, "recursive": self.recursive},
            "upload_mode": self.upload_mode,
            "stability_period_seconds": self.stability_period_seconds,
            "max_stability_wait_seconds": 300,
            "upload_parallelism": 4,
        }

    def sample_run(self, when: datetime) -> tuple[str, list[str]]:
        """The name of the run that starts at *when*, and the paths of its files."""
        paths = [when.strftime(name) for name in self.sample_files]
        match = re.search(self.run_pattern, paths[0])
        if match is None:
            raise ValueError(f"{paths[0]} is not in a run of {self.instrument_id}")
        return match.group(1), paths


PCS: dict[str, Pc] = {
    pc.instrument_id: pc
    for pc in (
        Pc(
            "agilent-4150-tapestation",
            hostname="DESKTOP-85DT2MG",
            file_patterns=("*.pdf", "*.csv"),
            run_pattern=_FOLDER_IS_RUN,
            sample_files=(
                "%Y-%m-%d - %H.%M.%S/%Y-%m-%d - %H.%M.%S_sampleTable.csv",
                "%Y-%m-%d - %H.%M.%S/%Y-%m-%d - %H.%M.%S_compactRegionTable.csv",
            ),
            may_delete_files=True,
        ),
        Pc(
            "unchained-labs-aunty",
            hostname="Aunty-1075",
            file_patterns=("*.xlsx",),
            run_pattern=r"(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})",
            sample_files=("Experiment %Y-%m-%dT%H-%M-%S.xlsx",),
        ),
        Pc(
            "azure-600-gel-doc",
            hostname="LAB-PC-03",
            file_patterns=("*.tif", "*.jpg"),
            run_pattern=_FILE_IS_RUN,
            recursive=False,
            sample_files=("%Y.%m.%d_%H.%M.%S_Gel.tif",),
        ),
        Pc(
            "epson-v700-scanner",
            hostname="LAB-PC-03",
            file_patterns=("*.tif", "*.tiff"),
            run_pattern=_FILE_IS_RUN,
            sample_files=("Scan_%Y%m%d_%H%M%S.tif",),
        ),
        Pc(
            "hina-microscope",
            hostname="DESKTOP-2UV5Q0A",
            file_patterns=("*.nd2",),
            run_pattern=_FOLDER_IS_RUN,
            upload_mode="manual",
            stability_period_seconds=10,
            sample_files=("%Y%m%d_%H%M%S/Well_A01.nd2", "%Y%m%d_%H%M%S/Well_A02.nd2"),
        ),
        Pc(
            "jolene-fplc",
            hostname="DESKTOP-30488S0",
            file_patterns=("*.csv", "*.pdf"),
            run_pattern=r"(?:^|/)(\d{6})",
            sample_files=("%H%M%S_run/chromatogram.csv", "%H%M%S_run/fractions.csv"),
        ),
        Pc(
            "spectramax-id3-plate-reader",
            hostname="DESKTOP-13T085J",
            file_patterns=("*.xls",),
            run_pattern=_FILE_IS_RUN,
            recursive=False,
            sample_files=("%m%d%y_%H%M%S_OD600.xls",),
        ),
        Pc(
            "spectramax-id5-plate-reader",
            hostname="iD5_SpectraMax",
            file_patterns=("*.xls",),
            run_pattern=_FILE_IS_RUN,
            recursive=False,
            sample_files=("%m%d%y_%H%M%S_OD600.xls",),
            may_delete_files=True,
        ),
        Pc(
            "microplate-washer-d",
            hostname="LAB-PC-01",
            file_patterns=("*.csv",),
            run_pattern=_FILE_IS_RUN,
            recursive=False,
            sample_files=("Wash_%Y%m%d_%H%M%S.csv",),
        ),
        Pc(
            "shaker-incubator-e",
            hostname="lab-pc-01",
            file_patterns=("*.csv",),
            run_pattern=_FOLDER_IS_RUN,
            upload_mode="manual",
            stability_period_seconds=10,
            sample_files=(
                "Growth_%Y%m%d_%H%M%S/temperature.csv",
                "Growth_%Y%m%d_%H%M%S/shaking.csv",
            ),
            may_delete_files=True,
        ),
    )
}

# The instrument that only a staging reseed adds (`STAGING_INSTRUMENTS` in web/lib/db/seed.ts).
# It has no seeded watcher, so nothing to copy but its ID. AWS names the machine.
WINDOWS_PC = Pc(
    "windows-test-pc",
    hostname="",
    file_patterns=("*.csv",),
    run_pattern=_FOLDER_IS_RUN,
    sample_files=("Run_%Y%m%d_%H%M%S/readings.csv", "Run_%Y%m%d_%H%M%S/summary.csv"),
    windows=True,
    may_delete_files=True,
)
