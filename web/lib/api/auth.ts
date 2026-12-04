import { eq } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { after } from "next/server";
import { apiError, FORBIDDEN, UNAUTHORIZED } from "@/lib/api/errors";
import { hasScope, type Scope } from "@/lib/api/scopes";
import {
  hasLegacyScope,
  narrowWatcherTokenScopes,
} from "@/lib/api/watcher-binding";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { personalAccessTokens, users, watchers } from "@/lib/db/schema";
import { isDatabaseUnavailable } from "@/lib/db/unavailable";
import { hashToken } from "@/lib/tokens";

// A signed-in person. Sessions are treated as fully privileged, so `scopes`
// is always `["*"]` and `hasScope` is a no-op for browser sessions.
export interface SessionAuthResult {
  authMethod: "session";
  scopes: string[];
  tokenId: null;
  userId: string;
}

// A personal access token acting as itself. It has no user: actions are
// recorded against `tokenId`, and `tokenName` is the label shown in the UI.
// The row id also binds watchers to the credential that registered them (see
// `enforceWatcherBinding`).
export interface TokenAuthResult {
  authMethod: "token";
  // The `scopes` column from `personal_access_tokens`, narrowed by
  // `narrowWatcherTokenScopes` when the token registered a watcher.
  scopes: string[];
  tokenId: string;
  tokenName: string;
  userId: null;
}

// Discriminated on `authMethod`, so a caller that needs a person has to
// narrow before it can read `userId`.
export type AuthResult = SessionAuthResult | TokenAuthResult;

/**
 * Validate a PAT from the Authorization header. Shared by both
 * `authenticateRequest` (session + token) and `authenticateWithToken`
 * (token-only) so the logic stays in one place.
 */
async function validatePat(
  authHeader: string | null
): Promise<TokenAuthResult | null> {
  if (!authHeader?.startsWith("Bearer ")) {
    return null;
  }

  const plaintext = authHeader.slice(7);
  // Reject tokens without our prefix early to avoid a needless DB lookup
  // when the bearer value is a JWT or other non-PAT credential.
  if (!plaintext.startsWith("dhub_")) {
    return null;
  }

  const hash = hashToken(plaintext);
  const [pat] = await db
    .select({
      id: personalAccessTokens.id,
      name: personalAccessTokens.name,
      expiresAt: personalAccessTokens.expiresAt,
      revokedAt: personalAccessTokens.revokedAt,
      scopes: personalAccessTokens.scopes,
    })
    .from(personalAccessTokens)
    .where(eq(personalAccessTokens.tokenHash, hash))
    .limit(1);

  if (!pat) {
    return null;
  }

  if (pat.expiresAt && pat.expiresAt < new Date()) {
    return null;
  }

  // Revoked tokens stay in the table so audit columns can still name them.
  if (pat.revokedAt) {
    return null;
  }

  // Defer the last-used timestamp update so it doesn't add latency to the
  // API response. next/server `after()` runs after the response is sent, in
  // the request's database context: after a 503 that context refuses writes,
  // and a busy database can fail this one. Either way it is skipped quietly.
  after(async () => {
    try {
      await db
        .update(personalAccessTokens)
        .set({ lastUsedAt: new Date() })
        .where(eq(personalAccessTokens.id, pat.id));
    } catch (error) {
      if (!isDatabaseUnavailable(error)) {
        throw error;
      }
    }
  });

  return {
    userId: null,
    authMethod: "token",
    scopes: await tokenScopes(pat.id, pat.scopes),
    tokenId: pat.id,
    tokenName: pat.name,
  };
}

// A token that registered a watcher, deregistered ones included, gets only
// what a watcher needs from `*` and the coarse `:write` scopes. See
// `narrowWatcherTokenScopes`. Tokens minted since the fine-grained split carry
// neither, so they skip the extra query.
async function tokenScopes(
  tokenId: string,
  scopes: string[]
): Promise<string[]> {
  if (!hasLegacyScope(scopes)) {
    return scopes;
  }
  const [registered] = await db
    .select({ id: watchers.id })
    .from(watchers)
    .where(eq(watchers.registeredByToken, tokenId))
    .limit(1);
  return registered ? narrowWatcherTokenScopes(scopes) : scopes;
}

/**
 * Resolve a v1 request to either a Better Auth session or a PAT. Sessions
 * are treated as fully privileged; PATs carry their `scopes` (see
 * `TokenAuthResult`).
 *
 * @internal — route handlers should call {@link authorize} instead, which
 * combines this with the per-route scope check. Exported only because
 * `authorize` lives in this same module and the test harness exercises
 * the surface through HTTP rather than direct calls.
 */
export async function authenticateRequest(
  request: NextRequest
): Promise<AuthResult | null> {
  const session = await auth();
  if (session?.user?.id) {
    return {
      userId: session.user.id,
      authMethod: "session",
      scopes: ["*"],
      tokenId: null,
    };
  }

  // Await explicitly. Returning the Promise directly was enough for the
  // runtime, but Next 16.3's minifier then dropped the null check in
  // `authorize` and called `hasScope(null, …)` → 500 instead of 401.
  return await validatePat(request.headers.get("authorization"));
}

