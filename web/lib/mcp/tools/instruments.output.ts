import { z } from "zod";
import {
  instrumentStatusSchema,
  instrumentTypeSchema,
  isoDateTime,
  localRetentionModeSchema,
} from "@/lib/api/openapi/schemas/common";
import { EFFECTIVE_STATUSES } from "@/lib/api/watcher-status";
import {
  CONNECTION_REASONS,
  CONNECTION_STATES,
  UPLOAD_MODES,
  WATCHER_CONFIG_STATES,
} from "@/lib/instruments/connection";
import { mcpActorTokenSchema, mcpActorUserSchema } from "./common.output";

// Marks a field as deprecated in the tool's output schema. The JSON Schema
// gets `deprecated: true`, and the description starts with "Deprecated." so
// that it shows wherever a client or the docs site lists the field.
export const deprecated = (replacement: string) => ({
  deprecated: true,
  description: `Deprecated. ${replacement}`,
});

/** One instrument's active watcher, from `getInstrumentWatcherInfo`. */
export const instrumentWatcherSchema = z
  .object({
    id: z.string(),
    hostname: z.string().nullable(),
    osInfo: z.string().nullable(),
    version: z
      .string()
      .nullable()
      .describe("Installed watcher version. Null until its first heartbeat."),
    status: z
      .enum(EFFECTIVE_STATUSES)
      .describe(
        "Detailed watcher status. `stale` means no heartbeat for 5 minutes, or no return from a restart within 15."
      ),
    statusReason: z
      .string()
      .nullable()
      .describe(
        "Why the watcher is waiting (`no_settings` when it has no settings, `settings_unavailable` when it couldn't load them, otherwise the problem with its watch folder), or why it stopped for a restart (`system_shutdown` or `auto_update`). The reason stays while the status reads `stale`."
      ),
    lastHeartbeatAt: isoDateTime.nullable(),
    watchDirectory: z
      .string()
      .nullable()
      .describe(
        "The folder the watcher watches, from the settings it runs. A change still waiting for the watcher (configState is pending) shows here once the watcher applies it."
      ),
    filePatterns: z
      .array(z.string())
      .describe("File patterns from the settings the watcher runs, in order."),
    uploadMode: z
      .enum(UPLOAD_MODES)
      .describe("The upload mode in the settings the watcher runs."),
    configState: z
      .enum(WATCHER_CONFIG_STATES)
      .describe(
        "State of the watcher's settings: `pending` (a change is waiting for the watcher), `rejected` (the watcher refused the latest change), `edited_on_pc` (a PC edit takes effect when the watcher restarts), `applied`, or `none`."
      ),
    sharedComputerWith: z
      .array(z.object({ instrumentId: z.string(), displayName: z.string() }))
      .describe(
        "Other instruments whose active watchers run on the same computer (hostnames compared without case)."
      ),
  })
  .nullable()
  .describe("The instrument's one active watcher, or null when it has none.");

export const instrumentConnectionSchema = z
  .object({
    state: z.enum(CONNECTION_STATES),
    reason: z
      .enum(CONNECTION_REASONS)
      .nullable()
      .describe(
        "Why the instrument is offline. Null in every other state. `folder_missing`, `no_settings` and `settings_unavailable` are a running watcher that waits: for its watch folder, for settings, which `data-hub-watcher config edit` on the instrument PC sends, or to load settings it couldn't load, which it tries again at each heartbeat."
      ),
  })
  .describe(
    "Whether new files can reach Data Hub. `online`: the watcher checked in within 5 minutes. `restarting`: the watcher stopped for a Windows restart or an automatic update less than 15 minutes ago. `connecting`: the watcher registered and hasn't sent a heartbeat yet, for up to 15 minutes after it registered or the instrument was confirmed; after that the instrument is `offline` with reason `never_checked_in`. `offline`: anything else. This does not take the instrument's status into account: a pending instrument can be `online`."
  );

