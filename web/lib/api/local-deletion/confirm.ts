// The check before each deletion (`POST …/local-deletions/:fileId/confirm`).
// The watcher has hashed the file and asks whether to delete it. Everything the
// list checked is checked again, and then the file's size and checksum are
// compared with S3's own, read from S3 during this request. Only an exact match
// is a go, and any doubt keeps the file.

import { and, eq, sql } from "drizzle-orm";
import {
  dueCutoff,
  mayBeTriedSql,
  runActiveSinceSql,
  uncheckedSql,
  uploadedByWatcherSql,
  waitingUploadAtPathSql,
} from "@/lib/api/local-deletion/conditions";
import type { NoGoReason } from "@/lib/api/local-deletion/no-go-reasons";
import { countLocalFiles } from "@/lib/api/local-deletion/outcome-events";
import {
  readRetentionPolicy,
  type SavedRetentionPolicy,
} from "@/lib/api/local-deletion/policy";
import type { RetentionMode } from "@/lib/api/local-deletion/policy-transitions";
import {
  assertLocalStateTransition,
  type KEPT_REASONS_BY_EVENT,
  type KeptOutcome,
  keptUntil,
  type LocalKeptReason,
} from "@/lib/api/local-deletion/transitions";
import { type DbExecutor, db } from "@/lib/db";
import { files, instrumentRuns, watchers } from "@/lib/db/schema";
import { headObjectChecksum } from "@/lib/s3";

// The watcher waits for the answer with the file still on the PC, so an S3 that
// is slow to answer counts as one that didn't.
const S3_CHECK_TIMEOUT_MS = 10_000;

export type ConfirmAnswer =
  | { dryRun: false; go: true; reason: null }
  | { dryRun: boolean; go: false; reason: NoGoReason };

export interface ConfirmRequest {
  crc64nvme: string;
  dryRun: boolean;
  /** The watcher's folder, as `localFolderFrom` returns it. */
  folder: string | null;
  policyVersion: number;
  sizeBytes: number;
}

type CheckedFile = Pick<
  typeof files.$inferSelect,
  | "id"
  | "localKeptReason"
  | "localState"
  | "relativePath"
  | "s3Bucket"
  | "s3Key"
  | "sizeBytes"
> & { instrumentRunId: string; runId: string };

type Check =
  | { file: CheckedFile; ok: true }
  | { ok: false; reason: NoGoReason };

// Everything but the comparison with S3: what the list checked, and that no
// other record for the path is waiting to upload.
async function checkFile(
  executor: DbExecutor,
  opts: {
    fileId: number;
    instrumentId: string;
    now: Date;
    policy: SavedRetentionPolicy;
    request: ConfirmRequest;
  }
): Promise<Check> {
  const { fileId, instrumentId, now, policy, request } = opts;
  if (
    policy.mode === "off" ||
    policy.days === null ||
    policy.version !== request.policyVersion
  ) {
    return { ok: false, reason: "policy_changed" };
  }
  const [row] = await executor
    .select({
      id: files.id,
      instrumentRunId: files.instrumentRunId,
      localFolder: files.localFolder,
      localKeptReason: files.localKeptReason,
      localState: files.localState,
      relativePath: files.relativePath,
      runId: instrumentRuns.runId,
      s3Bucket: files.s3Bucket,
      s3Key: files.s3Key,
      sizeBytes: files.sizeBytes,
      isListable: sql<boolean>`coalesce(${and(uploadedByWatcherSql, mayBeTriedSql(policy, now))}, false)`,
      isRunActive: runActiveSinceSql(
        instrumentRuns.id,
        dueCutoff(policy.days, now)
      ),
      isWaitingUpload: waitingUploadAtPathSql(instrumentId),
    })
    .from(files)
    .innerJoin(instrumentRuns, eq(instrumentRuns.id, files.instrumentRunId))
    .where(
      and(eq(files.id, fileId), eq(instrumentRuns.instrumentId, instrumentId))
    );
  if (!row) {
    return { ok: false, reason: "policy_changed" };
  }
  const { localFolder, isListable, isRunActive, isWaitingUpload, ...file } =
    row;
  if (localFolder === null || localFolder !== request.folder) {
    return { ok: false, reason: "folder_mismatch" };
  }
  if (!isListable || isRunActive) {
    return { ok: false, reason: "policy_changed" };
  }
  if (isWaitingUpload) {
    return { ok: false, reason: "waiting_upload" };
  }
  return { file, ok: true };
}

