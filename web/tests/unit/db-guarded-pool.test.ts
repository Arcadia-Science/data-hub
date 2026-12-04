import { afterEach, describe, expect, it } from "vitest";
import { GuardedPool } from "@/lib/db/guarded-pool";
import {
  createDbRequestContext,
  runWithDbRequestContext,
} from "@/lib/db/request-context";
import {
  DatabaseUnavailableError,
  isDatabaseUnavailable,
} from "@/lib/db/unavailable";

// Nothing listens on port 1, so every connection is refused at once. Handing
// a freed connection to a waiting request in that request's context needs a
// real server, so `db-request-guard.test.ts` covers it.
const REFUSED_URL = "postgres://user:password@127.0.0.1:1/unused";

let pool: GuardedPool | undefined;

afterEach(async () => {
  await pool?.end();
  pool = undefined;
});

describe("GuardedPool.connect", () => {
  it("refuses at once, without connecting, when the request's budget is used up", async () => {
    const guarded = new GuardedPool({ connectionString: REFUSED_URL });
    pool = guarded;
    const ctx = createDbRequestContext({ budgetMs: 100 });
    ctx.dbMsUsed = 100;

    const error = await runWithDbRequestContext(ctx, () =>
      guarded.connect()
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DatabaseUnavailableError);
    expect((error as DatabaseUnavailableError).notSent).toBe(true);
    expect(guarded.totalCount).toBe(0);
  });

  it("marks a refused connection as unavailable and stops the clock", async () => {
    const guarded = new GuardedPool({ connectionString: REFUSED_URL });
    pool = guarded;
    const ctx = createDbRequestContext();

    const error = await runWithDbRequestContext(ctx, () =>
      guarded.connect()
    ).catch((e: unknown) => e);

    expect((error as { code?: unknown }).code).toBe("ECONNREFUSED");
    expect(isDatabaseUnavailable(error)).toBe(true);
    expect(ctx.busy).toBe(0);
  });
});
