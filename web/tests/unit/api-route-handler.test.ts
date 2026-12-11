import { format } from "node:util";
import { DrizzleQueryError } from "drizzle-orm/errors";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { DATABASE_BUSY_MESSAGE, SERVICE_UNAVAILABLE } from "@/lib/api/errors";
import { withApiRoute, withDbRequestContext } from "@/lib/api/route-handler";
import {
  guardQuery,
  type QueryCallback,
  type QueryTarget,
} from "@/lib/db/query-guard";
import {
  currentDbRequestContext,
  type DbRequestContext,
  runWithDbRequestContext,
} from "@/lib/db/request-context";
import { DatabaseUnavailableError } from "@/lib/db/unavailable";

// Stands in for a pg Client. Each statement waits until the test answers it.
class FakeTarget implements QueryTarget {
  pending = new Map<string, QueryCallback>();
  sent: string[] = [];

  dispatch(
    config: Record<string, unknown>,
    _values: unknown,
    cb: QueryCallback
  ) {
    const text = String(config.text);
    this.sent.push(text);
    this.pending.set(text, cb);
  }

  close() {
    // The tests answer every statement themselves.
  }

  transactionStatus() {
    return "I" as const;
  }

  answer(text: string, result: unknown) {
    this.pending.get(text)?.(null, result);
  }

  fail(text: string, error: Error) {
    this.pending.get(text)?.(error);
  }
}

// What a route does: run a statement the way Drizzle does, through pg in
// promise form, wrapping a failure in `DrizzleQueryError`.
async function drizzleQuery(target: FakeTarget, text: string) {
  const ctx = currentDbRequestContext();
  if (!ctx) {
    throw new Error("no request context");
  }
  try {
    return await guardQuery(ctx, target, { text }, ["a-parameter"]);
  } catch (error) {
    // biome-ignore lint/style/useErrorCause: DrizzleQueryError takes the cause as its third argument
    throw new DrizzleQueryError(text, ["a-parameter"], error as Error);
  }
}

function connectionReset() {
  return Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
}

// PgBouncer's answer to a statement that waited too long for a server
// connection. It proves the statement never ran.
function queryWaitTimeout() {
  return Object.assign(new Error("query_wait_timeout"), {
    code: "08P01",
    severity: "FATAL",
  });
}

// Lets queued statements reach the fake target.
const tick = () => new Promise((resolve) => setImmediate(resolve));

let logged: () => string;
let consoleError: MockInstance<typeof console.error>;

