import { describe, expect, it } from "vitest";
import type { Actor } from "@/lib/api/actor";
import {
  changePickupTime,
  configNoticeKind,
  pendingChangeAuthor,
  rejectionReasonText,
  runsRefusedSettings,
} from "@/lib/watchers/config-notice";

describe("configNoticeKind", () => {
  it("shows Change pending for a pending change", () => {
    expect(configNoticeKind("pending", false)).toBe("pending");
  });

  it("shows Change rejected for a rejected change", () => {
    expect(configNoticeKind("rejected", false)).toBe("rejected");
  });

  it("shows Edited on PC for an edit that waits for a restart", () => {
    expect(configNoticeKind("applied", true)).toBe("edited_on_pc");
    expect(configNoticeKind(null, true)).toBe("edited_on_pc");
  });

  it("shows nothing for applied settings or none at all", () => {
    expect(configNoticeKind("applied", false)).toBeNull();
    expect(configNoticeKind(null, false)).toBeNull();
    expect(configNoticeKind("superseded", false)).toBeNull();
  });

  it("puts a pending or rejected change before an edit on the PC", () => {
    expect(configNoticeKind("pending", true)).toBe("pending");
    expect(configNoticeKind("rejected", true)).toBe("rejected");
  });
});

describe("runsRefusedSettings", () => {
  const refused = {
    settingsOnServer: true,
    running: null,
    reportedProblem: "instrument.run_detection.pattern: Not a valid regex",
  };
  const running = {
    revision: 1,
    settings: {
      watch_directory: "/data/plate",
      file_patterns: ["*.csv"],
      run_detection: { pattern: "^([^_]+)", recursive: false },
      upload_mode: "auto" as const,
      stability_period_seconds: 5,
      max_stability_wait_seconds: 300,
      upload_parallelism: 4,
    },
  };

  it("is true for a 1.5.0 watcher with no applied revision and YAML that can't be read", () => {
    expect(runsRefusedSettings(refused, null)).toBe(true);
    // One that waits for its folder has the refused settings too.
    expect(runsRefusedSettings(refused, "watch_directory not found")).toBe(
      true
    );
  });

  it("is false for a watcher that has no settings or couldn't load them", () => {
    expect(runsRefusedSettings(refused, "no_settings")).toBe(false);
    expect(runsRefusedSettings(refused, "settings_unavailable")).toBe(false);
  });

  it("is false before 1.5.0, with running settings, or with no problem", () => {
    expect(
      runsRefusedSettings({ ...refused, settingsOnServer: false }, null)
    ).toBe(false);
    expect(runsRefusedSettings({ ...refused, running }, null)).toBe(false);
    expect(
      runsRefusedSettings({ ...refused, reportedProblem: null }, null)
    ).toBe(false);
  });
});

describe("changePickupTime", () => {
  const soon = "within about a minute";
  const later = "when it next checks in";

  it("says within about a minute for a watcher that is heartbeating", () => {
    expect(changePickupTime("watching")).toBe(soon);
  });

  it("says within about a minute for a watcher waiting for its folder, which still checks in", () => {
    expect(changePickupTime("waiting")).toBe(soon);
  });

  it("says when it next checks in for a watcher that hasn't connected yet", () => {
    expect(changePickupTime("registered")).toBe(later);
  });

  it("says when it next checks in for a stopped or restarting watcher", () => {
    expect(changePickupTime("stopped")).toBe(later);
  });

  it("says when it next checks in for a watcher whose heartbeat has gone quiet", () => {
    expect(changePickupTime("stale")).toBe(later);
  });
});

function person(userId: string, displayName: string): Actor {
  return {
    kind: "user",
    user: { userId, displayName, initials: "AE", avatarUrl: null },
  };
}

describe("pendingChangeAuthor", () => {
  const fromWeb = (createdBy: Actor | null) => ({
    source: "web" as const,
    createdBy,
  });
  const watcherToken: Actor = {
    kind: "token",
    token: { id: "t1", name: "Lab PC token", revoked: false },
  };

  it("says You when the viewer saved the change", () => {
    expect(
      pendingChangeAuthor(fromWeb(person("u1", "Alice Example")), "u1")
    ).toBe("You");
  });

  it("names another person", () => {
    expect(
      pendingChangeAuthor(fromWeb(person("u1", "Alice Example")), "u2")
    ).toBe("Alice Example");
  });

  it("names a token that saved the change", () => {
    expect(pendingChangeAuthor(fromWeb(watcherToken), "u1")).toBe(
      "Lab PC token"
    );
  });

  it("says Someone when no one was recorded", () => {
    expect(pendingChangeAuthor(fromWeb(null), "u1")).toBe("Someone");
  });

  it("names the instrument PC for a change sent from the PC, not the watcher's token", () => {
    expect(
      pendingChangeAuthor({ source: "pc", createdBy: watcherToken }, "u1")
    ).toBe("Someone at the instrument PC");
    expect(pendingChangeAuthor({ source: "pc", createdBy: null }, "u1")).toBe(
      "Someone at the instrument PC"
    );
  });
});

describe("rejectionReasonText", () => {
  it("returns the reason as the watcher gave it", () => {
    expect(rejectionReasonText("Folder not found: D:\\Exports")).toBe(
      "Folder not found: D:\\Exports"
    );
  });

  it("drops trailing full stops and spaces, so the sentence doesn't end in ..", () => {
    expect(rejectionReasonText("  The folder doesn't exist.  ")).toBe(
      "The folder doesn't exist"
    );
    expect(rejectionReasonText("Not readable...")).toBe("Not readable");
  });

  it("is empty when the watcher gave no reason", () => {
    expect(rejectionReasonText(null)).toBe("");
    expect(rejectionReasonText("   ")).toBe("");
  });
});
