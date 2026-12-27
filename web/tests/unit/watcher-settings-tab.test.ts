import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { WatcherConfig } from "@/components/watchers/watcher-config";
import type {
  ConfigRevision,
  WatcherConfigState,
} from "@/lib/api/watcher-config/revisions";
import type { WatcherDetail } from "@/lib/api/watchers";

vi.mock("next/navigation", () => ({ useRouter: () => ({}) }));

// The Settings tab of a watcher whose settings Data Hub can't read.

const PROBLEM = "instrument.run_detection.pattern: Not a valid regex";
const REFUSED = "Data Hub refused the settings this watcher runs";
const NOTHING_APPLIED = "applied any settings yet";

const OLDER: ConfigRevision = {
  revision: 1,
  source: "pc",
  status: "applied",
  statusReason: null,
  settings: {
    watch_directory: "/data/plate",
    file_patterns: ["*.csv"],
    run_detection: { pattern: "^([^_]+)", recursive: false },
    upload_mode: "auto",
    stability_period_seconds: 5,
    max_stability_wait_seconds: 300,
    upload_parallelism: 4,
  },
  createdAt: new Date("2026-01-01T00:00:00Z"),
  resolvedAt: new Date("2026-01-01T00:00:00Z"),
  createdBy: null,
  createdByUser: null,
};

function render(
  opts: {
    settingsOnServer?: boolean;
    history?: ConfigRevision[];
    statusReason?: string | null;
    deletedAt?: Date | null;
  } = {}
): string {
  const { settingsOnServer = true, history = [] } = opts;
  const latest = history[0] ?? null;
  const version = settingsOnServer ? "1.5.0" : "1.4.8";
  const now = new Date("2026-01-02T00:00:00Z");
  const watcher: WatcherDetail = {
    id: "00000000-0000-4000-8000-000000000001",
    instrumentId: "plate-reader",
    instrumentDisplayName: "Plate Reader",
    hostname: "LAB-PC-01",
    osInfo: null,
    watcherVersion: version,
    effectiveStatus: opts.statusReason ? "waiting" : "watching",
    statusReason: opts.statusReason ?? null,
    configYaml: null,
    configChecksum: null,
    configRevision: latest?.revision ?? null,
    appliedConfigRevision: null,
    configRevisionStatus: latest?.status ?? null,
    pcEditAwaitingRestart: false,
    deregisteredBy: null,
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now,
    deletedAt: opts.deletedAt ?? null,
  };
  const state: WatcherConfigState = {
    watcherVersion: version,
    editable: true,
    settingsOnServer,
    configRevision: latest?.revision ?? null,
    appliedConfigRevision: null,
    latest,
    reportedSettings: null,
    reportedProblem: PROBLEM,
    running: null,
    restartPending: null,
    baseSettings: latest?.settings ?? null,
    savedSettings: latest?.settings ?? null,
  };
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(WatcherConfig, {
        watcher,
        state,
        history,
        isAdmin: false,
        viewerUserId: "viewer",
      })
    )
  ).replaceAll("&#x27;", "'");
}

describe("the Settings tab of a watcher that runs refused settings", () => {
  it.each([
    ["no revision", []],
    ["an older revision", [OLDER]],
  ])(
    "says so, with the problem and the fix, with %s in the history",
    (_label, history) => {
      const html = render({ history });
      expect(html).toContain(REFUSED);
      expect(html).toContain(PROBLEM);
      expect(html).toContain("data-hub-watcher config edit");
      expect(html).not.toContain("config.yaml");
      expect(html).not.toContain(NOTHING_APPLIED);
    }
  );

  it.each(["no_settings", "settings_unavailable"])(
    "doesn't say so for a watcher that waits with %s, which runs nothing",
    (statusReason) => {
      const html = render({ statusReason });
      expect(html).not.toContain(REFUSED);
      expect(html).toContain(NOTHING_APPLIED);
    }
  );

  it("asks nobody to fix the settings of a past watcher", () => {
    const html = render({ deletedAt: new Date("2026-01-03T00:00:00Z") });
    expect(html).not.toContain(REFUSED);
  });

  it("keeps the callout about config.yaml for a watcher before 1.5.0", () => {
    const html = render({ settingsOnServer: false });
    expect(html).not.toContain(REFUSED);
    expect(html).toContain("Data Hub can't read the watcher's config file");
    expect(html).toContain("config.yaml");
  });
});
