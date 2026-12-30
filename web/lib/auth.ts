import { oauthProvider } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";
import { jwt, oAuthProxy } from "better-auth/plugins";
import { eq } from "drizzle-orm";
import { headers } from "next/headers";
import { cache } from "react";
import { isAdminEmail } from "@/lib/admin-emails";
import { refuseGoogleSignIn } from "@/lib/allowed-email-domains";
import { signInMethod } from "@/lib/analytics/sign-in-method";
import { trackEvent } from "@/lib/analytics/track";
import { appOrigin } from "@/lib/app-origin";
import { db } from "@/lib/db";
import {
  accounts,
  jwks,
  oauthAccessTokens,
  oauthClientAssertions,
  oauthClientResources,
  oauthClients,
  oauthConsents,
  oauthRefreshTokens,
  oauthResources,
  sessions,
  users,
  verifications,
} from "@/lib/db/schema";
import { isDevAuthEnabled } from "@/lib/dev-auth";

function originFromUrl(value: string | undefined): string | null {
  if (!value) {
    return null;
  }
  try {
    const url = value.startsWith("http")
      ? new URL(value)
      : new URL(`https://${value}`);
    return url.origin;
  } catch {
    return null;
  }
}

function resolveBaseURL(): string {
  return appOrigin();
}

const baseURL = resolveBaseURL();

/** App origin used by Better Auth `baseURL` and OAuth client helpers. */
export const authBaseURL = baseURL;

/** OAuth/OIDC issuer — Better Auth's runtime baseURL includes `/api/auth`. */
export const authIssuer = `${baseURL}/api/auth`;

/** Audience for this deployment's MCP resource server. */
export const mcpResourceAudience = `${baseURL}/mcp/v1`;

const oauthScopes = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "read",
  "write",
] as const;

// Stable host that owns the Google redirect URI. Preview (and optionally
// local) deployments proxy Google SSO through this host via `oAuthProxy`.
// When it matches this deployment's `BETTER_AUTH_URL`, the plugin no-ops.
const oauthProxyUrl = process.env.OAUTH_PROXY_URL;
const oauthProxySecret = process.env.OAUTH_PROXY_SECRET;
const oauthProxyEnabled = Boolean(oauthProxyUrl && oauthProxySecret);

function resolveTrustedOrigins(): string[] {
  const origins = new Set<string>();
  const baseOrigin = originFromUrl(baseURL);
  if (baseOrigin) {
    origins.add(baseOrigin);
  }
  if (process.env.VERCEL_URL) {
    origins.add(`https://${process.env.VERCEL_URL}`);
  }
  const proxyOrigin = originFromUrl(oauthProxyUrl);
  if (proxyOrigin) {
    origins.add(proxyOrigin);
  }
  // Staging receives the Google callback then redirects back to the
  // preview origin with an encrypted profile — that return hop must
  // pass CSRF origin checks. Vercel preview hosts are `*.vercel.app`.
  if (oauthProxyEnabled) {
    origins.add("https://*.vercel.app");
  }
  // Loopback only in non-production — never widen the CSRF allowlist in
  // deployed environments.
  if (isDevAuthEnabled) {
    origins.add("http://localhost:3000");
    origins.add("http://127.0.0.1:3000");
  }
  return [...origins];
}

// One-way admin promotion from the `ADMIN_EMAILS` allowlist. Used by the
// session-create hook so existing users pick up a newly added allowlist
// entry without a schema write at sign-up time.
async function promoteAdminIfAllowlisted(userId: string): Promise<void> {
  const [row] = await db
    .select({ email: users.email, isAdmin: users.isAdmin })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (!row || row.isAdmin || !isAdminEmail(row.email)) {
    return;
  }

  await db.update(users).set({ isAdmin: true }).where(eq(users.id, userId));
}

const googleClientId = process.env.AUTH_GOOGLE_ID;
const googleClientSecret = process.env.AUTH_GOOGLE_SECRET;

