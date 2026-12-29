import type { McpServer } from "@modelcontextprotocol/server";
import { actorToken, actorUser } from "@/lib/api/actor";
import {
  getInstrumentById,
  getInstrumentListWithCounts,
} from "@/lib/api/instruments";
import {
  type SavedRetentionPolicy,
  saveRetentionPolicy,
} from "@/lib/api/local-deletion/policy";
import { previewRetention } from "@/lib/api/local-deletion/preview";
import { retentionToMcp } from "@/lib/api/local-deletion/wire";
import { toolRegistrationConfig } from "@/lib/mcp/catalog/register";
import { resolveInstrumentFilterOptions } from "@/lib/mcp/instrument-filter-options";
import {
  errorResult,
  getMcpUserId,
  requireMcpAdmin,
  requireMcpWrite,
  structuredResult,
} from "@/lib/mcp/tools/helpers";
import {
  getInstrumentFilterOptionsTool,
  getInstrumentTool,
  listInstrumentsTool,
  setLocalRetentionTool,
} from "./instruments.defs";

// Nothing is due while the mode is off, so there is nothing to count.
async function previewOf(
  instrumentId: string,
  { days, mode }: Pick<SavedRetentionPolicy, "days" | "mode">
) {
  if (mode === "off" || days === null) {
    return null;
  }
  const preview = await previewRetention(instrumentId, days);
  return preview && { days, ...preview };
}

export function registerInstrumentTools(server: McpServer) {
  server.registerTool(
    listInstrumentsTool.name,
    toolRegistrationConfig(listInstrumentsTool),
    async ({ status }) => {
      const instruments = await getInstrumentListWithCounts();
      const filtered = status
        ? instruments.filter((i) => i.status === status)
        : instruments;
      return structuredResult({ instruments: filtered });
    }
  );

  server.registerTool(
    getInstrumentTool.name,
    toolRegistrationConfig(getInstrumentTool),
    async ({ instrumentId }) => {
      const instrument = await getInstrumentById(instrumentId);
      if (!instrument) {
        return errorResult(`Instrument '${instrumentId}' not found.`);
      }
      const { localRetention, retiredBy, ...fields } = instrument;
      return structuredResult({
        ...fields,
        localRetention: retentionToMcp(localRetention),
        retiredByUser: actorUser(retiredBy),
        retiredByToken: actorToken(retiredBy),
      });
    }
  );

  server.registerTool(
    getInstrumentFilterOptionsTool.name,
    toolRegistrationConfig(getInstrumentFilterOptionsTool),
    async ({ instrumentId }) => {
      const result = await resolveInstrumentFilterOptions(instrumentId);
      if (!result.ok) {
        return errorResult(result.error);
      }
      return structuredResult({ instrumentId, options: result.options });
    }
  );

  server.registerTool(
    setLocalRetentionTool.name,
    toolRegistrationConfig(setLocalRetentionTool),
    async ({ instrumentId, mode, days }, ctx) => {
      const authInfo = ctx.http?.authInfo;
      const writeError = requireMcpWrite(authInfo);
      if (writeError) {
        return writeError;
      }
      const adminError = await requireMcpAdmin(authInfo);
      if (adminError) {
        return adminError;
      }
      // `requireMcpAdmin` already refused a missing user id.
      const userId = getMcpUserId(authInfo) as string;

      if (mode !== "off" && days === undefined) {
        return errorResult("days is required unless the mode is off.");
      }
      const result = await saveRetentionPolicy({
        actor: { kind: "user", userId },
        days: days ?? null,
        instrumentId,
        mode,
      });
      if (!result.ok) {
        return errorResult(result.message);
      }
      return structuredResult({
        instrumentId,
        localRetention: retentionToMcp(result.policy),
        preview: await previewOf(instrumentId, result.policy),
      });
    }
  );
}
