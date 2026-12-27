import { describe, expect, it } from "vitest";
import {
  assertRevisionTransition,
  isRevisionTransitionAllowed,
  NEW_REVISION_SOURCE,
  REVISION_EVENTS,
  REVISION_STATUSES,
  REVISION_TRANSITIONS,
  type RevisionEvent,
  type RevisionStatus,
  revisionStatusesMovableTo,
} from "@/lib/api/watcher-config/revision-transitions";

// The table in plain words, written out separately from the module so a
// change to either one fails here.
const ALLOWED: [RevisionStatus | null, RevisionEvent, RevisionStatus][] = [
  [null, "web_save", "pending"],
  [null, "pc_save", "pending"],
  [null, "legacy_push", "applied"],
  [null, "legacy_push", "superseded"],
  ["pending", "watcher_applied", "applied"],
  ["pending", "watcher_rejected", "rejected"],
  ["pending", "newer_revision", "superseded"],
  ["pending", "legacy_push", "superseded"],
  ["pending", "legacy_push", "applied"],
  ["applied", "watcher_applied", "applied"],
  ["rejected", "watcher_rejected", "rejected"],
];

const key = (from: RevisionStatus | null, event: string, to: string) =>
  `${from ?? "(none)"} --${event}--> ${to}`;

const allowedKeys = new Set(ALLOWED.map(([f, e, t]) => key(f, e, t)));

const everyMove = [null, ...REVISION_STATUSES].flatMap((from) =>
  REVISION_EVENTS.flatMap((event) =>
    REVISION_STATUSES.map((to) => [from, event, to] as const)
  )
);

describe("config revision transitions", () => {
  it("has exactly the moves in the plan's table", () => {
    expect(
      new Set(REVISION_TRANSITIONS.map((t) => key(t.from, t.event, t.to)))
    ).toEqual(allowedKeys);
  });

  it.each(ALLOWED)("allows %s --%s--> %s", (from, event, to) => {
    expect(isRevisionTransitionAllowed(from, event, to)).toBe(true);
    expect(() => assertRevisionTransition(from, event, to)).not.toThrow();
  });

  it.each(
    everyMove.filter(
      ([from, event, to]) => !allowedKeys.has(key(from, event, to))
    )
  )("refuses %s --%s--> %s", (from, event, to) => {
    expect(isRevisionTransitionAllowed(from, event, to)).toBe(false);
    expect(() => assertRevisionTransition(from, event, to)).toThrow(
      /can't move/
    );
  });

  it("never moves a superseded revision", () => {
    for (const event of REVISION_EVENTS) {
      for (const to of REVISION_STATUSES) {
        expect(isRevisionTransitionAllowed("superseded", event, to)).toBe(
          false
        );
      }
    }
  });

  it("lets only a pending revision be superseded by a newer one", () => {
    expect(revisionStatusesMovableTo("newer_revision", "superseded")).toEqual([
      "pending",
    ]);
    expect(revisionStatusesMovableTo("legacy_push", "superseded")).toEqual([
      "pending",
    ]);
    expect(revisionStatusesMovableTo("web_save", "pending")).toEqual([]);
  });

  it("gives a new revision the source of the event that made it", () => {
    expect(NEW_REVISION_SOURCE).toEqual({
      web_save: "web",
      pc_save: "pc",
      legacy_push: "pc",
    });
  });
});
