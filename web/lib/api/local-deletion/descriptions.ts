// What the fields about a file's or a run's copy on the instrument PC mean. The
// REST schemas and the MCP output schemas both use these texts. Holds no
// schemas, so either can load it first (see `openapi/schemas/common.ts`).

export const FILE_LOCAL_COPY = {
  state:
    "What happened to the file's copy on the instrument PC. `deleted`: the watcher deleted it after Data Hub confirmed the same bytes in S3. `not_found`: the watcher looked for it and it wasn't there. `kept`: it was due to be deleted and was left alone, and the kept reason says why. Null when nobody has checked it, which doesn't promise that it is there. The file in Data Hub isn't affected.",
  keptReason:
    "Why the copy was left on the instrument PC. Set when the state is `kept`. `changed`: it isn't the same as the uploaded copy any more. `locked`: another program had it open. `read_only`: it is marked read-only. `unsafe_path`: its path leaves the watch folder or goes through a link. `s3_unverified`: Data Hub couldn't compare it with the uploaded copy, because S3 didn't show that copy or has no checksum for it. A kept file is tried again after the retention setting changes, and after a day for `locked` and for a copy that S3 didn't show.",
  stateAt:
    "When the state or the reason last changed. A file found on the PC again after it was gone has a null state and the time it was found.",
} as const;

export const RUN_LOCAL_COPY = {
  copy: "What became of the run's files on the instrument PC. It is about the raw files the watcher found in the run. Processed files and files deleted in Data Hub don't count.",
  state:
    "`deleted`: no file is left on the PC. `partly_deleted`: some are gone, and the others stay because they were kept, aren't uploaded, or are unchecked files that the watcher isn't going to delete. In both, the files that are gone were deleted by the watcher or weren't found, so check the counts. `folder_changed`: files stay because they came from a folder the watcher no longer runs. `kept`: every file on the PC is one the watcher kept. `overdue`: the run is due, and the watcher hasn't dealt with its files yet. `due`: the watcher will delete files on the date. `none`: nothing to report, for example because the instrument's retention is `off` or `dry_run` and the watcher never dealt with the run's files. `deleted`, `partly_deleted` and `kept` say what the watcher did, so they stay when retention is turned off. `folder_changed`, `overdue` and `due` need a watcher that deletes. When one of them fits, the run has that state even if some of its files are gone.",
  date: "When the last file left the PC (`deleted`, `partly_deleted`), or when the files are due to leave it (`due`, `overdue`). Null in the other states.",
  filesDeleted: "Files the watcher deleted from the PC.",
  filesNotFound:
    "Files the watcher looked for on the PC and didn't find. It didn't delete these.",
  filesKept: "Files that were due and were left on the PC.",
  filesNotUploaded:
    "Files that stay on the PC because they aren't uploaded. The watcher never deletes these. Files whose upload failed because they weren't on the PC (`folder_missing`, `file_missing`) don't count.",
  filesUnchecked:
    "Uploaded files whose local state is null: the watcher hasn't deleted them, kept them, or found them missing. A dry run leaves the state null, so files that only a dry run checked count here too. The watcher deletes them only in the states `due` and `overdue`, and then only the ones from the folder it runs.",
} as const;
