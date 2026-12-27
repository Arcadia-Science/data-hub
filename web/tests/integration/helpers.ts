import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { makeSignature } from "better-auth/crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
// biome-ignore lint/performance/noNamespaceImport: tests need the full schema module for Db typing
import * as schema from "@/lib/db/schema";
import {
  clearAll,
  type SeedUserOptions,
  seedDevUser,
  seedMcpResource,
  seedSlackChannelConfig,
  seedWatcherReleaseConfig,
} from "@/lib/db/seed";

// ---------------------------------------------------------------------------
// Database — lazily initialized Drizzle client connected directly to the test
// DB. This bypasses the app's `@/lib/db` singleton (which reads DATABASE_URL
// at import time) and gives tests direct DB access for seeding and cleanup.
// ---------------------------------------------------------------------------

let _db: ReturnType<typeof drizzle<typeof schema>> | null = null;
let _pool: Pool | null = null;

export function getTestDb() {
  if (!_db) {
    const url = process.env.__TEST_DATABASE_URL;
    if (!url) {
      throw new Error("__TEST_DATABASE_URL not set — global setup failed?");
    }
    _pool = new Pool({ connectionString: url });
    _db = drizzle(_pool, { schema });
  }
  return _db;
}

export async function closeTestDb() {
  if (_pool) {
    await _pool.end();
    _pool = null;
    _db = null;
  }
}

// TRUNCATE every `pgTable` declared in `lib/db/schema.ts` (except the auth
// signing keys; see `clearAll`), then re-seed singleton config rows with
// deterministic baselines. Tests previously hard-coded both the table list
// and the singleton SQL inline; both now live in `@/lib/db/seed` so adding a
// new table doesn't require touching this file.
//
// `clearAll` uses TRUNCATE CASCADE, which ignores the `ON DELETE SET NULL`
// on singleton `updated_by → user.id` FKs and wipes the rows regardless
// of whether they're in the TRUNCATE list. Re-seeding after the clear
// keeps every test's baseline identical to a fresh global setup.
//
// It waits until the servers are idle first. A request's `after()` work goes on
// after its response, and a query of it that joins two tables can hold one that
// TRUNCATE needs while it waits for the other, which Postgres ends as a
// deadlock. Work that finished later would also write into the next test.
export async function resetDb() {
  await waitForServerIdle();
  const db = getTestDb();
  await clearAll(db);
  await seedWatcherReleaseConfig(db);
  const captureBase = process.env.__TEST_SLACK_CAPTURE_URL;
  await seedSlackChannelConfig(
    db,
    captureBase ? `${captureBase}/webhook` : null
  );
  await seedMcpResource(db, getBaseUrl());
}

/**
 * Wait until the test servers have finished the `after()` work of every request
 * answered so far: notifications, Slack messages, Lambda calls and what the
 * server does with their answers. Then whatever that work was going to do has
 * happened, so a test can also use it to check that something did not happen.
 */
export async function waitForServerIdle(): Promise<void> {
  const servers = [getBaseUrl(), process.env.__TEST_LAMBDA_BASE_URL];
  await Promise.all(
    servers.map((server) => fetchIdle(`${server}/__test/idle`))
  );
}

async function fetchIdle(url: string): Promise<void> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`${url} returned ${res.status}`);
  }
}

// ---------------------------------------------------------------------------
// Auth seeding — thin wrapper around the shared `seedDevUser` builder in
// `@/lib/db/seed`. The shared builder is reused by `scripts/seed-database.ts`
// for the local-dev workflow, so test seeding and dev seeding share the
// same token-generation and admin-flag logic.
// ---------------------------------------------------------------------------

