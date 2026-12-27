import { FileWarning, FolderX, SlidersHorizontal } from "lucide-react";
import { describe, expect, it } from "vitest";
import {
  type WaitingTooltip,
  waitingTooltip,
  watcherBadgeLook,
} from "@/components/watchers/watcher-status-badge-config";
import {
  AUTO_UPDATE_STATUS_REASON,
  NO_SETTINGS_STATUS_REASON,
  SETTINGS_UNAVAILABLE_STATUS_REASON,
} from "@/lib/api/watcher-status";

// A `waiting` watcher waits for its folder or, from watcher 1.5.0, for
// settings or to load them. The badge and its tooltip tell these apart by the heartbeat's
// `status_reason`.

function sentenceText(tooltip: WaitingTooltip): string {
  return tooltip.sentence
    .map((part) => (typeof part === "string" ? part : part.code))
    .join("");
}

describe("watcherBadgeLook", () => {
  it("reads Waiting: no settings for a watcher waiting for settings", () => {
    const look = watcherBadgeLook("waiting", NO_SETTINGS_STATUS_REASON);
    expect([look.label, look.Icon]).toEqual([
      "Waiting: no settings",
      SlidersHorizontal,
    ]);
  });

  it("reads Waiting: settings not loaded for a watcher that couldn't load them", () => {
    const look = watcherBadgeLook(
      "waiting",
      SETTINGS_UNAVAILABLE_STATUS_REASON
    );
    expect(look).toEqual({
      label: "Waiting: settings not loaded",
      Icon: FileWarning,
      className: watcherBadgeLook("waiting", null).className,
    });
  });

  it("reads Waiting: folder not found for any other waiting reason", () => {
    for (const reason of ["watch_directory not found: D:\\Exports", null]) {
      const look = watcherBadgeLook("waiting", reason);
      expect([look.label, look.Icon], String(reason)).toEqual([
        "Waiting: folder not found",
        FolderX,
      ]);
    }
  });

  it("gives the code no meaning outside the waiting status", () => {
    expect(watcherBadgeLook("stale", NO_SETTINGS_STATUS_REASON).label).toBe(
      "Unresponsive"
    );
    expect(watcherBadgeLook("stopped", AUTO_UPDATE_STATUS_REASON).label).toBe(
      "Stopped"
    );
  });
});

describe("waitingTooltip", () => {
  it("says to run config edit on the PC instead of showing the code", () => {
    const tooltip = waitingTooltip(NO_SETTINGS_STATUS_REASON);
    expect(tooltip.detail).toBeNull();
    expect(sentenceText(tooltip)).toBe(
      "The watcher is running but has no settings yet. Run data-hub-watcher config edit on the instrument PC to set them."
    );
    expect(tooltip.sentence).toContainEqual({
      code: "data-hub-watcher config edit",
    });
    expect(sentenceText(tooltip)).not.toContain(NO_SETTINGS_STATUS_REASON);
  });

  it("says the watcher tries again when it couldn't load its settings", () => {
    const tooltip = waitingTooltip(SETTINGS_UNAVAILABLE_STATUS_REASON);
    expect(tooltip.detail).toBeNull();
    expect(sentenceText(tooltip)).toBe(
      "The watcher is running but couldn't load its settings. It tries again at each check-in. If this lasts, see the watcher's log on the instrument PC."
    );
  });

  it("shows the watcher's words above the folder sentence for any other reason", () => {
    const tooltip = waitingTooltip("watch_directory not found: D:\\Exports");
    expect(tooltip.detail).toBe("watch_directory not found: D:\\Exports");
    expect(sentenceText(tooltip)).toBe(
      "The watcher is running but can't find its watch folder. Fix the folder on the PC, or change it on the watcher's Settings tab."
    );
    expect(waitingTooltip(null).detail).toBeNull();
  });
});
