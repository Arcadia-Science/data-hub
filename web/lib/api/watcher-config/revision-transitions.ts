// The allowed status changes of one watcher config revision. Every write that
// creates a revision or changes its status checks this table first, so the
// rules live in one place instead of in each writer.
//
//   Created:   (none) → pending      admin save from the web app, REST or MCP
//                                    (source `web`)
//              (none) → pending      save from the instrument PC through
//                                    `POST …/config-revisions/from-pc`
//                                    (source `pc`)
//              (none) → applied      legacy `config.yaml` push from a 1.4.x
//              (none) → superseded   watcher (source `pc`)
//   Result:    pending → applied     the watcher reports it applied it
//              pending → rejected    the watcher reports it rejected it
//   Replaced:  pending → superseded  a newer revision is saved, from any
//                                    source, before the watcher applied it
//   Legacy:    pending → superseded  a 1.4.x watcher pushes a newer PC edit
//              pending → applied     a 1.4.x watcher pushes the pending
//                                    settings, or an edit based on them
//   Repeat:    applied → applied     the same result is reported again, for
//              rejected → rejected   example after a lost reply. Nothing
//                                    changes.
//
// Every other move is refused. `superseded` is final. The legacy rows go when
// `PUT /watchers/:id/config` is removed, once every watcher runs 1.5.0.

import type { watcherConfigRevisions } from "@/lib/db/schema";

export type RevisionStatus =
  (typeof watcherConfigRevisions.$inferSelect)["status"];
export type RevisionSource =
  (typeof watcherConfigRevisions.$inferSelect)["source"];

export const REVISION_STATUSES = [
  "pending",
  "applied",
  "rejected",
  "superseded",
] as const satisfies readonly RevisionStatus[];

export const REVISION_EVENTS = [
  /** An admin saves a change in the web app, the REST API or MCP. */
  "web_save",
  /** The watcher sends a change made on the instrument PC. */
  "pc_save",
  /** A 1.4.x watcher pushes its `config.yaml` (`PUT /watchers/:id/config`). */
  "legacy_push",
  /** The watcher reports it applied the revision. */
  "watcher_applied",
  /** The watcher reports it rejected the revision. */
  "watcher_rejected",
  /** A newer revision is saved before the watcher applied this one. */
  "newer_revision",
] as const;

export type RevisionEvent = (typeof REVISION_EVENTS)[number];

interface Transition {
  event: RevisionEvent;
  /** Null for a revision that doesn't exist yet. */
  from: RevisionStatus | null;
  to: RevisionStatus;
}

export const REVISION_TRANSITIONS: readonly Transition[] = [
  { from: null, event: "web_save", to: "pending" },
  { from: null, event: "pc_save", to: "pending" },
  { from: null, event: "legacy_push", to: "applied" },
  { from: null, event: "legacy_push", to: "superseded" },
  { from: "pending", event: "watcher_applied", to: "applied" },
  { from: "pending", event: "watcher_rejected", to: "rejected" },
  { from: "pending", event: "newer_revision", to: "superseded" },
  { from: "pending", event: "legacy_push", to: "superseded" },
  { from: "pending", event: "legacy_push", to: "applied" },
  { from: "applied", event: "watcher_applied", to: "applied" },
  { from: "rejected", event: "watcher_rejected", to: "rejected" },
];

/** The source a new revision gets from the event that creates it. */
export const NEW_REVISION_SOURCE = {
  web_save: "web",
  pc_save: "pc",
  legacy_push: "pc",
} as const satisfies Partial<Record<RevisionEvent, RevisionSource>>;

export type NewRevisionEvent = keyof typeof NEW_REVISION_SOURCE;

export function isRevisionTransitionAllowed(
  from: RevisionStatus | null,
  event: RevisionEvent,
  to: RevisionStatus
): boolean {
  return REVISION_TRANSITIONS.some(
    (t) => t.from === from && t.event === event && t.to === to
  );
}

/**
 * Throws when the table doesn't allow the move. For writers that already
 * checked the revision's status themselves, so a throw means a bug in the
 * writer.
 */
export function assertRevisionTransition(
  from: RevisionStatus | null,
  event: RevisionEvent,
  to: RevisionStatus
): void {
  if (!isRevisionTransitionAllowed(from, event, to)) {
    throw new Error(
      `Config revision can't move from ${from ?? "(none)"} to ${to} on ${event}`
    );
  }
}

/**
 * The statuses of existing revisions that this event may move to `to`, for
 * writers that update every matching revision in one statement.
 */
export function revisionStatusesMovableTo(
  event: RevisionEvent,
  to: RevisionStatus
): RevisionStatus[] {
  return REVISION_TRANSITIONS.flatMap((t) =>
    t.event === event && t.to === to && t.from !== null ? [t.from] : []
  );
}
