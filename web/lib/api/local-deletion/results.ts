// What the watcher did with the files it was asked to check
// (`POST …/local-deletions/results`). The watcher sends a result again until it
// is acknowledged, two watcher processes can report the same file, and results
// can arrive late or out of order. So each one is checked against the file's row
// and the table in `transitions.ts`, and one that changes nothing is dropped,
// with no event and no count. Every result is acknowledged, dropped or not.

import { and, eq, inArray } from "drizzle-orm";
import {
  countLocalFiles,
  type LocalFileError,
  type LocalFileOutcome,
} from "@/lib/api/local-deletion/outcome-events";
import {
  readRetentionPolicy,
  type SavedRetentionPolicy,
} from "@/lib/api/local-deletion/policy";
import {
  isGoneFromPc,
  isKeptFileDue,
  isLocalStateTransitionAllowed,
  type KEPT_REASONS_BY_EVENT,
  keptUntil,
} from "@/lib/api/local-deletion/transitions";
import { db } from "@/lib/db";
import { files, instrumentRuns } from "@/lib/db/schema";
import { IN_S3_FILE_STATUSES } from "@/lib/runs/file-buckets";

// A file that is gone this soon after a go was deleted by the watcher, which
// stopped before it could say so.
const RECENT_GO_MS = 24 * 60 * 60 * 1000;

export type WatcherKeptReason =
  (typeof KEPT_REASONS_BY_EVENT)["watcher_kept"][number];

export type LocalDeletionResult = {
  dryRun: boolean;
  fileId: number;
  /** The watcher's folder, as `localFolderFrom` returns it. */
  folder: string | null;
  policyVersion: number;
} & (
  | { outcome: "deleted" | "not_found" }
  | { outcome: "kept"; reason: WatcherKeptReason }
);

export type ResultFile = Pick<
  typeof files.$inferSelect,
  | "localCheckedVersion"
  | "localConfirmedAt"
  | "localFolder"
  | "localKeptReason"
  | "localRetryAfter"
  | "localState"
  | "status"
>;

type FileChange = Partial<
  Pick<
    ResultFile,
    "localCheckedVersion" | "localKeptReason" | "localRetryAfter" | "localState"
  > & { localStateAt: Date }
>;

export type ResultDecision =
  /** Stale, repeated, late, or not about this file. Nothing to record. */
  | { action: "drop" }
  /** The watcher says it deleted a file the server never gave a go for. */
  | { action: "refuse" }
  /** `count` is null for a change that was counted before. */
  | {
      action: "apply";
      change: FileChange;
      count: LocalFileOutcome["outcome"] | null;
    };

const DROP: ResultDecision = { action: "drop" };

function decideDryRunResult(
  file: ResultFile,
  result: LocalDeletionResult,
  policy: SavedRetentionPolicy
): ResultDecision {
  if (result.outcome === "deleted") {
    // Nothing may be deleted in a dry run.
    return { action: "refuse" };
  }
  if (
    result.policyVersion !== policy.version ||
    (file.localCheckedVersion ?? 0) >= policy.version ||
    isGoneFromPc(file.localState) ||
    (result.outcome === "not_found" && !isFromFileFolder(file, result))
  ) {
    return DROP;
  }
  return {
    action: "apply",
    change: { localCheckedVersion: policy.version },
    count: result.outcome === "kept" ? result.reason : "not_found",
  };
}

function isFromFileFolder(
  file: ResultFile,
  result: LocalDeletionResult
): boolean {
  return file.localFolder !== null && file.localFolder === result.folder;
}

function gone(state: "deleted" | "not_found", now: Date): ResultDecision {
  return {
    action: "apply",
    change: {
      localState: state,
      localKeptReason: null,
      localRetryAfter: null,
      localStateAt: now,
    },
    count: state,
  };
}

/**
 * What one result does to its file. Results from an earlier policy version
 * count when they are real, because they say what happened on the PC. A dry
 * run's don't: they belong to a tally that has ended.
 */
