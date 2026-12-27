import { describe, expect, it } from "vitest";
import {
  assertLocalStateTransition,
  GONE_LOCAL_STATES,
  isGoneFromPc,
  isKeptFileDue,
  isLocalStateTransitionAllowed,
  KEPT_REASONS_BY_EVENT,
  type KeptOutcome,
  keptUntil,
  LOCAL_STATE_EVENTS,
  LOCAL_STATE_TRANSITIONS,
  LOCAL_STATES,
  type LocalState,
  type LocalStateEvent,
  localStatesMovableTo,
} from "@/lib/api/local-deletion/transitions";
import { fileLocalKeptReasonEnum, fileLocalStateEnum } from "@/lib/db/schema";

type State = LocalState | null;

// The table in plain words, written out separately from the module so a
// change to either one fails here.
const ALLOWED: [State, LocalStateEvent, State][] = [
  [null, "confirm_go", null],
  ["kept", "confirm_go", "kept"],
  [null, "confirm_changed", "kept"],
  ["kept", "confirm_changed", "kept"],
  [null, "s3_unverified", "kept"],
  ["kept", "s3_unverified", "kept"],
  [null, "watcher_deleted", "deleted"],
  ["kept", "watcher_deleted", "deleted"],
  ["not_found", "watcher_deleted", "deleted"],
  [null, "watcher_not_found", "not_found"],
  ["kept", "watcher_not_found", "not_found"],
  [null, "watcher_not_found", "deleted"],
  ["kept", "watcher_not_found", "deleted"],
  [null, "watcher_kept", "kept"],
  ["kept", "watcher_kept", "kept"],
  ["deleted", "same_file_reported", null],
  ["not_found", "same_file_reported", null],
  ["deleted", "watcher_deleted", "deleted"],
  ["deleted", "watcher_not_found", "deleted"],
  ["not_found", "watcher_not_found", "not_found"],
];

const key = (from: State, event: string, to: State) =>
  `${from ?? "(null)"} --${event}--> ${to ?? "(null)"}`;

const allowedKeys = new Set(ALLOWED.map(([f, e, t]) => key(f, e, t)));

const everyState: State[] = [null, ...LOCAL_STATES];
const everyMove = everyState.flatMap((from) =>
  LOCAL_STATE_EVENTS.flatMap((event) =>
    everyState.map((to) => [from, event, to] as const)
  )
);

describe("local state transitions", () => {
  it("has exactly the moves in the plan's table", () => {
    expect(LOCAL_STATE_TRANSITIONS).toHaveLength(ALLOWED.length);
    expect(
      new Set(LOCAL_STATE_TRANSITIONS.map((t) => key(t.from, t.event, t.to)))
    ).toEqual(allowedKeys);
  });

  it("covers every state the database can hold", () => {
    expect([...LOCAL_STATES].sort()).toEqual(
      [...fileLocalStateEnum.enumValues].sort()
    );
  });

  it.each(ALLOWED)("allows %s --%s--> %s", (from, event, to) => {
    expect(isLocalStateTransitionAllowed(from, event, to)).toBe(true);
    expect(() => assertLocalStateTransition(from, event, to)).not.toThrow();
  });

  it.each(
    everyMove.filter(
      ([from, event, to]) => !allowedKeys.has(key(from, event, to))
    )
  )("refuses %s --%s--> %s", (from, event, to) => {
    expect(isLocalStateTransitionAllowed(from, event, to)).toBe(false);
    expect(() => assertLocalStateTransition(from, event, to)).toThrow(
      /can't move/
    );
  });

  it("lets only the same file turning up bring a gone file back", () => {
    for (const from of GONE_LOCAL_STATES) {
      const events = LOCAL_STATE_TRANSITIONS.filter(
        (t) => t.from === from && !isGoneFromPc(t.to)
      ).map((t) => t.event);
      expect(events).toEqual(["same_file_reported"]);
    }
  });

  it("lists the states an event may move to a state, null included", () => {
    expect(localStatesMovableTo("same_file_reported", null)).toEqual([
      "deleted",
      "not_found",
    ]);
    expect(localStatesMovableTo("watcher_kept", "kept")).toEqual([
      null,
      "kept",
    ]);
    expect(localStatesMovableTo("watcher_kept", "deleted")).toEqual([]);
  });

  it("gives every reason for keeping a file to exactly one event", () => {
    expect(Object.values(KEPT_REASONS_BY_EVENT).flat().sort()).toEqual(
      [...fileLocalKeptReasonEnum.enumValues].sort()
    );
    // An event has reasons exactly when it can keep a file.
    expect(Object.keys(KEPT_REASONS_BY_EVENT).sort()).toEqual(
      [
        ...new Set(
          LOCAL_STATE_TRANSITIONS.filter(
            (t) => t.from === null && t.to === "kept"
          ).map((t) => t.event)
        ),
      ].sort()
    );
  });

  it("tries a locked or unconfirmed file again a day later, and any other under a new version", () => {
    const now = new Date("2026-10-01T00:00:00Z");
    const outcomes: KeptOutcome[] = [
      ...fileLocalKeptReasonEnum.enumValues,
      "s3_no_checksum",
    ];
    expect(
      outcomes.filter(
        (outcome) => keptUntil(outcome, 7, now).localRetryAfter !== null
      )
    ).toEqual(["locked", "s3_unverified"]);
    expect(keptUntil("locked", 7, now)).toEqual({
      localCheckedVersion: null,
      localRetryAfter: new Date("2026-10-02T00:00:00Z"),
    });
    expect(keptUntil("read_only", 7, now)).toEqual({
      localCheckedVersion: 7,
      localRetryAfter: null,
    });
  });

  // The setting got version 7 at noon on the 10th, and it is the 12th.
  it.each([
    ["kept under this version", 7, null, false],
    ["kept under an earlier version", 6, null, true],
    ["whose retry time has passed", null, "2026-10-11T18:00:00Z", true],
    ["tried since the change", null, "2026-10-12T18:00:00Z", false],
    ["last tried before the change", null, "2026-10-11T06:00:00Z", true],
  ])("gives a file %s another try: %s, %s", (_, version, retryAfter, isDue) => {
    const file = {
      localCheckedVersion: version,
      localRetryAfter: retryAfter === null ? null : new Date(retryAfter),
    };
    const policy = { updatedAt: new Date("2026-10-10T12:00:00Z"), version: 7 };
    const now = new Date("2026-10-12T00:00:00Z");
    expect(isKeptFileDue(file, policy, now)).toBe(isDue);
  });

  it("doesn't wait out the day of a file tried before the setting changed", () => {
    const now = new Date("2026-10-10T13:00:00Z");
    const triedAt = (time: string) => ({
      localCheckedVersion: null,
      localRetryAfter: keptUntil("locked", 6, new Date(time)).localRetryAfter,
    });
    const changed = { updatedAt: new Date("2026-10-10T12:00:00Z"), version: 7 };
    const before = triedAt("2026-10-10T11:59:00Z");
    expect(isKeptFileDue(before, changed, now)).toBe(true);
    expect(isKeptFileDue(before, { ...changed, updatedAt: null }, now)).toBe(
      false
    );
    expect(isKeptFileDue(triedAt("2026-10-10T12:01:00Z"), changed, now)).toBe(
      false
    );
  });

  it("counts only deleted and not found files as gone from the PC", () => {
    expect(everyState.filter((state) => isGoneFromPc(state))).toEqual([
      "deleted",
      "not_found",
    ]);
    expect(isGoneFromPc(undefined)).toBe(false);
  });
});
