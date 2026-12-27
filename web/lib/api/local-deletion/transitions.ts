// The allowed changes of `files.local_state`, what happened to the copy of a
// file on the instrument PC. Every write that changes it checks this table
// first, so the rules live in one place instead of in each writer.
//
// Null means nobody has checked the copy since the file was last reported.
//
//   Go:         null → null            the server tells the watcher to delete
//               kept → kept            the copy (`confirm_go`). The state
//                                      waits for the result, and only
//                                      `local_confirmed_at` is set.
//   Refused:    null → kept            the server compared the copy with S3 and
//               kept → kept            it differs (`confirm_changed`), or S3
//                                      couldn't confirm the file
//                                      (`s3_unverified`)
//   Result:     null → deleted         the watcher deleted the copy. Needs an
//               kept → deleted         earlier go for this file.
//               not_found → deleted
//               null → not_found       the watcher found no file there. Needs
//               kept → not_found       the result to name the file's own
//                                      `local_folder`.
//               null → deleted         the same report, when a go was given in
//               kept → deleted         the last day: the watcher deleted the
//                                      copy and stopped before it could say so
//               null → kept            the watcher left the copy alone. A kept
//               kept → kept            file can get another reason.
//   Came back:  deleted → null         the same file is reported at its path
//               not_found → null       again. A `deleted` file needs the same
//                                      size and creation time, both known. For
//                                      a `not_found` one, an unknown value is
//                                      not a difference (`isSameAsFreed` in
//                                      `run-file-identity.ts`).
//   Repeat:     deleted → deleted      the same result is reported again, for
//               not_found → not_found  example after a lost reply. Nothing
//               kept → kept            changes, so nothing is logged or
//                                      counted.
//
// Every other move is refused. A late result can't move a file that is already
// gone from the PC back to `kept`, and only the file itself turning up again
// makes it `null`.
//
// A kept file gets another try when its retry time has passed, or once the
// retention setting has a new version (`keptUntil` and `isKeptFileDue`).

import type { SavedRetentionPolicy } from "@/lib/api/local-deletion/policy";
import type { files } from "@/lib/db/schema";
import type { NotDeletedReason } from "@/lib/watchers/local-retention";

export type LocalState = NonNullable<(typeof files.$inferSelect)["localState"]>;
export type LocalKeptReason = NonNullable<
  (typeof files.$inferSelect)["localKeptReason"]
>;

export const LOCAL_STATES = [
  "deleted",
  "not_found",
  "kept",
] as const satisfies readonly LocalState[];

export const LOCAL_STATE_EVENTS = [
  /** The server confirmed the copy matches S3 and told the watcher to delete it. */
  "confirm_go",
  /** The server compared the copy with S3 and they differ. */
  "confirm_changed",
  /** The server asked S3 about the file and S3 couldn't confirm it. */
  "s3_unverified",
  /** The watcher reports it deleted the copy. */
  "watcher_deleted",
  /** The watcher reports there is no file at the path. */
  "watcher_not_found",
  /** The watcher reports it left the copy alone. */
  "watcher_kept",
  /** A watcher reports the same file at the path (`isSameAsFreed`). */
  "same_file_reported",
] as const;

export type LocalStateEvent = (typeof LOCAL_STATE_EVENTS)[number];

interface Transition {
  event: LocalStateEvent;
  from: LocalState | null;
  to: LocalState | null;
}

export const LOCAL_STATE_TRANSITIONS: readonly Transition[] = [
  { from: null, event: "confirm_go", to: null },
  { from: "kept", event: "confirm_go", to: "kept" },
  { from: null, event: "confirm_changed", to: "kept" },
  { from: "kept", event: "confirm_changed", to: "kept" },
  { from: null, event: "s3_unverified", to: "kept" },
  { from: "kept", event: "s3_unverified", to: "kept" },
  { from: null, event: "watcher_deleted", to: "deleted" },
  { from: "kept", event: "watcher_deleted", to: "deleted" },
  { from: "not_found", event: "watcher_deleted", to: "deleted" },
  { from: null, event: "watcher_not_found", to: "not_found" },
  { from: "kept", event: "watcher_not_found", to: "not_found" },
  { from: null, event: "watcher_not_found", to: "deleted" },
  { from: "kept", event: "watcher_not_found", to: "deleted" },
  { from: null, event: "watcher_kept", to: "kept" },
  // Another reason, or a repeat of the same one.
  { from: "kept", event: "watcher_kept", to: "kept" },
  { from: "deleted", event: "same_file_reported", to: null },
  { from: "not_found", event: "same_file_reported", to: null },
  { from: "deleted", event: "watcher_deleted", to: "deleted" },
  // A repeated "not found" that was recorded as `deleted` because of a go.
  { from: "deleted", event: "watcher_not_found", to: "deleted" },
  { from: "not_found", event: "watcher_not_found", to: "not_found" },
];

