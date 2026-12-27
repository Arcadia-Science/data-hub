// What became of a run's files on the instrument PC, as one state for the whole
// run. It is worked out from the run's files, the instrument's retention setting
// and its watcher (`getRunLocalCopy` in `lib/api/local-deletion/run-copy.ts`),
// and never stored. The run page, the REST API and the MCP tools all show it.
// Client-safe.

import { countOf } from "@/lib/watchers/local-retention";

// In order of precedence: a run gets the first state that fits it.
//
//   deleted          Every file the watcher found in the run is gone from the
//                    PC.
//   partly_deleted   Some are gone, and none of the others will follow: each
//                    was kept, or isn't uploaded.
//   folder_changed   The watcher deletes files, but the uploaded ones left on
//                    the PC came from a folder it no longer runs.
//   kept             The run is due in the mode `delete`, and every file left on
//                    the PC was kept.
//   overdue          The run is due, and files wait for the watcher to delete
//                    them.
//   due              The watcher will delete files once the date has passed.
//   none             Anything else. That covers `off` and `dry_run`, a watcher
//                    that can't delete, and a run with no files from the PC.
export const LOCAL_COPY_STATES = [
  "deleted",
  "partly_deleted",
  "folder_changed",
  "kept",
  "overdue",
  "due",
  "none",
] as const;

export type LocalCopyState = (typeof LOCAL_COPY_STATES)[number];

/**
 * How many of the run's files are gone from the PC, or stay on it. Files that are
 * deleted in Data Hub aren't counted.
 */
export interface LocalCopyCounts {
  /** The watcher deleted them. */
  filesDeleted: number;
  /** On the PC because the watcher left them there (`local_kept_reason`). */
  filesKept: number;
  /** The watcher looked for them and there was no file. Gone, like deleted. */
  filesNotFound: number;
  /**
   * On the PC because they aren't uploaded. These are never deleted. Leaves out
   * a file whose upload failed because it wasn't on the PC.
   */
  filesNotUploaded: number;
}

export interface LocalCopy extends LocalCopyCounts {
  /**
   * When the last file left the PC (`deleted`, `partly_deleted`), or when the
   * run's files are due to leave it (`due`, `overdue`). Null in other states.
   */
  date: Date | null;
  state: LocalCopyState;
}

export interface LocalCopyInput extends LocalCopyCounts {
  /** When the run's files are due. Null when nothing says when. */
  dueAt: Date | null;
  /** The mode is `delete`. */
  isDeleteMode: boolean;
  /** When the last file left the PC. Null when none has. */
  leftAt: Date | null;
  now: Date;
  /**
   * Uploaded files that nobody has dealt with, by where they came from. Those
   * from `runningFolder` are the ones the watcher will delete.
   */
  untouched: {
    otherFolder: number;
    runningFolder: number;
    unknownFolder: number;
  };
  /**
   * The instrument's watcher deletes files: it is attached, new enough, in the
   * mode `delete`, and not limited to dry runs by its environment.
   */
  watcherDeletes: boolean;
}

export function deriveLocalCopy(input: LocalCopyInput): LocalCopy {
  const {
    dueAt,
    filesDeleted,
    filesKept,
    filesNotFound,
    filesNotUploaded,
    isDeleteMode,
    leftAt,
    now,
    untouched,
    watcherDeletes,
  } = input;
  const inState = (
    state: LocalCopyState,
    date: Date | null = null
  ): LocalCopy => ({
    date,
    filesDeleted,
    filesKept,
    filesNotFound,
    filesNotUploaded,
    state,
  });

  const gone = filesDeleted + filesNotFound;
  const allUntouched =
    untouched.otherFolder + untouched.runningFolder + untouched.unknownFolder;
  // A run whose date has come is due, as in `runActiveSinceSql`.
  const isDue = dueAt !== null && dueAt <= now;

  if (gone > 0 && allUntouched === 0) {
    return filesKept + filesNotUploaded === 0
      ? inState("deleted", leftAt)
      : inState("partly_deleted", leftAt);
  }
  if (
    watcherDeletes &&
    untouched.otherFolder > 0 &&
    untouched.runningFolder === 0
  ) {
    return inState("folder_changed");
  }
  if (
    isDeleteMode &&
    isDue &&
    filesKept > 0 &&
    filesNotUploaded + allUntouched === 0
  ) {
    return inState("kept");
  }
  if (watcherDeletes && dueAt !== null && untouched.runningFolder > 0) {
    return inState(isDue ? "overdue" : "due", dueAt);
  }
  return inState("none");
}

/**
 * The run page's line about the PC copy, or null for a run with nothing to say.
 * Files that are gone read as deleted only when the watcher deleted one of
 * them. Otherwise someone cleared the folder, or the files are in another one.
 */
export function localCopyText(
  copy: LocalCopy,
  formatDate: (date: Date) => string
): string | null {
  const { date, state } = copy;
  if (state === "folder_changed") {
    return "Kept on the PC: watch folder changed";
  }
  if (state === "kept") {
    return `Kept on the PC: ${countOf(copy.filesKept, "file")}`;
  }
  if (date === null) {
    return null;
  }
  const gone = copy.filesDeleted > 0 ? "Deleted from" : "Not found on";
  switch (state) {
    case "deleted":
      return `${gone} the PC ${formatDate(date)}`;
    case "partly_deleted":
      return `${gone} the PC ${formatDate(date)}, except ${countOf(copy.filesKept + copy.filesNotUploaded, "file")}`;
    case "overdue":
      return `Due to leave the PC ${formatDate(date)}`;
    case "due":
      return `Leaves the PC ${formatDate(date)}`;
    default:
      return null;
  }
}
