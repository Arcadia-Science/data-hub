import { describe, expect, it } from "vitest";
import {
  readInstrumentConfigFields,
  runningConfigFields,
  watcherConfigFields,
} from "@/lib/api/watcher-config/from-yaml";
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

describe("watcherConfigFields", () => {
  const revisionSettings: WatcherConfigSettings = {
    watch_directory: "E:\\FromRevision",
    file_patterns: ["*.tif"],
    run_detection: { pattern: "^(RUN\\d+)", recursive: true },
    upload_mode: "manual",
    stability_period_seconds: 5,
    max_stability_wait_seconds: 300,
    upload_parallelism: 4,
  };
  const yaml = [
    "instrument:",
    "  watch_directory: 'D:\\FromYaml'",
    "  file_patterns: ['*.csv']",
    "  run_detection:",
    "    pattern: '^([^_]+)'",
  ].join("\n");

  it("reads the revision's settings, not the pushed YAML", () => {
    expect(watcherConfigFields(revisionSettings, yaml)).toEqual({
      watchDirectory: "E:\\FromRevision",
      filePatterns: ["*.tif"],
      runDetection: { pattern: "^(RUN\\d+)" },
      uploadMode: "manual",
    });
  });

  it("falls back to the pushed YAML for a watcher with no revision", () => {
    expect(watcherConfigFields(null, yaml)).toEqual({
      watchDirectory: "D:\\FromYaml",
      filePatterns: ["*.csv"],
      runDetection: { pattern: "^([^_]+)" },
      uploadMode: "auto",
    });
  });

  it("gives empty fields with neither", () => {
    expect(watcherConfigFields(null, null)).toEqual({
      watchDirectory: null,
      filePatterns: [],
      runDetection: null,
      uploadMode: "auto",
    });
  });
});

describe("runningConfigFields", () => {
  const settings = (
    watchDirectory: string,
    uploadMode: "auto" | "manual"
  ): WatcherConfigSettings => ({
    watch_directory: watchDirectory,
    file_patterns: ["*.csv"],
    run_detection: { pattern: "^([^_]+)", recursive: false },
    upload_mode: uploadMode,
    stability_period_seconds: 5,
    max_stability_wait_seconds: 300,
    upload_parallelism: 4,
  });
  const applied = settings("D:\\Applied", "auto");
  const pending = settings("D:\\Pending", "manual");
  const yaml = "instrument:\n  watch_directory: 'D:\\FromYaml'\n";

  it("shows the applied settings, not a change still waiting for the watcher", () => {
    expect(runningConfigFields({ applied, pending }, yaml)).toMatchObject({
      watchDirectory: "D:\\Applied",
      uploadMode: "auto",
    });
  });

  it("shows the pending settings when none were applied, as after init on 1.5.0", () => {
    expect(runningConfigFields({ applied: null, pending }, yaml)).toMatchObject(
      { watchDirectory: "D:\\Pending", uploadMode: "manual" }
    );
  });

  it("falls back to the pushed YAML with neither", () => {
    expect(
      runningConfigFields({ applied: null, pending: null }, yaml).watchDirectory
    ).toBe("D:\\FromYaml");
    expect(runningConfigFields(null, yaml).watchDirectory).toBe("D:\\FromYaml");
  });
});
