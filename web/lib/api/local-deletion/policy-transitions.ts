// The allowed changes of an instrument's retention mode
// (`instruments.local_retention_mode`): whether the watcher deletes uploaded
// files from the instrument PC once their run has been quiet for a number of
// days.
//
//   An admin:    any mode → any mode   a change of the days alone keeps the
//                                      mode
//   A new
//   watcher:     delete → dry_run      a watcher registers for the instrument.
//                                      A new registration is where a wrong
//                                      folder or a half-copied drive is most
//                                      likely, so an admin looks at a dry run
//                                      before anything is deleted again. The
//                                      days stay. `off` and `dry_run` are left
//                                      alone.
//
// Every change also raises `local_retention_version`. The writers are in
// `policy.ts`.

import type { instruments } from "@/lib/db/schema";

export type RetentionMode =
  (typeof instruments.$inferSelect)["localRetentionMode"];

export const RETENTION_MODES = [
  "off",
  "dry_run",
  "delete",
] as const satisfies readonly RetentionMode[];

export const RETENTION_DAYS_RANGE = { min: 1, max: 365 } as const;

export const RETENTION_EVENTS = [
  /** An admin saves the setting. */
  "admin_change",
  /** A watcher registers for the instrument. */
  "new_registration",
] as const;

export type RetentionEvent = (typeof RETENTION_EVENTS)[number];

interface Transition {
  event: RetentionEvent;
  from: RetentionMode;
  to: RetentionMode;
}

export const RETENTION_TRANSITIONS: readonly Transition[] = [
  { from: "off", event: "admin_change", to: "off" },
  { from: "off", event: "admin_change", to: "dry_run" },
  { from: "off", event: "admin_change", to: "delete" },
  { from: "dry_run", event: "admin_change", to: "off" },
  { from: "dry_run", event: "admin_change", to: "dry_run" },
  { from: "dry_run", event: "admin_change", to: "delete" },
  { from: "delete", event: "admin_change", to: "off" },
  { from: "delete", event: "admin_change", to: "dry_run" },
  { from: "delete", event: "admin_change", to: "delete" },
  { from: "delete", event: "new_registration", to: "dry_run" },
];

/** The modes this event may move to `to`. */
export function retentionModesMovableTo(
  event: RetentionEvent,
  to: RetentionMode
): RetentionMode[] {
  return RETENTION_TRANSITIONS.flatMap((t) =>
    t.event === event && t.to === to ? [t.from] : []
  );
}

/**
 * Throws when the table doesn't allow the move, which means a bug in the
 * writer.
 */
export function assertRetentionTransition(
  from: RetentionMode,
  event: RetentionEvent,
  to: RetentionMode
): void {
  if (!retentionModesMovableTo(event, to).includes(from)) {
    throw new Error(`Retention can't move from ${from} to ${to} on ${event}`);
  }
}

/**
 * The mode a watcher is told: the instrument's mode, or `off` for a watcher
 * that doesn't have the feature. A watcher outside production lowers `delete`
 * to `dry_run` itself.
 */
export function effectiveRetentionMode(
  mode: RetentionMode,
  watcherSupportsDeletion: boolean
): RetentionMode {
  return watcherSupportsDeletion ? mode : "off";
}