// Seeds a user + PAT directly in the database. Returns the plaintext token
// for use in `Authorization: Bearer dhub_...` headers. The server never
// stores the plaintext — only the SHA-256 hash — so we must generate the
// token here and pass it to both the DB (hashed) and the test (plaintext).
//
// Pass `expiresAt` to test expired-token rejection. Defaults to no expiry.
// Pass `scopes` to test scope enforcement; defaults to `["*"]` so every
// existing test (which expects full access) keeps passing.
// Pass `isAdmin` to seed a workspace admin row. The role only matters for
// session-authenticated routes (PAT requests never consult `user.is_admin`),
// but exposing the option here keeps the seeding helper future-proof for
// any cookie-based session test harness layered on later.
export async function seedTestUser(
  options?: Pick<
    SeedUserOptions,
    "expiresAt" | "scopes" | "isAdmin" | "name" | "email" | "tokenName"
  >
) {
  const { userId, token, tokenId } = await seedDevUser(getTestDb(), {
    name: "Test User",
    ...options,
  });
  return { userId, token, tokenId };
}

function getAuthSecret(): string {
  const secret = process.env.__TEST_AUTH_SECRET;
  if (!secret) {
    throw new Error("__TEST_AUTH_SECRET not set — global setup failed?");
  }
  return secret;
}

/**
 * Seed a live session row and return a Cookie header Better Auth accepts.
 * Cookie name is `better-auth.session_token` (not `__Secure-…`) because the
 * test server's `BETTER_AUTH_URL` is `http://…` — Better Auth only prefixes
 * `__Secure-` when the base URL is HTTPS.
 */
export async function seedSessionCookie(userId: string): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  await getTestDb().insert(schema.sessions).values({
    id: crypto.randomUUID(),
    token,
    userId,
    expiresAt,
    createdAt: now,
    updatedAt: now,
  });
  const signature = await makeSignature(token, getAuthSecret());
  const signed = encodeURIComponent(`${token}.${signature}`);
  return `better-auth.session_token=${signed}`;
}

// ---------------------------------------------------------------------------
// API fetch wrapper — thin layer over native fetch that handles JSON
// serialization and Bearer token injection. All integration tests use this
// instead of raw fetch to keep test code focused on assertions.
// ---------------------------------------------------------------------------

type ApiOptions = Omit<RequestInit, "body"> & {
  token?: string;
  body?: unknown;
};

export function getBaseUrl(): string {
  const url = process.env.__TEST_BASE_URL;
  if (!url) {
    throw new Error("__TEST_BASE_URL not set — global setup failed?");
  }
  return url;
}

