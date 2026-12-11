import { DatabaseError } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLOSE_FALLBACK_MS,
  guardQuery,
  type QueryCallback,
  type QueryTarget,
  type TransactionStatus,
} from "@/lib/db/query-guard";
import {
  createDbRequestContext,
  type DbRequestContext,
} from "@/lib/db/request-context";
import {
  DatabaseUnavailableError,
  isDatabaseUnavailable,
} from "@/lib/db/unavailable";

const BUDGET_MS = 1000;

interface Dispatched {
  callback: QueryCallback;
  config: Record<string, unknown>;
  values: unknown;
}

// Stands in for a pg Client. `close` fails the running statement on the next
// tick, the way `client.end()` does, unless `stallOnClose` is set.
class FakeTarget implements QueryTarget {
  closed = 0;
  dispatched: Dispatched[] = [];
  stallOnClose = false;
  status: TransactionStatus;

  constructor(status: TransactionStatus = "I") {
    this.status = status;
  }

  dispatch(
    config: Record<string, unknown>,
    values: unknown,
    callback: QueryCallback
  ): void {
    // pg writes into the config it's given.
    config.callback = callback;
    this.dispatched.push({ config, values, callback });
  }

  close(): void {
    this.closed += 1;
    if (this.stallOnClose) {
      return;
    }
    const running = this.dispatched.at(-1);
    process.nextTick(() =>
      running?.callback(new Error("Connection terminated"))
    );
  }

  transactionStatus(): TransactionStatus {
    return this.status;
  }

  answer(result: unknown, index = -1): void {
    this.dispatched.at(index)?.callback(null, result);
  }

  fail(error: Error, index = -1): void {
    this.dispatched.at(index)?.callback(error);
  }
}

function serverError(code: string, message: string, severity = "ERROR") {
  return Object.assign(new DatabaseError(message, 0, "error"), {
    code,
    severity,
  });
}

function socketError(code: string) {
  return Object.assign(new Error(`read ${code}`), { code });
}

// Runs one statement in promise form and returns its settled outcome.
function run(
  requestCtx: DbRequestContext,
  target: FakeTarget,
  text: string,
  values?: unknown[]
) {
  const promise = guardQuery(
    requestCtx,
    target,
    { text },
    values
  ) as Promise<unknown>;
  return promise.then(
    (result) => ({ result, error: undefined }),
    (error: Error) => ({ result: undefined, error })
  );
}

let ctx: DbRequestContext;