/**
 * Authenticate a request using only PAT (Personal Access Token) — skips the
 * session check. Use this for API surfaces (like MCP) where callers will
 * never have a browser session.
 */
export async function authenticateWithToken(
  request: Pick<Request, "headers">
): Promise<TokenAuthResult | null> {
  return await validatePat(request.headers.get("authorization"));
}

export async function requireSession(): Promise<SessionAuthResult | null> {
  const session = await auth();
  if (session?.user?.id) {
    return {
      userId: session.user.id,
      authMethod: "session",
      scopes: ["*"],
      tokenId: null,
    };
  }
  return null;
}

/**
 * Session-only admin gate. Use for routes that have no PAT analogue
 * (PAT create/delete, member toggle). Returns the authenticated user's id
 * on success, or a `Response` (401 if not signed in, 403 if signed in but
 * not admin) that the handler should return.
 *
 * The admin check always reads `users.is_admin` directly so a demotion via
 * `/settings/members` takes effect on the next request — the session's
 * cached `session.user.isAdmin` is used only for cheap UI affordance gating.
 */
export async function requireAdmin(): Promise<{ userId: string } | Response> {
  const session = await auth();
  if (!session?.user?.id) {
    return apiError(401, UNAUTHORIZED, "Authentication required");
  }

  const [row] = await db
    .select({ isAdmin: users.isAdmin })
    .from(users)
    .where(eq(users.id, session.user.id))
    .limit(1);

  if (!row?.isAdmin) {
    return apiError(403, FORBIDDEN, "Admin role required");
  }

  return { userId: session.user.id };
}

/**
 * Layered admin gate for routes that accept either a session or a PAT.
 * Given an already-resolved `AuthResult` from {@link authorize}, enforce
 * the admin role on session-authenticated callers but leave PAT callers
 * alone — the watcher and Lambda PATs continue to authenticate purely via
 * their stored `scopes` array. Returns `null` to indicate "all good", or a
 * 403 `Response` the caller should return immediately.
 *
 * Splitting this from {@link requireAdmin} keeps the admin DB lookup off
 * the hot PAT path (every watcher heartbeat / Lambda callback) — only
 * session-authenticated mutations pay for it.
 */
export async function requireAdminForSession(
  authResult: AuthResult
): Promise<Response | null> {
  if (authResult.authMethod !== "session") {
    return null;
  }

  const [row] = await db
    .select({ isAdmin: users.isAdmin })
    .from(users)
    .where(eq(users.id, authResult.userId))
    .limit(1);

  if (!row?.isAdmin) {
    return apiError(403, FORBIDDEN, "Admin role required");
  }

  return null;
}

/**
 * For routes where a token must list `scope` itself. `hasScope` also
 * accepts the wildcard `*` and the legacy coarse scopes (`watchers:write`
 * implies `watchers:admin`), which some old tokens still carry. Some
 * actions are too sensitive to grant that way, such as pointing a watcher
 * at another folder. Sessions pass; pair this with `requireAdminForSession`.
 * Returns null when allowed, or a 403 `Response`.
 */
export function requireExplicitTokenScope(
  authResult: AuthResult,
  scope: Scope
): Response | null {
  if (authResult.authMethod !== "token" || authResult.scopes.includes(scope)) {
    return null;
  }
  return apiError(
    403,
    FORBIDDEN,
    `This requires a token that lists ${scope} explicitly. Legacy tokens with * or a coarse :write scope (such as watchers:write) aren't accepted.`
  );
}

// Shared 401/403 gate so both authorize helpers keep an identical, hard-to-
// minify-away null check (see `authenticateRequest` await note above).
function enforceScope<T extends AuthResult>(
  authResult: T | null,
  scope: Scope
): T | Response {
  if (authResult === null) {
    return apiError(401, UNAUTHORIZED, "Authentication required");
  }
  if (!hasScope(authResult, scope)) {
    return apiError(
      403,
      FORBIDDEN,
      `Token is missing required scope: ${scope}`
    );
  }
  return authResult;
}

// Authenticates a v1 route request and checks for the given scope. Returns
// the resolved `AuthResult` on success, or a `Response` (401 if missing
// auth, 403 if the token lacks the scope) the handler should return. Not
// for session-only routes like `/api/v1/tokens` — those still use
// `requireSession()` directly.
export async function authorize(
  request: NextRequest,
  scope: Scope
): Promise<AuthResult | Response> {
  return enforceScope(await authenticateRequest(request), scope);
}

// Same contract as {@link authorize}, but PAT-only — sessions are never
// consulted. Use for machine-to-machine routes (e.g. Lambda file create)
// where accepting a browser session would grant `*` scope and open an
// attack surface that PATs with least-privilege scopes avoid.
export async function authorizeToken(
  request: NextRequest,
  scope: Scope
): Promise<TokenAuthResult | Response> {
  return enforceScope(await authenticateWithToken(request), scope);
}
