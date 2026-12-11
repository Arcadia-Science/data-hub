"""TapeStation reads the tape type from the run's filenames without fetching the file."""

from __future__ import annotations
from datetime import UTC, datetime
from typing import Any
from unittest.mock import MagicMock, patch

import pytest

from data_hub_lambda.agilent_4150_tapestation.process_file import process_file
from data_hub_lambda.models import FileResponse, RunDetailFile, RunDetailResponse

_INSTRUMENT = "tapestation"
_PDF = "2026-02-18 - 18.00.04.pdf"
_PEAK_TABLE = "2026-02-18 - 18-00-04-gDNA_peakTable.csv"


def _never(*_a: Any, **_k: Any) -> None:
    raise AssertionError("TapeStation does not read the raw file, so it should not fetch it")


@pytest.fixture(autouse=True)
def _no_downloads(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("data_hub_shared.s3_utils.object_content_length", _never)
    monkeypatch.setattr("data_hub_shared.s3_utils.download_file", _never)


def _run_file(file_id: int, filename: str, **overrides: Any) -> RunDetailFile:
    fields: dict[str, Any] = {
        "id": file_id,
        "filename": filename,
        "category": "raw",
        "status": "uploaded",
        **overrides,
    }
    return RunDetailFile(**fields)


def _process(run_id: str, filename: str, run_files: list[RunDetailFile]) -> MagicMock:
    client = MagicMock()
    client.create_file.return_value = FileResponse(
        id=8,
        instrument_run_id="run-uuid",
        filename=filename,
        s3_bucket="raw",
        s3_key=f"{_INSTRUMENT}/{run_id}/{filename}",
        category="raw",
        status="uploaded",
    )
    client.get_run.return_value = RunDetailResponse(
        id="run-uuid",
        instrument_id=_INSTRUMENT,
        run_id=run_id,
        source="watcher",
        files=run_files,
    )

    with patch(
        "data_hub_lambda.agilent_4150_tapestation.process_file.get_client", return_value=client
    ):
        process_file(_INSTRUMENT, run_id, filename)

    return client


def _stored_metadata(client: MagicMock) -> dict[str, str]:
    client.update_run.assert_called_once()
    return client.update_run.call_args.kwargs["metadata"]


def test_pdf_takes_the_tape_type_from_the_runs_csvs() -> None:
    run_id = "2026-02-18 - 18-00-04"
    client = _process(run_id, _PDF, [_run_file(1, _PEAK_TABLE), _run_file(2, _PDF)])

    client.get_run.assert_called_once_with(_INSTRUMENT, run_id)
    client.update_run.assert_called_once_with(_INSTRUMENT, run_id, metadata={"Tape Type": "gDNA"})
    statuses = [call.kwargs["status"] for call in client.update_file.call_args_list]
    assert statuses == ["processing", "completed"]


def test_csv_the_watcher_has_not_uploaded_yet_counts() -> None:
    files = [_run_file(1, _PEAK_TABLE, status="detected"), _run_file(2, _PDF)]
    client = _process("2026-02-18 - 18-00-04", _PDF, files)

    assert _stored_metadata(client) == {"Tape Type": "gDNA"}


def test_pdf_falls_back_to_the_run_id_before_its_csvs_arrive() -> None:
    client = _process("2026-02-18 - 18-00-04-HSD1000", _PDF, [_run_file(1, _PDF)])

    assert _stored_metadata(client) == {"Tape Type": "HSD1000"}


def test_csvs_win_over_the_run_id() -> None:
    files = [_run_file(1, _PEAK_TABLE), _run_file(2, _PDF)]
    client = _process("2026-02-18 - 18-00-04-HSD1000", _PDF, files)

    assert _stored_metadata(client) == {"Tape Type": "gDNA"}


def test_csvs_that_disagree_leave_the_tape_type_out() -> None:
    files = [
        _run_file(1, _PEAK_TABLE),
        _run_file(2, "2026-02-18 - 18-05-10-HSD1000_peakTable.csv"),
        _run_file(3, _PDF),
    ]
    client = _process("2026-02-18", _PDF, files)

    assert _stored_metadata(client) == {}


def test_deleted_csvs_are_ignored() -> None:
    deleted = _run_file(1, _PEAK_TABLE, deleted_at=datetime(2026, 2, 19, tzinfo=UTC))
    client = _process("2026-02-18", _PDF, [deleted, _run_file(2, _PDF)])

    assert _stored_metadata(client) == {}


def test_csv_still_reads_its_own_name() -> None:
    client = _process("2026-02-18 - 18-00-04", _PEAK_TABLE, [])

    assert _stored_metadata(client) == {"Tape Type": "gDNA"}


def test_failed_run_lookup_marks_the_file_failed() -> None:
    client = MagicMock()
    client.create_file.return_value = FileResponse(
        id=8,
        instrument_run_id="run-uuid",
        filename=_PDF,
        category="raw",
        status="uploaded",
    )
    client.get_run.side_effect = RuntimeError("API down")

    with (
        patch(
            "data_hub_lambda.agilent_4150_tapestation.process_file.get_client",
            return_value=client,
        ),
        pytest.raises(RuntimeError, match="API down"),
    ):
        process_file(_INSTRUMENT, "2026-02-18 - 18-00-04", _PDF)

    client.update_run.assert_not_called()
    client.update_file.assert_called_with(8, status="failed", error_message="API down")
