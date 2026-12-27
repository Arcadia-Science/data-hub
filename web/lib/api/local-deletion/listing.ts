// The list of files a watcher should check next
// (`POST /watchers/:id/local-deletions/list`), and the folder that older files
// get from the first such request. The list is a plain database read: S3 is
// asked about each file when the watcher confirms it (`confirm.ts`).

import { and, eq, inArray, isNull, not, sql } from "drizzle-orm";
import {
  anyRowSql,
  dueCutoff,
  mayBeTriedSql,
  runActiveSinceSql,
  uncheckedSql,
  uploadedByWatcherSql,
  waitingUploadAtPathSql,
} from "@/lib/api/local-deletion/conditions";
import type { SavedRetentionPolicy } from "@/lib/api/local-deletion/policy";
import { db } from "@/lib/db";
import { files, instrumentRuns, instruments } from "@/lib/db/schema";

/** The most files one list holds. */
export const LIST_LIMIT = 20;

// How many older files one list request gives a folder. An instrument can have
// hundreds of thousands, and a request has 20 seconds of database time.
const BACKFILL_LIMIT = 10_000;

export interface ListedFile {
  id: number;
  relativePath: string | null;
}

/**
 * The files to check now, from the oldest runs first. `folder` is the watch
 * folder the watcher runs, as `localFolderFrom` returns it. A file is listed
 * when it was uploaded from that folder, its run has been quiet for the
 * policy's number of days, and nothing has settled what happens to it yet. A
 * kept file is settled until its retry time or the next version of the policy.
 *
 * Two kinds of files are left out because they would be listed again at every
 * request, and the watcher would hash them each time:
 * - a file another record at its path is waiting to upload, which the server
 *   refuses to delete;
 * - a file already checked in a dry run under this version of the policy. That
 *   goes for the mode `delete` too: a watcher outside production does a dry run
 *   there as well.
 */
export async function listFilesToCheck(opts: {
  folder: string;
  instrumentId: string;
  now: Date;
  policy: SavedRetentionPolicy;
}): Promise<ListedFile[]> {
  const { folder, instrumentId, now, policy } = opts;
  if (policy.mode === "off" || policy.days === null) {
    return [];
  }

  const isCandidate = and(
    uploadedByWatcherSql,
    eq(files.localFolder, folder),
    mayBeTriedSql(policy, now),
    uncheckedSql(policy.version),
    not(waitingUploadAtPathSql(instrumentId))
  );
  const runHasCandidate = anyRowSql(
    db
      .select({ one: sql`1` })
      .from(files)
      .where(and(eq(files.instrumentRunId, instrumentRuns.id), isCandidate))
      .limit(1)
  );
  const runIsActive = runActiveSinceSql(
    instrumentRuns.id,
    dueCutoff(policy.days, now)
  );

  // Every due run has at least one file to list, so the oldest `LIST_LIMIT`
  // runs hold enough of them. `case` keeps the order of the two checks: looking
  // for a file to list is one step in a small index, and most runs have none
  // left. Seeing that a run is quiet reads all its files. `nulls first` changes
  // nothing for a column that is never null, but matches the order of
  // `idx_instrument_runs_instrument_id_created_at` read backwards, so Postgres
  // stops at the limit instead of checking every run first.
  const due = db
    .select({ id: instrumentRuns.id, createdAt: instrumentRuns.createdAt })
    .from(instrumentRuns)
    .where(
      and(
        eq(instrumentRuns.instrumentId, instrumentId),
        sql`case when ${runHasCandidate} then not ${runIsActive} else false end`
      )
    )
    .orderBy(
      sql`${instrumentRuns.createdAt} asc nulls first`,
      instrumentRuns.id
    )
    .limit(LIST_LIMIT)
    .as("due");
  const candidate = db
    .select({ id: files.id, relativePath: files.relativePath })
    .from(files)
    .where(and(eq(files.instrumentRunId, due.id), isCandidate))
    .limit(LIST_LIMIT)
    .as("candidate");

  return await db
    .select({ id: candidate.id, relativePath: candidate.relativePath })
    .from(due)
    .crossJoinLateral(candidate)
    .orderBy(due.createdAt, due.id, candidate.id)
    .limit(LIST_LIMIT);
}

/**
 * Gives an instrument's older files the folder its watcher runs. Files uploaded
 * before watcher 1.6.0 have no folder on record, and a file without one is never
 * listed. Called for the first list requests of an instrument, whatever its
 * mode, until every such file has a folder. `local_folder_backfilled_at` then
 * says it is done, and a file that an older watcher uploads later stays unknown.
 *
 * One call does at most `limit` files, so an instrument with a long history
 * takes a few requests. When two requests come together, one does the work and
 * the other goes on without waiting for it.
 *
 * Each step uses the folder of its own request. If the watch folder changes
 * before the last step, the files still without one get the new folder, where
 * most of them never were. The watcher then doesn't find them and says so, and
 * nothing is deleted wrongly: a file is deleted only when its bytes are the ones
 * in S3. They stay in the old folder on the PC, as they would have anyway,
 * because only files from the folder the watcher runs now are cleared.
 */
export async function backfillLocalFolder(
  instrumentId: string,
  folder: string,
  limit = BACKFILL_LIMIT
): Promise<void> {
  // Every later request ends here, without a transaction.
  const [instrument] = await db
    .select({ doneAt: instruments.localFolderBackfilledAt })
    .from(instruments)
    .where(eq(instruments.id, instrumentId));
  if (instrument?.doneAt) {
    return;
  }

  await db.transaction(async (tx) => {
    const [pending] = await tx
      .select({ id: instruments.id })
      .from(instruments)
      .where(
        and(
          eq(instruments.id, instrumentId),
          isNull(instruments.localFolderBackfilledAt)
        )
      )
      // Weaker than `update`, so new runs of the instrument can still be stored.
      .for("no key update", { skipLocked: true });
    if (!pending) {
      return;
    }

    const batch = tx
      .select({ id: files.id })
      .from(files)
      .innerJoin(instrumentRuns, eq(instrumentRuns.id, files.instrumentRunId))
      .where(
        and(
          eq(instrumentRuns.instrumentId, instrumentId),
          uploadedByWatcherSql,
          isNull(files.localFolder)
        )
      )
      .limit(limit);
    const stamped = await tx
      .update(files)
      .set({ localFolder: folder })
      .where(inArray(files.id, batch))
      .returning({ id: files.id });
    if (stamped.length < limit) {
      await tx
        .update(instruments)
        .set({
          localFolderBackfilledAt: new Date(),
          // Nobody edited the instrument.
          updatedAt: sql`${instruments.updatedAt}`,
        })
        .where(eq(instruments.id, instrumentId));
    }
  });
}
