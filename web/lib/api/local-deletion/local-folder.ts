// Reads the watch folder a watcher states in a request (`watch_directory`). It
// is the folder the watcher is running, the same text in its heartbeat, its
// upload requests and its deletion requests. The watcher resolves it when it
// loads its settings, so it can differ from the folder in the settings: a mapped
// drive can come through as a UNC path.
//
// The field is only a note about where a file came from, so nothing it holds
// may fail an upload or a heartbeat. The request schemas accept any value, and
// one that can't be used reads as unknown here.

import {
  isAbsoluteWatchPath,
  normalizeWatchPath,
  WATCH_DIRECTORY_MAX_LENGTH,
} from "@/lib/api/watcher-config/settings";

/**
 * The folder as the watcher gave it, or null when the value isn't a folder:
 * missing, not text, blank, longer than a watcher setting may be, or with a
 * null character, which Postgres can't store.
 */
export function watchDirectoryFrom(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value.length > WATCH_DIRECTORY_MAX_LENGTH ||
    value.includes("\u0000")
  ) {
    return null;
  }
  return value;
}

/**
 * The folder in the form `files.local_folder` stores, or null when it is
 * unknown. Two folders are the same when these are equal, so a query can compare
 * them with plain equality. A path that isn't absolute doesn't say which folder
 * it is, so it reads as unknown.
 */
export function localFolderFrom(value: unknown): string | null {
  const directory = watchDirectoryFrom(value);
  return directory !== null && isAbsoluteWatchPath(directory)
    ? normalizeWatchPath(directory)
    : null;
}
