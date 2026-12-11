import {
  type AuthInfo,
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import {
  type AnalyticsEvents,
  durationBucket,
  type SurfaceEvent,
  searchResultBucket,
  trackEvent,
} from "@/lib/analytics/track";
import { DATABASE_BUSY_MESSAGE } from "@/lib/api/errors";
import {
  canPromiseNothingStored,
  createDbRequestContext,
  runWithDbRequestContext,
} from "@/lib/db/request-context";
import { describeForLog, isDatabaseUnavailable } from "@/lib/db/unavailable";
import { mcpClientLabel } from "@/lib/mcp/client-name";

// What a tool returns when it failed because the database was unavailable and
// stored nothing, so the client can call it again.
function databaseBusyToolResult() {
  return {
    content: [{ type: "text" as const, text: DATABASE_BUSY_MESSAGE }],
    isError: true,
  };
}

// What the client sees when something unexpected fails on the server. The real
// error can carry SQL text and bound values, so it goes to the server log only.
// A client may call the tool again only when nothing could have been stored.
export const UNEXPECTED_ERROR_MESSAGE =
  "Data Hub couldn't complete this request because of an unexpected server error. Try again in a minute. If it fails again, report it with send_feedback.";
export const UNEXPECTED_ERROR_WROTE_MESSAGE =
  "Data Hub couldn't complete this request because of an unexpected server error, and some changes may already be saved. Check what was saved before you try again.";

function unexpectedErrorToolResult(mayHaveStored: boolean) {
  return {
    content: [
      {
        type: "text" as const,
        text: mayHaveStored
          ? UNEXPECTED_ERROR_WROTE_MESSAGE
          : UNEXPECTED_ERROR_MESSAGE,
      },
    ],
    isError: true,
  };
}

// What a resource read or prompt fetch throws in place of the real error. The
// SDK sends a thrown error's message to the client as the JSON-RPC error.
function unexpectedProtocolError() {
  return new ProtocolError(
    ProtocolErrorCode.InternalError,
    UNEXPECTED_ERROR_MESSAGE
  );
}

function mcpUserId(authInfo: AuthInfo | undefined): string | undefined {
  const userId = authInfo?.extra?.userId;
  return typeof userId === "string" ? userId : undefined;
}

interface HttpAuth {
  http?: { authInfo?: AuthInfo };
}

function authInfoFrom(ctx: unknown): AuthInfo | undefined {
  if (!ctx || typeof ctx !== "object" || !("http" in ctx)) {
    return;
  }
  return (ctx as HttpAuth).http?.authInfo;
}

type CallerEventName =
  | "mcp_docs_read"
  | "mcp_docs_search"
  | "mcp_prompt_get"
  | "mcp_resource_read"
  | "mcp_tool_call";

interface Caller {
  // Looks up the client label. Call it inside the event loader so the lookup
  // runs after the response.
  client: () => Promise<string>;
  userId: string;
}

// Calls without a signed-in user, such as over the in-memory transport,
// have no caller.
function callerFrom(ctx: unknown): Caller | undefined {
  const authInfo = authInfoFrom(ctx);
  const userId = mcpUserId(authInfo);
  if (!userId) {
    return;
  }
  return { userId, client: () => mcpClientLabel(authInfo) };
}

/**
 * Records an event with the caller's user ID and client label. Calls without
 * a signed-in user record nothing.
 */
function trackForCaller<N extends CallerEventName>(
  name: N,
  ctx: unknown,
  props: Omit<AnalyticsEvents[N], "user_id" | "client">
): void {
  const caller = callerFrom(ctx);
  if (!caller) {
    return;
  }
  trackEvent(
    name,
    async () =>
      ({
        ...props,
        user_id: caller.userId,
        client: await caller.client(),
      }) as AnalyticsEvents[N]
  );
}

async function mcpSurface(
  caller: Caller
): Promise<Extract<SurfaceEvent, { surface: "mcp" }>> {
  return {
    surface: "mcp",
    user_id: caller.userId,
    client: await caller.client(),
  };
}

/**
 * Records `archive_downloaded` with `surface: "mcp"`. Call it only when the
 * tool hands out a download link, not while the archive is still building,
 * so a client that polls until `ready` counts once.
 */
export function trackArchiveDownload(ctx: unknown): void {
  const caller = callerFrom(ctx);
  if (!caller) {
    return;
  }
  trackEvent("archive_downloaded", () => mcpSurface(caller));
}

/** Records `file_downloaded` with `surface: "mcp"` and the file's category. */
export function trackFileDownload(ctx: unknown, category: string): void {
  const caller = callerFrom(ctx);
  if (!caller) {
    return;
  }
  trackEvent("file_downloaded", async () => ({
    ...(await mcpSurface(caller)),
    category,
  }));
}

/**
 * Counts docs searches by how many sections answer the question, so a rising
 * share of searches in the `0` bucket shows where the docs have gaps. The
 * query text is never recorded.
 */
export function trackDocsSearch(ctx: unknown, goodMatches: number): void {
  trackForCaller("mcp_docs_search", ctx, {
    result_bucket: searchResultBucket(goodMatches),
  });
}

/** Pass only a page ID that resolved against the bundle, not raw input. */
export function trackDocsRead(ctx: unknown, page: string): void {
  trackForCaller("mcp_docs_read", ctx, { page });
}

function isToolError(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    "isError" in result &&
    result.isError === true
  );
}

const LABEL_MAX = 100;

function labelFrom(value: unknown): string {
  if (typeof value !== "string") {
    return "unknown";
  }
  const trimmed = value.trim().slice(0, LABEL_MAX);
  return trimmed.length > 0 ? trimmed : "unknown";
}

/**
 * Records an MCP `initialize` handshake. Call this from the route after auth
 * has attached `req.auth`, and before the handler runs.
 */
