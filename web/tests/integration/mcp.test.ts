import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getInstrumentById } from "@/lib/api/instruments";
// biome-ignore lint/performance/noNamespaceImport: integration tests need the full schema module for Db typing
import * as schema from "@/lib/db/schema";
import {
  api,
  closeTestDb,
  getBaseUrl,
  getMcpAccessToken,
  getTestDb,
  resetDb,
  seedTestUser,
} from "@/tests/integration/helpers";

/** Bump when adding/removing an MCP tool so the change shows up in review. */
const EXPECTED_MCP_TOOL_COUNT = 52;

function jsonRpc(method: string, params: unknown = {}, id = 1) {
  return {
    jsonrpc: "2.0" as const,
    id,
    method,
    params,
  };
}

// Fields that `list_instruments` and `get_instrument` returned before
// `watcher`, `connection` and `pastWatcherCount` replaced them.
const REMOVED_INSTRUMENT_FIELDS = [
  "watcherCount",
  "watchersOnline",
  "watchersOffline",
  "hasDeregisteredWatcher",
  "lastWatcherHeartbeatAt",
  "activeWatcherId",
  "activeWatcherHostname",
  "activeWatcherWatchDirectory",
  "activeWatcherDeregistered",
  "filePatterns",
];

const MCP_HEADERS = {
  Accept: "application/json, text/event-stream",
};

async function parseSseResponse(res: Response) {
  const text = await res.text();
  const events = text
    .split("\n\n")
    .filter(Boolean)
    .map((block) => {
      const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
      if (!dataLine) {
        return null;
      }
      return JSON.parse(dataLine.slice("data: ".length));
    })
    .filter(Boolean);
  return events.at(-1);
}

