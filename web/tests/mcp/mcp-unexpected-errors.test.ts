import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A database failure carries the SQL text and every bound value in its
// message. Everything below is synthetic.
const SQL = 'select "token_hash" from "users" where "id" = $1';
const SECRET_PARAM = "user-secret-123";

const { buildRunListQuery, getInstrumentListWithCounts, getInstruments } =
  vi.hoisted(() => ({
    buildRunListQuery: vi.fn(),
    getInstrumentListWithCounts: vi.fn(),
    getInstruments: vi.fn(),
  }));

vi.mock("@/lib/db", () => ({ db: {} }));

vi.mock("@/lib/api/instruments", () => ({
  getInstrumentById: vi.fn(),
  getInstrumentListWithCounts,
}));

vi.mock("@/lib/api/instrument-runs", () => ({
  buildRunListQuery,
  getInstrumentFilterOptions: vi.fn(),
}));

vi.mock("@/lib/api/dashboard", () => ({
  getInstruments,
  getUserById: vi.fn(),
}));

import { UNEXPECTED_ERROR_MESSAGE, withMcpTracking } from "@/lib/mcp/analytics";
import { registerPrompts } from "@/lib/mcp/prompts";
import { registerResources } from "@/lib/mcp/resources";
import { registerInstrumentTools } from "@/lib/mcp/tools/instruments";

function newDatabaseFailure() {
  return new DrizzleQueryError(SQL, [SECRET_PARAM], new Error("boom"));
}

function expectNothingLeaked(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  expect(text).not.toContain("token_hash");
  expect(text).not.toContain("Failed query");
  expect(text).not.toContain(SECRET_PARAM);
}

describe("unexpected errors over the MCP protocol", () => {
  let server: McpServer;
  let client: Client;
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    consoleError = vi.spyOn(console, "error").mockImplementation(() => {
      // The wrapper logs the real error. Keep the test output quiet.
    });
    buildRunListQuery.mockImplementation(() => {
      throw newDatabaseFailure();
    });
    getInstrumentListWithCounts.mockImplementation(() => {
      throw newDatabaseFailure();
    });
    getInstruments.mockImplementation(() => {
      throw newDatabaseFailure();
    });

    server = withMcpTracking(
      new McpServer(
        { name: "data-hub-test", version: "0.0.0" },
        { capabilities: { tools: {}, resources: {}, prompts: {} } }
      )
    );
    registerInstrumentTools(server);
    registerResources(server);
    registerPrompts(server);

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    client = new Client({ name: "test-client", version: "0.0.0" });
    await Promise.all([
      client.connect(clientTransport),
      server.connect(serverTransport),
    ]);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
    vi.restoreAllMocks();
  });

  it("answers a tool whose query failed with a generic tool error", async () => {
    const result = await client.callTool({
      name: "list_instruments",
      arguments: {},
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: UNEXPECTED_ERROR_MESSAGE },
    ]);
    expectNothingLeaked(result);
    // The server log keeps the whole error, with its SQL and values.
    expect(consoleError).toHaveBeenCalledWith(
      "[mcp] tool list_instruments failed:",
      expect.any(DrizzleQueryError)
    );
  });

  it("rejects a resource read whose query failed with a generic message", async () => {
    const error = await client
      .readResource({ uri: "datahub://instruments" })
      .then(
        () => {
          throw new Error("expected the read to fail");
        },
        (rejection: unknown) => rejection as Error
      );

    expect(error.message).toContain(UNEXPECTED_ERROR_MESSAGE);
    expectNothingLeaked(error.message);
    expectNothingLeaked(
      JSON.stringify(error, Object.getOwnPropertyNames(error))
    );
    expect(consoleError).toHaveBeenCalledWith(
      "[mcp] resource instruments failed:",
      expect.any(DrizzleQueryError)
    );
  });

  it("lists the other resources when a template's list query failed", async () => {
    const result = await client.listResources();

    const uris = result.resources.map((resource) => resource.uri);
    expect(uris).toEqual(
      expect.arrayContaining([
        "datahub://instruments",
        "datahub://me",
        "datahub://glossary",
      ])
    );
    expect(uris.some((uri) => uri.endsWith("/filter-options"))).toBe(false);
    expectNothingLeaked(result);
    expect(consoleError).toHaveBeenCalledWith(
      "[mcp] listing resource instrument-filter-options failed:",
      expect.any(DrizzleQueryError)
    );
  });

  it("completes an instrument ID with no suggestions when the query failed", async () => {
    const result = await client.complete({
      ref: {
        type: "ref/resource",
        uri: "datahub://instruments/{instrumentId}/filter-options",
      },
      argument: { name: "instrumentId", value: "" },
    });

    expect(result.completion.values).toEqual([]);
    expect(consoleError).toHaveBeenCalledWith(
      "[mcp] completion failed:",
      expect.any(DrizzleQueryError)
    );
  });

  it("completes a run ID with no suggestions when the query failed", async () => {
    const result = await client.complete({
      ref: { type: "ref/prompt", name: "explain_failed_run" },
      argument: { name: "runId", value: "" },
      context: { arguments: { instrumentId: "synthetic-instrument" } },
    });

    expect(result.completion.values).toEqual([]);
    expect(consoleError).toHaveBeenCalledWith(
      "[mcp] completion failed:",
      expect.any(DrizzleQueryError)
    );
  });
});