beforeEach(() => {
  vi.useFakeTimers();
  ctx = createDbRequestContext({ budgetMs: BUDGET_MS });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("guardQuery on success", () => {
  it("leaves `wrote` false for a read", async () => {
    const target = new FakeTarget();
    const outcome = run(ctx, target, "select 1");
    target.answer({ command: "SELECT", rows: [] });

    expect((await outcome).result).toEqual({ command: "SELECT", rows: [] });
    expect(ctx.wrote).toBe(false);
  });

  it("sets `wrote` for a write", async () => {
    const target = new FakeTarget();
    const outcome = run(ctx, target, "insert into runs (id) values ($1)", [
      "a",
    ]);
    target.answer({ command: "INSERT", rows: [] });
    await outcome;

    expect(ctx.wrote).toBe(true);
  });

  it("sets `wrote` for a CTE that writes, which pg reports as SELECT", async () => {
    const target = new FakeTarget();
    const outcome = run(
      ctx,
      target,
      "with moved as (update files set status = 'done' returning id) select id from moved"
    );
    target.answer({ command: "SELECT", rows: [] });
    await outcome;

    expect(ctx.wrote).toBe(true);
  });

  it("sets `wrote` when pg reports a write the text didn't show", async () => {
    const target = new FakeTarget();
    const outcome = run(ctx, target, "select 1");
    target.answer([{ command: "SELECT" }, { command: "UPDATE" }]);
    await outcome;

    expect(ctx.wrote).toBe(true);
  });

  it("leaves `wrote` false for a commit that succeeds", async () => {
    const target = new FakeTarget("T");
    const outcome = run(ctx, target, "commit");
    target.answer({ command: "COMMIT" });
    await outcome;

    expect(ctx.wrote).toBe(false);
  });
});

describe("guardQuery when the budget runs out", () => {
  it.each([
    ["a select", "select pg_sleep(5)", "I"],
    ["an insert inside a transaction", "insert into runs (id) values (1)", "T"],
    ["BEGIN", "begin", "I"],
  ] as const)(
    "closes the connection and leaves `wrote` false for %s",
    async (_label, text, status) => {
      const target = new FakeTarget(status);
      const outcome = run(ctx, target, text);
      await vi.advanceTimersByTimeAsync(BUDGET_MS);
      const { error } = await outcome;

      expect(target.closed).toBe(1);
      expect(error).toBeInstanceOf(DatabaseUnavailableError);
      expect(error?.message).toBe(
        `The database time budget of ${BUDGET_MS} ms ran out`
      );
      expect(isDatabaseUnavailable(error)).toBe(true);
      expect(ctx.wrote).toBe(false);
    }
  );

  it.each([
    ["an autocommit insert", "insert into runs (id) values (1)", "I"],
    ["a commit", "commit", "T"],
  ] as const)(
    "sets `wrote` for %s, which may have landed",
    async (_label, text, status) => {
      const target = new FakeTarget(status);
      const outcome = run(ctx, target, text);
      await vi.advanceTimersByTimeAsync(BUDGET_MS);
      const { error } = await outcome;

      expect(isDatabaseUnavailable(error)).toBe(true);
      expect(ctx.wrote).toBe(true);
    }
  );

  it("doesn't fire before the budget is spent", async () => {
    const target = new FakeTarget();
    const outcome = run(ctx, target, "select 1");
    await vi.advanceTimersByTimeAsync(BUDGET_MS - 1);
    target.answer({ command: "SELECT" });

    expect((await outcome).error).toBeUndefined();
    expect(target.closed).toBe(0);
  });

  it("fails the statement itself when pg never answers after the close", async () => {
    const target = new FakeTarget();
    target.stallOnClose = true;
    const outcome = run(ctx, target, "select 1");
    await vi.advanceTimersByTimeAsync(BUDGET_MS + CLOSE_FALLBACK_MS);
    const { error } = await outcome;

    expect(isDatabaseUnavailable(error)).toBe(true);
    expect(ctx.inFlight).toBe(0);
    // pg answering late changes nothing.
    target.answer({ command: "SELECT" });
    expect(ctx.inFlight).toBe(0);
  });

  it("shares one budget across statements run one after another", async () => {
    const target = new FakeTarget();
    for (let i = 0; i < 3; i += 1) {
      const outcome = run(ctx, target, "select 1");
      await vi.advanceTimersByTimeAsync(300);
      target.answer({ command: "SELECT" });
      await outcome;
    }
    // 900 ms used, so the fourth statement gets 100 ms.
    const outcome = run(ctx, target, "select 1");
    await vi.advanceTimersByTimeAsync(100);
    const { error } = await outcome;

    expect(target.closed).toBe(1);
    expect(isDatabaseUnavailable(error)).toBe(true);
  });

  it("counts statements that overlap once", async () => {
    const target = new FakeTarget();
    const first = run(ctx, target, "select 1");
    await vi.advanceTimersByTimeAsync(200);
    const second = run(ctx, target, "select 2");
    await vi.advanceTimersByTimeAsync(200);
    target.answer({ command: "SELECT" }, 0);
    target.answer({ command: "SELECT" }, 1);
    await Promise.all([first, second]);

    expect(ctx.dbMsUsed).toBe(400);
  });

  it("refuses a statement once the budget is used up, without sending it", async () => {
    const target = new FakeTarget();
    ctx.dbMsUsed = BUDGET_MS;
    const { error } = await run(
      ctx,
      target,
      "insert into runs (id) values (1)"
    );

    expect(target.dispatched).toHaveLength(0);
    expect(isDatabaseUnavailable(error)).toBe(true);
    expect(ctx.wrote).toBe(false);
  });
});

describe("guardQuery on errors", () => {
  it("leaves an ordinary error unmarked, and `wrote` false", async () => {
    const target = new FakeTarget();
    const outcome = run(ctx, target, "insert into runs (id) values (1)");
    const duplicate = serverError("23505", "duplicate key");
    target.fail(duplicate);
    const { error } = await outcome;

    expect(error).toBe(duplicate);
    expect(isDatabaseUnavailable(error)).toBe(false);
    expect(ctx.wrote).toBe(false);
  });

  it("marks a reset connection, and counts an autocommit write as stored", async () => {
    const target = new FakeTarget();
    const outcome = run(ctx, target, "insert into runs (id) values (1)");
    target.fail(socketError("ECONNRESET"));
    const { error } = await outcome;

    expect(isDatabaseUnavailable(error)).toBe(true);
    expect(ctx.wrote).toBe(true);
  });

  it("marks a reset connection on a read without setting `wrote`", async () => {
    const target = new FakeTarget();
    const outcome = run(ctx, target, "select 1");
    target.fail(socketError("ECONNRESET"));
    const { error } = await outcome;

    expect(isDatabaseUnavailable(error)).toBe(true);
    expect(ctx.wrote).toBe(false);
  });

  it("marks PgBouncer's query_wait_timeout, which proves nothing ran", async () => {
    const target = new FakeTarget();
    const outcome = run(ctx, target, "insert into runs (id) values (1)");
    target.fail(serverError("08P01", "query_wait_timeout", "FATAL"));
    const { error } = await outcome;

    expect(isDatabaseUnavailable(error)).toBe(true);
    expect(ctx.wrote).toBe(false);
  });

  it("marks too many connections, which proves nothing ran", async () => {
    const target = new FakeTarget();
    const outcome = run(ctx, target, "insert into runs (id) values (1)");
    target.fail(serverError("53300", "too many connections", "FATAL"));
    const { error } = await outcome;

    expect(isDatabaseUnavailable(error)).toBe(true);
    expect(ctx.wrote).toBe(false);
  });

  it("settles a statement whose dispatch throws", async () => {
    const target = new FakeTarget();
    target.dispatch = () => {
      throw new TypeError("bad config");
    };
    const { error } = await run(ctx, target, "select 1");

    expect(error).toBeInstanceOf(TypeError);
    expect(ctx.inFlight).toBe(0);
  });
});

describe("guardQuery after a seal", () => {
  it("refuses a write without sending it", async () => {
    const target = new FakeTarget();
    ctx.sealed = true;
    const { error } = await run(ctx, target, "update runs set id = 1");

    expect(target.dispatched).toHaveLength(0);
    expect(error).toBeInstanceOf(DatabaseUnavailableError);
    expect(ctx.wrote).toBe(false);
  });

  it("refuses a commit", async () => {
    const target = new FakeTarget("T");
    ctx.sealed = true;
    const { error } = await run(ctx, target, "commit");

    expect(target.dispatched).toHaveLength(0);
    expect(isDatabaseUnavailable(error)).toBe(true);
  });

  it("lets a read through", async () => {
    const target = new FakeTarget();
    ctx.sealed = true;
    const outcome = run(ctx, target, "select 1");
    target.answer({ command: "SELECT" });

    expect((await outcome).error).toBeUndefined();
    expect(target.dispatched).toHaveLength(1);
  });
});

describe("guardQuery call forms", () => {
  it("calls back in the callback form and returns nothing", () => {
    const target = new FakeTarget();
    const callback = vi.fn();
    const returned = guardQuery(ctx, target, "select 1", callback);
    target.answer({ command: "SELECT" });

    expect(returned).toBeUndefined();
    expect(callback).toHaveBeenCalledWith(null, { command: "SELECT" });
  });

  it("passes values and a callback given as the third argument", () => {
    const target = new FakeTarget();
    const callback = vi.fn();
    guardQuery(ctx, target, "select $1", [7], callback);
    target.fail(new Error("boom"));

    expect(target.dispatched[0]?.values).toEqual([7]);
    expect(callback).toHaveBeenCalledWith(expect.any(Error), undefined);
  });

  it("sends a copy of the caller's config", () => {
    const target = new FakeTarget();
    const config = { name: undefined, text: "select 1", rowMode: "array" };
    guardQuery(ctx, target, config, []);

    expect(config).toEqual({
      name: undefined,
      text: "select 1",
      rowMode: "array",
    });
    expect(target.dispatched[0]?.config).not.toBe(config);
    expect(target.dispatched[0]?.config.rowMode).toBe("array");
  });

  it("brings the in-flight count back to 0", async () => {
    const target = new FakeTarget();
    const first = run(ctx, target, "select 1");
    const second = run(ctx, target, "select 2");

    expect(ctx.inFlight).toBe(2);
    target.answer({ command: "SELECT" }, 0);
    target.fail(new Error("boom"), 1);
    await Promise.all([first, second]);

    expect(ctx.inFlight).toBe(0);
    expect(ctx.busy).toBe(0);
  });
});