export function decideResult(
  file: ResultFile,
  result: LocalDeletionResult,
  policy: SavedRetentionPolicy,
  now: Date
): ResultDecision {
  // Only a file in S3 is ever listed. The one real deletion of any other file is
  // refused below, because it had no go.
  if (
    result.outcome !== "deleted" &&
    !IN_S3_FILE_STATUSES.includes(file.status)
  ) {
    return DROP;
  }
  if (result.dryRun) {
    return decideDryRunResult(file, result, policy);
  }
  const from = file.localState;
  switch (result.outcome) {
    case "deleted":
      if (from === "deleted") {
        return DROP;
      }
      if (file.localConfirmedAt === null) {
        return { action: "refuse" };
      }
      return isLocalStateTransitionAllowed(from, "watcher_deleted", "deleted")
        ? gone("deleted", now)
        : DROP;
    case "not_found": {
      // An empty path in another folder says nothing about this file.
      if (!isFromFileFolder(file, result)) {
        return DROP;
      }
      const isRecentGo =
        file.localConfirmedAt !== null &&
        now.getTime() - file.localConfirmedAt.getTime() <= RECENT_GO_MS;
      const to = isRecentGo ? "deleted" : "not_found";
      return from !== to &&
        isLocalStateTransitionAllowed(from, "watcher_not_found", to)
        ? gone(to, now)
        : DROP;
    }
    case "kept": {
      if (!isLocalStateTransitionAllowed(from, "watcher_kept", "kept")) {
        return DROP;
      }
      // The version the watcher tried the file under, so a late result leaves
      // it the try that the current version gives. There is no later version.
      const keptUnder = Math.min(result.policyVersion, policy.version);
      const until = keptUntil(result.reason, keptUnder, now);
      if (file.localKeptReason !== result.reason) {
        return {
          action: "apply",
          change: {
            localState: "kept",
            localKeptReason: result.reason,
            localStateAt: now,
            ...until,
          },
          count: result.reason,
        };
      }
      // Still kept for the same reason. After another try, put it off again.
      // Anything else is a repeat of an earlier report.
      const wasTriedAgain =
        result.policyVersion === policy.version &&
        isKeptFileDue(file, policy, now);
      return wasTriedAgain
        ? { action: "apply", change: until, count: null }
        : DROP;
    }
    default:
      return result satisfies never;
  }
}

/**
 * Records a batch of results and returns the IDs of the files it dealt with,
 * which is every file in the batch: recorded, dropped, or not a file of this
 * watcher's instrument.
 */
export async function recordLocalDeletionResults(
  watcher: { id: string; instrumentId: string },
  results: readonly LocalDeletionResult[],
  now: Date = new Date()
): Promise<number[]> {
  const fileIds = [...new Set(results.map((result) => result.fileId))];
  if (fileIds.length === 0) {
    return [];
  }

  await db.transaction(async (tx) => {
    const policy = await readRetentionPolicy(tx, watcher.instrumentId, {
      lock: true,
    });
    // Locked in the order of their IDs, so two reports of the same files wait
    // for each other instead of deadlocking.
    const rows = await tx
      .select({
        id: files.id,
        instrumentRunId: files.instrumentRunId,
        localCheckedVersion: files.localCheckedVersion,
        localConfirmedAt: files.localConfirmedAt,
        localFolder: files.localFolder,
        localKeptReason: files.localKeptReason,
        localRetryAfter: files.localRetryAfter,
        localState: files.localState,
        relativePath: files.relativePath,
        runId: instrumentRuns.runId,
        sizeBytes: files.sizeBytes,
        status: files.status,
      })
      .from(files)
      .innerJoin(instrumentRuns, eq(instrumentRuns.id, files.instrumentRunId))
      .where(
        and(
          inArray(files.id, fileIds),
          eq(instrumentRuns.instrumentId, watcher.instrumentId)
        )
      )
      .orderBy(files.id)
      .for("update", { of: files });
    const byId = new Map(rows.map((row) => [row.id, row]));

    const changes = new Map<number, FileChange>();
    const outcomes: LocalFileOutcome[] = [];
    // By file, so a result that is in the batch twice counts once.
    const refused = new Map<number, LocalFileError>();
    for (const result of results) {
      const file = byId.get(result.fileId);
      if (!file) {
        continue;
      }
      const decision = decideResult(file, result, policy, now);
      if (decision.action === "drop") {
        continue;
      }
      const counted = {
        instrumentRunId: file.instrumentRunId,
        policyVersion: result.policyVersion,
        runId: file.runId,
      };
      if (decision.action === "refuse") {
        refused.set(file.id, {
          ...counted,
          kind: "local_deletion_without_go",
          relativePath: file.relativePath,
        });
        continue;
      }
      // The next result for the same file is decided on what this one left.
      Object.assign(file, decision.change);
      changes.set(file.id, { ...changes.get(file.id), ...decision.change });
      if (decision.count !== null) {
        outcomes.push({
          ...counted,
          dryRun: result.dryRun,
          outcome: decision.count,
          sizeBytes: file.sizeBytes,
        });
      }
    }

    // Most files of a batch change the same way, so they share a statement.
    const byChange = new Map<string, { change: FileChange; ids: number[] }>();
    for (const [id, change] of changes) {
      const key = JSON.stringify(change);
      const group = byChange.get(key) ?? { change, ids: [] };
      group.ids.push(id);
      byChange.set(key, group);
    }
    for (const { change, ids } of byChange.values()) {
      // biome-ignore lint/performance/noAwaitInLoops: a transaction runs one query at a time
      await tx.update(files).set(change).where(inArray(files.id, ids));
    }
    await countLocalFiles(
      tx,
      watcher.id,
      { errors: [...refused.values()], outcomes },
      now
    );
  });

  return fileIds;
}
