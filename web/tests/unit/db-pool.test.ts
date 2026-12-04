import { EventEmitter } from "node:events";
import { format } from "node:util";
import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The shared setup file replaces `@/lib/db` with a stub. This file tests the
// real module, so it opts out of that stub.
vi.unmock("@/lib/db");

const DATABASE_URL = "postgres://postgres:postgres@127.0.0.1:5432/unused";
const ENV_KEYS = ["DATABASE_URL", "VERCEL_URL", "VERCEL_REGION"] as const;

const globalForDb = globalThis as unknown as { dbPool?: Pool };

let savedEnv: Record<(typeof ENV_KEYS)[number], string | undefined>;

// Importing `@/lib/db` builds a `pg` Pool, which does not open a connection
// until the first query. The module keeps the pool on `globalThis`, so each
// test clears it first to get a fresh pool.
async function loadPool(): Promise<Pool> {
  await import("@/lib/db");
  const pool = globalForDb.dbPool;
  if (!pool) {
    throw new Error("@/lib/db did not create a pool");
  }
  return pool;
}

// Emits what pg-pool emits when an idle client's socket dies, for example when
// the database restarts. pg-pool sets the dead client on the error as `client`
// and also passes it as the second argument. The client holds the connection
// string.
function emitIdleClientError(
  pool: Pool,
  message: string,
  code?: string
): boolean {
  const deadClient = {
    connectionParameters: { connectionString: DATABASE_URL },
  };
  const error = Object.assign(
    new Error(message),
    { client: deadClient },
    code ? { code } : {}
  );
  return pool.emit("error", error, deadClient);
}

// Spies on `console.error` and returns what it would have printed, formatted
// the way Node prints it, so a logged object shows its contents.
function captureConsoleError(): () => string {
  const consoleError = vi
    .spyOn(console, "error")
    .mockImplementation(() => undefined);
  return () =>
    consoleError.mock.calls.map((args) => format(...args)).join("\n");
}

beforeEach(() => {
  savedEnv = {
    DATABASE_URL: process.env.DATABASE_URL,
    VERCEL_URL: process.env.VERCEL_URL,
    VERCEL_REGION: process.env.VERCEL_REGION,
  };
  process.env.DATABASE_URL = DATABASE_URL;
  // With these unset, the release hook that `attachDatabasePool` adds does
  // nothing.
  Reflect.deleteProperty(process.env, "VERCEL_URL");
  Reflect.deleteProperty(process.env, "VERCEL_REGION");
  Reflect.deleteProperty(globalForDb, "dbPool");
  vi.resetModules();
});

afterEach(async () => {
  await globalForDb.dbPool?.end();
  Reflect.deleteProperty(globalForDb, "dbPool");
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
  vi.restoreAllMocks();
});

describe("database pool", () => {
  // The request guard (`web/lib/db/request-context.ts`) works only when every
  // connection is a `GuardedClient` from a `GuardedPool`.
  it("is a GuardedPool of GuardedClients", async () => {
    const pool = await loadPool();
    // Imported after `loadPool`, so it is the same copy `@/lib/db` loaded.
    const { GuardedClient, GuardedPool } = await import(
      "@/lib/db/guarded-pool"
    );

    expect(pool).toBeInstanceOf(GuardedPool);
    expect((pool as unknown as { Client: unknown }).Client).toBe(GuardedClient);
  });

  it("listens for idle client errors", async () => {
    const pool = await loadPool();

    expect(pool.listenerCount("error")).toBeGreaterThanOrEqual(1);
  });

  it("logs one line for an idle client error instead of throwing it", async () => {
    const logged = captureConsoleError();
    const pool = await loadPool();

    expect(() =>
      emitIdleClientError(
        pool,
        "Connection terminated unexpectedly",
        "ECONNRESET"
      )
    ).not.toThrow();

    expect(logged()).toBe(
      "[db] idle pool client error: Connection terminated unexpectedly (ECONNRESET)"
    );
  });

  it("keeps the connection string and the client out of the log", async () => {
    const logged = captureConsoleError();
    const pool = await loadPool();

    emitIdleClientError(pool, "terminating connection", "57P01");

    expect(logged()).not.toContain(DATABASE_URL);
    expect(logged()).not.toContain("connectionString");
  });

  it("logs an error that has no code without printing a placeholder", async () => {
    const logged = captureConsoleError();
    const pool = await loadPool();

    emitIdleClientError(pool, "terminating connection");

    expect(logged()).toBe(
      "[db] idle pool client error: terminating connection"
    );
  });

  // pg-pool emits "connect" once for each new client. While a client is checked
  // out, for example during `db.transaction`, pg-pool's own listener is off it.
  it("keeps a checked-out client's socket error from throwing", async () => {
    const pool = await loadPool();
    const client = new EventEmitter();
    pool.emit("connect", client);

    expect(() =>
      client.emit("error", new Error("Connection terminated unexpectedly"))
    ).not.toThrow();
  });
});
