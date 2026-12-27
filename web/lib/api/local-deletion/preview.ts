// What switching an instrument to `delete` would do right away, for the dialog
// that changes the setting. It counts with the conditions the list uses, without
// asking S3 about any file, so a few of the files it calls due can still be kept.

import {
  and,
  count,
  countDistinct,
  eq,
  inArray,
  isNull,
  not,
  sql,
} from "drizzle-orm";
import {
  dueCutoff,
  foundByWatcherSql,
  mayBeTriedSql,
  runActiveSinceSql,
  uploadedByWatcherSql,
  waitingUploadAtPathSql,
} from "@/lib/api/local-deletion/conditions";
import { localFolderFrom } from "@/lib/api/local-deletion/local-folder";
import { onPcSql } from "@/lib/api/local-deletion/local-state";
import { db } from "@/lib/db";
import { files, instrumentRuns, instruments, watchers } from "@/lib/db/schema";
import { PRE_UPLOAD_FILE_STATUSES } from "@/lib/runs/file-buckets";

export interface RetentionPreview {
  bytesDue: number;
  filesDue: number;
  filesFolderChanged: number;
  filesFolderUnknown: number;
  filesNotUploaded: number;
  runsDue: number;
  /** The folder the active watcher last reported. */
  watchDirectory: string | null;
}

type PreviewGroup =
  | "due"
  | "folder_changed"
  | "folder_unknown"
  | "not_uploaded";

/** The preview for one instrument, or null when no instrument has that ID. */
export async function previewRetention(
  instrumentId: string,
  days: number,
  now: Date = new Date()
): Promise<RetentionPreview | null> {
  const [instrument] = await db
    .select({
      version: instruments.localRetentionVersion,
      watchDirectory: watchers.runningWatchDirectory,
    })
    .from(instruments)
    .leftJoin(
      watchers,
      and(eq(watchers.instrumentId, instruments.id), isNull(watchers.deletedAt))
    )
    .where(eq(instruments.id, instrumentId));
  if (!instrument) {
    return null;
  }
  const folder = localFolderFrom(instrument.watchDirectory);

  // Each file counts once, so the conditions are the branches of one `case`.
  // Files that match none are left alone for another reason: gone from the PC,
  // or at the path of a file that is waiting to upload. Kept files are due,
  // because saving the setting starts a new version, and each gets another try.
  const saved = { updatedAt: now, version: instrument.version + 1 };
  const mayBeTried = and(uploadedByWatcherSql, mayBeTriedSql(saved, now));
  const group = sql<PreviewGroup | null>`case
    when ${and(inArray(files.status, [...PRE_UPLOAD_FILE_STATUSES]), onPcSql)} then 'not_uploaded'
    when not coalesce(${mayBeTried}, false) then null
    when ${files.localFolder} is null then 'folder_unknown'
    when ${files.localFolder} is distinct from ${folder}::text then 'folder_changed'
    when not ${waitingUploadAtPathSql(instrumentId)} then 'due'
  end`;
  const rows = await db
    .select({
      group,
      bytes: sql<number>`coalesce(sum(${files.sizeBytes}), 0)`.mapWith(Number),
      fileCount: count(),
      runCount: countDistinct(files.instrumentRunId),
    })
    .from(files)
    .innerJoin(instrumentRuns, eq(instrumentRuns.id, files.instrumentRunId))
    .where(
      and(
        eq(instrumentRuns.instrumentId, instrumentId),
        foundByWatcherSql,
        not(runActiveSinceSql(instrumentRuns.id, dueCutoff(days, now)))
      )
    )
    // The first column. Repeating the expression would number its parameters
    // differently, and Postgres wouldn't see that they are the same.
    .groupBy(sql`1`);

  const of = (name: PreviewGroup) => rows.find((row) => row.group === name);
  return {
    bytesDue: of("due")?.bytes ?? 0,
    filesDue: of("due")?.fileCount ?? 0,
    filesFolderChanged: of("folder_changed")?.fileCount ?? 0,
    filesFolderUnknown: of("folder_unknown")?.fileCount ?? 0,
    filesNotUploaded: of("not_uploaded")?.fileCount ?? 0,
    runsDue: of("due")?.runCount ?? 0,
    watchDirectory: instrument.watchDirectory,
  };
}