describe("MCP Server (HTTP)", () => {
  let token: string;
  // A personal access token, for the REST calls that cross-check the tools.
  let restToken: string;
  let userId: string;
  let tokenB: string;
  let adminAId: string;
  let adminAToken: string;
  let adminBId: string;
  let adminBToken: string;

  const instrumentId = "mcp-test-instrument";
  const runId = "mcp-test-run";

  beforeAll(async () => {
    await resetDb();
    ({ userId, token: restToken } = await seedTestUser());
    const { userId: userIdB } = await seedTestUser();
    token = await getMcpAccessToken(userId);
    tokenB = await getMcpAccessToken(userIdB);
    // Two admins for the comment-delete tests. Each OAuth sign-in counts
    // against a shared per-IP rate limit, so they are made once here.
    ({ userId: adminAId } = await seedTestUser({ isAdmin: true }));
    ({ userId: adminBId } = await seedTestUser({ isAdmin: true }));
    adminAToken = await getMcpAccessToken(adminAId);
    adminBToken = await getMcpAccessToken(adminBId);

    const db = getTestDb();
    await db.insert(schema.instruments).values({
      id: instrumentId,
      displayName: "MCP Test Instrument",
      status: "active",
      instrumentType: "plate_reader",
    });

    await db.insert(schema.instrumentRuns).values({
      instrumentId,
      runId,
      source: "lambda",
    });
  });

  // Wipe attributions between tool-call tests so each one controls the state
  // it asserts against. The seeded run cascades from `instrument_runs` and
  // survives the delete.
  beforeEach(async () => {
    const db = getTestDb();
    await db.delete(schema.runAttributions);
  });

  afterAll(async () => {
    await closeTestDb();
  });

  // Helper — POST a tools/call request and return the parsed JSON-RPC result.
  async function callTool(
    name: string,
    args: Record<string, unknown>,
    bearer: string = token
  ): Promise<{
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
  }> {
    const res = await api("/mcp/v1", {
      method: "POST",
      token: bearer,
      headers: MCP_HEADERS,
      body: jsonRpc("tools/call", { name, arguments: args }),
    });
    expect(res.status).toBe(200);
    const data = await parseSseResponse(res);
    return data.result;
  }

  // ---- Auth ----------------------------------------------------------------

  it("rejects unauthenticated requests with 401", async () => {
    const res = await api("/mcp/v1", {
      method: "POST",
      headers: MCP_HEADERS,
      body: jsonRpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0" },
      }),
    });
    expect(res.status).toBe(401);
    const challenge = res.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer\b/i);
    expect(challenge).toContain(
      `resource_metadata="${getBaseUrl()}/.well-known/oauth-protected-resource/mcp/v1"`
    );
    expect(challenge).toContain('scope="read write offline_access"');
  });

  // ---- Initialize ----------------------------------------------------------

  it("initializes with a valid OAuth access token", async () => {
    const res = await api("/mcp/v1", {
      method: "POST",
      token,
      headers: MCP_HEADERS,
      body: jsonRpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0" },
      }),
    });
    expect(res.status).toBe(200);
    const data = await parseSseResponse(res);
    expect(data.result).toBeDefined();
    expect(data.result.protocolVersion).toBeTruthy();
    expect(data.result.capabilities).toBeDefined();
  });

  // ---- tools/list ----------------------------------------------------------

  it("lists all registered tools", async () => {
    const res = await api("/mcp/v1", {
      method: "POST",
      token,
      headers: MCP_HEADERS,
      body: jsonRpc("tools/list"),
    });
    expect(res.status).toBe(200);
    const data = await parseSseResponse(res);
    const toolNames: string[] = data.result.tools.map(
      (t: { name: string }) => t.name
    );
    expect(toolNames).toContain("list_instruments");
    expect(toolNames).toContain("get_instrument");
    expect(toolNames).toContain("search_runs");
    expect(toolNames).toContain("get_run");
    expect(toolNames).toContain("list_run_files");
    expect(toolNames).toContain("get_file");
    expect(toolNames).toContain("get_file_download_url");
    expect(toolNames).toContain("get_run_archive");
    expect(toolNames).toContain("get_system_status");
    expect(toolNames).toContain("list_watchers");
    expect(toolNames).toContain("get_watcher_heartbeats");
    expect(toolNames).toContain("reprocess_file");
    expect(toolNames).toContain("claim_run");
    expect(toolNames).toContain("unclaim_run");
    expect(toolNames).toContain("list_run_attributors");
    expect(toolNames).toContain("list_lab_notebooks");
    expect(toolNames).toContain("add_runs_to_lab_notebook");
    expect(toolNames).toContain("global_search");
    expect(toolNames).toContain("get_me");
    expect(toolNames).toContain("list_run_comments");
    expect(toolNames).toContain("reprocess_run");
    expect(toolNames).toContain("cancel_queued_files");
    expect(toolNames).toContain("delete_run");
    expect(toolNames).toContain("delete_files");
    expect(toolNames).toContain("restore_files");
    expect(toolNames).toContain("get_run_report");
    expect(toolNames).toContain("get_watcher");
    expect(toolNames).toContain("list_watcher_events");
    expect(toolNames).toContain("claim_runs");
    expect(toolNames).toContain("get_instrument_filter_options");
    expect(toolNames).toContain("set_local_retention");
    expect(toolNames).toContain("search_docs");
    expect(toolNames).toContain("read_doc");
    expect(toolNames).toContain("search_changelog");
    // Removed after `delete_files` replaced it.
    expect(toolNames).not.toContain("dismiss_file");
    expect(toolNames).toHaveLength(EXPECTED_MCP_TOOL_COUNT);
  });

  // ---- Tool execution (end-to-end) -----------------------------------------

  it("executes list_instruments tool against real DB", async () => {
    const res = await api("/mcp/v1", {
      method: "POST",
      token,
      headers: MCP_HEADERS,
      body: jsonRpc("tools/call", {
        name: "list_instruments",
        arguments: {},
      }),
    });
    expect(res.status).toBe(200);
    const data = await parseSseResponse(res);
    expect(data.result.isError).toBeFalsy();
    const { text } = data.result.content[0];
    const payload = JSON.parse(text) as { instruments: unknown[] };
    expect(payload.instruments).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: instrumentId })])
    );
  });

  // The watcher, connection and past watcher count come from one reader, so the
  // web app's server function, the REST API and the MCP tools return the same
  // answer for the same instrument. None of them returns the older count
  // fields.
  it("get_instrument and list_instruments agree with REST and the web app on the watcher", async () => {
    const db = getTestDb();
    const agreeId = "mcp-agree-instrument";
    const sharedId = "mcp-agree-shared";
    await db.insert(schema.instruments).values([
      { id: agreeId, displayName: "Agree Instrument", status: "active" },
      { id: sharedId, displayName: "Agree Shared", status: "active" },
    ]);
    const yaml = [
      "instrument:",
      "  watch_directory: D:\\Exports",
      "  file_patterns:",
      '    - "*.zz"',
      '    - "*.aa"',
      "  upload_mode: manual",
      "",
    ].join("\n");
    const [live] = await db
      .insert(schema.watchers)
      .values([
        {
          instrumentId: agreeId,
          hostname: "Agree-PC",
          osInfo: "Windows 11",
          watcherVersion: "1.4.2",
          status: "stopped",
          statusReason: "auto_update",
          lastHeartbeatAt: new Date(Date.now() - 60_000),
          configYaml: yaml,
        },
        {
          instrumentId: agreeId,
          hostname: "old-pc",
          status: "stopped",
          deletedAt: new Date(Date.now() - 24 * 60 * 60_000),
        },
        {
          instrumentId: sharedId,
          hostname: "agree-pc",
          status: "watching",
          lastHeartbeatAt: new Date(),
        },
      ])
      .returning({ id: schema.watchers.id });

    const web = await getInstrumentById(agreeId);
    const webWatcher = JSON.parse(JSON.stringify(web?.watcher));
    expect(webWatcher).toMatchObject({
      id: live.id,
      status: "stopped",
      statusReason: "auto_update",
      uploadMode: "manual",
      filePatterns: ["*.zz", "*.aa"],
      sharedComputerWith: [
        { instrumentId: sharedId, displayName: "Agree Shared" },
      ],
    });
    expect(web?.connection).toEqual({ state: "restarting", reason: null });
    expect(web?.pastWatcherCount).toBe(1);

    // MCP get_instrument.
    const mcpDetail = JSON.parse(
      (await callTool("get_instrument", { instrumentId: agreeId })).content[0]
        .text
    );
    expect(mcpDetail.watcher).toEqual(webWatcher);
    expect(mcpDetail.connection).toEqual(web?.connection);
    expect(mcpDetail.pastWatcherCount).toBe(web?.pastWatcherCount);

    // MCP list_instruments.
    const mcpList = JSON.parse(
      (await callTool("list_instruments", {})).content[0].text
    ) as { instruments: Array<{ id: string }> };
    const mcpRow = mcpList.instruments.find((i) => i.id === agreeId) as
      | Record<string, unknown>
      | undefined;
    expect(mcpRow?.watcher).toEqual(webWatcher);
    expect(mcpRow?.connection).toEqual(web?.connection);
    expect(mcpRow?.pastWatcherCount).toBe(1);

    // REST, in snake_case.
    const rest = await (
      await api(`/api/v1/instruments/${agreeId}`, { token: restToken })
    ).json();
    const restList = (await (
      await api("/api/v1/instruments", { token: restToken })
    ).json()) as Array<{ id: string }>;
    for (const row of [rest, restList.find((i) => i.id === agreeId)]) {
      const r = row as {
        connection: unknown;
        past_watcher_count: number;
        watcher: unknown;
      };
      expect(r.connection).toEqual(mcpDetail.connection);
      expect(r.past_watcher_count).toBe(mcpDetail.pastWatcherCount);
      expect(r.watcher).toEqual({
        id: mcpDetail.watcher.id,
        hostname: mcpDetail.watcher.hostname,
        os_info: mcpDetail.watcher.osInfo,
        version: mcpDetail.watcher.version,
        status: mcpDetail.watcher.status,
        status_reason: mcpDetail.watcher.statusReason,
        last_heartbeat_at: mcpDetail.watcher.lastHeartbeatAt,
        watch_directory: mcpDetail.watcher.watchDirectory,
        file_patterns: mcpDetail.watcher.filePatterns,
        upload_mode: mcpDetail.watcher.uploadMode,
        config_state: mcpDetail.watcher.configState,
        shared_computer_with: mcpDetail.watcher.sharedComputerWith.map(
          (other: { displayName: string; instrumentId: string }) => ({
            instrument_id: other.instrumentId,
            display_name: other.displayName,
          })
        ),
      });
    }

    // The tools carry none of the fields that `watcher`, `connection` and
    // `pastWatcherCount` replaced.
    expect(mcpRow).toBeDefined();
    for (const row of [mcpDetail, mcpRow]) {
      for (const field of REMOVED_INSTRUMENT_FIELDS) {
        expect(row, field).not.toHaveProperty(field);
      }
    }
    expect(rest).not.toHaveProperty("watcher_count");
  });

  // ---- Docs tools (end-to-end) ---------------------------------------------

  // Checks the docs bundle is compiled into the production server. The
  // changelog files still come from the source tree under `next start`.
  it("search_docs and read_doc answer from the built app", async () => {
    const search = await callTool("search_docs", {
      query: "how do I revoke a token",
    });
    expect(search.isError).toBeFalsy();
    const results = JSON.parse(search.content[0].text) as {
      results: Array<{ page: string; section: string | null }>;
    };
    expect(results.results.map((r) => r.page)).toContain("manage-tokens");

    const read = await callTool("read_doc", {
      page: "manage-tokens",
      section: "revoke-a-token",
    });
    expect(read.isError).toBeFalsy();
    const doc = JSON.parse(read.content[0].text) as { markdown: string };
    expect(doc.markdown).toContain("## Revoke a token");
  });

  it("search_changelog lists and finds changelog entries in the built app", async () => {
    const listed = await callTool("search_changelog", { limit: 3 });
    expect(listed.isError).toBeFalsy();
    const recent = JSON.parse(listed.content[0].text) as {
      entries: Array<{ id: string; date: string }>;
      total: number;
    };
    expect(recent.entries).toHaveLength(3);
    expect(recent.total).toBeGreaterThanOrEqual(3);
    const dates = recent.entries.map((entry) => entry.date);
    expect(dates).toEqual([...dates].sort().reverse());

    const found = await callTool("search_changelog", {
      query: "Hina large image preview smaller",
    });
    expect(found.isError).toBeFalsy();
    const parsed = JSON.parse(found.content[0].text) as {
      entries: Array<{ id: string; url: string }>;
    };
    const hina = parsed.entries.find(
      (entry) => entry.id === "2026-10-08-hina-large-image-previews"
    );
    expect(hina?.url).toContain(
      "/?changelog=2026-10-08-hina-large-image-previews"
    );
  });

  // ---- Attribution tools (end-to-end) --------------------------------------

  // These tests exercise the auth wiring: `authInfo.extra.userId` is the only
  // user id ever written, regardless of what the client sneaks into
  // arguments. They also cover idempotency and the `ranBy` filter that
  // `search_runs` now accepts.

  it("claim_run attributes the run to the signed-in user and is idempotent", async () => {
    const first = await callTool("claim_run", {
      instrumentId,
      runId,
    });
    expect(first.isError).toBeFalsy();
    const firstParsed = JSON.parse(first.content[0].text);
    expect(firstParsed.attributions).toHaveLength(1);
    expect(firstParsed.attributions[0].userId).toBe(userId);

    const second = await callTool("claim_run", { instrumentId, runId });
    expect(second.isError).toBeFalsy();
    const secondParsed = JSON.parse(second.content[0].text);
    expect(secondParsed.attributions).toHaveLength(1);
    expect(secondParsed.attributions[0].userId).toBe(userId);
  });

  it("claim_run ignores a spoofed userId argument — the signed-in user is the attributor", async () => {
    const result = await callTool("claim_run", {
      instrumentId,
      runId,
      userId: "some-other-user",
    });
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.attributions).toHaveLength(1);
    expect(parsed.attributions[0].userId).toBe(userId);
    expect(parsed.attributions[0].userId).not.toBe("some-other-user");
  });

  it("claim_run on a nonexistent run returns an error", async () => {
    const result = await callTool("claim_run", {
      instrumentId,
      runId: "nonexistent-run",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text.toLowerCase()).toContain("not found");
  });

  // The assistant offers `claim_run` when a run it downloads from is
  // unclaimed, so the download tool has to name the run and its claim status.
  it("get_file_download_url names the file's run and says whether anyone has claimed it", async () => {
    const db = getTestDb();
    const claimRunId = "mcp-claim-status-run";
    const [run] = await db
      .insert(schema.instrumentRuns)
      .values({ instrumentId, runId: claimRunId, source: "watcher" })
      .returning({ id: schema.instrumentRuns.id });
    const [file] = await db
      .insert(schema.files)
      .values({
        instrumentRunId: run.id,
        filename: "claim.csv",
        relativePath: "claim.csv",
        status: "uploaded",
        s3Bucket: "test-raw-data-bucket",
        s3Key: `${instrumentId}/${claimRunId}/claim.csv`,
      })
      .returning({ id: schema.files.id });

    try {
      const before = await callTool("get_file_download_url", {
        fileId: file.id,
      });
      expect(before.isError).toBeFalsy();
      expect(JSON.parse(before.content[0].text)).toMatchObject({
        instrumentId,
        runId: claimRunId,
        unclaimed: true,
      });

      const claimed = await callTool("claim_run", {
        instrumentId,
        runId: claimRunId,
      });
      expect(claimed.isError).toBeFalsy();

      const after = await callTool("get_file_download_url", {
        fileId: file.id,
      });
      expect(after.isError).toBeFalsy();
      expect(JSON.parse(after.content[0].text).unclaimed).toBe(false);
    } finally {
      // Later tests count this instrument's runs. Files don't cascade with
      // their run, so they go first.
      await db.delete(schema.files).where(eq(schema.files.id, file.id));
      await db
        .delete(schema.instrumentRuns)
        .where(eq(schema.instrumentRuns.id, run.id));
    }
  });

  // A run created as ` RUN1 ` is stored as `RUN1`, so a tool call has to find
  // the run whether or not the ID has spaces at either end.
  it("get_run finds a run when the ID has spaces around it", async () => {
    const result = await callTool("get_run", {
      instrumentId,
      runId: ` ${runId} `,
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text).runId).toBe(runId);
  });

  it("claim_run and unclaim_run find a run when the ID has spaces around it and report its stored ID", async () => {
    const claimed = await callTool("claim_run", {
      instrumentId,
      runId: `  ${runId}`,
    });
    expect(claimed.isError).toBeFalsy();
    const claimedBody = JSON.parse(claimed.content[0].text);
    expect(claimedBody.runId).toBe(runId);
    expect(claimedBody.attributions).toHaveLength(1);

    const unclaimed = await callTool("unclaim_run", {
      instrumentId,
      runId: ` ${runId} `,
    });
    expect(unclaimed.isError).toBeFalsy();
    const unclaimedBody = JSON.parse(unclaimed.content[0].text);
    expect(unclaimedBody.runId).toBe(runId);
    expect(unclaimedBody.attributions).toEqual([]);
  });

  it("claim_runs finds runs when the IDs have spaces around them and reports the IDs it could not find as sent", async () => {
    const batch = await callTool("claim_runs", {
      instrumentId,
      runIds: [`${runId} `, runId, " no-such-run ", "   "],
    });
    expect(batch.isError).toBeFalsy();
    const parsed = JSON.parse(batch.content[0].text);
    // Two spellings of one run claim it once, under its stored ID.
    expect(parsed.claimed.map((c: { runId: string }) => c.runId)).toEqual([
      runId,
    ]);
    expect(parsed.claimed[0].attributions).toHaveLength(1);
    expect(parsed.notFound).toEqual([" no-such-run ", "   "]);
  });

  it("get_run does not find a run ID that is only spaces", async () => {
    const result = await callTool("get_run", { instrumentId, runId: "   " });
    expect(result.isError).toBe(true);
    expect(result.content[0].text.toLowerCase()).toContain("not found");
  });

  it("unclaim_run removes attribution and is idempotent", async () => {
    await callTool("claim_run", { instrumentId, runId });

    const first = await callTool("unclaim_run", { instrumentId, runId });
    expect(first.isError).toBeFalsy();
    const firstParsed = JSON.parse(first.content[0].text);
    expect(firstParsed.attributions).toEqual([]);

    const second = await callTool("unclaim_run", { instrumentId, runId });
    expect(second.isError).toBeFalsy();
    const secondParsed = JSON.parse(second.content[0].text);
    expect(secondParsed.attributions).toEqual([]);
  });

  it("search_runs ranBy=<userId> filters runs to that user's attributions", async () => {
    // User A claims the seeded run, then user B searches by user A's id.
    await callTool("claim_run", { instrumentId, runId });

    const ranByA = await callTool(
      "search_runs",
      { instrumentId, ranBy: userId },
      tokenB
    );
    expect(ranByA.isError).toBeFalsy();
    const ranByAParsed = JSON.parse(ranByA.content[0].text);
    const ranByARunIds = ranByAParsed.data.map(
      (r: { run_id: string }) => r.run_id
    );
    expect(ranByARunIds).toContain(runId);

    const unattributed = await callTool(
      "search_runs",
      { instrumentId, ranBy: "unattributed" },
      tokenB
    );
    expect(unattributed.isError).toBeFalsy();
    const unattributedParsed = JSON.parse(unattributed.content[0].text);
    const unattributedRunIds = unattributedParsed.data.map(
      (r: { run_id: string }) => r.run_id
    );
    expect(unattributedRunIds).not.toContain(runId);
  });

  it('search_runs ranBy="me" resolves to the signed-in user', async () => {
    await callTool("claim_run", { instrumentId, runId });

    const result = await callTool("search_runs", {
      instrumentId,
      ranBy: "me",
    });
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content[0].text);
    const runIds = parsed.data.map((r: { run_id: string }) => r.run_id);
    expect(runIds).toContain(runId);
  });

  it("get_me returns the signed-in user", async () => {
    const result = await callTool("get_me", {});
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.id).toBe(userId);
    expect(parsed).toHaveProperty("email");
    expect(parsed).toHaveProperty("isAdmin");
  });

  it("global_search finds the seeded instrument by name", async () => {
    const result = await callTool("global_search", {
      query: "MCP Test",
      scope: "instruments",
    });
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.instruments).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: instrumentId })])
    );
  });

  it("global_search returns a comment written by a token", async () => {
    const db = getTestDb();
    const { tokenId } = await seedTestUser({ tokenName: "mcp-search-bot" });
    const [run] = await db
      .select({ id: schema.instrumentRuns.id })
      .from(schema.instrumentRuns)
      .where(eq(schema.instrumentRuns.runId, runId));
    const [comment] = await db
      .insert(schema.runComments)
      .values({ runId: run.id, tokenId, body: "Bot note MCPSEARCH-ZQX" })
      .returning({ id: schema.runComments.id });

    try {
      const result = await callTool("global_search", {
        query: "MCPSEARCH-ZQX",
        scope: "comments",
      });
      expect(result.isError).toBeFalsy();
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.comments).toEqual([
        expect.objectContaining({
          id: comment.id,
          userId: null,
          userName: null,
          token: { id: tokenId, name: "mcp-search-bot", revoked: false },
        }),
      ]);
    } finally {
      await db
        .delete(schema.runComments)
        .where(eq(schema.runComments.id, comment.id));
    }
  });

  it("list_run_attributors returns the set of attributors for an instrument", async () => {
    await callTool("claim_run", { instrumentId, runId });

    const result = await callTool("list_run_attributors", { instrumentId });
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content[0].text) as {
      attributors: Array<{ userId: string; displayName: string }>;
    };
    expect(parsed.attributors.map((p) => p.userId)).toContain(userId);
  });

  it("get_run response includes the attributions array", async () => {
    await callTool("claim_run", { instrumentId, runId });

    const result = await callTool("get_run", { instrumentId, runId });
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content[0].text);
    expect(Array.isArray(parsed.attributions)).toBe(true);
    expect(parsed.attributions).toHaveLength(1);
    expect(parsed.attributions[0].userId).toBe(userId);
  });

  // ---- Comment mutations (end-to-end) --------------------------------------
  //
  // Exercises the add/edit/delete tools through the HTTP boundary where a real
  // OAuth access token resolves `authInfo.extra.userId`. Covers author-only
  // enforcement (a second user's token is rejected) and the documented
  // idempotency of delete_run_comment.

  it("add/edit/delete_run_comment round-trips and enforces author-only", async () => {
    const add = await callTool("add_run_comment", {
      instrumentId,
      runId,
      body: "hello from mcp",
    });
    expect(add.isError).toBeFalsy();
    const created = JSON.parse(add.content[0].text) as { id: string };
    expect(created.id).toBeTruthy();

    // A different user cannot edit or delete the comment.
    const editOther = await callTool(
      "edit_run_comment",
      { commentId: created.id, body: "tampered" },
      tokenB
    );
    expect(editOther.isError).toBe(true);
    expect(editOther.content[0].text).toMatch(/only edit your own/i);

    const deleteOther = await callTool(
      "delete_run_comment",
      { commentId: created.id },
      tokenB
    );
    expect(deleteOther.isError).toBe(true);
    expect(deleteOther.content[0].text).toMatch(/only delete your own/i);

    const edit = await callTool("edit_run_comment", {
      commentId: created.id,
      body: "edited body",
    });
    expect(edit.isError).toBeFalsy();
    expect(JSON.parse(edit.content[0].text).body).toBe("edited body");

    // Deleting twice both succeed — the tool is documented as idempotent.
    const del1 = await callTool("delete_run_comment", {
      commentId: created.id,
    });
    expect(del1.isError).toBeFalsy();
    expect(JSON.parse(del1.content[0].text).deleted).toBe(true);

    const del2 = await callTool("delete_run_comment", {
      commentId: created.id,
    });
    expect(del2.isError).toBeFalsy();
    expect(JSON.parse(del2.content[0].text).deleted).toBe(true);
  });

  it("add_run_comment puts the comment on the run when the ID has spaces around it", async () => {
    const add = await callTool("add_run_comment", {
      instrumentId,
      runId: ` ${runId} `,
      body: "comment on a padded run ID",
    });
    expect(add.isError).toBeFalsy();
    const created = JSON.parse(add.content[0].text) as { id: string };

    const db = getTestDb();
    const [run] = await db
      .select({ id: schema.instrumentRuns.id })
      .from(schema.instrumentRuns)
      .where(
        and(
          eq(schema.instrumentRuns.instrumentId, instrumentId),
          eq(schema.instrumentRuns.runId, runId)
        )
      );
    const [comment] = await db
      .select({ runId: schema.runComments.runId })
      .from(schema.runComments)
      .where(eq(schema.runComments.id, created.id));
    expect(comment.runId).toBe(run.id);
  });

  // Admins may delete anyone's comment over MCP; members may not.
  it("delete_run_comment lets an admin remove another user's comment", async () => {
    const add = await callTool("add_run_comment", {
      instrumentId,
      runId,
      body: "a member's comment",
    });
    const created = JSON.parse(add.content[0].text) as { id: string };

    const { userId: adminId } = await seedTestUser({ isAdmin: true });
    const adminToken = await getMcpAccessToken(adminId);
    const del = await callTool(
      "delete_run_comment",
      { commentId: created.id },
      adminToken
    );
    expect(del.isError).toBeFalsy();

    const [row] = await getTestDb()
      .select({
        deletedAt: schema.runComments.deletedAt,
        deletedBy: schema.runComments.deletedBy,
      })
      .from(schema.runComments)
      .where(eq(schema.runComments.id, created.id));
    expect(row.deletedAt).toBeInstanceOf(Date);
    expect(row.deletedBy).toBe(adminId);

    // Edit stays author-only, even for admins.
    const second = await callTool("add_run_comment", {
      instrumentId,
      runId,
      body: "another comment",
    });
    const other = JSON.parse(second.content[0].text) as { id: string };
    const edit = await callTool(
      "edit_run_comment",
      { commentId: other.id, body: "reworded" },
      adminToken
    );
    expect(edit.isError).toBe(true);
    expect(edit.content[0].text).toMatch(/only edit your own/i);
  });

  async function addComment(onRunId = runId): Promise<string> {
    const add = await callTool("add_run_comment", {
      instrumentId,
      runId: onRunId,
      body: "a comment to delete",
    });
    return (JSON.parse(add.content[0].text) as { id: string }).id;
  }

  async function readDeletion(commentId: string) {
    const [row] = await getTestDb()
      .select({
        deletedAt: schema.runComments.deletedAt,
        deletedBy: schema.runComments.deletedBy,
      })
      .from(schema.runComments)
      .where(eq(schema.runComments.id, commentId));
    return row;
  }

  it("delete_run_comment refuses an admin whose role was removed", async () => {
    const commentId = await addComment();
    const db = getTestDb();
    await db
      .update(schema.users)
      .set({ isAdmin: false })
      .where(eq(schema.users.id, adminBId));

    try {
      // The access token was issued while adminB was an admin. The tool
      // reads the role from the database on each call, so this is refused.
      const del = await callTool(
        "delete_run_comment",
        { commentId },
        adminBToken
      );
      expect(del.isError).toBe(true);
      expect(del.content[0].text).toMatch(/only delete your own/i);
      expect((await readDeletion(commentId)).deletedAt).toBeNull();
    } finally {
      await db
        .update(schema.users)
        .set({ isAdmin: true })
        .where(eq(schema.users.id, adminBId));
    }
  });

  it("delete_run_comment by a second admin keeps the first deleter", async () => {
    const commentId = await addComment();

    const first = await callTool(
      "delete_run_comment",
      { commentId },
      adminAToken
    );
    expect(first.isError).toBeFalsy();
    expect((await readDeletion(commentId)).deletedBy).toBe(adminAId);

    const second = await callTool(
      "delete_run_comment",
      { commentId },
      adminBToken
    );
    expect(second.isError).toBeFalsy();
    expect(JSON.parse(second.content[0].text).deleted).toBe(true);
    expect((await readDeletion(commentId)).deletedBy).toBe(adminAId);
  });

  it("delete_run_comment refuses a comment on a soft-deleted run", async () => {
    const db = getTestDb();
    const deletedRunId = "mcp-comment-deleted-run";
    const [run] = await db
      .insert(schema.instrumentRuns)
      .values({ instrumentId, runId: deletedRunId, source: "lambda" })
      .returning({ id: schema.instrumentRuns.id });
    const liveId = await addComment(deletedRunId);
    const alreadyDeletedId = await addComment(deletedRunId);
    expect(
      (
        await callTool(
          "delete_run_comment",
          { commentId: alreadyDeletedId },
          adminAToken
        )
      ).isError
    ).toBeFalsy();

    await db
      .update(schema.instrumentRuns)
      .set({ deletedAt: new Date() })
      .where(eq(schema.instrumentRuns.id, run.id));

    const refused = await callTool(
      "delete_run_comment",
      { commentId: liveId },
      adminAToken
    );
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/soft-deleted run/i);
    expect((await readDeletion(liveId)).deletedAt).toBeNull();

    // A comment that was already deleted stays an idempotent success.
    const again = await callTool(
      "delete_run_comment",
      { commentId: alreadyDeletedId },
      adminAToken
    );
    expect(again.isError).toBeFalsy();
    expect(JSON.parse(again.content[0].text).deleted).toBe(true);
  });

  // ---- Upload requests (end-to-end) ----------------------------------------

  it("request_run_upload queues detected files and rejects unknown ids", async () => {
    const db = getTestDb();
    const uploadInstrument = "mcp-upload-instrument";
    const uploadRun = "mcp-upload-run";

    await db.insert(schema.instruments).values({
      id: uploadInstrument,
      displayName: "MCP Upload Instrument",
      status: "active",
      instrumentType: "plate_reader",
    });
    await db.insert(schema.watchers).values({
      instrumentId: uploadInstrument,
      hostname: "online-pc",
      status: "watching",
      lastHeartbeatAt: new Date(),
    });
    const [run] = await db
      .insert(schema.instrumentRuns)
      .values({
        instrumentId: uploadInstrument,
        runId: uploadRun,
        source: "watcher",
      })
      .returning({ id: schema.instrumentRuns.id });
    const inserted = await db
      .insert(schema.files)
      .values([
        { instrumentRunId: run.id, filename: "a.csv", relativePath: "a.csv" },
        { instrumentRunId: run.id, filename: "b.csv", relativePath: "b.csv" },
      ])
      .returning({ id: schema.files.id });
    const uploadFileIds = inserted.map((f) => f.id);

    const ok = await callTool("request_run_upload", {
      instrumentId: uploadInstrument,
      runId: uploadRun,
      fileIds: uploadFileIds,
    });
    expect(ok.isError).toBeFalsy();
    expect(JSON.parse(ok.content[0].text).filesQueued).toBe(2);

    // An id that isn't part of this run is rejected by the shared helper.
    const badId = await callTool("request_run_upload", {
      instrumentId: uploadInstrument,
      runId: uploadRun,
      fileIds: [999_999],
    });
    expect(badId.isError).toBe(true);
    expect(badId.content[0].text).toMatch(/not found/i);
  });

  // ---- Cancel queued files (end-to-end) -------------------------------------

  it("cancel_queued_files fails a run's queued files and leaves the others alone", async () => {
    const db = getTestDb();
    const cancelInstrument = "mcp-cancel-instrument";
    const cancelRun = "mcp-cancel-run";

    await db.insert(schema.instruments).values({
      id: cancelInstrument,
      displayName: "MCP Cancel Instrument",
      status: "active",
      instrumentType: "plate_reader",
    });
    const [run] = await db
      .insert(schema.instrumentRuns)
      .values({
        instrumentId: cancelInstrument,
        runId: cancelRun,
        source: "lambda",
      })
      .returning({ id: schema.instrumentRuns.id });
    const seeded = await db
      .insert(schema.files)
      .values(
        [
          { name: "queued-a.csv", status: "queued" as const },
          { name: "queued-b.csv", status: "queued" as const },
          { name: "running.csv", status: "processing" as const },
          { name: "done.csv", status: "completed" as const },
        ].map(({ name, status }) => ({
          instrumentRunId: run.id,
          filename: name,
          relativePath: name,
          category: "raw" as const,
          status,
          queuedAt: status === "queued" ? new Date() : null,
        }))
      )
      .returning({ id: schema.files.id, filename: schema.files.filename });
    const idOf = (name: string) =>
      seeded.find((f) => f.filename === name)?.id ?? -1;

    const result = await callTool("cancel_queued_files", {
      instrumentId: cancelInstrument,
      runId: cancelRun,
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text)).toEqual({
      instrumentId: cancelInstrument,
      runId: cancelRun,
      filesCancelled: 2,
    });

    const rows = await db
      .select()
      .from(schema.files)
      .where(eq(schema.files.instrumentRunId, run.id));
    const byName = new Map(rows.map((r) => [r.filename, r]));
    for (const name of ["queued-a.csv", "queued-b.csv"]) {
      expect(byName.get(name)?.id).toBe(idOf(name));
      expect(byName.get(name)?.status).toBe("failed");
      expect(byName.get(name)?.queuedAt).toBeNull();
      expect(byName.get(name)?.errorMessage).toMatch(/cancelled/);
    }
    expect(byName.get("running.csv")?.status).toBe("processing");
    expect(byName.get("done.csv")?.status).toBe("completed");

    // Nothing is queued any more.
    const again = await callTool("cancel_queued_files", {
      instrumentId: cancelInstrument,
      runId: cancelRun,
    });
    expect(JSON.parse(again.content[0].text).filesCancelled).toBe(0);

    const unknown = await callTool("cancel_queued_files", {
      instrumentId: cancelInstrument,
      runId: "no-such-run",
    });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toMatch(/not found/i);
  });

  // ---- Delete / restore round-trip (end-to-end) ----------------------------

  it("delete_run then restore_run round-trips the soft-delete", async () => {
    const db = getTestDb();
    const lifecycleInstrument = "mcp-lifecycle-instrument";
    const lifecycleRun = "mcp-lifecycle-run";

    await db.insert(schema.instruments).values({
      id: lifecycleInstrument,
      displayName: "MCP Lifecycle Instrument",
      status: "active",
      instrumentType: "plate_reader",
    });
    await db.insert(schema.instrumentRuns).values({
      instrumentId: lifecycleInstrument,
      runId: lifecycleRun,
      source: "lambda",
    });

    const del = await callTool("delete_run", {
      instrumentId: lifecycleInstrument,
      runId: lifecycleRun,
    });
    expect(del.isError).toBeFalsy();
    const delParsed = JSON.parse(del.content[0].text);
    expect(delParsed.deletedAt).toBeTruthy();
    expect(delParsed.alreadyApplied).toBe(false);

    // Deleting again is an idempotent no-op: still success, flagged as such,
    // and the original deletion timestamp is preserved.
    const delAgain = await callTool("delete_run", {
      instrumentId: lifecycleInstrument,
      runId: lifecycleRun,
    });
    expect(delAgain.isError).toBeFalsy();
    const delAgainParsed = JSON.parse(delAgain.content[0].text);
    expect(delAgainParsed.alreadyApplied).toBe(true);
    expect(delAgainParsed.deletedAt).toBe(delParsed.deletedAt);

    // get_run still resolves the run but now surfaces the soft-delete stamp.
    const afterDelete = await callTool("get_run", {
      instrumentId: lifecycleInstrument,
      runId: lifecycleRun,
    });
    expect(afterDelete.isError).toBeFalsy();
    expect(JSON.parse(afterDelete.content[0].text).deletedAt).toBeTruthy();

    const restore = await callTool("restore_run", {
      instrumentId: lifecycleInstrument,
      runId: lifecycleRun,
    });
    expect(restore.isError).toBeFalsy();
    const restoreParsed = JSON.parse(restore.content[0].text);
    expect(restoreParsed.deletedAt).toBeNull();
    expect(restoreParsed.alreadyApplied).toBe(false);

    // Restoring an already-live run is an idempotent no-op.
    const restoreAgain = await callTool("restore_run", {
      instrumentId: lifecycleInstrument,
      runId: lifecycleRun,
    });
    expect(restoreAgain.isError).toBeFalsy();
    const restoreAgainParsed = JSON.parse(restoreAgain.content[0].text);
    expect(restoreAgainParsed.deletedAt).toBeNull();
    expect(restoreAgainParsed.alreadyApplied).toBe(true);

    const afterRestore = await callTool("get_run", {
      instrumentId: lifecycleInstrument,
      runId: lifecycleRun,
    });
    expect(afterRestore.isError).toBeFalsy();
    expect(JSON.parse(afterRestore.content[0].text).deletedAt).toBeNull();
  });

  // ---- Records written by a token ------------------------------------------
  //
  // Tokens act as themselves, so rows they write carry a token instead of a
  // user. MCP callers are always people; they read these rows through the
  // `*ByToken` fields and cannot edit a token's comments.

  it("read tools name the token that wrote a record", async () => {
    const { tokenId } = await seedTestUser({ tokenName: "Cleanup Bot" });
    const db = getTestDb();
    const tokenInstrument = "mcp-token-written-instrument";
    await db.insert(schema.instruments).values({
      id: tokenInstrument,
      displayName: "Token Written Instrument",
      status: "inactive",
      retiredAt: new Date(),
      retiredByToken: tokenId,
    });
    const [run] = await db
      .insert(schema.instrumentRuns)
      .values({
        instrumentId: tokenInstrument,
        runId: "token-written-run",
        source: "lambda",
        deletedAt: new Date(),
        deletedByToken: tokenId,
      })
      .returning({ id: schema.instrumentRuns.id });
    const [watcher] = await db
      .insert(schema.watchers)
      .values({
        instrumentId: tokenInstrument,
        hostname: "retired-pc",
        status: "stopped",
        deletedAt: new Date(),
        deregisteredByToken: tokenId,
      })
      .returning({ id: schema.watchers.id });
    const [comment] = await db
      .insert(schema.runComments)
      .values({ runId: run.id, tokenId, body: "note from a token" })
      .returning({ id: schema.runComments.id });
    const expectedToken = { id: tokenId, name: "Cleanup Bot" };

    const instrument = await callTool("get_instrument", {
      instrumentId: tokenInstrument,
    });
    const instrumentBody = JSON.parse(instrument.content[0].text);
    expect(instrumentBody.retiredByUser).toBeNull();
    expect(instrumentBody.retiredByToken).toEqual(expectedToken);

    const runResult = await callTool("get_run", {
      instrumentId: tokenInstrument,
      runId: "token-written-run",
      include: ["comments"],
    });
    const runBody = JSON.parse(runResult.content[0].text);
    expect(runBody.deletedBy).toBeNull();
    expect(runBody.deletedByUser).toBeNull();
    expect(runBody.deletedByToken).toEqual(expectedToken);
    expect(runBody.comments[0].user).toBeNull();
    expect(runBody.comments[0].token).toEqual(expectedToken);

    const watcherResult = await callTool("get_watcher", {
      watcherId: watcher.id,
    });
    const watcherBody = JSON.parse(watcherResult.content[0].text);
    expect(watcherBody.deregisteredByUser).toBeNull();
    expect(watcherBody.deregisteredByToken).toEqual(expectedToken);

    const edit = await callTool("edit_run_comment", {
      commentId: comment.id,
      body: "tampered",
    });
    expect(edit.isError).toBe(true);
    expect(edit.content[0].text).toMatch(/only edit your own/i);
  });

  // ---- Deleting files from the instrument PC -------------------------------

  it("set_local_retention is for admins, and returns what is due right away", async () => {
    const db = getTestDb();
    const retentionInstrument = "mcp-retention-instrument";
    const quiet = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    await db.insert(schema.instruments).values({
      id: retentionInstrument,
      displayName: "MCP Retention Instrument",
      status: "active",
    });
    await db.insert(schema.watchers).values({
      instrumentId: retentionInstrument,
      runningWatchDirectory: "D:\\Lab Data",
      status: "watching",
      watcherVersion: "1.6.0",
    });
    const [run] = await db
      .insert(schema.instrumentRuns)
      .values({
        createdAt: quiet,
        instrumentId: retentionInstrument,
        runId: "quiet-run",
        source: "watcher",
      })
      .returning({ id: schema.instrumentRuns.id });
    const uploaded = {
      detectedAt: quiet,
      instrumentRunId: run.id,
      localFolder: "d:\\lab data",
      status: "completed" as const,
      uploadedAt: quiet,
    };
    await db.insert(schema.files).values([
      {
        ...uploaded,
        filename: "a.csv",
        relativePath: "a.csv",
        s3Bucket: "raw",
        s3Key: "mcp-retention/a.csv",
        sizeBytes: 100,
      },
      {
        ...uploaded,
        filename: "b.csv",
        localFolder: "c:\\users\\pat example\\exports",
        relativePath: "b.csv",
        s3Bucket: "raw",
        s3Key: "mcp-retention/b.csv",
        sizeBytes: 100,
      },
      {
        detectedAt: quiet,
        filename: "c.csv",
        instrumentRunId: run.id,
        relativePath: "c.csv",
        status: "detected",
      },
    ]);
    const args = {
      instrumentId: retentionInstrument,
      mode: "delete",
      days: 30,
    };
    const readPolicy = async () =>
      JSON.parse(
        (
          await callTool("get_instrument", {
            instrumentId: retentionInstrument,
          })
        ).content[0].text
      ).localRetention;

    const refused = await callTool("set_local_retention", args, token);
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/Admin role required/);
    const noDays = await callTool(
      "set_local_retention",
      { instrumentId: retentionInstrument, mode: "delete" },
      adminAToken
    );
    expect(noDays.isError).toBe(true);
    expect(noDays.content[0].text).toMatch(/days is required/);
    const nowhere = await callTool(
      "set_local_retention",
      { ...args, instrumentId: "nowhere" },
      adminAToken
    );
    expect(nowhere.isError).toBe(true);
    expect(nowhere.content[0].text).toContain("'nowhere' not found");
    const setVersion = (watcherVersion: string | null) =>
      db
        .update(schema.watchers)
        .set({ watcherVersion })
        .where(eq(schema.watchers.instrumentId, retentionInstrument));
    await setVersion("1.5.0");
    const tooOld = await callTool("set_local_retention", args, adminAToken);
    expect(tooOld.isError).toBe(true);
    expect(tooOld.content[0].text).toBe(
      "Dry run and Delete need watcher 1.6.0 or later. This instrument's watcher is on 1.5.0."
    );
    await setVersion("1.6.0");
    expect(await readPolicy()).toEqual({
      mode: "off",
      days: null,
      policyVersion: 0,
      updatedAt: null,
    });

    const saved = await callTool("set_local_retention", args, adminAToken);
    expect(saved.isError).toBeFalsy();
    expect(saved.content[0].text).not.toMatch(/pat example/i);
    const body = JSON.parse(saved.content[0].text);
    expect(body).toEqual({
      instrumentId: retentionInstrument,
      localRetention: {
        mode: "delete",
        days: 30,
        policyVersion: 1,
        updatedAt: expect.any(String),
      },
      preview: {
        days: 30,
        watchDirectory: "D:\\Lab Data",
        runsDue: 1,
        filesDue: 1,
        bytesDue: 100,
        filesNotUploaded: 1,
        filesFolderUnknown: 0,
        filesFolderChanged: 1,
      },
    });
    expect(await readPolicy()).toEqual(body.localRetention);
    const [stored] = await db
      .select({ by: schema.instruments.localRetentionUpdatedBy })
      .from(schema.instruments)
      .where(eq(schema.instruments.id, retentionInstrument));
    expect(stored.by).toBe(adminAId);

    const off = await callTool(
      "set_local_retention",
      { instrumentId: retentionInstrument, mode: "off" },
      adminAToken
    );
    expect(JSON.parse(off.content[0].text)).toMatchObject({
      localRetention: { mode: "off", days: 30, policyVersion: 2 },
      preview: null,
    });
  });

  it("get_run, list_run_files and get_file say what happened on the instrument PC, without the folder", async () => {
    const db = getTestDb();
    const pcInstrument = "mcp-pc-copy-instrument";
    const at = new Date("2026-01-05T00:00:00.000Z");
    await db.insert(schema.instruments).values({
      id: pcInstrument,
      displayName: "MCP PC Copy Instrument",
      status: "active",
    });
    const [run] = await db
      .insert(schema.instrumentRuns)
      .values({
        instrumentId: pcInstrument,
        runId: "pc-run",
        source: "watcher",
      })
      .returning({ id: schema.instrumentRuns.id });
    const file = {
      detectedAt: at,
      instrumentRunId: run.id,
      localFolder: "c:\\users\\pat example\\exports",
      localStateAt: at,
      status: "completed" as const,
      uploadedAt: at,
    };
    const [gone] = await db
      .insert(schema.files)
      .values([
        {
          ...file,
          filename: "a.csv",
          localState: "deleted",
          relativePath: "a.csv",
        },
        {
          ...file,
          filename: "b.csv",
          localKeptReason: "changed",
          localState: "kept",
          relativePath: "b.csv",
        },
      ])
      .returning({ id: schema.files.id });
    const read = async (name: string, args: Record<string, unknown>) => {
      const answer = await callTool(name, args);
      expect(answer.isError, name).toBeFalsy();
      expect(JSON.stringify(answer), name).not.toMatch(/pat example/i);
      expect(answer.content[0].text, name).not.toContain("localFolder");
      return JSON.parse(answer.content[0].text);
    };
    const runArgs = { instrumentId: pcInstrument, runId: "pc-run" };
    const iso = at.toISOString();

    const runBody = await read("get_run", { ...runArgs, include: ["files"] });
    expect(runBody.localCopy).toEqual({
      state: "partly_deleted",
      date: iso,
      filesDeleted: 1,
      filesNotFound: 0,
      filesKept: 1,
      filesNotUploaded: 0,
      filesUnchecked: 0,
    });
    const listed = await read("list_run_files", runArgs);
    for (const files of [runBody.files, listed.data]) {
      expect(
        files.map((f: Record<string, unknown>) => [
          f.filename,
          f.localState,
          f.localKeptReason,
          f.localStateAt,
        ])
      ).toEqual(
        expect.arrayContaining([
          ["a.csv", "deleted", null, iso],
          ["b.csv", "kept", "changed", iso],
        ])
      );
    }
    expect(await read("get_file", { fileId: gone.id })).toMatchObject({
      localState: "deleted",
      localKeptReason: null,
      localStateAt: iso,
    });
  });

  // ---- Watcher config ------------------------------------------------------

  it("update_watcher_config says how to set the settings Data Hub doesn't have", async () => {
    const db = getTestDb();
    await db.insert(schema.instruments).values({
      id: "mcp-config-refused",
      displayName: "MCP Config Refused",
      status: "active",
    });
    // Data Hub can't read this run pattern, so it has no revision.
    const [watcher] = await db
      .insert(schema.watchers)
      .values({
        instrumentId: "mcp-config-refused",
        watcherVersion: "1.5.0",
        status: "watching",
        lastHeartbeatAt: new Date(),
        configYaml: [
          "instrument:",
          "  id: mcp-config-refused",
          "  watch_directory: /data/plate",
          "  file_patterns: ['*.csv']",
          "  run_detection:",
          "    pattern: '^(?P<run>[^_]+)'",
        ].join("\n"),
      })
      .returning({ id: schema.watchers.id });
    const update = () =>
      callTool(
        "update_watcher_config",
        {
          watcherId: watcher.id,
          baseRevision: null,
          settings: { upload_mode: "manual" },
        },
        adminAToken
      );

    // From 1.5.0 the watcher doesn't read its settings from config.yaml.
    const later = await update();
    expect(later.isError).toBe(true);
    expect(later.content[0].text).toContain("data-hub-watcher config edit");
    expect(later.content[0].text).not.toContain("config.yaml");

    await db
      .update(schema.watchers)
      .set({ watcherVersion: "1.4.8" })
      .where(eq(schema.watchers.id, watcher.id));
    const before = await update();
    expect(before.isError).toBe(true);
    expect(before.content[0].text).toContain("Fix config.yaml");
  });

  it("update_watcher_config is for admins and merges over the latest settings", async () => {
    const db = getTestDb();
    const configInstrument = "mcp-config-instrument";
    await db.insert(schema.instruments).values({
      id: configInstrument,
      displayName: "MCP Config Instrument",
      status: "active",
    });
    const [watcher] = await db
      .insert(schema.watchers)
      .values({
        instrumentId: configInstrument,
        watcherVersion: "1.4.0",
        status: "watching",
        lastHeartbeatAt: new Date(),
        configYaml: [
          "instrument:",
          "  id: mcp-config-instrument",
          "  watch_directory: /data/plate",
          "  file_patterns: ['*.csv']",
          "  run_detection:",
          "    pattern: '^([^_]+)'",
          "    recursive: false",
        ].join("\n"),
      })
      .returning({ id: schema.watchers.id });

    const args = {
      watcherId: watcher.id,
      baseRevision: null,
      settings: { file_patterns: ["*.csv", "*.AZE"] },
    };

    const refused = await callTool("update_watcher_config", args, token);
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/Admin role required/);

    const saved = await callTool("update_watcher_config", args, adminAToken);
    expect(saved.isError).toBeFalsy();
    const body = JSON.parse(saved.content[0].text);
    expect(body.revision).toMatchObject({
      revision: 1,
      source: "web",
      status: "pending",
      createdByUser: { userId: adminAId },
    });
    expect(body.revision.settings).toMatchObject({
      watch_directory: "/data/plate",
      file_patterns: ["*.csv", "*.AZE"],
      run_detection: { pattern: "^([^_]+)", recursive: false },
      upload_mode: "auto",
    });

    const detail = await callTool("get_watcher", { watcherId: watcher.id });
    const detailBody = JSON.parse(detail.content[0].text);
    expect(detailBody.configRevision).toBe(1);
    expect(detailBody.pendingConfigRevision).toMatchObject({ revision: 1 });

    const stale = await callTool("update_watcher_config", args, adminAToken);
    expect(stale.isError).toBe(true);
    expect(stale.content[0].text).toMatch(/stale_revision/);

    // A rejected change isn't carried into the next partial update: the
    // merge starts from the settings the watcher kept.
    await db
      .update(schema.watcherConfigRevisions)
      .set({ status: "rejected", resolvedAt: new Date() })
      .where(eq(schema.watcherConfigRevisions.watcherId, watcher.id));
    const next = await callTool(
      "update_watcher_config",
      {
        watcherId: watcher.id,
        baseRevision: 1,
        settings: { upload_mode: "manual" },
      },
      adminAToken
    );
    expect(next.isError).toBeFalsy();
    expect(JSON.parse(next.content[0].text).revision).toMatchObject({
      revision: 2,
      settings: { file_patterns: ["*.csv"], upload_mode: "manual" },
    });

    // A PC edit the running watcher hasn't loaded is flagged as waiting for
    // a restart, while appliedConfigRevision says what it runs.
    await db
      .update(schema.watcherConfigRevisions)
      .set({ status: "applied", resolvedAt: new Date() })
      .where(
        and(
          eq(schema.watcherConfigRevisions.watcherId, watcher.id),
          eq(schema.watcherConfigRevisions.revision, 2)
        )
      );
    await db.insert(schema.watcherConfigRevisions).values({
      watcherId: watcher.id,
      revision: 3,
      source: "pc",
      status: "applied",
      settings: JSON.parse(next.content[0].text).revision.settings,
      resolvedAt: new Date(),
    });
    await db
      .update(schema.watchers)
      .set({ configRevision: 3, appliedConfigRevision: 2 })
      .where(eq(schema.watchers.id, watcher.id));
    const edited = JSON.parse(
      (await callTool("get_watcher", { watcherId: watcher.id })).content[0].text
    );
    expect(edited).toMatchObject({
      appliedConfigRevision: 2,
      configRevision: 3,
      pcEditAwaitingRestart: true,
    });
  });

  // ---- OAuth scope enforcement (coarse read / write) ----------------------
  //
  // Transport requires `read` only. The WWW-Authenticate challenge still
  // advertises `read write` so Cursor requests both. Mutating tools gate on
  // `write` via `requireMcpWrite`. The read-only counterpart lives in
  // `mcp-oauth.test.ts`.

  it("an access token with read and write can call mutating tools", async () => {
    const claim = await callTool("claim_run", { instrumentId, runId });
    expect(claim.isError).toBeFalsy();

    // Nonexistent file: write gate passes, then the helper returns not-found.
    const reprocess = await callTool("reprocess_file", { fileId: 99_999 });
    expect(reprocess.isError).toBe(true);
    expect(reprocess.content[0].text).toMatch(/not found/);
    expect(reprocess.content[0].text).not.toMatch(/missing required scope/);
  });

  it("rejects a dhub_ personal access token", async () => {
    const { token: pat } = await seedTestUser();

    // The same token works on the REST API, so MCP refused a valid token.
    const rest = await api("/api/v1/instruments", { token: pat });
    expect(rest.status).toBe(200);

    const res = await api("/mcp/v1", {
      method: "POST",
      token: pat,
      headers: MCP_HEADERS,
      body: jsonRpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0" },
      }),
    });
    expect(res.status).toBe(401);
  });

  // ---- Lab notebooks --------------------------------------------------------
  // The notebook tools act as the signed-in user. Another user can change the
  // same notebook, and get_run, search_runs, and global_search report it.

  function parseResult(result: { content: Array<{ text: string }> }) {
    return JSON.parse(result.content[0].text);
  }

  async function runNotebookIds(): Promise<string[]> {
    const run = parseResult(await callTool("get_run", { instrumentId, runId }));
    return run.labNotebooks.map((notebook: { id: string }) => notebook.id);
  }

  it("create_lab_notebook, add and remove runs, and the run tools list the lab notebook", async () => {
    const pageId = "0123456789abcdef0123456789abcdef";
    const create = await callTool("create_lab_notebook", {
      url: `https://www.notion.so/lab/Heat-stress-${pageId}`,
      name: "Heat stress",
      instrumentId,
      runIds: [runId, "mcp-missing-run"],
      userId: "spoofed-user",
    });
    expect(create.isError).toBeFalsy();
    const created = parseResult(create);
    expect(created.runs.counts).toMatchObject({ added: 1, not_found: 1 });
    const notebook = created.labNotebook;
    expect(notebook.created_by.id).toBe(userId);
    // The API and MCP leave the owner empty unless the caller sets one.
    expect(notebook.owner).toBeNull();
    expect(notebook.run_count).toBe(1);

    const run = parseResult(await callTool("get_run", { instrumentId, runId }));
    expect(run).not.toHaveProperty("notebookLinks");
    expect(run.labNotebooks).toEqual([
      expect.objectContaining({ id: notebook.id, name: "Heat stress" }),
    ]);

    const linked = parseResult(
      await callTool("search_runs", { instrumentId, hasLabNotebook: true })
    );
    expect(linked.data.map((r: { run_id: string }) => r.run_id)).toEqual([
      runId,
    ]);
    expect(linked.data[0].lab_notebooks).toHaveLength(1);

    // A pasted link finds the notebook, and not its runs.
    const found = parseResult(
      await callTool("global_search", {
        query: `notion.so/Renamed-${pageId}?pvs=4`,
      })
    );
    expect(found.lab_notebooks).toEqual([
      {
        type: "lab_notebook",
        id: notebook.id,
        name: "Heat stress",
        url: notebook.url,
        runCount: 1,
      },
    ]);
    expect(found.runs).toEqual([]);

    const listed = parseResult(
      await callTool("list_lab_notebooks", { query: `notion.so/${pageId}` })
    );
    expect(listed.data.map((n: { id: string }) => n.id)).toEqual([notebook.id]);

    // The same page in another form already has this notebook.
    const again = await callTool("create_lab_notebook", {
      url: `http://notion.so/${pageId}`,
      name: "Heat stress again",
    });
    expect(again.isError).toBe(true);
    expect(again.content[0].text).toContain(notebook.id);
    expect(again.content[0].text).toContain("add_runs_to_lab_notebook");

    const update = await callTool(
      "update_lab_notebook",
      { labNotebookId: notebook.id, name: "Heat stress day 1", ownerId: "me" },
      tokenB
    );
    expect(update.isError).toBeFalsy();
    const updated = parseResult(update);
    expect(updated.name).toBe("Heat stress day 1");
    expect(updated.created_by.id).toBe(userId);
    expect(updated.updated_by.id).not.toBe(userId);
    expect(updated.owner.id).toBe(updated.updated_by.id);

    const remove = await callTool("remove_runs_from_lab_notebook", {
      labNotebookId: notebook.id,
      instrumentId,
      runIds: [runId],
    });
    expect(remove.isError).toBeFalsy();
    expect(parseResult(remove).counts.removed).toBe(1);

    const unlinked = parseResult(
      await callTool("search_runs", { instrumentId, hasLabNotebook: true })
    );
    expect(unlinked.data).toHaveLength(0);
    // A notebook whose last run is removed stays.
    const kept = parseResult(
      await callTool("get_lab_notebook", { labNotebookId: notebook.id })
    );
    expect(kept).toMatchObject({ run_count: 0, deleted_at: null });
  });

  it("delete_lab_notebook hides it from runs and restore_lab_notebook brings it back", async () => {
    const url = "https://example.com/eln/delete-me";
    const notebook = parseResult(
      await callTool("create_lab_notebook", {
        url,
        name: "Delete me",
        instrumentId,
        runIds: [runId],
      })
    ).labNotebook;
    expect(await runNotebookIds()).toEqual([notebook.id]);

    const del = await callTool("delete_lab_notebook", {
      labNotebookId: notebook.id,
    });
    expect(del.isError).toBeFalsy();
    expect(parseResult(del).deleted_by.id).toBe(userId);
    expect(await runNotebookIds()).toEqual([]);

    const live = parseResult(
      await callTool("list_lab_notebooks", { query: "Delete me" })
    );
    expect(live.data).toHaveLength(0);
    const all = parseResult(
      await callTool("list_lab_notebooks", {
        query: "Delete me",
        includeDeleted: true,
      })
    );
    expect(all.data.map((n: { id: string }) => n.id)).toEqual([notebook.id]);

    const create = await callTool("create_lab_notebook", {
      url,
      name: "Again",
    });
    expect(create.isError).toBe(true);
    expect(create.content[0].text).toContain(notebook.id);
    expect(create.content[0].text).toContain("restore_lab_notebook");

    const add = await callTool("add_runs_to_lab_notebook", {
      labNotebookId: notebook.id,
      instrumentId,
      runIds: [runId],
    });
    expect(add.isError).toBe(true);

    const restore = await callTool("restore_lab_notebook", {
      labNotebookId: notebook.id,
    });
    expect(restore.isError).toBeFalsy();
    expect(parseResult(restore).deleted_at).toBeNull();
    expect(await runNotebookIds()).toEqual([notebook.id]);

    await callTool("remove_runs_from_lab_notebook", {
      labNotebookId: notebook.id,
      instrumentId,
      runIds: [runId],
    });
  });

  it("search_runs lists a lab notebook's runs on every instrument, and list_lab_notebooks filters by owner", async () => {
    const otherInstrument = "mcp-notebook-other";
    const db = getTestDb();
    await db.insert(schema.instruments).values({
      id: otherInstrument,
      displayName: "MCP Lab notebook Other",
      status: "active",
    });
    await db.insert(schema.instrumentRuns).values(
      ["other-a", "other-b"].map((id) => ({
        instrumentId: otherInstrument,
        runId: id,
        source: "lambda" as const,
      }))
    );

    const create = await callTool("create_lab_notebook", {
      url: "https://example.com/eln/yeast-growth",
      name: "Yeast growth",
      description: "Two instruments",
      ownerId: "me",
      instrumentId,
      runIds: [runId],
    });
    expect(create.isError).toBeFalsy();
    const notebook = parseResult(create).labNotebook;
    expect(notebook.owner.id).toBe(userId);

    const add = await callTool("add_runs_to_lab_notebook", {
      labNotebookId: notebook.id,
      instrumentId: otherInstrument,
      runIds: ["other-a", "other-b", "other-a"],
    });
    expect(add.isError).toBeFalsy();
    expect(parseResult(add).counts.added).toBe(2);

    const runs = parseResult(
      await callTool("search_runs", { labNotebookId: notebook.id })
    );
    expect(runs.data.map((r: { run_id: string }) => r.run_id).sort()).toEqual([
      "mcp-test-run",
      "other-a",
      "other-b",
    ]);

    const detail = parseResult(
      await callTool("get_lab_notebook", { labNotebookId: notebook.id })
    );
    expect(detail).toMatchObject({
      name: "Yeast growth",
      description: "Two instruments",
      run_count: 3,
      instrument_count: 2,
    });

    const mine = parseResult(
      await callTool("list_lab_notebooks", { ownerId: "me" })
    );
    expect(mine.data.map((n: { id: string }) => n.id)).toEqual([notebook.id]);
    const theirs = parseResult(
      await callTool("list_lab_notebooks", { ownerId: "me" }, tokenB)
    );
    expect(theirs.data.map((n: { id: string }) => n.id)).not.toContain(
      notebook.id
    );

    await callTool("remove_runs_from_lab_notebook", {
      labNotebookId: notebook.id,
      instrumentId,
      runIds: [runId],
    });
  });
});
