// The SQL conditions that decide which files a watcher may be asked to delete
// from its PC. The list, the check before each deletion and the preview all
// build their queries from these, so they can't disagree.

import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notInArray,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import { type AnyPgColumn, alias } from "drizzle-orm/pg-core";
import type { SavedRetentionPolicy } from "@/lib/api/local-deletion/policy";
import {
  GONE_LOCAL_STATES,
  retryCutoff,
} from "@/lib/api/local-deletion/transitions";
import { db } from "@/lib/db";
import { files, instrumentRuns } from "@/lib/db/schema";
import {
  IN_S3_FILE_STATUSES,
  PRE_UPLOAD_FILE_STATUSES,
} from "@/lib/runs/file-buckets";
import type { UploadFailureReason } from "@/lib/runs/upload-failure";

const DAY_MS = 24 * 60 * 60 * 1000;

/** A run whose last activity is at this moment or earlier is due. */
export function dueCutoff(days: number, now: Date): Date {
  return new Date(now.getTime() - days * DAY_MS);
}

/** When a run with this last activity is due: `dueCutoff` the other way round. */
export function dueDate(days: number, lastActivityAt: Date): Date {
  return new Date(lastActivityAt.getTime() + days * DAY_MS);
}

/**
 * A raw file that a watcher found on the instrument PC. Processed files and
 * files the Lambda recorded were never there, or nobody knows.
 */
export const foundByWatcherSql = and(
  eq(files.category, "raw"),
  isNotNull(files.detectedAt)
);

/**
 * A file the watcher found whose bytes are in S3. Files and runs that were
 * deleted in Data Hub count too, because their S3 copy stays.
 */
export const uploadedByWatcherSql = and(
  foundByWatcherSql,
  isNotNull(files.relativePath),
  inArray(files.status, [...IN_S3_FILE_STATUSES])
);

// An upload fails for one of these reasons when the watcher finds nothing at the
// file's path.
const MISSING_ON_PC_REASONS = [
  "folder_missing",
  "file_missing",
] as const satisfies readonly UploadFailureReason[];

/**
 * A file that stays on the PC because it isn't uploaded, for a query over
 * `foundByWatcherSql` files. Leaves out a file whose upload failed because it
 * wasn't on the PC.
 */
export const staysNotUploadedSql = and(
  inArray(files.status, [...PRE_UPLOAD_FILE_STATUSES]),
  isNull(files.localState),
  or(
    isNull(files.uploadFailureReason),
    notInArray(files.uploadFailureReason, [...MISSING_ON_PC_REASONS])
  )
);

/**
 * A file nobody has dealt with yet, or a kept one that gets another try: its
 * retry time has passed, or it was kept under an earlier version of the policy.
 * `isKeptFileDue` in `transitions.ts` is the same rule for one kept file.
 */
export function mayBeTriedSql(
  policy: Pick<SavedRetentionPolicy, "updatedAt" | "version">,
  now: Date
): SQL | undefined {
  return or(
    isNull(files.localState),
    and(
      eq(files.localState, "kept"),
      or(
        lte(files.localRetryAfter, retryCutoff(policy, now)),
        and(isNull(files.localRetryAfter), uncheckedSql(policy.version))
      )
    )
  );
}

/**
 * A file that wasn't checked in a dry run under this version of the policy, nor
 * kept under it without a retry time. The expression is the one in
 * `idx_files_local_copies`.
 */
export function uncheckedSql(policyVersion: number): SQL {
  return sql`coalesce(${files.localCheckedVersion}, 0) < ${policyVersion}`;
}

type ActivityColumns = Record<
  "detectedAt" | "localState" | "localStateAt" | "uploadedAt",
  AnyPgColumn
>;

/**
 * When something last happened to a file the watcher found, as its run's clock
 * counts it: its detection or its upload, or, for a file that left the PC and
 * came back, the moment it was seen again. Null when nothing did.
 */
function lastActivitySql(file: ActivityColumns): SQL {
  return sql`greatest(${file.detectedAt}, ${file.uploadedAt}, case when ${file.localState} is null then ${file.localStateAt} end)`;
}

const recent = alias(files, "recent");

/**
 * Whether anything happened in a run after `cutoff`. A run's last activity is
 * the newest detection or upload of a file the watcher found in it, dismissed
 * files included. Processed files don't count. A file that left the PC and came
 * back counts from the moment it was seen again, so it isn't due at once.
 */
export function runActiveSinceSql(
  runId: AnyPgColumn,
  cutoff: Date
): SQL<boolean> {
  return anyRowSql(
    db
      .select({ one: sql`1` })
      .from(recent)
      .where(
        and(
          eq(recent.instrumentRunId, runId),
          eq(recent.category, "raw"),
          isNotNull(recent.detectedAt),
          sql`${lastActivitySql(recent)} > ${sql.param(cutoff, files.detectedAt)}`
        )
      )
      .limit(1)
  );
}

/**
 * A run's last activity, the moment `runActiveSinceSql` compares with the
 * cutoff, for a query over the run's `foundByWatcherSql` files.
 */
export const runLastActivitySql =
  sql<Date | null>`max(${lastActivitySql(files)})`.mapWith(files.detectedAt);

const waiting = alias(files, "waiting");
const waitingRun = alias(instrumentRuns, "waiting_run");

/**
 * Whether another file record of the instrument has this file's path, is still
 * on the PC and isn't uploaded yet. Both records stand for the one file on the
 * PC, so deleting it would lose the bytes the other one still needs.
 *
 * Case doesn't matter, because on Windows it doesn't make another path. A run
 * folder renamed only in case is reported as a new run, and its files are still
 * the ones the old run's records stand for. On a PC where case does matter, this
 * can only keep a file.
 *
 * The expression is the one in `idx_files_waiting_upload_path`. Postgres doesn't
 * use the statistics of a partial index, so it overestimates how many files
 * share a path. That's why the instrument is a subquery and not a join: given a
 * join, Postgres can start from the instrument's runs and read all their files
 * that aren't uploaded.
 */
export function waitingUploadAtPathSql(instrumentId: string): SQL<boolean> {
  const instrumentOfWaiting = db
    .select({ id: waitingRun.instrumentId })
    .from(waitingRun)
    .where(eq(waitingRun.id, waiting.instrumentRunId));
  return anyRowSql(
    db
      .select({ one: sql`1` })
      .from(waiting)
      .where(
        and(
          sql`lower(${waiting.relativePath}) = lower(${files.relativePath})`,
          ne(waiting.id, files.id),
          isNull(waiting.deletedAt),
          or(
            isNull(waiting.localState),
            notInArray(waiting.localState, [...GONE_LOCAL_STATES])
          ),
          inArray(waiting.status, [...PRE_UPLOAD_FILE_STATUSES]),
          sql`${instrumentOfWaiting} = ${instrumentId}`
        )
      )
      .limit(1)
  );
}

/**
 * Whether a subquery that selects at most one row finds one. Used instead of
 * `exists`, which lets Postgres read the whole files table once and look the
 * answers up. It expects that to be cheaper for these queries, and it isn't. A
 * subquery with a limit is answered for one row at a time, from an index.
 */
export function anyRowSql(query: SQLWrapper): SQL<boolean> {
  return sql<boolean>`${query} is not null`;
}
