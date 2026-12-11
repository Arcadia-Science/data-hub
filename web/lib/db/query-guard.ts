import {
  type DbRequestContext,
  queryFinished,
  queryStarted,
  remainingBudgetMs,
} from "./request-context";
import { type StatementKind, statementKind } from "./statement-kind";
import {
  DatabaseUnavailableError,
  isConnectionLevelFailure,
  markUnavailable,
  NOT_SENT_BUDGET,
  NOT_SENT_SEALED,
  provesNoEffect,
} from "./unavailable";

export type QueryCallback = (
  error: Error | null | undefined,
  result?: unknown
) => void;

export type TransactionStatus = "I" | "T" | "E" | null;

/** The pieces of a pg `Client` the guard needs, so tests can pass a fake. */
export interface QueryTarget {
  // Closes the connection, failing the running statement.
  close: () => void;
  // pg's own `Client.prototype.query`, callback form.
  dispatch: (
    config: Record<string, unknown>,
    values: unknown,
    callback: QueryCallback
  ) => void;
  // What the last ReadyForQuery said: idle, in a transaction, or failed one.
  transactionStatus: () => TransactionStatus;
}

// If pg hasn't failed the statement this long after the budget closed its
// connection (a TLS teardown can stall), the guard fails it itself.
export const CLOSE_FALLBACK_MS = 1000;

const WRITE_COMMANDS = new Set(["INSERT", "UPDATE", "DELETE", "MERGE", "COPY"]);

// pg reports what each statement did. A CTE that inserts reports `SELECT`, so
// the statement's text is checked too.
function reportsWrite(result: unknown): boolean {
  const results = Array.isArray(result) ? result : [result];
  return results.some((each) => {
    const command = (each as { command?: unknown } | null)?.command;
    return typeof command === "string" && WRITE_COMMANDS.has(command);
  });
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

// A statement whose effect is unknown when it fails: a commit, or a write that
// runs in its own implicit transaction. A write inside an open transaction
// can't land unless the transaction commits.
function effectUnknownIfLost(
  kind: StatementKind,
  status: TransactionStatus
): boolean {
  return (
    kind === "commit" || (kind === "write" && status !== "T" && status !== "E")
  );
}

/**
 * Runs one statement for a request: refuses it if the request already
 * answered or ran out of database time, closes the connection when the budget
 * runs out, and records on the context whether it may have stored anything.
 * Takes the same arguments as pg's `Client.query` and returns a promise when
 * no callback is given.
 */
export function guardQuery(
  ctx: DbRequestContext,
  target: QueryTarget,
  config: unknown,
  values?: unknown,
  callback?: unknown
): Promise<unknown> | undefined {
  let args = values;
  let cb = callback;
  if (typeof args === "function") {
    cb = args;
    args = undefined;
  }
  // pg writes `values` and `callback` into the config it's given, so it gets
  // a copy, and the caller's object can be reused.
  const { callback: configCallback, ...cfg }: Record<string, unknown> =
    typeof config === "string"
      ? { text: config }
      : { ...(config as Record<string, unknown>) };
  if (typeof cb !== "function" && typeof configCallback === "function") {
    cb = configCallback;
  }

  let resolvePromise: ((value: unknown) => void) | undefined;
  let rejectPromise: ((error: Error) => void) | undefined;
  const promise =
    typeof cb === "function"
      ? undefined
      : new Promise<unknown>((resolve, reject) => {
          resolvePromise = resolve;
          rejectPromise = reject;
        });
  const deliver = (error: Error | undefined, result?: unknown) => {
    if (typeof cb === "function") {
      (cb as QueryCallback)(error ?? null, result);
    } else if (error) {
      rejectPromise?.(error);
    } else {
      resolvePromise?.(result);
    }
  };

  const kind = statementKind(cfg.text);
  const refusal = ctx.sealed && kind !== "read" ? NOT_SENT_SEALED : undefined;
  const remaining = remainingBudgetMs(ctx);
  const notSent = refusal ?? (remaining <= 0 ? NOT_SENT_BUDGET : undefined);
  if (notSent) {
    process.nextTick(() =>
      deliver(new DatabaseUnavailableError(notSent, { notSent: true }))
    );
    return promise;
  }

  // Read before the statement runs: was a transaction already open?
  const unknownIfLost = effectUnknownIfLost(kind, target.transactionStatus());
  queryStarted(ctx);

  let finished = false;
  let timedOut = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

  const finish = (rawError: unknown, result?: unknown) => {
    if (finished) {
      return;
    }
    finished = true;
    clearTimeout(budgetTimer);
    clearTimeout(fallbackTimer);
    let error = rawError ? asError(rawError) : undefined;
    if (error) {
      if (timedOut) {
        error = new DatabaseUnavailableError(
          `The database time budget of ${ctx.budgetMs} ms ran out`,
          { cause: error }
        );
      } else if (isConnectionLevelFailure(error)) {
        markUnavailable(error);
      }
      if (unknownIfLost && !provesNoEffect(error)) {
        ctx.wrote = true;
      }
    } else if (kind === "write" || reportsWrite(result)) {
      ctx.wrote = true;
    }
    queryFinished(ctx);
    deliver(error, result);
  };

  // pg's `query_timeout` leaves the connection open and the statement running,
  // which isn't safe inside a transaction. Closing the connection ends both.
  const budgetTimer = setTimeout(() => {
    timedOut = true;
    target.close();
    fallbackTimer = setTimeout(
      () => finish(new Error("Connection terminated")),
      CLOSE_FALLBACK_MS
    );
    fallbackTimer.unref?.();
  }, remaining);
  budgetTimer.unref?.();

  try {
    target.dispatch(cfg, args, finish);
  } catch (error) {
    finish(error);
  }
  return promise;
}