/** The reasons each event that keeps a file can give. */
export const KEPT_REASONS_BY_EVENT = {
  confirm_changed: ["changed"],
  s3_unverified: ["s3_unverified"],
  watcher_kept: ["locked", "read_only", "unsafe_path"],
} as const satisfies Partial<
  Record<LocalStateEvent, readonly LocalKeptReason[]>
>;

/**
 * Why a file was kept, as the counts tell it: its `local_kept_reason`, except
 * that `s3_no_checksum` stands apart from the rest of `s3_unverified`.
 */
export type KeptOutcome = Exclude<NotDeletedReason, "not_found">;

const RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

// What can pass on its own, so the file is tried again a day later. The others
// need someone to act: to clear a read-only flag, put a file back as it was, or
// store the object again with a checksum. Trying those every day would read the
// same files over and over.
const RETRIED_KEPT_OUTCOMES: readonly KeptOutcome[] = [
  "locked",
  "s3_unverified",
];

/**
 * The columns that say when a file kept now is tried again: a retry time, or the
 * version of the setting it was kept under, and not both. The version goes in
 * `local_checked_version`, which leaves the file out of every list for that
 * version, so with it the retry time would never come. A dry run does write that
 * version on a file with a retry time, for the same effect: it checks the file
 * once.
 */
export function keptUntil(
  outcome: KeptOutcome,
  policyVersion: number,
  now: Date
): Pick<typeof files.$inferSelect, "localCheckedVersion" | "localRetryAfter"> {
  return RETRIED_KEPT_OUTCOMES.includes(outcome)
    ? {
        localCheckedVersion: null,
        localRetryAfter: new Date(now.getTime() + RETRY_AFTER_MS),
      }
    : { localCheckedVersion: policyVersion, localRetryAfter: null };
}

/**
 * A kept file may be tried again when its retry time is at this moment or
 * earlier: now, or a day after the setting last changed. A retry time is always
 * a day after the last try, so the second one means that the file was last tried
 * under an earlier version.
 */
export function retryCutoff(
  policy: Pick<SavedRetentionPolicy, "updatedAt">,
  now: Date
): Date {
  const forVersion = policy.updatedAt
    ? policy.updatedAt.getTime() + RETRY_AFTER_MS
    : 0;
  return new Date(Math.max(now.getTime(), forVersion));
}

/**
 * Whether a kept file may be tried again. `mayBeTriedSql` in `conditions.ts` is
 * the same rule for queries.
 */
export function isKeptFileDue(
  file: Pick<
    typeof files.$inferSelect,
    "localCheckedVersion" | "localRetryAfter"
  >,
  policy: Pick<SavedRetentionPolicy, "updatedAt" | "version">,
  now: Date
): boolean {
  return file.localRetryAfter === null
    ? (file.localCheckedVersion ?? 0) < policy.version
    : file.localRetryAfter <= retryCutoff(policy, now);
}

/** The states of a file that is no longer on the instrument PC. */
export const GONE_LOCAL_STATES = [
  "deleted",
  "not_found",
] as const satisfies readonly LocalState[];

/**
 * Whether a file with this state is gone from the instrument PC. Such a file
 * holds its path only against the same file (see `run-file-identity.ts`).
 */
export function isGoneFromPc(state: LocalState | null | undefined): boolean {
  return GONE_LOCAL_STATES.some((gone) => gone === state);
}

export function isLocalStateTransitionAllowed(
  from: LocalState | null,
  event: LocalStateEvent,
  to: LocalState | null
): boolean {
  return LOCAL_STATE_TRANSITIONS.some(
    (t) => t.from === from && t.event === event && t.to === to
  );
}

/**
 * Throws when the table doesn't allow the move. For writers that already
 * checked the file's state themselves, so a throw means a bug in the writer.
 */
export function assertLocalStateTransition(
  from: LocalState | null,
  event: LocalStateEvent,
  to: LocalState | null
): void {
  if (!isLocalStateTransitionAllowed(from, event, to)) {
    throw new Error(
      `A file's PC copy can't move from ${from ?? "(null)"} to ${to ?? "(null)"} on ${event}`
    );
  }
}

/**
 * The states this event may move to `to`, for writers that update every
 * matching file in one statement. The list can hold null, which SQL's `in`
 * never matches, so build the condition with `localStateMayMoveSql`.
 */
export function localStatesMovableTo(
  event: LocalStateEvent,
  to: LocalState | null
): (LocalState | null)[] {
  return LOCAL_STATE_TRANSITIONS.flatMap((t) =>
    t.event === event && t.to === to ? [t.from] : []
  );
}
