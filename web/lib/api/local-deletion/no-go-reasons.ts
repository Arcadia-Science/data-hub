// Why the server doesn't let the watcher delete a file, as the confirm route
// answers it. Kept apart from `confirm.ts`, so the API schemas can load it
// without the database.

export const NO_GO_REASONS = [
  /** Every check passed, and nothing is deleted because this is a dry run. */
  "dry_run",
  /** The size or the checksum differs from the object in S3. */
  "changed",
  /** S3 couldn't confirm the object. */
  "s3_unverified",
  /** Another record for the same path is still waiting to upload. */
  "waiting_upload",
  /** The file wasn't uploaded from the folder the watcher runs. */
  "folder_mismatch",
  /** The policy changed, or the file is no longer due or listable. */
  "policy_changed",
] as const;

export type NoGoReason = (typeof NO_GO_REASONS)[number];
