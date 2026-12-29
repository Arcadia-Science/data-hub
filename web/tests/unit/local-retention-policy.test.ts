import { describe, expect, it } from "vitest";
import {
  assertRetentionTransition,
  effectiveRetentionMode,
  RETENTION_EVENTS,
  RETENTION_MODES,
  RETENTION_TRANSITIONS,
  type RetentionEvent,
  type RetentionMode,
  retentionModesMovableTo,
} from "@/lib/api/local-deletion/policy-transitions";
import { localRetentionModeEnum } from "@/lib/db/schema";

const everyMove = RETENTION_MODES.flatMap((from) =>
  RETENTION_EVENTS.flatMap((event) =>
    RETENTION_MODES.map((to) => [from, event, to] as const)
  )
);

// An admin may make any change. A new watcher makes exactly one.
const isAllowed = (
  from: RetentionMode,
  event: RetentionEvent,
  to: RetentionMode
) =>
  event === "admin_change" ||
  (event === "new_registration" && from === "delete" && to === "dry_run");

describe("retention transitions", () => {
  it("covers every mode the database can hold", () => {
    expect([...RETENTION_MODES]).toEqual(localRetentionModeEnum.enumValues);
  });

  it("has each allowed move once", () => {
    expect(RETENTION_TRANSITIONS).toHaveLength(
      everyMove.filter((move) => isAllowed(...move)).length
    );
  });

  it.each(everyMove.filter((move) => isAllowed(...move)))(
    "allows %s --%s--> %s",
    (from, event, to) => {
      expect(() => assertRetentionTransition(from, event, to)).not.toThrow();
    }
  );

  it.each(everyMove.filter((move) => !isAllowed(...move)))(
    "refuses %s --%s--> %s",
    (from, event, to) => {
      expect(() => assertRetentionTransition(from, event, to)).toThrow(
        /can't move/
      );
    }
  );

  it("never lets a new watcher end up in delete", () => {
    expect(retentionModesMovableTo("new_registration", "delete")).toEqual([]);
    expect(retentionModesMovableTo("new_registration", "dry_run")).toEqual([
      "delete",
    ]);
  });
});

describe("effectiveRetentionMode", () => {
  it.each(RETENTION_MODES)("is %s for a watcher that can delete", (mode) => {
    expect(effectiveRetentionMode(mode, true)).toBe(mode);
  });

  it.each(RETENTION_MODES)("lowers %s to off for any other", (mode) => {
    expect(effectiveRetentionMode(mode, false)).toBe("off");
  });
});
