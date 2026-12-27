// Loads what `deriveLocalCopy` needs to say what became of a run's files on the
// instrument PC. The due date and the folder come from the same code the
// watcher's list uses, so a page can't promise a date the list doesn't keep.

import {
  and,
  eq,
  inArray,
  isNull,
  ne,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import {
  dueDate,
  foundByWatcherSql,
  runLastActivitySql,
  uploadedByWatcherSql,
} from "@/lib/api/local-deletion/conditions";
import { localFolderFrom } from "@/lib/api/local-deletion/local-folder";
import { onPcSql } from "@/lib/api/local-deletion/local-state";
import { WATCHER_FEATURES } from "@/lib/api/watcher-compat";
import { isAtLeast } from "@/lib/api/watcher-versions";
import { db } from "@/lib/db";
import { files, instruments, watchers } from "@/lib/db/schema";
import {
  IN_S3_FILE_STATUSES,
  PRE_UPLOAD_FILE_STATUSES,
} from "@/lib/runs/file-buckets";
import { deriveLocalCopy, type LocalCopy } from "@/lib/runs/local-copy";
import type { UploadFailureReason } from "@/lib/runs/upload-failure";

// An upload fails for one of these reasons when the watcher finds nothing at the
// file's path, so the file isn't one that stays on the PC.
const MISSING_ON_PC_REASONS = [
  "folder_missing",
  "file_missing",
] as const satisfies readonly UploadFailureReason[];

// Counts files that aren't deleted in Data Hub, the ones the run page shows.
function countWhere(condition: SQL | undefined): SQL<number> {
  return sql<number>`cast(count(*) filter (where ${files.deletedAt} is null and ${condition}) as int)`;
}

/**
 * The PC copy of one run. It is about the files that aren't deleted in Data Hub,
 * so its counts match the files a page lists. The watcher clears the deleted
 * ones too, and they count toward the run's last activity, as they do for the
 * watcher's list.
 */
export async function getRunLocalCopy(
  run: { id: string; instrumentId: string },
  now: Date = new Date()
): Promise<LocalCopy> {
  // No row for `watchers` when the instrument has no active one. All its columns
  // are null then.
  const [instrument] = await db
    .select({
      days: instruments.localRetentionDays,
      dryRunReason: watchers.localDryRunReason,
      mode: instruments.localRetentionMode,
      watchDirectory: watchers.runningWatchDirectory,
      watcherVersion: watchers.watcherVersion,
    })
    .from(instruments)
    .leftJoin(
      watchers,
      and(eq(watchers.instrumentId, instruments.id), isNull(watchers.deletedAt))
    )
    .where(eq(instruments.id, run.instrumentId));
  // Null when the watcher hasn't said which folder it runs. Nothing is due then,
  // as in the preview.
  const folder = localFolderFrom(instrument?.watchDirectory);

  const untouched = and(uploadedByWatcherSql, isNull(files.localState));
  const [counts] = await db
    .select({
      filesDeleted: countWhere(eq(files.localState, "deleted")),
      filesKept: countWhere(eq(files.localState, "kept")),
      filesNotFound: countWhere(eq(files.localState, "not_found")),
      filesNotUploaded: countWhere(
        and(
          inArray(files.status, [...PRE_UPLOAD_FILE_STATUSES]),
          isNull(files.localState),
          or(
            isNull(files.uploadFailureReason),
            notInArray(files.uploadFailureReason, [...MISSING_ON_PC_REASONS])
          )
        )
      ),
      lastActivityAt: runLastActivitySql,
      leftAt:
        sql<Date | null>`max(${files.localStateAt}) filter (where ${files.deletedAt} is null and not ${onPcSql})`.mapWith(
          files.localStateAt
        ),
      otherFolder:
        folder === null
          ? sql<number>`0`
          : countWhere(and(untouched, ne(files.localFolder, folder))),
      runningFolder:
        folder === null
          ? sql<number>`0`
          : countWhere(and(untouched, eq(files.localFolder, folder))),
      untouched: countWhere(
        and(
          inArray(files.status, [...IN_S3_FILE_STATUSES]),
          isNull(files.localState)
        )
      ),
    })
    .from(files)
    .where(and(eq(files.instrumentRunId, run.id), foundByWatcherSql));

  const { lastActivityAt, otherFolder, runningFolder, ...rest } = counts;
  const isDeleteMode = instrument?.mode === "delete";
  return deriveLocalCopy({
    ...rest,
    dueAt:
      instrument?.days && lastActivityAt
        ? dueDate(instrument.days, lastActivityAt)
        : null,
    isDeleteMode,
    now,
    untouched: {
      otherFolder,
      runningFolder,
      unknownFolder: rest.untouched - otherFolder - runningFolder,
    },
    watcherDeletes:
      isDeleteMode &&
      isAtLeast(instrument.watcherVersion, WATCHER_FEATURES.localDeletion) &&
      instrument.dryRunReason === null,
  });
}
