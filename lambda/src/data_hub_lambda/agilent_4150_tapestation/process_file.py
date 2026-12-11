from __future__ import annotations
import logging

from data_hub_lambda.agilent_4150_tapestation.utils import find_tape_type
from data_hub_lambda.api_client import DataHubClient, get_client
from data_hub_shared.config import config

logger = logging.getLogger(__name__)


def process_file(instrument_id: str, run_id: str, filename: str) -> None:
    """Process a single Agilent 4150 TapeStation file through the Data Hub API.

    Args:
        instrument_id: The instrument ID from the S3 key / event.
        run_id: The run ID, usually the run folder (`YYYY-MM-DD - HH-MM-SS-<TapeType>`).
        filename: The original filename (e.g. `2026-02-18 - 18.00.04.pdf`).
    """
    logger.info("Processing Agilent 4150 TapeStation file: %s (run: %s)", filename, run_id)

    client = get_client()
    s3_bucket = config.AWS_S3_RAW_DATA_BUCKET
    s3_key = f"{instrument_id}/{run_id}/{filename}"

    client.ensure_run(instrument_id, run_id)

    file_record = client.create_file(
        instrument_id=instrument_id,
        run_id=run_id,
        s3_bucket=s3_bucket or "",
        s3_key=s3_key,
        filename=filename,
    )
    file_id = file_record.id

    # The tape type comes from the run's filenames and run ID. Nothing reads
    # the file, so it is never fetched.
    try:
        client.update_file(file_id, status="processing")

        metadata: dict[str, str] = {}
        run_filenames = _raw_filenames(client, instrument_id, run_id)
        tape_type = find_tape_type(run_id, [filename, *run_filenames])
        if tape_type:
            metadata["Tape Type"] = tape_type
        logger.info("Parsed metadata: %s", metadata)

        client.update_run(instrument_id, run_id, metadata=metadata)
        client.update_file(file_id, status="completed")
        logger.info("File %s marked as completed.", filename)

    except Exception as e:
        logger.error("Error processing file: %s", e)
        client.update_file(file_id, status="failed", error_message=str(e))
        raise


def _raw_filenames(client: DataHubClient, instrument_id: str, run_id: str) -> list[str]:
    """Names of the run's raw files, including ones the watcher hasn't uploaded yet."""
    detail = client.get_run(instrument_id, run_id)
    return [
        row.filename for row in detail.files if row.category == "raw" and row.deleted_at is None
    ]
