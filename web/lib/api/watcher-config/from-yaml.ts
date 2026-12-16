// Reads the editable settings out of a watcher's pushed `config.yaml`. Kept
// apart from `settings.ts` so client components don't bundle the YAML parser.

import YAML from "yaml";
import {
  canonicalSettings,
  WATCHER_DEFAULTS,
  type WatcherConfigSettings,
  watcherConfigSettingsSchema,
} from "./settings";

export type YamlSettingsResult =
  | { ok: true; settings: WatcherConfigSettings }
  /** Why Data Hub can't use the file, for the Configuration tab. */
  | { ok: false; reason: string };

/**
 * Reads the editable settings out of a watcher's `config.yaml`, filling in
 * the watcher's defaults for missing keys. Fails with a short reason when
 * the YAML can't be parsed or the settings break the rules in `settings.ts`
 * (which can be stricter than an older watcher's own checks).
 */
export function readSettingsFromYaml(configYaml: string): YamlSettingsResult {
  let doc: unknown;
  try {
    doc = YAML.parse(configYaml);
  } catch (err) {
    const detail = err instanceof Error ? err.message.split("\n")[0] : "";
    return {
      ok: false,
      reason: detail
        ? `It isn't valid YAML: ${detail}`
        : "It isn't valid YAML.",
    };
  }
  const instrument = (doc as { instrument?: Record<string, unknown> } | null)
    ?.instrument;
  if (!instrument || typeof instrument !== "object") {
    return { ok: false, reason: "It has no instrument section." };
  }
  const runDetection = (instrument.run_detection ?? {}) as Record<
    string,
    unknown
  >;
  const candidate = {
    watch_directory: instrument.watch_directory,
    file_patterns: instrument.file_patterns,
    run_detection: {
      pattern: runDetection.pattern,
      recursive: runDetection.recursive ?? WATCHER_DEFAULTS.recursive,
    },
    upload_mode: instrument.upload_mode ?? WATCHER_DEFAULTS.upload_mode,
    stability_period_seconds:
      instrument.stability_period_seconds ??
      WATCHER_DEFAULTS.stability_period_seconds,
    max_stability_wait_seconds:
      instrument.max_stability_wait_seconds ??
      WATCHER_DEFAULTS.max_stability_wait_seconds,
    upload_parallelism:
      instrument.upload_parallelism ?? WATCHER_DEFAULTS.upload_parallelism,
  };
  const parsed = watcherConfigSettingsSchema.safeParse(candidate);
  if (parsed.success) {
    return { ok: true, settings: canonicalSettings(parsed.data) };
  }
  // Name each field by its key in the file, such as
  // `instrument.run_detection.pattern`, so it can be found and fixed there.
  const problems = parsed.error.issues.map(
    (issue) => `instrument.${issue.path.join(".")}: ${issue.message}`
  );
  return { ok: false, reason: problems.join("; ") };
}

/**
 * The editable settings from a watcher's `config.yaml`, or null when there
 * is none or it can't be used (see `readSettingsFromYaml` for why).
 */
export function parseSettingsFromYaml(
  configYaml: string | null
): WatcherConfigSettings | null {
  if (!configYaml) {
    return null;
  }
  const result = readSettingsFromYaml(configYaml);
  return result.ok ? result.settings : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export interface InstrumentConfigFields {
  /** In the order the config lists them, with no clean-up. */
  filePatterns: string[];
  /** The run detection pattern. Null when the config has no string pattern. */
  runDetection: { pattern: string } | null;
  uploadMode: "auto" | "manual";
  watchDirectory: string | null;
}

// The fields of an `instrument` section, or of stored revision settings,
// which use the same key names. Anything missing or oddly shaped is left at
// its empty value.
function fieldsFromInstrument(instrument: unknown): InstrumentConfigFields {
  const fields: InstrumentConfigFields = {
    watchDirectory: null,
    filePatterns: [],
    runDetection: null,
    uploadMode: WATCHER_DEFAULTS.upload_mode,
  };
  if (!isRecord(instrument)) {
    return fields;
  }
  const dir = instrument.watch_directory;
  if (typeof dir === "string") {
    fields.watchDirectory = dir;
  }
  const patterns = instrument.file_patterns;
  if (Array.isArray(patterns)) {
    fields.filePatterns = patterns.map(String);
  }
  const detection = instrument.run_detection;
  if (isRecord(detection) && typeof detection.pattern === "string") {
    fields.runDetection = { pattern: detection.pattern };
  }
  if (instrument.upload_mode === "manual") {
    fields.uploadMode = "manual";
  }
  return fields;
}

/**
 * The folder, file patterns, run detection and upload mode in a watcher's
 * `config.yaml`, for showing an instrument's state. Unlike `readSettingsFromYaml`
 * it doesn't check the values against the rules in `settings.ts`: a config the
 * web app can't edit still says which folder the watcher uses. Missing,
 * unparseable or oddly shaped YAML gives no folder, no patterns, no run
 * detection and the default mode.
 */
export function readInstrumentConfigFields(
  configYaml: string | null
): InstrumentConfigFields {
  if (!configYaml) {
    return fieldsFromInstrument(null);
  }
  let doc: unknown;
  try {
    doc = YAML.parse(configYaml);
  } catch {
    return fieldsFromInstrument(null);
  }
  return fieldsFromInstrument(isRecord(doc) ? doc.instrument : null);
}

/**
 * The same fields from a config revision's stored settings. Only without a
 * revision does it fall back to the `config.yaml` the watcher pushed: watcher
 * 1.5.0 and later stop pushing, so that copy goes stale. The caller picks the
 * revision: `runningConfigFields` for what the watcher runs, and the review
 * of a pending instrument the intended one (`intendedRevisionSettingsSql`),
 * for what the watcher will start with.
 */
export function watcherConfigFields(
  revisionSettings: unknown,
  configYaml: string | null
): InstrumentConfigFields {
  return revisionSettings
    ? fieldsFromInstrument(revisionSettings)
    : readInstrumentConfigFields(configYaml);
}

/**
 * The stored settings of a watcher's newest applied revision and of its
 * pending one, each null when there is none. `runningRevisionSettingsSql`
 * reads both.
 */
export interface RunningRevisionSettings {
  applied: unknown;
  pending: unknown;
}

/**
 * The fields of the settings the watcher runs, for showing an instrument:
 * its newest applied revision's, else its pending revision's, else the
 * `config.yaml` it pushed. A change waiting for the watcher doesn't show
 * until the watcher applies it (the settings state says it's pending). The
 * pending revision counts only when none was applied, because a watcher set
 * up with `init` on 1.5.0 has revision 1 pending until its first start.
 */
export function runningConfigFields(
  revisionSettings: RunningRevisionSettings | null,
  configYaml: string | null
): InstrumentConfigFields {
  return watcherConfigFields(
    revisionSettings?.applied ?? revisionSettings?.pending ?? null,
    configYaml
  );
}

/**
 * The `instrument.watch_directory` of a watcher's `config.yaml`, or null when
 * the YAML is missing, unparseable or has none.
 */
export function extractWatchDirectory(
  configYaml: string | null
): string | null {
  return readInstrumentConfigFields(configYaml).watchDirectory;
}