beforeEach(() => {
  consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  logged = () =>
    consoleError.mock.calls.map((args) => format(...args)).join("\n");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("withApiRoute", () => {
  it("passes the handler's arguments and response through", async () => {
    const route = withApiRoute(
      async (
        request: Request,
        { params }: { params: Promise<{ id: string }> }
      ) => Response.json({ url: request.url, id: (await params).id })
    );
    const response = await route(new Request("http://x/a"), {
      params: Promise.resolve({ id: "7" }),
    });

    expect(await response.json()).toEqual({ url: "http://x/a", id: "7" });
  });

  it("answers 503 with Retry-After when the database is unavailable and nothing was stored", async () => {
    const target = new FakeTarget();
    const route = withApiRoute(async () => {
      await drizzleQuery(target, 'select "token_hash" from "tokens"');
      return Response.json({ ok: true });
    });
    const pending = route();
    await tick();
    target.fail('select "token_hash" from "tokens"', connectionReset());
    const response = await pending;

    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("10");
    expect(await response.json()).toEqual({
      error: { code: SERVICE_UNAVAILABLE, message: DATABASE_BUSY_MESSAGE },
    });
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(logged()).toBe(
      "[db] database unavailable, answered 503: read ECONNRESET (ECONNRESET)"
    );
    expect(logged()).not.toContain("Failed query");
    expect(logged()).not.toContain("a-parameter");
  });

  it("rethrows when something was already written", async () => {
    const target = new FakeTarget();
    const route = withApiRoute(async () => {
      await drizzleQuery(target, "insert into runs (id) values ($1)");
      await drizzleQuery(target, "select 1");
      return Response.json({ ok: true });
    });
    const pending = route();
    await tick();
    target.answer("insert into runs (id) values ($1)", { command: "INSERT" });
    await tick();
    target.fail("select 1", connectionReset());

    await expect(pending).rejects.toBeInstanceOf(DrizzleQueryError);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("rethrows an error that isn't about the database", async () => {
    const failure = new Error("bug");
    const route = withApiRoute(() => {
      throw failure;
    });

    await expect(route()).rejects.toBe(failure);
  });

  it("rethrows an ordinary database error", async () => {
    const target = new FakeTarget();
    const route = withApiRoute(async () => {
      await drizzleQuery(target, "select 1");
      return Response.json({ ok: true });
    });
    const pending = route();
    await tick();
    target.fail(
      "select 1",
      Object.assign(new Error("syntax error"), {
        code: "42601",
        severity: "ERROR",
      })
    );

    await expect(pending).rejects.toBeInstanceOf(DrizzleQueryError);
  });

  // The heartbeat route runs an insert and an update side by side. When one
  // fails, the other may still land.
  it("waits for a statement still running and rethrows when it writes", async () => {
    const target = new FakeTarget();
    const route = withApiRoute(async () => {
      await Promise.all([
        drizzleQuery(target, "insert into heartbeats values (1)"),
        drizzleQuery(target, "update watchers set status = $1"),
      ]);
      return Response.json({ ok: true });
    });
    const pending = route();
    await tick();
    target.fail("update watchers set status = $1", queryWaitTimeout());
    await tick();
    target.answer("insert into heartbeats values (1)", { command: "INSERT" });

    await expect(pending).rejects.toBeInstanceOf(DrizzleQueryError);
  });

  it("waits for a statement still running and answers 503 when it doesn't write", async () => {
    const target = new FakeTarget();
    const route = withApiRoute(async () => {
      await Promise.all([
        drizzleQuery(target, "select 1"),
        drizzleQuery(target, "select 2"),
      ]);
      return Response.json({ ok: true });
    });
    const pending = route();
    await tick();
    target.fail("select 1", connectionReset());
    await tick();
    let settled = false;
    pending.then(() => {
      settled = true;
    });
    await tick();
    expect(settled).toBe(false);
    target.answer("select 2", { command: "SELECT" });

    expect((await pending).status).toBe(503);
  });

  it("refuses writes from the request after answering 503", async () => {
    const target = new FakeTarget();
    let ctx: DbRequestContext | undefined;
    const route = withApiRoute(async () => {
      ctx = currentDbRequestContext();
      await drizzleQuery(target, "select 1");
      return Response.json({ ok: true });
    });
    const pending = route();
    await tick();
    target.fail("select 1", connectionReset());
    expect((await pending).status).toBe(503);

    // Like an `after()` callback, which runs in the request's context.
    const late = runWithDbRequestContext(ctx as DbRequestContext, () =>
      drizzleQuery(target, "update tokens set last_used_at = now()")
    );
    const error = await late.catch((e: DrizzleQueryError) => e.cause);

    expect(error).toBeInstanceOf(DatabaseUnavailableError);
    expect(target.sent).not.toContain("update tokens set last_used_at = now()");
  });

  it("gives each request its own context", async () => {
    const seen: (DbRequestContext | undefined)[] = [];
    const route = withApiRoute(() => {
      seen.push(currentDbRequestContext());
      return new Response(null);
    });
    await route();
    await route();

    expect(seen[0]).toBeDefined();
    expect(seen[0]).not.toBe(seen[1]);
  });
});

describe("withDbRequestContext", () => {
  it("runs the handler in a fresh context and rethrows every error", async () => {
    let ctx: DbRequestContext | undefined;
    const failure = new DatabaseUnavailableError("budget ran out");
    const handler = withDbRequestContext(() => {
      ctx = currentDbRequestContext();
      return Promise.reject(failure);
    });

    await expect(handler()).rejects.toBe(failure);
    expect(ctx).toBeDefined();
  });
});
