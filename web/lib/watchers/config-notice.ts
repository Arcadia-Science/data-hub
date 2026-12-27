// The one notice at the top of a watcher's Settings tab, and when the watcher
// picks up a saved change. No database imports, so the page and its tests
// share one definition.

import { type Actor, actorDisplayName } from "@/lib/api/actor";
import type { WatcherConfigState } from "@/lib/api/watcher-config/revisions";
import {
  type EffectiveStatus,
  isNoSettingsReason,
  isSettingsUnavailableReason,
} from "@/lib/api/watcher-status";
import {
  deriveConfigState,
  type InstrumentWatcherConfigState,
} from "@/lib/instruments/connection";

export type ConfigNoticeKind = Extract<
  InstrumentWatcherConfigState,
  "pending" | "rejected" | "edited_on_pc"
>;

/**
 * The notice for the latest settings state, or null when there is nothing to
 * say. `latestStatus` is the status of the current revision (the newest one
 * that wasn't superseded), and `pcEditAwaitingRestart` is true while an edit
 * made on the PC waits for the watcher to restart. Applied shows no notice.
 */
export function configNoticeKind(
  latestStatus: "pending" | "applied" | "rejected" | "superseded" | null,
  pcEditAwaitingRestart: boolean
): ConfigNoticeKind | null {
  const state = deriveConfigState(latestStatus, pcEditAwaitingRestart);
  return state === "pending" || state === "rejected" || state === "edited_on_pc"
    ? state
    : null;
}

/**
 * Whether the watcher runs settings that Data Hub refused. Such a watcher
 * (1.5.0 and later) reports no applied revision, and the `config.yaml` it
 * pushed before it moved its settings out of the file can't be read, so Data
 * Hub can't show what it runs. A watcher that waits because it has no settings,
 * or couldn't load them, reports no revision either, but it runs nothing.
 */
export function runsRefusedSettings(
  state: Pick<
    WatcherConfigState,
    "reportedProblem" | "running" | "settingsOnServer"
  >,
  statusReason: string | null
): boolean {
  return (
    state.settingsOnServer &&
    state.running === null &&
    state.reportedProblem !== null &&
    !isNoSettingsReason(statusReason) &&
    !isSettingsUnavailableReason(statusReason)
  );
}

/**
 * When a watcher picks up a saved change, as a phrase to end a sentence such
 * as "The watcher applies it {phrase}." The watcher learns of a change from its
 * heartbeat reply, so only one that is heartbeating gets "within about a
 * minute": `watching`, and `waiting` (watch folder missing), which still checks
 * in. A `registered`, `stopped` (including a restart) or `stale` watcher gets
 * "when it next checks in". A `watching` or `waiting` watcher whose last
 * heartbeat is old already reads `stale`, so no time check is needed here.
 */
export function changePickupTime(status: EffectiveStatus): string {
  return status === "watching" || status === "waiting"
    ? "within about a minute"
    : "when it next checks in";
}

/**
 * The watcher's reason for rejecting a change, ready to follow "saved {time}:"
 * and to be followed by a full stop. Empty when it gave none. Trailing full
 * stops and spaces are dropped so the sentence doesn't end in "..".
 */
export function rejectionReasonText(reason: string | null): string {
  return (reason ?? "").trim().replace(/[.\s]+$/, "");
}

/**
 * Who saved a pending change, for "{who} saved a change {time}". A change sent
 * from the instrument PC (watcher 1.5.0 and later) is "Someone at the
 * instrument PC": it carries the watcher's token, whose name says nothing
 * about who sat at the PC. Otherwise "You" when the viewer saved it, else the
 * person's or token's name, and "Someone" when no one was recorded.
 */
export function pendingChangeAuthor(
  revision: { source: "web" | "pc"; createdBy: Actor | null },
  viewerUserId: string
): string {
  if (revision.source === "pc") {
    return "Someone at the instrument PC";
  }
  const savedBy = revision.createdBy;
  if (!savedBy) {
    return "Someone";
  }
  if (savedBy.kind === "user" && savedBy.user.userId === viewerUserId) {
    return "You";
  }
  return actorDisplayName(savedBy);
}
