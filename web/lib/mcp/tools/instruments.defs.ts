import { z } from "zod";
import {
  RETENTION_DAYS_RANGE,
  RETENTION_MODES,
} from "@/lib/api/local-deletion/policy-transitions";
import type { McpToolDef } from "@/lib/mcp/catalog/types";
import {
  getInstrumentFilterOptionsOutputSchema,
  getInstrumentOutputSchema,
  listInstrumentsOutputSchema,
  setLocalRetentionOutputSchema,
} from "./instruments.output";

export const listInstrumentsTool = {
  name: "list_instruments",
  title: "List Instruments",
  description:
    "List all registered lab instruments with run counts, the instrument's connection (whether new files can reach Data Hub, and why not), its one active watcher (host, folder, file patterns, upload mode, settings state), and how many past watchers it has had. Optionally filter by status.",
  group: "instruments",
  scope: "instruments:read",
  inputSchema: {
    status: z
      .enum(["pending", "active", "inactive"])
      .optional()
      .describe("Filter instruments by status"),
  },
  outputSchema: listInstrumentsOutputSchema,
  annotations: { readOnlyHint: true },
} as const satisfies McpToolDef;

export const getInstrumentTool = {
  name: "get_instrument",
  title: "Get Instrument",
  description:
    "Get detailed information about a specific instrument: its connection (online, restarting, connecting or offline, with the reason when offline), its one active watcher (host, OS, version, folder, file patterns, upload mode, settings state, other instruments on the same computer), how many past watchers it has had, and whether uploaded files are deleted from the instrument PC (localRetention).",
  group: "instruments",
  scope: "instruments:read",
  inputSchema: {
    instrumentId: z
      .string()
      .describe(
        "Kebab-case instrument identifier (e.g. 'spectramax-id3-plate-reader')"
      ),
  },
  outputSchema: getInstrumentOutputSchema,
  annotations: { readOnlyHint: true },
} as const satisfies McpToolDef;

export const getInstrumentFilterOptionsTool = {
  name: "get_instrument_filter_options",
  title: "Get Instrument Filter Options",
  description:
    "Return the valid search_runs metadata filter values for one instrument (wavelengths, dye channels, etc.). Prefer the datahub://instruments/{id}/filter-options resource when the client supports resources.",
  group: "instruments",
  scope: "instruments:read",
  inputSchema: {
    instrumentId: z
      .string()
      .describe(
        "Kebab-case instrument identifier (e.g. 'spectramax-id3-plate-reader')"
      ),
  },
  outputSchema: getInstrumentFilterOptionsOutputSchema,
  annotations: { readOnlyHint: true },
} as const satisfies McpToolDef;

export const setLocalRetentionTool = {
  name: "set_local_retention",
  title: "Set Local Retention",
  description:
    "Set whether an instrument's watcher deletes uploaded files from the instrument PC, and after how many days. Admins only. Before calling, call get_instrument, tell the user the old and new mode and days, and get their confirmation. In the mode delete, the watcher permanently deletes each file from the PC once its run has been quiet for that many days and Data Hub has confirmed the same bytes in S3; say so when you ask. dry_run makes every check and deletes nothing, so suggest it before delete on an instrument that hasn't had one. off stops the deleting before the next file. Files that aren't uploaded are never deleted, and the copies in Data Hub stay. Returns the saved setting and preview, the runs, files and bytes that are due right away. dry_run and delete are refused until the instrument's watcher is on 1.6.0 or later. The error says which version it is on.",
  group: "instruments",
  scope: "watchers:admin",
  inputSchema: {
    instrumentId: z
      .string()
      .describe(
        "Kebab-case instrument identifier (e.g. 'spectramax-id3-plate-reader')"
      ),
    mode: z
      .enum(RETENTION_MODES)
      .describe(
        "off keeps every file on the PC, dry_run only counts what delete would do, delete deletes files permanently"
      ),
    days: z
      .number()
      .int()
      .min(RETENTION_DAYS_RANGE.min)
      .max(RETENTION_DAYS_RANGE.max)
      .optional()
      .describe(
        "How many days a run must be quiet before its files are due (1 to 365). Required for dry_run and delete. Left out with off, the last number is kept."
      ),
  },
  outputSchema: setLocalRetentionOutputSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
  },
} as const satisfies McpToolDef;

export const INSTRUMENT_TOOL_DEFS = [
  listInstrumentsTool,
  getInstrumentTool,
  getInstrumentFilterOptionsTool,
  setLocalRetentionTool,
] as const;