async function apiAt(
  baseUrl: string,
  path: string,
  options: ApiOptions
): Promise<Response> {
  const { token, body, headers: extraHeaders, ...rest } = options;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(extraHeaders as Record<string, string>),
  };

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  return await fetch(`${baseUrl}${path}`, {
    ...rest,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export function api(path: string, options: ApiOptions = {}): Promise<Response> {
  return apiAt(getBaseUrl(), path, options);
}

// ---------------------------------------------------------------------------
// Lambda-configured server. The main test server has no `LAMBDA_FUNCTION_URL`,
// so the "not configured" cases keep working. Global setup starts a second
// server from the same build with the URL pointed at a stub that records each
// invocation instead of running a processor. `lambdaApi` talks to that server,
// and the helpers below read and reset what the stub recorded. Both servers
// share one database.
// ---------------------------------------------------------------------------

function getLambdaServerUrl(): string {
  const url = process.env.__TEST_LAMBDA_BASE_URL;
  if (!url) {
    throw new Error("__TEST_LAMBDA_BASE_URL not set — global setup failed?");
  }
  return url;
}

function getLambdaStubUrl(): string {
  const url = process.env.__TEST_LAMBDA_STUB_URL;
  if (!url) {
    throw new Error("__TEST_LAMBDA_STUB_URL not set — global setup failed?");
  }
  return url;
}

export function lambdaApi(
  path: string,
  options: ApiOptions = {}
): Promise<Response> {
  return apiAt(getLambdaServerUrl(), path, options);
}

export interface LambdaInvocation {
  bucket: string;
  key: string;
}

export async function getLambdaInvocations(): Promise<LambdaInvocation[]> {
  const res = await fetch(`${getLambdaStubUrl()}/invocations`);
  if (!res.ok) {
    throw new Error(`Lambda stub /invocations returned ${res.status}`);
  }
  return res.json();
}

export async function clearLambdaInvocations(): Promise<void> {
  await fetch(`${getLambdaStubUrl()}/invocations/clear`, { method: "POST" });
}

/**
 * Poll until the stub has recorded at least `count` invocations, then return
 * them. The server invokes the Lambda in `after()`, so a call lands shortly
 * after the response that caused it. To assert that no more arrive, follow
 * this with `waitForServerIdle` and read the record again.
 */
export async function waitForLambdaInvocations(
  count: number,
  timeoutMs = 10_000
): Promise<LambdaInvocation[]> {
  const start = Date.now();
  let latest: LambdaInvocation[] = [];
  while (Date.now() - start < timeoutMs) {
    latest = await getLambdaInvocations();
    if (latest.length >= count) {
      return latest;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(
    `Expected ${count} Lambda invocations, saw ${latest.length} after ${timeoutMs}ms`
  );
}

// ---------------------------------------------------------------------------
// The main test server's stderr. Global setup writes it to a file, so a test
// can check what a route logged with `console.warn` or `console.error`.
// Record the size before the request and read what came after it.
// ---------------------------------------------------------------------------

function getServerLogPath(): string {
  const logPath = process.env.__TEST_SERVER_LOG;
  if (!logPath) {
    throw new Error("__TEST_SERVER_LOG not set — global setup failed?");
  }
  return logPath;
}

export function serverLogSize(): number {
  return statSync(getServerLogPath()).size;
}

function getLambdaServerLogPath(): string {
  const logPath = process.env.__TEST_LAMBDA_SERVER_LOG;
  if (!logPath) {
    throw new Error("__TEST_LAMBDA_SERVER_LOG not set — global setup failed?");
  }
  return logPath;
}

export function lambdaServerLogSize(): number {
  return statSync(getLambdaServerLogPath()).size;
}

/** The Lambda-configured server's stderr written after `offset`. */
export function readLambdaServerLogSince(offset: number): Promise<string> {
  return readLogSince(
    process.env.__TEST_LAMBDA_BASE_URL ?? "",
    getLambdaServerLogPath(),
    offset
  );
}

/** The main server's stderr written after `offset` (from `serverLogSize`). */
export function readServerLogSince(offset: number): Promise<string> {
  return readLogSince(getBaseUrl(), getServerLogPath(), offset);
}

/**
 * What `server` has written to `logPath` after `offset`, including everything
 * it logged for the requests answered so far. Its output reaches the file a
 * little after it is written, so this has the server log a marker line and
 * reads up to that.
 */
export async function readLogSince(
  server: string,
  logPath: string,
  offset: number
): Promise<string> {
  const mark = randomUUID();
  await fetchIdle(`${server}/__test/idle?mark=${mark}`);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const log = readFileSync(logPath).subarray(offset).toString("utf8");
    const end = log.indexOf(`[test-mark] ${mark}\n`);
    if (end >= 0) {
      return log.slice(0, end);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`The marker line never reached ${logPath}`);
}

/**
 * Make the stub answer the invocation for one S3 key with an HTTP status, or
 * close the connection without answering. With `hold`, the answer waits for
 * `releaseLambdaResponse`, so the file stays processing meanwhile. The plan
 * lasts until `clearLambdaInvocations` or until another plan replaces it.
 */
export async function setLambdaResponse(
  key: string,
  plan: { status: number; hold?: boolean } | { reset: true }
): Promise<void> {
  const res = await fetch(`${getLambdaStubUrl()}/respond`, {
    method: "POST",
    body: JSON.stringify({ key, ...plan }),
  });
  if (!res.ok) {
    throw new Error(`Lambda stub /respond returned ${res.status}`);
  }
}

/** Send the answer that a `hold` plan is keeping back for `key`. */
export async function releaseLambdaResponse(key: string): Promise<void> {
  const res = await fetch(`${getLambdaStubUrl()}/release`, {
    method: "POST",
    body: JSON.stringify({ key }),
  });
  if (!res.ok) {
    throw new Error(`Lambda stub /release returned ${res.status}`);
  }
}

// Removes the loading fallback of each Suspense boundary that was still pending
// when the server streamed it. React marks one with `<!--$?-->` and sends the
// content that replaces it further down the page.
function withoutPendingFallbacks(html: string): string {
  let out = "";
  let kept = 0;
  let depth = 0;
  for (const match of html.matchAll(/<!--(\$[?!~]?|\/\$)-->/g)) {
    const [marker, kind] = match;
    if (depth === 0) {
      if (kind === "$?") {
        out += html.slice(kept, match.index);
        depth = 1;
      }
      continue;
    }
    depth += kind === "/$" ? -1 : 1;
    if (depth === 0) {
      kept = match.index + marker.length;
    }
  }
  return out + html.slice(kept);
}

/**
 * The HTML a page response renders, for asserting on text. It leaves out the
 * `<script>` blocks, which carry the React payload and on signed-in pages every
 * changelog entry, and the loading skeletons, which repeat some of a card's
 * labels.
 */
export async function renderedHtml(res: Response): Promise<string> {
  const html = await res.text();
  return withoutPendingFallbacks(
    html.replace(/<script\b[\s\S]*?<\/script>/g, "")
  );
}

/**
 * Runs the real OAuth authorization-code + PKCE flow against the test server
 * and returns an MCP access token (a JWT) for `userId`. MCP does not accept
 * personal access tokens, so MCP integration tests sign in this way.
 *
 * `scope` is the space-separated MCP scope list the client requests and the
 * user consents to, for example `"read"` or `"read write"`.
 *
 * Call this once per user in `beforeAll`, not per test. Better Auth rate
 * limits each OAuth path per IP (authorize 30, consent 20, token 20 requests)
 * and only resets a path's counter after 60 s without requests, so the whole
 * integration run shares one budget. Failures include the status and body so
 * a 429 is obvious.
 *
 * This is test-only. It writes session and client rows straight into the
 * test database.
 */
export async function getMcpAccessToken(
  userId: string,
  scope = "read write"
): Promise<string> {
  const baseUrl = getBaseUrl();
  const issuer = `${baseUrl}/api/auth`;
  const redirectUri = "http://127.0.0.1/callback";
  const oauthScope = `openid ${scope}`;
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");

  // The client is inserted directly because `/oauth2/register` allows only
  // about 5 requests a minute per IP. The row mirrors a public PKCE client
  // from dynamic registration. `mcp-oauth.test.ts` covers real registration.
  const clientId = randomBytes(24).toString("base64url");
  await getTestDb()
    .insert(schema.oauthClients)
    .values({
      id: crypto.randomUUID(),
      clientId,
      name: "Integration Test MCP Client",
      redirectUris: [redirectUri],
      scopes: oauthScope.split(" "),
      tokenEndpointAuthMethod: "none",
      grantTypes: ["authorization_code"],
      responseTypes: ["code"],
      public: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

  const sessionCookie = await seedSessionCookie(userId);

  const authorizeUrl = new URL(`${issuer}/oauth2/authorize`);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("scope", oauthScope);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");

  const authorizeRes = await fetch(authorizeUrl, {
    headers: { Cookie: sessionCookie, Accept: "application/json" },
    redirect: "manual",
  });
  const authorize = await readOAuthResponse<{ url?: string }>(authorizeRes);
  if (!authorize.body?.url) {
    throw new Error(
      `OAuth authorize returned no consent URL (${authorize.detail})`
    );
  }
  const consentUrl = new URL(authorize.body.url, baseUrl);

  const consentRes = await fetch(`${issuer}/oauth2/consent`, {
    method: "POST",
    headers: {
      Cookie: sessionCookie,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      accept: true,
      scope: oauthScope,
      oauth_query: consentUrl.searchParams.toString(),
    }),
  });
  const consent = await readOAuthResponse<{
    url?: string;
    redirect_uri?: string;
  }>(consentRes);
  const codeRedirect = consent.body?.url ?? consent.body?.redirect_uri;
  const code = codeRedirect
    ? new URL(codeRedirect).searchParams.get("code")
    : null;
  if (!code) {
    throw new Error(
      `OAuth consent returned no authorization code (${consent.detail})`
    );
  }

  const tokenRes = await fetch(`${issuer}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      // Requesting the MCP resource makes the AS mint a JWT access token.
      resource: `${baseUrl}/mcp/v1`,
    }),
  });
  if (tokenRes.status !== 200) {
    throw new Error(
      `OAuth token exchange returned ${tokenRes.status}: ${await tokenRes.text()}`
    );
  }
  const { access_token: accessToken } = (await tokenRes.json()) as {
    access_token: string;
  };
  return accessToken;
}

// Reads the body once as text so a failed step can report it. A rate limited
// response (429) is not always JSON, so parsing failure is not an error here.
async function readOAuthResponse<T>(
  res: Response
): Promise<{ body: T | null; detail: string }> {
  const text = await res.text();
  const detail = `${res.status}: ${text}`;
  try {
    return { body: JSON.parse(text) as T, detail };
  } catch {
    return { body: null, detail };
  }
}

// ---------------------------------------------------------------------------
// Slack webhook capture — the global setup spawns an in-process HTTP server
// that captures every payload posted to the webhook URL stored in
// `slack_channel_config`. These helpers let individual tests inspect and
// reset that capture buffer.
// ---------------------------------------------------------------------------

function getSlackCaptureUrl(): string {
  const url = process.env.__TEST_SLACK_CAPTURE_URL;
  if (!url) {
    throw new Error("__TEST_SLACK_CAPTURE_URL not set — global setup failed?");
  }
  return url;
}

export async function getCapturedSlackMessages(): Promise<{ text: string }[]> {
  const res = await fetch(`${getSlackCaptureUrl()}/captured`);
  if (!res.ok) {
    throw new Error(`Slack capture /captured returned ${res.status}`);
  }
  return res.json();
}

/** Poll until at least `minCount` webhook payloads arrive or timeout. */
export async function waitForCapturedSlackMessages(
  minCount: number,
  { timeoutMs = 10_000, intervalMs = 50 } = {}
): Promise<{ text: string }[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const messages = await getCapturedSlackMessages();
    if (messages.length >= minCount) {
      return messages;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${minCount} Slack webhook message(s)`);
}

export async function clearCapturedSlackMessages(): Promise<void> {
  const res = await fetch(`${getSlackCaptureUrl()}/clear`, { method: "POST" });
  if (!res.ok) {
    throw new Error(`Slack capture /clear returned ${res.status}`);
  }
}

// ---------------------------------------------------------------------------
// Slack DM capture — mirrors the webhook helpers above but for
// chat.postMessage calls routed through the mock Slack Web API server.
// ---------------------------------------------------------------------------

function getSlackDmCaptureUrl(): string {
  const url = process.env.__TEST_SLACK_DM_CAPTURE_URL;
  if (!url) {
    throw new Error(
      "__TEST_SLACK_DM_CAPTURE_URL not set — global setup failed?"
    );
  }
  return url;
}

export interface CapturedSlackDm {
  blocks?: unknown[];
  channel: string;
  text: string;
}

export async function getCapturedSlackDms(): Promise<CapturedSlackDm[]> {
  const res = await fetch(`${getSlackDmCaptureUrl()}/dms/captured`);
  if (!res.ok) {
    throw new Error(`Slack DM capture /dms/captured returned ${res.status}`);
  }
  return res.json();
}

export async function clearCapturedSlackDms(): Promise<void> {
  const res = await fetch(`${getSlackDmCaptureUrl()}/dms/clear`, {
    method: "POST",
  });
  if (!res.ok) {
    throw new Error(`Slack DM capture /dms/clear returned ${res.status}`);
  }
}
