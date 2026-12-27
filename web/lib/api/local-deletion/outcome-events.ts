// The watcher events that say what happened to files that were due to be
// deleted from the instrument PC: `local_files_deleted` and `local_files_kept`.
// They are also the tally of a policy version. Callers record an outcome only
// when a file's row really changed, so adding up `details.file_count` counts
// each change once.

import type { DbExecutor } from "@/lib/db";
import { watcherEvents } from "@/lib/db/schema";
import {
  type NotDeletedReason,
  summarizeNotDeleted,
} from "@/lib/watchers/local-retention";
import { pluralize } from "@/lib/watchers/phrases";

/** What became of one file, or in a dry run what would have. */
export interface LocalFileOutcome {
  dryRun: boolean;
  outcome: "deleted" | NotDeletedReason;
  policyVersion: number;
  runId: string;
  sizeBytes: number | null;
}

interface OutcomeGroup {
  deleted: boolean;
  dryRun: boolean;
  fileCount: number;
  policyVersion: number;
  reasons: Partial<Record<NotDeletedReason, number>>;
  runId: string;
  sizeBytes: number;
}

function groupOutcomes(outcomes: readonly LocalFileOutcome[]): OutcomeGroup[] {
  const groups = new Map<string, OutcomeGroup>();
  for (const { dryRun, outcome, policyVersion, runId, sizeBytes } of outcomes) {
    const deleted = outcome === "deleted";
    const key = JSON.stringify([runId, deleted, dryRun, policyVersion]);
    const group = groups.get(key) ?? {
      deleted,
      dryRun,
      fileCount: 0,
      policyVersion,
      reasons: {},
      runId,
      sizeBytes: 0,
    };
    group.fileCount += 1;
    group.sizeBytes += sizeBytes ?? 0;
    if (outcome !== "deleted") {
      group.reasons[outcome] = (group.reasons[outcome] ?? 0) + 1;
    }
    groups.set(key, group);
  }
  return [...groups.values()];
}

function outcomeMessage(group: OutcomeGroup): string {
  const files = `${pluralize(group.fileCount, "file")} of run ${group.runId}`;
  if (group.deleted) {
    return group.dryRun
      ? `Dry run: would delete ${files} from the instrument PC`
      : `Deleted ${files} from the instrument PC`;
  }
  const why = summarizeNotDeleted(group.reasons);
  return group.dryRun
    ? `Dry run: wouldn't delete ${files} from the instrument PC: ${why}`
    : `Didn't delete ${files} from the instrument PC: ${why}`;
}

/**
 * Writes one event per run for files that were deleted, and one per run for
 * files that weren't. Real outcomes and dry-run ones, and those of different
 * policy versions, get events of their own.
 */
export async function insertOutcomeEvents(
  tx: DbExecutor,
  watcherId: string,
  outcomes: readonly LocalFileOutcome[],
  now: Date
): Promise<void> {
  const groups = groupOutcomes(outcomes);
  if (groups.length === 0) {
    return;
  }
  await tx.insert(watcherEvents).values(
    groups.map((group) => {
      const eventType = group.deleted
        ? ("local_files_deleted" as const)
        : ("local_files_kept" as const);
      return {
        watcherId,
        eventType,
        message: outcomeMessage(group),
        details: {
          kind: eventType,
          run_id: group.runId,
          mode: group.dryRun ? "dry_run" : "delete",
          dry_run: group.dryRun,
          policy_version: group.policyVersion,
          file_count: group.fileCount,
          size_bytes: group.sizeBytes,
          ...(group.deleted ? {} : { reasons: group.reasons }),
        },
        timestamp: now,
      };
    })
  );
}

/** An `error` event about one file, for something an admin should look at. */
export async function insertLocalFileError(
  tx: DbExecutor,
  watcherId: string,
  error: {
    fileId: number;
    kind: "local_file_not_confirmed" | "local_deletion_without_go";
    message: string;
    policyVersion: number;
    relativePath: string | null;
    runId: string;
  },
  now: Date
): Promise<void> {
  await tx.insert(watcherEvents).values({
    watcherId,
    eventType: "error",
    message: error.message,
    details: {
      kind: error.kind,
      run_id: error.runId,
      file_id: error.fileId,
      relative_path: error.relativePath,
      policy_version: error.policyVersion,
    },
    timestamp: now,
  });
}
