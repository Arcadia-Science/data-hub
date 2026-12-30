import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authInstance } from "@/lib/auth";

// Signs in through Better Auth with the app's own `user` and `account`
// options, an in-memory database, and a faked reply from Google.
// `allowed-email-domains.test.ts` covers the rules themselves.
const ORIGIN = "https://datahub.test";
const REFUSED = "/login?error=account_not_allowed";

const db: Record<string, Record<string, unknown>[]> = {};

const testAuth = betterAuth({
  account: authInstance.options.account,
  baseURL: ORIGIN,
  database: memoryAdapter(db),
  onAPIError: authInstance.options.onAPIError,
  secret: "test-secret-that-is-long-enough-to-use",
  socialProviders: { google: { clientId: "id", clientSecret: "secret" } },
  user: authInstance.options.user,
});

function fakeIdToken(claims: Record<string, string>): string {
  const encode = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const profile = {
    email: "alice@example.com",
    email_verified: true,
    name: "Alice Smith",
    ...claims,
  };
  return `${encode({ alg: "RS256" })}.${encode(profile)}.signature`;
}

/** Completes a Google sign-in and returns where the browser is sent. */
async function signIn(claims: Record<string, string>): Promise<string> {
  vi.stubGlobal("fetch", () =>
    Promise.resolve(Response.json({ id_token: fakeIdToken(claims) }))
  );
  const start = await testAuth.handler(
    new Request(`${ORIGIN}/api/auth/sign-in/social`, {
      body: JSON.stringify({ callbackURL: "/", provider: "google" }),
      headers: { "content-type": "application/json", origin: ORIGIN },
      method: "POST",
    })
  );
  const { url } = await start.json();
  const callback = new URL("/api/auth/callback/google", ORIGIN);
  callback.searchParams.set("code", "code");
  callback.searchParams.set(
    "state",
    new URL(url).searchParams.get("state") ?? ""
  );
  const cookie = start.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const end = await testAuth.handler(
    new Request(callback, { headers: { cookie } })
  );
  return end.headers.get("location") ?? "";
}

const rowCounts = () => [db.user, db.account, db.session].map((t) => t?.length);

describe("Google sign-in with ALLOWED_EMAIL_DOMAINS", () => {
  beforeEach(() => {
    Object.assign(db, { account: [], session: [], user: [], verification: [] });
    vi.spyOn(console, "warn").mockReturnValue();
    vi.stubEnv("ALLOWED_EMAIL_DOMAINS", "example.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("creates nothing for a new account that isn't allowed", async () => {
    expect(await signIn({ hd: "example.org", sub: "1" })).toContain(REFUSED);
    expect(rowCounts()).toEqual([0, 0, 0]);
  });

  it("refuses an existing member once their domain is off the list", async () => {
    expect(await signIn({ hd: "example.com", sub: "1" })).toBe("/");
    expect(rowCounts()).toEqual([1, 1, 1]);

    vi.stubEnv("ALLOWED_EMAIL_DOMAINS", "example.org");
    expect(await signIn({ hd: "example.com", sub: "1" })).toContain(REFUSED);
    expect(rowCounts()).toEqual([1, 1, 1]);
  });

  it("doesn't link a personal account to a member with the same email", async () => {
    expect(await signIn({ hd: "example.com", sub: "1" })).toBe("/");
    expect(await signIn({ sub: "2" })).toContain(REFUSED);
    expect(rowCounts()).toEqual([1, 1, 1]);
  });
});
