import { describe, expect, it } from "vitest";
import {
  readInstrumentConfigFields,
  runningConfigFields,
  startingConfigFields,
} from "@/lib/api/watcher-config/from-yaml";
import { watcherRunsAppliedRevision } from "@/lib/api/watcher-config/revisions";
import type { WatcherConfigSettings } from "@/lib/api/watcher-config/settings";

function config(runDetectionLines: string[]): string {
  return [
    "instrument:",
    "  watch_directory: 'D:\\Exports'",
    ...runDetectionLines,
  ].join("\n");
}

describe("readInstrumentConfigFields run detection", () => {
  it("reads the pattern", () => {
    const fields = readInstrumentConfigFields(
      config([
        "  run_detection:",
        "    pattern: '^([^_]+)'",
        "    recursive: true",
      ])
    );
    expect(fields.runDetection).toEqual({ pattern: "^([^_]+)" });
  });

  it("reads the pattern when recursive is missing", () => {
    const fields = readInstrumentConfigFields(
      config(["  run_detection:", "    pattern: '^([^_]+)'"])
    );
    expect(fields.runDetection).toEqual({ pattern: "^([^_]+)" });
  });

  it.each([
    ["a string instead of a mapping", ["  run_detection: '^([^_]+)'"]],
    ["a list instead of a mapping", ["  run_detection:", "    - '^([^_]+)'"]],
    ["an empty value", ["  run_detection:"]],
    ["a pattern that is not a string", ["  run_detection:", "    pattern: 12"]],
    ["a mapping with no pattern", ["  run_detection:", "    recursive: true"]],
  ])("gives no run detection for %s", (_label, lines) => {
    expect(readInstrumentConfigFields(config(lines)).runDetection).toBeNull();
  });

  it("gives no run detection for a missing or unreadable config", () => {
    expect(readInstrumentConfigFields(null).runDetection).toBeNull();
    expect(readInstrumentConfigFields("instrument: [").runDetection).toBeNull();
  });

  it("still reads the other fields when the run detection is odd", () => {
    expect(
      readInstrumentConfigFields(config(["  run_detection: 3"]))
    ).toMatchObject({ watchDirectory: "D:\\Exports", runDetection: null });
  });
});

function settings(
  watchDirectory: string,
  uploadMode: "auto" | "manual"
): WatcherConfigSettings {
  return {
    watch_directory: watchDirectory,
    file_patterns: ["*.tif"],
    run_detection: { pattern: "^(RUN\\d+)", recursive: false },
    upload_mode: uploadMode,
    stability_period_seconds: 5,
    max_stability_wait_seconds: 300,
    upload_parallelism: 4,
  };
}

const applied = settings("D:\\Applied", "auto");
const pending = settings("D:\\Pending", "manual");
const yaml = [
  "instrument:",
  "  watch_directory: 'D:\\FromYaml'",
  "  file_patterns: ['*.csv']",
  "  run_detection:",
  "    pattern: '^(?P<run>[^_]+)'",
].join("\n");

describe("runningConfigFields before 1.5.0, or with no known version", () => {
  const folder = (
    revisions: { applied: unknown; pending: unknown } | null,
    configYaml: string | null
  ) => runningConfigFields(revisions, configYaml, false).watchDirectory;

  it("shows the pushed YAML, not a first change still waiting for the watcher", () => {
    expect(
      runningConfigFields({ applied: null, pending }, yaml, false)
    ).toEqual({
      watchDirectory: "D:\\FromYaml",
      filePatterns: ["*.csv"],
      runDetection: { pattern: "^(?P<run>[^_]+)" },
      uploadMode: "auto",
    });
  });

  it("shows the pushed YAML, not an older applied revision", () => {
    expect(folder({ applied, pending: null }, yaml)).toBe("D:\\FromYaml");
    expect(folder({ applied, pending }, yaml)).toBe("D:\\FromYaml");
  });

  it.each([
    ["no YAML", null],
    ["YAML that can't be parsed", "instrument: ["],
    ["YAML with no instrument section", "version: 1"],
    ["an instrument section that is a list", "instrument: [a]"],
  ])(
    "falls back to the applied, then the pending revision with %s",
    (_label, configYaml) => {
      expect(folder({ applied, pending }, configYaml)).toBe("D:\\Applied");
      expect(folder({ applied: null, pending }, configYaml)).toBe(
        "D:\\Pending"
      );
    }
  );
});

describe("runningConfigFields from 1.5.0", () => {
  const folder = (
    revisions: { applied: unknown; pending: unknown } | null,
    configYaml: string | null
  ) => runningConfigFields(revisions, configYaml, true).watchDirectory;

  it("shows the applied settings, not the old YAML or a change still waiting", () => {
    expect(runningConfigFields({ applied, pending }, yaml, true)).toEqual({
      watchDirectory: "D:\\Applied",
      filePatterns: ["*.tif"],
      runDetection: { pattern: "^(RUN\\d+)" },
      uploadMode: "auto",
    });
  });

  it("shows the YAML when none were applied, even with a change waiting", () => {
    expect(folder({ applied: null, pending }, yaml)).toBe("D:\\FromYaml");
    expect(folder(null, yaml)).toBe("D:\\FromYaml");
  });

  it("shows the pending settings when there is nothing else, as after init", () => {
    expect(folder({ applied: null, pending }, null)).toBe("D:\\Pending");
    expect(folder({ applied: null, pending }, "version: 1")).toBe(
      "D:\\Pending"
    );
  });

  it("gives empty fields with nothing at all", () => {
    expect(runningConfigFields(null, null, true)).toEqual({
      watchDirectory: null,
      filePatterns: [],
      runDetection: null,
      uploadMode: "auto",
    });
  });
});

describe("watcherRunsAppliedRevision", () => {
  // `yaml` has a run pattern that Data Hub refuses.
  const readable = yaml.replace("?P<run>", "");
  const runsRevision = (
    watcherVersion: string | null,
    appliedConfigRevision: number | null,
    configYaml: string | null
  ) =>
    watcherRunsAppliedRevision({
      appliedConfigRevision,
      configYaml,
      watcherVersion,
    });

  it("is false before 1.5.0, or with no known version", () => {
    expect(runsRevision("1.4.8", 3, readable)).toBe(false);
    expect(runsRevision(null, null, readable)).toBe(false);
  });

  it("is true from 1.5.0", () => {
    expect(runsRevision("1.5.0", 3, readable)).toBe(true);
    expect(runsRevision("1.5.0", 3, yaml)).toBe(true);
    // Before its first start, or while it waits for settings.
    expect(runsRevision("1.5.0", null, null)).toBe(true);
    expect(runsRevision("1.5.0", null, readable)).toBe(true);
  });

  it("is false for a watcher that runs settings Data Hub refused", () => {
    expect(runsRevision("1.5.0", null, yaml)).toBe(false);
  });
});

describe("startingConfigFields", () => {
  it.each([true, false])(
    "shows the pending settings first (runs its applied revision: %s)",
    (runsAppliedRevision) => {
      expect(
        startingConfigFields({ applied, pending }, yaml, runsAppliedRevision)
      ).toMatchObject({ watchDirectory: "D:\\Pending", uploadMode: "manual" });
    }
  );

  it("shows what the watcher runs when nothing is pending", () => {
    const revisions = { applied, pending: null };
    expect(startingConfigFields(revisions, yaml, false).watchDirectory).toBe(
      "D:\\FromYaml"
    );
    expect(startingConfigFields(revisions, yaml, true).watchDirectory).toBe(
      "D:\\Applied"
    );
  });
});
