import { getInstruments } from "@/lib/api/dashboard";
import { buildRunListQuery } from "@/lib/api/instrument-runs";

interface CompletionContext {
  arguments?: Record<string, string>;
}

// A failed completion answers with no suggestions. The SDK would otherwise send
// the error's message to the client, and a database error's message holds the
// SQL text and bound values.
function completionFailed(error: unknown): string[] {
  console.error("[mcp] completion failed:", error);
  return [];
}

export async function completeInstrumentId(value: string): Promise<string[]> {
  try {
    // IDs only — avoid the run/watcher count join used by the instruments list.
    const instruments = await getInstruments();
    const needle = value.toLowerCase();
    return instruments
      .map((i) => i.id)
      .filter((id) => id.toLowerCase().startsWith(needle));
  } catch (error) {
    return completionFailed(error);
  }
}

export async function completeRunId(
  value: string,
  context?: CompletionContext
): Promise<string[]> {
  const instrumentId = context?.arguments?.instrumentId;
  if (!instrumentId) {
    return [];
  }
  try {
    // Push the typed prefix into the DB filter so we aren't limited to the
    // 50 most recent runs. The SDK caps completion values at 100.
    const result = await buildRunListQuery({
      instrumentId,
      search: value,
      page: 1,
      perPage: 100,
      includeDeleted: false,
      sort: "acquired_at",
      order: "desc",
    });
    return result.data.map((row) => row.run_id);
  } catch (error) {
    return completionFailed(error);
  }
}