// Why the file differs from its object, or S3 can't confirm it.
type S3Mismatch = Extract<
  KeptOutcome,
  "changed" | "s3_no_checksum" | "s3_unverified"
>;
type S3Comparison = "match" | S3Mismatch;

// Throws when S3 fails or doesn't answer in time, which says nothing about the
// file. A missing object, one without a checksum and a refused read are answers:
// S3 can't confirm the file. An object that S3 shows without a checksum is told
// apart, because it stays that way until someone stores it again.
async function compareWithS3(
  file: CheckedFile,
  request: ConfirmRequest
): Promise<S3Comparison> {
  if (file.s3Bucket === null || file.s3Key === null) {
    return "s3_unverified";
  }
  const object = await headObjectChecksum(file.s3Bucket, file.s3Key, {
    abortSignal: AbortSignal.timeout(S3_CHECK_TIMEOUT_MS),
  });
  if (!object) {
    return "s3_unverified";
  }
  if (!object.checksumCrc64nvme) {
    return "s3_no_checksum";
  }
  return object.sizeBytes === request.sizeBytes &&
    object.checksumCrc64nvme === request.crc64nvme
    ? "match"
    : "changed";
}

/**
 * Decides whether the watcher may delete one file, and records the decision.
 * Returns null when S3 failed or didn't answer: nothing is recorded then, and
 * the file is listed again later.
 *
 * S3 is asked between two rounds of checks. The first saves the call for a file
 * that is refused anyway. The second runs with the policy and the file locked,
 * so a go is never given after the policy changed, and what is recorded is
 * about the row as it is then.
 */
export async function confirmLocalDeletion(
  watcher: { id: string; instrumentId: string },
  fileId: number,
  request: ConfirmRequest
): Promise<ConfirmAnswer | null> {
  const { instrumentId } = watcher;
  const noGo = (reason: NoGoReason, mode: RetentionMode): ConfirmAnswer => ({
    dryRun: request.dryRun || mode === "dry_run",
    go: false,
    reason,
  });

  const policy = await readRetentionPolicy(db, instrumentId);
  const check = await checkFile(db, {
    fileId,
    instrumentId,
    now: new Date(),
    policy,
    request,
  });
  if (!check.ok) {
    return noGo(check.reason, policy.mode);
  }

  let comparison: S3Comparison;
  try {
    comparison = await compareWithS3(check.file, request);
  } catch (error) {
    console.error(
      `[local-deletion] S3 didn't confirm file ${fileId}: ${error instanceof Error ? `${error.name}: ${error.message}` : error}`
    );
    return null;
  }

  return await db.transaction(async (tx) => {
    const now = new Date();
    const current = await readRetentionPolicy(tx, instrumentId, { lock: true });
    await tx
      .select({ id: files.id })
      .from(files)
      .where(eq(files.id, fileId))
      .for("update");
    const recheck = await checkFile(tx, {
      fileId,
      instrumentId,
      now,
      policy: current,
      request,
    });
    if (!recheck.ok) {
      return noGo(recheck.reason, current.mode);
    }

    const { file } = recheck;
    const isDryRun = request.dryRun || current.mode !== "delete";
    if (isDryRun) {
      await tallyDryRun(tx, watcher.id, file, comparison, current.version, now);
      return noGo(
        comparison === "match" ? "dry_run" : KEEP[comparison].reason,
        current.mode
      );
    }
    if (comparison !== "match") {
      await keepFile(tx, watcher.id, file, comparison, current.version, now);
      return noGo(KEEP[comparison].reason, current.mode);
    }
    // The state waits for the watcher's result.
    assertLocalStateTransition(file.localState, "confirm_go", file.localState);
    await tx
      .update(files)
      .set({ localConfirmedAt: now })
      .where(eq(files.id, file.id));
    return { dryRun: false, go: true, reason: null };
  });
}

