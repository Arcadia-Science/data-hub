import { z } from "zod";
import {
  isoDateTime,
  uploadModeSchema,
  watcherEventTypeSchema,
  watcherStatusSchema,
} from "@/lib/api/openapi/schemas/common";
import { watcherConfigSettingsSchema } from "@/lib/api/watcher-config/settings";
import { mcpActorTokenSchema, mcpActorUserSchema } from "./common.output";
import { deprecated } from "./instruments.output";

const configRevisionStatusSchema = z.enum([
  "pending",
  "applied",
  "rejected",
  "superseded",
]);

/** List-row shape from `getWatcherList` after JSON round-trip. */
export const watcherListItemSchema = z.object({
  id: z.string(),
  instrumentId: z.string(),
  instrumentDisplayName: z.string().nullable(),
  hostname: z.string().nullable(),
  watcherVersion: z.string().nullable(),
  effectiveStatus: watcherStatusSchema,
  statusReason: z.string().nullable(),
  configRevision: z.number().int().nullable(),
  appliedConfigRevision: z.number().int().nullable(),
  configRevisionStatus: configRevisionStatusSchema.nullable(),
  pcEditAwaitingRestart: z.boolean(),
  lastHeartbeatAt: isoDateTime.nullable(),
  createdAt: isoDateTime,
  deletedAt: isoDateTime.nullable(),
});

// A config revision as MCP tools return it. `settings` keeps the YAML key
// names so it reads the same as the watcher's config file.
export const mcpConfigRevisionSchema = z.object({
  revision: z.number().int(),
  source: z.enum(["web", "pc"]),
  status: configRevisionStatusSchema,
  statusReason: z.string().nullable(),
  settings: watcherConfigSettingsSchema,
  createdAt: isoDateTime,
  resolvedAt: isoDateTime.nullable(),
  createdByUser: mcpActorUserSchema.nullable(),
  createdByToken: mcpActorTokenSchema.nullable(),
});

// Object root so 2025-era MCP clients don't SEP-2106-wrap a bare array as
// `{ result: [...] }` while text content stays unwrapped.
export const listWatchersOutputSchema = z.object({
  watchers: z.array(watcherListItemSchema),
});

export const getWatcherOutputSchema = watcherListItemSchema.extend({
  osInfo: z.string().nullable(),
  configYaml: z
    .string()
    .nullable()
    .meta(
      deprecated(
        "The config.yaml that a watcher before 1.5.0 last pushed. Watcher 1.5.0 and later stop updating it. Read appliedConfigRevisionDetail for the settings the watcher runs, and pendingConfigRevision for a change it hasn't applied yet. Removed once every watcher runs 1.5.0 or later, and no earlier than December 29, 2026."
      )
    ),
  configChecksum: z
    .string()
    .nullable()
    .meta(
      deprecated(
        "The checksum of configYaml, which watcher 1.5.0 and later stop updating. Removed with configYaml."
      )
    ),
  updatedAt: isoDateTime,
  deregisteredByUser: mcpActorUserSchema.nullable(),
  deregisteredByToken: mcpActorTokenSchema.nullable(),
  pendingConfigRevision: mcpConfigRevisionSchema.nullable(),
  appliedConfigRevisionDetail: mcpConfigRevisionSchema.nullable(),
});

export const updateWatcherConfigOutputSchema = z.object({
  watcherId: z.string(),
  revision: mcpConfigRevisionSchema,
});

const watcherEventRowSchema = z.object({
  id: z.number().int(),
  eventType: watcherEventTypeSchema,
  message: z.string(),
  details: z.unknown(),
  timestamp: isoDateTime,
});

export const listWatcherEventsOutputSchema = z.object({
  watcherId: z.string(),
  sinceIso: isoDateTime,
  lookbackHours: z.number().int(),
  rows: z.array(watcherEventRowSchema),
  total: z.number().int(),
});

const watcherHeartbeatRowSchema = z.object({
  id: z.number().int(),
  timestamp: isoDateTime,
  status: z.string(),
  uploadMode: uploadModeSchema.nullable(),
  filesUploadedSinceLast: z.number().int().nullable(),
  runsReportedSinceLast: z.number().int().nullable(),
  errorsSinceLast: z.number().int().nullable(),
  uptimeSeconds: z.number().int().nullable(),
});

export const getWatcherHeartbeatsOutputSchema = z.object({
  watcherId: z.string(),
  sinceIso: isoDateTime,
  lookbackHours: z.number().int(),
  total: z.number().int(),
  heartbeats: z.array(watcherHeartbeatRowSchema),
});
