"""Where TapeStation filenames and run IDs carry the tape type."""

from __future__ import annotations

import pytest

from data_hub_lambda.agilent_4150_tapestation.utils import (
    find_tape_type,
    parse_tape_type,
    parse_tape_type_from_run_id,
)


@pytest.mark.parametrize(
    ("filename", "expected"),
    [
        ("2026-02-18 - 18-00-04-gDNA_peakTable.csv", "gDNA"),
        ("2026-02-18 - 18-00-04-HSD1000_compactPeakTable.csv", "HSD1000"),
        ("2026-02-18 - 18-00-04-HSD1000_Electropherogram.csv", "HSD1000"),
        ("2026-02-18 - 18-00-04-D5000_sampleTable_20260301_120000.csv", "D5000"),
        ("2026-02-18 - 18.00.04.pdf", None),
        ("2026-02-18 - 18.00.04(2).pdf", None),
        ("2026-02-18 - 18-00-04-gDNA_peakTable.pdf", None),
        ("notes.csv", None),
    ],
)
def test_parse_tape_type(filename: str, expected: str | None) -> None:
    assert parse_tape_type(filename) == expected


@pytest.mark.parametrize(
    ("run_id", "expected"),
    [
        ("2026-02-18 - 18-00-04-gDNA", "gDNA"),
        ("2026-02-18 - 18-00-04-HSD1000", "HSD1000"),
        ("2026-02-18 - 18-00-04", None),
        ("2026-02-18", None),
        ("old reports", None),
        ("2026-02-18 - 18-00-04-gDNA_peakTable", None),
    ],
)
def test_parse_tape_type_from_run_id(run_id: str, expected: str | None) -> None:
    assert parse_tape_type_from_run_id(run_id) == expected


def test_find_tape_type_ignores_pdfs_and_repeats() -> None:
    names = [
        "2026-02-18 - 18.00.04.pdf",
        "2026-02-18 - 18-00-04-gDNA_peakTable.csv",
        "2026-02-18 - 18-00-04-gDNA_sampleTable.csv",
    ]
    assert find_tape_type("2026-02-18", names) == "gDNA"


def test_find_tape_type_with_nothing_to_go_on() -> None:
    assert find_tape_type("2026-02-18", ["2026-02-18 - 18.00.04.pdf"]) is None