// A dry run writes nothing about the file but the version it was checked under,
// which is also what keeps a second check of it from being counted.
async function tallyDryRun(
  tx: DbExecutor,
  watcherId: string,
  file: CheckedFile,
  comparison: S3Comparison,
  policyVersion: number,
  now: Date
): Promise<void> {
  const counted = await tx
    .update(files)
    .set({ localCheckedVersion: policyVersion })
    .where(and(eq(files.id, file.id), uncheckedSql(policyVersion)))
    .returning({ id: files.id });
  if (counted.length === 0) {
    return;
  }
  await countLocalFiles(
    tx,
    watcherId,
    {
      outcomes: [
        {
          dryRun: true,
          instrumentRunId: file.instrumentRunId,
          outcome: comparison === "match" ? "deleted" : comparison,
          policyVersion,
          runId: file.runId,
          sizeBytes: file.sizeBytes,
        },
      ],
    },
    now
  );
}

// The event that keeps the file, and the reason that the file and the answer to
// the watcher get.
const KEEP = {
  changed: { event: "confirm_changed", reason: "changed" },
  s3_no_checksum: { event: "s3_unverified", reason: "s3_unverified" },
  s3_unverified: { event: "s3_unverified", reason: "s3_unverified" },
} as const satisfies Record<
  S3Mismatch,
  {
    event: keyof typeof KEPT_REASONS_BY_EVENT;
    reason: LocalKeptReason & NoGoReason;
  }
>;

// Marks a file as kept because S3 has something else, or nothing it can
// confirm. A file kept for the same reason before is only put off again: it was
// counted then, under this version of the policy or an earlier one.
async function keepFile(
  tx: DbExecutor,
  watcherId: string,
  file: CheckedFile,
  outcome: S3Mismatch,
  policyVersion: number,
  now: Date
): Promise<void> {
  const { event, reason } = KEEP[outcome];
  assertLocalStateTransition(file.localState, event, "kept");
  const isRepeat = file.localKeptReason === reason;
  await tx
    .update(files)
    .set({
      localState: "kept",
      localKeptReason: reason,
      ...keptUntil(outcome, policyVersion, now),
      ...(isRepeat ? {} : { localStateAt: now }),
    })
    .where(eq(files.id, file.id));
  if (isRepeat) {
    return;
  }
  const counted = {
    instrumentRunId: file.instrumentRunId,
    policyVersion,
    runId: file.runId,
  };
  await countLocalFiles(
    tx,
    watcherId,
    {
      // Something is wrong with the upload, or with Data Hub's access to S3.
      errors:
        reason === "s3_unverified"
          ? [
              {
                ...counted,
                kind: "local_file_not_confirmed",
                relativePath: file.relativePath,
              },
            ]
          : [],
      outcomes: [
        {
          ...counted,
          dryRun: false,
          outcome,
          sizeBytes: file.sizeBytes,
        },
      ],
    },
    now
  );
}

/**
 * Stores why the watcher only does dry runs, as its confirm request says, or
 * clears it when the request gives no reason.
 */
export async function recordDryRunReason(
  watcher: Pick<typeof watchers.$inferSelect, "id" | "localDryRunReason">,
  reason: (typeof watchers.$inferSelect)["localDryRunReason"]
): Promise<void> {
  if (watcher.localDryRunReason !== reason) {
    await db
      .update(watchers)
      .set({ localDryRunReason: reason })
      .where(eq(watchers.id, watcher.id));
  }
}
