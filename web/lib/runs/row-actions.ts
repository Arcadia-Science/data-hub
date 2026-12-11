import type { RunRow } from "@/components/instruments/runs-table";
import type {
  RunCaps,
  RunRef,
  RunStats,
} from "@/components/instruments/runs-table/run-selection-provider";
import { isProcessableInstrumentType } from "@/lib/instruments/processable-types";

// ---------------------------------------------------------------------------
// Predicates that decide which bulk actions are available for a given run. All predicates read only the aggregate counts already exposed
// on RunRow so they're cheap and can be called on every selection change.
//
// - Upload:    at least one file only on the instrument PC that nothing will
//              upload on its own: not uploaded, or the upload failed.
// - Download:  at least one file has made it to S3 (i.e. is not waiting, not
//              uploaded, or upload failed).
// - Reprocess: instrument_type has a Lambda processor and at least one raw
//              file is in `uploaded`, `completed`, `failed`, or stalled.
//              Queued files are already waiting, so they do not count.
// - Delete:    the run isn't already soft-deleted.
// - Link:      the run isn't soft-deleted, so its notebooks can change.
// ---------------------------------------------------------------------------

export function canUploadRun(row: RunRow): boolean {
  return (
    row.deleted_at === null &&
    row.files_not_uploaded + row.files_upload_failed > 0
  );
}

export function canDownloadRun(row: RunRow): boolean {
  const notInS3 =
    row.files_not_uploaded + row.files_waiting_upload + row.files_upload_failed;
  return (
    row.deleted_at === null && row.file_count > 0 && notInS3 < row.file_count
  );
}

// Mirrors the server-side file filter in `reprocessRun`, which queues raw
// files in REPROCESSABLE_STATUSES plus any whose `processing` has passed the
// stall window. Keeping the buckets in one place stops the bulk action bar
// from disagreeing with what the endpoint would actually do. A row carries
// counts and no filenames, so this cannot tell which files the processor
// reads. `reprocessRun` skips the others, so the count is an upper bound.
export function reprocessableFileCount(row: RunRow): number {
  return (
    row.files_uploaded +
    row.files_failed +
    row.files_completed +
    row.files_stalled
  );
}

export function canReprocessRun(row: RunRow): boolean {
  return (
    row.deleted_at === null &&
    isProcessableInstrumentType(row.instrument_type) &&
    reprocessableFileCount(row) > 0
  );
}

export function canDeleteRun(row: RunRow): boolean {
  return row.deleted_at === null;
}

export function canLinkRun(row: RunRow): boolean {
  return row.deleted_at === null;
}

export function computeRunCaps(row: RunRow): RunCaps {
  return {
    upload: canUploadRun(row),
    download: canDownloadRun(row),
    reprocess: canReprocessRun(row),
    delete: canDeleteRun(row),
    link: canLinkRun(row),
  };
}

// A deleted run isn't worth claiming, so it never asks.
export function isUnclaimedRun(row: RunRow): boolean {
  return row.deleted_at === null && row.attributions.length === 0;
}

export function computeRunStats(row: RunRow): RunStats {
  return {
    fileCount: row.file_count,
    filesCompleted: row.files_completed,
    filesFailed: row.files_failed,
    reprocessableFileCount: reprocessableFileCount(row),
  };
}

// Convenience helper used by every runs-table variant so the row → RunRef
// mapping stays in one place. Keeps the selection provider and row stats
// in sync: if we add another capability or count, we only touch here.
export function runRowToRef(row: RunRow): RunRef {
  return {
    id: row.id,
    instrumentId: row.instrument_id,
    runId: row.run_id,
    caps: computeRunCaps(row),
    stats: computeRunStats(row),
    unclaimed: isUnclaimedRun(row),
    notebooks: row.lab_notebooks.map((notebook) => ({
      id: notebook.id,
      name: notebook.name,
      url: notebook.url,
    })),
  };
}