const pastWatcherCountSchema = z
  .number()
  .int()
  .describe("How many deregistered watchers the instrument has had.");

/** List-row shape from `getInstrumentListWithCounts` after JSON round-trip. */
export const instrumentListItemSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  status: instrumentStatusSchema,
  instrumentType: instrumentTypeSchema,
  watcher: instrumentWatcherSchema,
  connection: instrumentConnectionSchema,
  pastWatcherCount: pastWatcherCountSchema,
  runCount: z.number().int(),
  runsThisWeek: z.number().int(),
  lastRunAt: isoDateTime.nullable(),
  createdAt: isoDateTime,
});

// Object root so 2025-era MCP clients don't SEP-2106-wrap a bare array as
// `{ result: [...] }` while text content stays unwrapped.
export const listInstrumentsOutputSchema = z.object({
  instruments: z.array(instrumentListItemSchema),
});

/** The instrument's retention setting, from `retentionToMcp`. */
const localRetentionSchema = z
  .object({
    mode: localRetentionModeSchema.describe(
      "`off`: files stay on the instrument PC. `dry_run`: every check runs, the results are counted, and nothing is deleted. `delete`: the watcher permanently deletes each uploaded file that Data Hub confirms is in S3."
    ),
    days: z
      .number()
      .int()
      .nullable()
      .describe(
        "How many days a run must be quiet before its files are due. Null until someone sets it. Kept while the mode is `off`."
      ),
    policyVersion: z
      .number()
      .int()
      .describe("Goes up with every change of the setting."),
    updatedAt: isoDateTime.nullable(),
  })
  .describe(
    "Whether the watcher deletes uploaded files from the instrument PC, and after how many days. Change it with set_local_retention."
  );

/** Detail shape from `getInstrumentById` after JSON round-trip. */
export const getInstrumentOutputSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  status: instrumentStatusSchema,
  instrumentType: instrumentTypeSchema,
  watcher: instrumentWatcherSchema,
  connection: instrumentConnectionSchema,
  pastWatcherCount: pastWatcherCountSchema,
  localRetention: localRetentionSchema,
  runCount: z.number().int(),
  retiredAt: isoDateTime.nullable(),
  retiredByUser: mcpActorUserSchema.nullable(),
  retiredByToken: mcpActorTokenSchema.nullable(),
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
});

/**
 * `options` varies by instrument type (plate reader, gel doc, qPCR, …).
 * Keep it open so new filter keys don't break the tool contract.
 */
export const getInstrumentFilterOptionsOutputSchema = z.object({
  instrumentId: z.string(),
  options: z.record(z.string(), z.unknown()),
});

export const setLocalRetentionOutputSchema = z.object({
  instrumentId: z.string(),
  localRetention: localRetentionSchema,
  // Counted right after the change, from the same conditions the watcher's list
  // uses. S3 isn't asked, so a few of the files counted as due can still stay.
  preview: z
    .object({
      days: z.number().int(),
      watchDirectory: z
        .string()
        .nullable()
        .describe(
          "The folder the watcher last reported. Null when there is no active watcher, or one that hasn't said. Nothing is due then."
        ),
      runsDue: z.number().int(),
      filesDue: z.number().int(),
      bytesDue: z.number().int(),
      filesNotUploaded: z
        .number()
        .int()
        .describe(
          "Files of quiet runs that would stay because they aren't uploaded. Files whose upload failed because they weren't on the PC don't count."
        ),
      filesFolderUnknown: z
        .number()
        .int()
        .describe(
          "Uploaded files of quiet runs that would be skipped because Data Hub doesn't know which folder they came from."
        ),
      filesFolderChanged: z
        .number()
        .int()
        .describe(
          "Uploaded files of quiet runs that would be skipped because they came from another folder than the one the watcher runs now."
        ),
    })
    .nullable()
    .describe(
      "What the mode `delete` would do right away with this number of days. Null when the mode is `off`."
    ),
});
