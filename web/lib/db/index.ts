import { attachDatabasePool } from "@vercel/functions";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import { GuardedPool } from "./guarded-pool";
// biome-ignore lint/performance/noNamespaceImport: drizzle expects the full schema module for relational query support
import * as schema from "./schema";
import { guardedTransaction } from "./transaction";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("DATABASE_URL is not set");
}

// Managed Postgres (Render) requires TLS over the public endpoint, but the
// local dev/test cluster on 127.0.0.1 speaks plaintext. Unlike postgres.js,
// `pg` does not auto-negotiate TLS, so we opt in explicitly for non-local
// hosts. `rejectUnauthorized: false` because the provider's cert chain isn't
// in the system trust store and we're already pinned to the host by URL.
function requiresSsl(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return hostname !== "localhost" && hostname !== "127.0.0.1";
  } catch {
    return false;
  }
}

const globalForDb = globalThis as unknown as { dbPool?: Pool };
if (!globalForDb.dbPool) {
  // Staging and production connect through Render's PgBouncer pooler in
  // transaction mode, so no session SET, LISTEN/NOTIFY, session advisory locks,
  // temp tables, or named prepared statements (xact locks and SET LOCAL are
  // fine). See docs/developer/first-time-deployment.md#connection-pooling.
  //
  // `GuardedPool` gives API requests a database time budget and tracks whether
  // they wrote anything, so a request that fails because the database is
  // unavailable can answer 503 (see `web/lib/db/request-context.ts`).
  const pool = new GuardedPool({
    connectionString,
    // Keep idle connections short-lived: on Fluid the idle timer is frozen
    // while an instance is suspended, so a long-lived idle socket is exactly
    // what Render/network silently closes, producing CONNECTION_CLOSED on the
    // next query. A low value plus `attachDatabasePool` keeps reuse safe.
    idleTimeoutMillis: 5000,
    connectionTimeoutMillis: 5000,
    ssl: requiresSsl(connectionString) ? { rejectUnauthorized: false } : false,
  });
  // An idle client's socket can die (a database restart, a pooler reload, a
  // network drop). pg-pool has already removed that client by the time it emits
  // "error"; with no listener Node treats the event as an uncaught exception
  // and the instance crashes along with every request it is serving. Log one
  // line and carry on, since the next query opens a fresh connection. Log only
  // the message and code, never the connection string or the client.
  pool.on("error", (error) => {
    const code =
      "code" in error && typeof error.code === "string" ? error.code : null;
    console.error(
      `[db] idle pool client error: ${error.message}${code ? ` (${code})` : ""}`
    );
  });
  // pg-pool takes its own listener off a client while the client is checked
  // out, so a socket that dies then would crash the instance the same way.
  // This listener only stops the crash: every query on that client fails, so
  // the request's own error handling reports it, and an idle client's error is
  // logged by the pool listener above.
  pool.on("connect", (client) => {
    client.on("error", () => undefined);
  });
  // Fluid lifecycle hook: keeps the instance alive via `waitUntil` long enough
  // to drain idle connections before suspension, so we never resume onto a
  // dead socket. No-op outside Vercel. Must run once per instance.
  attachDatabasePool(pool);
  globalForDb.dbPool = pool;
}

export const db = drizzle(globalForDb.dbPool, { schema });
// drizzle-orm 0.45 leaks the connection when `BEGIN` fails. Delete this line
// and `./transaction.ts` once Drizzle is on 1.0.
db.transaction = guardedTransaction(globalForDb.dbPool, db);

// Either the pooled `db` or a transaction handle. Functions that accept this
// can run standalone or enlist in a caller's `db.transaction(...)`.
export type DbExecutor =
  | typeof db
  | Parameters<Parameters<typeof db.transaction>[0]>[0];
