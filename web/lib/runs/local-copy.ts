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
//   partly_deleted   Some are gone, and none of `folder_changed`, `overdue` and
//                    `due` fits. Each of the others was kept, isn't uploaded,
//                    or is an unchecked one the watcher isn't going to delete.
//   folder_changed   The watcher deletes files, but the uploaded ones left on
//                    the PC came from a folder it no longer runs.
//   kept             Every file left on the PC is one the watcher kept.
//   overdue          The run is due, and files wait for the watcher to delete
//                    them.
//   due              The watcher will delete files once the date has passed.
//   none             Anything else. That covers a run the watcher hasn't
//                    touched in `off` or `dry_run` or with a watcher that can't
//                    delete, and a run with no files from the PC.
//
// `deleted`, `partly_deleted` and `kept` say what the watcher did, so they don't
// need the mode `delete`. `folder_changed`, `overdue` and `due` say what it is
// about to do, so they need a watcher that deletes. A run that is partly deleted
// gets one of those three while it fits.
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
  /**
   * Uploaded files whose `local_state` is null. A dry run leaves it null, so
   * files that only a dry run checked are in here too. In `due` and `overdue`
   * the watcher will delete the ones from the folder it runs, and in the other
   * states none.
   */
  filesUnchecked: number;
  state: LocalCopyState;
}

export interface LocalCopyInput extends LocalCopyCounts {
  /** When the run's files are due. Null when nothing says when. */
  dueAt: Date | null;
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
    leftAt,
    now,
    untouched,
    watcherDeletes,
  } = input;
  const filesUnchecked =
    untouched.otherFolder + untouched.runningFolder + untouched.unknownFolder;
  const inState = (
    state: LocalCopyState,
    date: Date | null = null
  ): LocalCopy => ({
    date,
    filesDeleted,
    filesKept,
    filesNotFound,
    filesNotUploaded,
    filesUnchecked,
    state,
  });

  const gone = filesDeleted + filesNotFound;
  // A run whose date has come is due, as in `runActiveSinceSql`.
  const isDue = dueAt !== null && dueAt <= now;
  // What the watcher is about to do with the unchecked files, if anything.
  const willDelete =
    watcherDeletes && dueAt !== null && untouched.runningFolder > 0;
  const leavesForFolder =
    watcherDeletes &&
    untouched.otherFolder > 0 &&
    untouched.runningFolder === 0;

  // Unchecked files don't stand in the way when the watcher has no plans for
  // them: after a change to `off`, say, with half of a run deleted.
  if (gone > 0 && !(willDelete || leavesForFolder)) {
    return filesKept + filesNotUploaded + filesUnchecked === 0
      ? inState("deleted", leftAt)
      : inState("partly_deleted", leftAt);
  }
  if (leavesForFolder) {
    return inState("folder_changed");
  }
  // No file is gone when this fits: a run with one that is gone gets this far
  // only with unchecked files.
  if (filesKept > 0 && filesNotUploaded + filesUnchecked === 0) {
    return inState("kept");
  }
  if (willDelete) {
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
      return `${gone} the PC ${formatDate(date)}, except ${countOf(copy.filesKept + copy.filesNotUploaded + copy.filesUnchecked, "file")}`;
    case "overdue":
      return `Due to leave the PC ${formatDate(date)}`;
    case "due":
      return `Leaves the PC ${formatDate(date)}`;
    default:
      return null;
  }
}