// Default export keeps `npx auth generate` able to load this config (it
// looks for `export default` or a binding named `auth`; our session helper
// already occupies `auth`).
export const authInstance = betterAuth({
  baseURL,
  // Disable the jwt plugin's `/token` session-exchange endpoint; MCP clients
  // use `/oauth2/token` from the oauth-provider plugin instead.
  disabledPaths: ["/token"],
  database: drizzleAdapter(db, {
    provider: "pg",
    // Match existing Auth.js-era camelCase SQL columns (`publicKey`, …).
    // Required for `npx auth generate` to emit the same casing.
    camelCase: true,
    schema: {
      user: users,
      session: sessions,
      account: accounts,
      verification: verifications,
      jwks,
      oauthClient: oauthClients,
      oauthRefreshToken: oauthRefreshTokens,
      oauthAccessToken: oauthAccessTokens,
      oauthConsent: oauthConsents,
      oauthResource: oauthResources,
      oauthClientResource: oauthClientResources,
      oauthClientAssertion: oauthClientAssertions,
    },
  }),
  ...(googleClientId && googleClientSecret
    ? {
        socialProviders: {
          google: {
            clientId: googleClientId,
            clientSecret: googleClientSecret,
          },
        },
      }
    : {}),
  emailAndPassword: {
    enabled: isDevAuthEnabled,
    // Seeded users only — no open registration on the email path.
    disableSignUp: true,
    // Only seeded users can use this dev-only path, so it never asks for a
    // verified inbox. `user.validateUserInfo` below checks Google sign-ins.
    requireEmailVerification: false,
  },
  account: {
    accountLinking: {
      enabled: true,
      trustedProviders: ["google"],
    },
  },
  user: {
    additionalFields: {
      isAdmin: {
        type: "boolean",
        required: true,
        defaultValue: false,
        // Server-owned; UI reads it, mutations re-check via `requireAdmin()`.
        input: false,
      },
    },
    // Runs on every Google sign-in, for new and existing members, and on
    // previews that sign in through `oAuthProxy`. It doesn't run when a
    // seeded user signs in with email and password.
    validateUserInfo: ({ source }) => refuseGoogleSignIn(source.oauth?.profile),
  },
  session: {
    expiresIn: 60 * 60 * 24 * 7,
    updateAge: 60 * 60 * 24,
    cookieCache: {
      enabled: true,
      maxAge: 5 * 60,
    },
  },
  trustedOrigins: resolveTrustedOrigins(),
  // Prefer Vercel's single-value client IP header so rate-limit buckets
  // don't collapse when `x-forwarded-for` is a multi-hop chain.
  advanced: {
    ipAddress: {
      ipAddressHeaders: ["x-vercel-forwarded-for", "x-forwarded-for"],
    },
  },
  rateLimit: {
    enabled: true,
    customRules: {
      "/sign-in/email": { window: 60, max: 5 },
      "/sign-in/social": { window: 60, max: 10 },
      "/oauth2/authorize": { window: 60, max: 30 },
      "/oauth2/token": { window: 60, max: 20 },
      "/oauth2/consent": { window: 60, max: 20 },
    },
  },
  // Auth failures redirect to the login page with `?error=` instead of `/`.
  onAPIError: {
    errorURL: "/login",
  },
  databaseHooks: {
    user: {
      create: {
        before: async (user) => ({
          data: {
            ...user,
            isAdmin: isAdminEmail(user.email),
          },
        }),
      },
    },
    session: {
      create: {
        before: async (session) => {
          await promoteAdminIfAllowlisted(session.userId);
          return { data: session };
        },
        after: (session, context) => {
          trackEvent("sign_in", {
            user_id: session.userId,
            method: signInMethod(context?.path ?? ""),
          });
          return Promise.resolve();
        },
      },
    },
  },
  plugins: [
    // Preview deployments can't register a Google redirect URI per URL.
    // When configured, OAuth starts on the preview, Google callbacks to
    // `OAUTH_PROXY_URL` (staging), and staging hands the profile back
    // encrypted — the preview writes the session in its own DB. No-ops
    // when this deployment's base URL equals `OAUTH_PROXY_URL`.
    ...(oauthProxyEnabled
      ? [
          oAuthProxy({
            productionURL: oauthProxyUrl,
            secret: oauthProxySecret,
          }),
        ]
      : []),
    jwt({
      jwt: {
        // Keep JWT `iss` aligned with AS metadata / authIssuer (includes /api/auth).
        issuer: authIssuer,
      },
    }),
    oauthProvider({
      loginPage: "/login",
      consentPage: "/consent",
      scopes: [...oauthScopes],
      // One audience per deployment, seeded into `oauth_resource` at boot.
      resources: [mcpResourceAudience],
      // Clients registered under Better Auth 1.6 have no `oauth_client_resource`
      // link and would get `invalid_target`. With a single resource, linking
      // each client restricts nothing.
      enforcePerClientResources: false,
      // Cursor / mcp-remote still require RFC 7591 Dynamic Client Registration.
      // Open registration only creates OAuth clients. People still have to
      // sign in, and `ALLOWED_EMAIL_DOMAINS` limits which Google accounts can.
      //
      // Include `write` in the DCR default scope set. Better Auth stores that
      // list on the client and later rejects authorize scopes outside it.
      // Cursor registers without a `scope` body, then requests `read write`
      // from the WWW-Authenticate challenge — omitting `write` here yields
      // `invalid_scope`. Consent still gates what the user actually grants.
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      clientRegistrationDefaultScopes: [...oauthScopes],
      clientRegistrationAllowedScopes: [...oauthScopes],
      // Cursor and Claude Code omit `application_type`, and the `web` default
      // rejects their `cursor://` and loopback callbacks. "infer" registers
      // them as `native`; clients with only https callbacks stay `web`.
      clientRegistrationDefaultApplicationType: "infer",
    }),
    // Must be last so Set-Cookie from server actions (sign-in / sign-out)
    // reaches the browser via Next's `cookies()` helper.
    nextCookies(),
  ],
});

export type Session = typeof authInstance.$Infer.Session;

// biome-ignore lint/complexity/noRedundantDefaultExport: `npx auth generate` loads the config from the default export
export default authInstance;

// Drop-in replacement for Auth.js's `auth()`. Returns Better Auth's
// `{ user, session }` shape (or null); callers already only read
// `session?.user?.id` / `session.user.isAdmin`.
export const auth = cache(async () =>
  authInstance.api.getSession({ headers: await headers() })
);