export function trackMcpConnect(req: Request): void {
  if (req.method !== "POST") {
    return;
  }
  const userId = mcpUserId(req.auth);
  if (!userId) {
    return;
  }

  void req
    .clone()
    .json()
    .then((body: unknown) => {
      const messages = Array.isArray(body) ? body : [body];
      for (const message of messages) {
        if (!message || typeof message !== "object" || !("method" in message)) {
          continue;
        }
        if (message.method !== "initialize") {
          continue;
        }
        const params =
          "params" in message &&
          message.params &&
          typeof message.params === "object"
            ? message.params
            : undefined;
        const clientInfo =
          params &&
          "clientInfo" in params &&
          params.clientInfo &&
          typeof params.clientInfo === "object"
            ? params.clientInfo
            : undefined;
        trackEvent("mcp_connect", {
          user_id: userId,
          client: labelFrom(
            clientInfo && "name" in clientInfo ? clientInfo.name : undefined
          ),
          client_version: labelFrom(
            clientInfo && "version" in clientInfo
              ? clientInfo.version
              : undefined
          ),
        });
      }
    })
    .catch(() => {
      // Non-JSON bodies are not handshakes.
    });
}

type AnyFn = (...args: unknown[]) => unknown;

// The SDK overloads `register*` on schema generics. A loose view keeps the
// wrapper in one place without re-declaring every overload.
interface LooseServer {
  registerPrompt: (name: string, config: unknown, cb: AnyFn) => unknown;
  registerResource: (
    name: string,
    uriOrTemplate: unknown,
    config: unknown,
    cb: AnyFn
  ) => unknown;
  registerTool: (name: string, config: unknown, cb: AnyFn) => unknown;
}

/**
 * Wraps tool, resource, and prompt registration so every call is counted
 * once, without editing each handler. Resource URIs are not recorded: template
 * URIs contain instrument ids.
 *
 * It also keeps server internals away from the client. Handlers return
 * expected failures as values and never throw on purpose, so a throw is a bug
 * or an outage, and its message can hold SQL text and bound values. The wrapper
 * logs the error in full and answers with a fixed message instead: a tool
 * error for a tool, a JSON-RPC internal error for a resource or prompt. A tool
 * that failed while the database was unavailable and stored nothing answers
 * "busy". A `ProtocolError` is the SDK's own deliberate error type, so it
 * passes through unchanged.
 */
export function withMcpTracking(server: McpServer): McpServer {
  const loose = server as unknown as LooseServer;
  const registerTool = loose.registerTool.bind(loose);
  const registerResource = loose.registerResource.bind(loose);
  const registerPrompt = loose.registerPrompt.bind(loose);

  loose.registerTool = (name, config, cb) =>
    // Schemaless tools are invoked as `handler(ctx)`. Tools with an input
    // schema are `handler(args, ctx)`. The context is always last.
    registerTool(name, config, async (...args: unknown[]) => {
      const ctx = args.at(-1);
      const started = Date.now();
      // Each call gets its own database context, so two calls in one HTTP
      // request don't share what was written or the seal.
      const dbContext = createDbRequestContext();
      try {
        const result = await runWithDbRequestContext(dbContext, () =>
          cb(...args)
        );
        trackForCaller("mcp_tool_call", ctx, {
          tool: name,
          outcome: isToolError(result) ? "tool_error" : "ok",
          duration_bucket: durationBucket(Date.now() - started),
        });
        return result;
      } catch (error) {
        // Waits for statements still running, such as the other half of a
        // `Promise.all`, so the answer only invites a retry when nothing was
        // stored.
        const nothingStored = await canPromiseNothingStored(dbContext);
        if (nothingStored && isDatabaseUnavailable(error)) {
          console.error(
            `[db] database unavailable, answered busy to ${name}: ${describeForLog(error)}`
          );
          trackForCaller("mcp_tool_call", ctx, {
            tool: name,
            outcome: "tool_error",
            duration_bucket: durationBucket(Date.now() - started),
          });
          return databaseBusyToolResult();
        }
        trackForCaller("mcp_tool_call", ctx, {
          tool: name,
          outcome: "exception",
          duration_bucket: durationBucket(Date.now() - started),
        });
        if (error instanceof ProtocolError) {
          throw error;
        }
        console.error(`[mcp] tool ${name} failed:`, error);
        return unexpectedErrorToolResult(!nothingStored);
      }
    });

  loose.registerResource = (name, uriOrTemplate, config, readCallback) =>
    registerResource(
      name,
      uriOrTemplate,
      config,
      // Both static `(uri, ctx)` and template `(uri, variables, ctx)` pass
      // the server context last. The URI itself is never forwarded.
      async (...args: unknown[]) => {
        const ctx = args.at(-1);
        try {
          const result = await readCallback(...args);
          trackForCaller("mcp_resource_read", ctx, {
            resource: name,
            outcome: "ok",
          });
          return result;
        } catch (error) {
          trackForCaller("mcp_resource_read", ctx, {
            resource: name,
            outcome: "exception",
          });
          if (error instanceof ProtocolError) {
            throw error;
          }
          console.error(`[mcp] resource ${name} failed:`, error);
          throw unexpectedProtocolError();
        }
      }
    );

  loose.registerPrompt = (name, config, cb) =>
    registerPrompt(name, config, async (...args: unknown[]) => {
      const ctx = args.at(-1);
      let result: unknown;
      try {
        result = await cb(...args);
      } catch (error) {
        if (error instanceof ProtocolError) {
          throw error;
        }
        console.error(`[mcp] prompt ${name} failed:`, error);
        throw unexpectedProtocolError();
      }
      trackForCaller("mcp_prompt_get", ctx, { prompt: name });
      return result;
    });

  return server;
}
