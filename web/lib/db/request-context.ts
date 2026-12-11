import { AsyncLocalStorage } from "node:async_hooks";
import { isDatabaseUnavailable } from "./unavailable";

// Per-request state for the database guard (see `query-guard.ts`). An API
// route or MCP tool call runs inside one of these; pages, crons and scripts
// run outside and their queries behave as before.

export const DEFAULT_DB_BUDGET_MS = 20_000;

// How long past the budget `canPromiseNothingStored` waits for statements
// still running. The budget's own close fallback takes about a second.
const SETTLE_GRACE_MS = 2000;

export interface DbRequestContext {
  readonly budgetMs: number;
  // Wall time while at least one query or pool wait is running.
  busy: number;
  busySince: number;
  dbMsUsed: number;
  // Queries only; `canPromiseNothingStored` waits for this to reach 0.
  inFlight: number;
  readonly onIdle: Set<() => void>;
  // Set while a failed request promises that nothing was stored (see
  // `canPromiseNothingStored`): statements that could write are refused.
  sealed: boolean;
  // Something may have been stored, so a failure can't promise otherwise.
  wrote: boolean;
}

// Kept on `globalThis` so copies of this module in different bundle chunks
// share one store.
const STORAGE_KEY = Symbol.for("data-hub.db.request-context");
const globalStore = globalThis as unknown as Record<
  typeof STORAGE_KEY,
  AsyncLocalStorage<DbRequestContext> | undefined
>;
globalStore[STORAGE_KEY] ??= new AsyncLocalStorage<DbRequestContext>();
const storage = globalStore[STORAGE_KEY];

export function createDbRequestContext(
  options: { budgetMs?: number } = {}
): DbRequestContext {
  return {
    budgetMs: options.budgetMs ?? DEFAULT_DB_BUDGET_MS,
    dbMsUsed: 0,
    busy: 0,
    busySince: 0,
    inFlight: 0,
    onIdle: new Set(),
    sealed: false,
    wrote: false,
  };
}

export function runWithDbRequestContext<T>(
  ctx: DbRequestContext,
  fn: () => T
): T {
  return storage.run(ctx, fn);
}

export function currentDbRequestContext(): DbRequestContext | undefined {
  return storage.getStore();
}

export function remainingBudgetMs(ctx: DbRequestContext): number {
  const open = ctx.busy > 0 ? performance.now() - ctx.busySince : 0;
  return ctx.budgetMs - ctx.dbMsUsed - open;
}

export function startBusy(ctx: DbRequestContext): void {
  if (ctx.busy === 0) {
    ctx.busySince = performance.now();
  }
  ctx.busy += 1;
}

export function endBusy(ctx: DbRequestContext): void {
  ctx.busy -= 1;
  if (ctx.busy === 0) {
    ctx.dbMsUsed += performance.now() - ctx.busySince;
  }
}

export function queryStarted(ctx: DbRequestContext): void {
  ctx.inFlight += 1;
  startBusy(ctx);
}

export function queryFinished(ctx: DbRequestContext): void {
  ctx.inFlight -= 1;
  endBusy(ctx);
  if (ctx.inFlight === 0) {
    for (const notify of ctx.onIdle) {
      notify();
    }
  }
}

function waitForIdle(ctx: DbRequestContext, timeoutMs: number) {
  if (ctx.inFlight === 0) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    const done = (idle: boolean) => {
      clearTimeout(timer);
      ctx.onIdle.delete(onIdle);
      resolve(idle);
    };
    const onIdle = () => done(true);
    const timer = setTimeout(() => done(false), Math.max(0, timeoutMs));
    ctx.onIdle.add(onIdle);
  });
}

/**
 * Decides whether a failed request may say that nothing was stored. Statements
 * still running (such as the other half of a `Promise.all`) could still write,
 * so it seals the context first, waits for them, then checks again. After a
 * `true`, the seal stays on, so later writes from this request, such as an
 * `after()` callback, are refused.
 */
export async function canPromiseNothingStored(
  ctx: DbRequestContext
): Promise<boolean> {
  if (ctx.wrote) {
    return false;
  }
  ctx.sealed = true;
  const settled = await waitForIdle(
    ctx,
    remainingBudgetMs(ctx) + SETTLE_GRACE_MS
  );
  if (settled && !ctx.wrote) {
    return true;
  }
  ctx.sealed = false;
  return false;
}

/**
 * Decides whether a failed request may answer "the database is busy, nothing
 * was stored": the error must be an unavailable one, and
 * `canPromiseNothingStored` must hold.
 */
export async function canAnswerNothingStored(
  ctx: DbRequestContext,
  error: unknown
): Promise<boolean> {
  return isDatabaseUnavailable(error) && (await canPromiseNothingStored(ctx));
}
