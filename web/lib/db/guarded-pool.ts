import { AsyncLocalStorage } from "node:async_hooks";
import { Client, Pool, type PoolClient, type PoolConfig } from "pg";
import { guardQuery, type TransactionStatus } from "./query-guard";
import {
  currentDbRequestContext,
  endBusy,
  remainingBudgetMs,
  startBusy,
} from "./request-context";
import {
  DatabaseUnavailableError,
  isUnavailableConnectFailure,
  markUnavailable,
  NOT_SENT_BUDGET,
} from "./unavailable";

// `getTransactionStatus` exists on pg's Client but `@types/pg` leaves it out.
interface WithTransactionStatus {
  getTransactionStatus: () => TransactionStatus;
}

const baseQuery = Client.prototype.query;

/**
 * A pg `Client` whose queries go through `guardQuery` when they run inside a
 * request context. Outside one, and for Submittables, it is plain pg.
 */
export class GuardedClient extends Client {}

function guardedClientQuery(
  this: Client,
  config: unknown,
  values?: unknown,
  callback?: unknown
): unknown {
  const ctx = currentDbRequestContext();
  if (
    !ctx ||
    config === null ||
    config === undefined ||
    typeof (config as { submit?: unknown }).submit === "function"
  ) {
    return Reflect.apply(baseQuery, this, [config, values, callback]);
  }
  return guardQuery(
    ctx,
    {
      dispatch: (cfg, args, done) => {
        Reflect.apply(baseQuery, this, [cfg, args, done]);
      },
      close: () => {
        this.end().catch(() => undefined);
      },
      transactionStatus: () =>
        (this as unknown as WithTransactionStatus).getTransactionStatus(),
    },
    config,
    values,
    callback
  );
}

GuardedClient.prototype.query = guardedClientQuery as typeof baseQuery;

type ConnectCallback = (
  err: Error | undefined,
  client: PoolClient | undefined,
  done: (release?: unknown) => void
) => void;

const NOOP = () => undefined;

/**
 * A pg `Pool` of `GuardedClient`s. `connect` runs its callback in the caller's
 * async context: when the pool is full, pg-pool hands a freed connection to a
 * waiting caller from inside the `release()` of whichever request freed it, so
 * without this the waiting request's queries would be charged to that one.
 */
export class GuardedPool extends Pool {
  constructor(config?: PoolConfig) {
    super({ ...config, Client: GuardedClient });
  }

  connect(): Promise<PoolClient>;
  connect(callback: ConnectCallback): void;
  connect(callback?: ConnectCallback): Promise<PoolClient> | undefined {
    if (!callback) {
      return new Promise<PoolClient>((resolve, reject) => {
        this.connect((err, client) => {
          if (err || !client) {
            reject(err ?? new Error("The pool returned no client"));
          } else {
            resolve(client);
          }
        });
      });
    }

    const bound = AsyncLocalStorage.bind(callback);
    const ctx = currentDbRequestContext();
    if (ctx) {
      if (remainingBudgetMs(ctx) <= 0) {
        const error = new DatabaseUnavailableError(NOT_SENT_BUDGET, {
          notSent: true,
        });
        process.nextTick(() => bound(error, undefined, NOOP));
        return;
      }
      // Waiting for a free connection counts as database time.
      startBusy(ctx);
    }
    super.connect((err, client, done) => {
      if (ctx) {
        endBusy(ctx);
      }
      if (err && isUnavailableConnectFailure(err)) {
        markUnavailable(err);
      }
      bound(err, client, done);
    });
  }
}
