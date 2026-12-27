import { eq, sql } from "drizzle-orm";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import {
  createDbRequestContext,
  type DbRequestContext,
  runWithDbRequestContext,
} from "@/lib/db/request-context";
import { instruments } from "@/lib/db/schema";
import { isDatabaseUnavailable } from "@/lib/db/unavailable";
import { closeTestDb, getTestDb, resetDb } from "@/tests/integration/helpers";

// The request guard against a real Postgres, in this process. `@/lib/db` reads
// the test database from DATABASE_URL, which the global setup sets.

const INSTRUMENT_ID = "guard-test-instrument";
const pool = (globalThis as unknown as { dbPool: Pool }).dbPool;

// Drizzle's query builders run when awaited, so `fn` is awaited inside the
// context.
function inContext<T>(ctx: DbRequestContext, fn: () => PromiseLike<T>) {
  return runWithDbRequestContext(ctx, async () => await fn()).then(
    (value) => ({ value, error: undefined }),
    (error: unknown) => ({ value: undefined, error })
  );
}

async function displayName(): Promise<string | undefined> {
  const [row] = await getTestDb()
    .select({ displayName: instruments.displayName })
    .from(instruments)
    .where(eq(instruments.id, INSTRUMENT_ID));
  return row?.displayName;
}

async function waitFor(check: () => Promise<boolean> | boolean, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("timed out waiting");
}

// Checks out every connection the app's pool allows (10).
async function holdWholePool(): Promise<PoolClient[]> {
  const held: PoolClient[] = [];
  for (let i = 0; i < 10; i += 1) {
    held.push(await pool.connect());
  }
  return held;
}

beforeAll(async () => {
  await resetDb();
  await getTestDb()
    .insert(instruments)
    .values({ id: INSTRUMENT_ID, displayName: "Before" });
});

afterAll(async () => {
  await closeTestDb();
});

describe("the database time budget", () => {
  it("cuts off a slow read, drops its connection, and the next query works", async () => {
    // Opens the connection the read will use, so the budget is spent while
    // Postgres runs it and not on connecting.
    (await pool.connect()).release();
    const ctx = createDbRequestContext({ budgetMs: 300 });
    const { error } = await inContext(ctx, () =>
      db.execute(sql`select pg_sleep(10)`)
    );

    expect(isDatabaseUnavailable(error)).toBe(true);
    // The error came while Postgres was still running the read, so the guard
    // cut it off and did not wait for it. Postgres runs on after the
    // connection closes.
    const running = await getTestDb().execute(
      sql`select 1 from pg_stat_activity
          where datname = current_database() and state = 'active'
            and query = 'select pg_sleep(10)'`
    );
    expect(running.rows).toHaveLength(1);
    expect(ctx.wrote).toBe(false);
    expect(ctx.inFlight).toBe(0);

    const [row] = (await db.execute(sql`select 1 as one`)).rows;
    expect(row).toEqual({ one: 1 });
  });

  it("cuts off a slow statement inside db.transaction", async () => {
    const ctx = createDbRequestContext({ budgetMs: 300 });
    const { error } = await inContext(ctx, () =>
      db.transaction(async (tx) => {
        await tx.execute(sql`select pg_sleep(5)`);
      })
    );

    expect(isDatabaseUnavailable(error)).toBe(true);
    expect(ctx.wrote).toBe(false);
    // The transaction gave its connection back.
    await waitFor(() => pool.totalCount === pool.idleCount);
    expect((await db.execute(sql`select 1 as one`)).rows).toEqual([{ one: 1 }]);
  });

  it("spends one budget across statements run one after another", async () => {
    const ctx = createDbRequestContext({ budgetMs: 3000 });
    let finished = 0;
    const { error } = await inContext(ctx, async () => {
      for (const seconds of [0.5, 0.5, 2.5]) {
        await db.execute(sql`select pg_sleep(${sql.raw(String(seconds))})`);
        finished += 1;
      }
    });

    // Each one fits on its own; the third runs out of what is left. The first
    // two leave 2 s for connecting and round trips.
    expect(finished).toBe(2);
    expect(isDatabaseUnavailable(error)).toBe(true);
    expect(ctx.wrote).toBe(false);
  });

  // This is why an autocommit write that the budget cuts off gets a 500: the
  // server keeps running it after the connection closes.
  it("counts a cut-off autocommit write as stored, because it still lands", async () => {
    const locker = await pool.connect();
    try {
      await locker.query("begin");
      await locker.query("select 1 from instruments where id = $1 for update", [
        INSTRUMENT_ID,
      ]);
      // Opens the connection the write will use, so the budget below is spent
      // on the blocked statement and not on connecting.
      (await pool.connect()).release();
      const ctx = createDbRequestContext({ budgetMs: 300 });
      const { error } = await inContext(ctx, () =>
        db
          .update(instruments)
          .set({ displayName: "After" })
          .where(eq(instruments.id, INSTRUMENT_ID))
      );

      expect(isDatabaseUnavailable(error)).toBe(true);
      expect(ctx.wrote).toBe(true);
      expect(await displayName()).toBe("Before");
    } finally {
      await locker.query("commit");
      locker.release();
    }
    await waitFor(async () => (await displayName()) === "After");
  });
});

describe("waiting for a pool connection", () => {
  it("fails as unavailable when no connection frees up", async () => {
    const held = await holdWholePool();
    try {
      const ctx = createDbRequestContext();
      const { error } = await inContext(ctx, () =>
        db.select().from(instruments).limit(1)
      );

      expect(isDatabaseUnavailable(error)).toBe(true);
      expect((error as { cause?: { message?: string } }).cause?.message).toBe(
        "timeout exceeded when trying to connect"
      );
      expect(ctx.wrote).toBe(false);
    } finally {
      for (const client of held) {
        client.release();
      }
    }
  });

  // pg-pool hands the freed connection to the waiting request from inside the
  // `release()` of the request that freed it.
  it("charges a waiting request's write to that request, not to the one that freed the connection", async () => {
    const held = await holdWholePool();
    const freer = createDbRequestContext();
    const waiter = createDbRequestContext();
    try {
      const write = inContext(waiter, () =>
        db
          .update(instruments)
          .set({ displayName: "Waited" })
          .where(eq(instruments.id, INSTRUMENT_ID))
      );
      await waitFor(() => pool.waitingCount === 1);
      runWithDbRequestContext(freer, () => held.pop()?.release());

      expect((await write).error).toBeUndefined();
      expect(waiter.wrote).toBe(true);
      expect(freer.wrote).toBe(false);
    } finally {
      for (const client of held) {
        client.release();
      }
    }
  });
});
