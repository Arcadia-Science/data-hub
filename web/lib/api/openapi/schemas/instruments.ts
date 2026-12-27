import { z } from "zod";
import {
  CONNECTION_REASONS,
  CONNECTION_STATES,
  WATCHER_CONFIG_STATES,
} from "@/lib/instruments/connection";
import {
  instrumentStatusSchema,
  instrumentTypeSchema,
  isoDateTime,
  uploadModeSchema,
  watcherStatusSchema,
} from "./common";
import { localRetention } from "./local-deletion";

export const createInstrumentBody = z.object({
  id: z
    .string()
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Must be lowercase kebab-case"),
  // Trim so whitespace-only values fall through to the id-derived default.
  display_name: z.string().trim().optional(),
  instrument_type: instrumentTypeSchema.optional(),
});

export const patchInstrumentBody = z.object({
  status: instrumentStatusSchema.optional(),
  display_name: z.string().trim().min(1).optional(),
  instrument_type: instrumentTypeSchema.optional(),
});

/** The instrument as `POST` and `PATCH /instruments` return it. */
export const instrumentRecord = z
  .object({
    id: z.string(),
    display_name: z.string(),
    status: instrumentStatusSchema,
    instrument_type: instrumentTypeSchema,
    created_at: isoDateTime,
    updated_at: isoDateTime.optional(),
  })
  .openapi("InstrumentRecord");

export const instrumentWatcher = z
  .object({
    id: z.string(),
    hostname: z
      .string()
      .nullable()
      .optional()
      .describe(
        "The PC the watcher runs on. Needs scope `watchers:read`; left out without it."
      ),
    os_info: z
      .string()
      .nullable()
      .optional()
      .describe(
        "The PC's operating system. Needs scope `watchers:read`; left out without it."
      ),
    version: z
      .string()
      .nullable()
      .optional()
      .describe(
        "Installed watcher version. Null until its first heartbeat. Needs scope `watchers:read`; left out without it."
      ),
    status: watcherStatusSchema.describe(
      "Detailed watcher status. `stale` means no heartbeat for 5 minutes, or no return from a restart within 15."
    ),
    status_reason: z
      .string()
      .nullable()
      .describe(
        "Why the watcher is waiting (`no_settings` when it has no settings, `settings_unavailable` when it couldn't load them, otherwise the problem with its watch folder), or why it stopped for a restart (`system_shutdown` or `auto_update`). The reason stays while the status reads `stale`."
      ),
    last_heartbeat_at: isoDateTime.nullable(),
    watch_directory: z
      .string()
      .nullable()
      .optional()
      .describe(
        "The folder the watcher watches, from the settings it runs. A change still waiting for the watcher (`config_state` is `pending`) shows here once the watcher applies it. Needs scope `watchers:read`; left out without it."
      ),
    file_patterns: z
      .array(z.string())
      .describe("File patterns from the settings the watcher runs, in order."),
    upload_mode: uploadModeSchema.describe(
      "The upload mode in the settings the watcher runs."
    ),
    config_state: z
      .enum(WATCHER_CONFIG_STATES)
      .describe(
        "State of the watcher's settings: `pending` (a change is waiting for the watcher), `rejected` (the watcher refused the latest change), `edited_on_pc` (a PC edit takes effect when the watcher restarts), `applied`, or `none`."
      ),
    shared_computer_with: z
      .array(z.object({ instrument_id: z.string(), display_name: z.string() }))
      .optional()
      .describe(
        "Other instruments whose active watchers run on the same computer (hostnames compared without case). Needs scope `watchers:read`; left out without it."
      ),
  })
  .openapi("InstrumentWatcher", {
    description:
      "An instrument's one active watcher: the program on the instrument PC that finds new files and uploads them. `hostname`, `os_info`, `version`, `watch_directory` and `shared_computer_with` say where it runs, so they need scope `watchers:read` as well as `instruments:read`. A token without it gets a watcher with those five fields absent. Browser sessions hold every scope.",
  });

export const instrumentConnection = z
  .object({
    state: z
      .enum(CONNECTION_STATES)
      .describe(
        "`online`: the watcher checked in within 5 minutes. `restarting`: the watcher stopped for a Windows restart or an automatic update less than 15 minutes ago. `connecting`: the watcher registered and hasn't sent a heartbeat yet, for up to 15 minutes after it registered or the instrument was confirmed; after that the instrument is `offline` with reason `never_checked_in`. `offline`: anything else. The instrument's own status plays no part: a pending instrument can be `online`."
      ),
    reason: z
      .enum(CONNECTION_REASONS)
      .nullable()
      .describe(
        "Why the instrument is offline. Null in every other state. `folder_missing`, `no_settings` and `settings_unavailable` are a running watcher that waits: for its watch folder, for settings, which `data-hub-watcher config edit` on the instrument PC sends, or to load settings it couldn't load, which it tries again at each heartbeat."
      ),
  })
  .openapi("InstrumentConnection", {
    description: "Whether new files can reach Data Hub, and why not.",
  });

export const instrumentListItem = z
  .object({
    id: z.string(),
    display_name: z.string(),
    status: instrumentStatusSchema,
    instrument_type: instrumentTypeSchema,
    // Null when the instrument has no active watcher. A union with null,
    // not `.nullable()`, so the `InstrumentWatcher` component itself stays an
    // object.
    watcher: z.union([instrumentWatcher, z.null()]),
    connection: instrumentConnection,
    past_watcher_count: z
      .number()
      .int()
      .describe("How many deregistered watchers the instrument has had."),
  })
  .openapi("InstrumentListItem");

export const instrumentDetail = instrumentListItem
  .extend({
    created_at: isoDateTime,
    updated_at: isoDateTime.optional(),
    run_count: z.number().int().optional(),
    local_retention: localRetention,
  })
  .openapi("InstrumentDetail");
