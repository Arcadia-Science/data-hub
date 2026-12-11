import { sql } from "drizzle-orm";
import {
  NodePgSession,
  type NodePgSessionOptions,
  NodePgTransaction,
} from "drizzle-orm/node-postgres";
import type { PgDialect, PgTransactionConfig } from "drizzle-orm/pg-core";
import type {
  RelationalSchemaConfig,
  TablesRelationalConfig,
} from "drizzle-orm/relations";
import type { Pool } from "pg";
import type { TransactionStatus } from "./query-guard";

// What `drizzle()` built for `db`. These fields are private in Drizzle's
// types, so they are read through this view.
interface SessionParts {
  dialect: PgDialect;
  options: NodePgSessionOptions;
  schema: RelationalSchemaConfig<TablesRelationalConfig> | undefined;
}

type AnyTransaction = NodePgTransaction<
  Record<string, unknown>,
  TablesRelationalConfig
>;

interface TransactionClient {
  getTransactionStatus: () => TransactionStatus;
  off: (event: "error", listener: (error: Error) => void) => unknown;
  on: (event: "error", listener: (error: Error) => void) => unknown;
  release: (error?: Error) => void;
}

// Mirrors Drizzle's internal `PgTransaction.getTransactionConfigSQL`.
function transactionConfigSql(config: PgTransactionConfig) {
  const chunks: string[] = [];
  if (config.isolationLevel) {
    chunks.push(`isolation level ${config.isolationLevel}`);
  }
  if (config.accessMode) {
    chunks.push(config.accessMode);
  }
  if (typeof config.deferrable === "boolean") {
    chunks.push(config.deferrable ? "deferrable" : "not deferrable");
  }
  return sql.raw(chunks.join(" "));
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * `db.transaction` with drizzle-orm 1.0's fix for 0.45, where a failed `BEGIN`
 * never gives its connection back to the pool, and a failed `ROLLBACK` hides
 * the error that caused it. The connection is always released, and released
 * with an error, so the pool throws it away, when it may not be clean: after
 * a connection error, a failed `BEGIN` or `ROLLBACK`, or a transaction still
 * open at the end. Nested transactions keep Drizzle's savepoints.
 *
 * Delete this once Drizzle is on 1.0.
 */
export function guardedTransaction<
  TDb extends { _: { session: unknown }; transaction: unknown },
>(pool: Pool, db: TDb): TDb["transaction"] {
  const { dialect, schema, options } = db._.session as unknown as SessionParts;

  async function transaction<T>(
    callback: (tx: AnyTransaction) => Promise<T>,
    config?: PgTransactionConfig
  ): Promise<T> {
    const poolClient = await pool.connect();
    const client = poolClient as unknown as TransactionClient;
    let connectionError: Error | undefined;
    const onError = (error: Error) => {
      connectionError ??= error;
    };
    client.on("error", onError);
    let releaseError: Error | undefined;
    try {
      const session = new NodePgSession(poolClient, dialect, schema, options);
      const tx: AnyTransaction = new NodePgTransaction(
        dialect,
        session,
        schema
      );
      try {
        await tx.execute(
          sql`begin${config ? sql` ${transactionConfigSql(config)}` : undefined}`
        );
      } catch (error) {
        releaseError = asError(error);
        throw error;
      }
      let result: T;
      try {
        result = await callback(tx);
      } catch (error) {
        try {
          await tx.execute(sql`rollback`);
        } catch (rollbackError) {
          releaseError = asError(rollbackError);
        }
        throw error;
      }
      await tx.execute(sql`commit`);
      return result;
    } finally {
      client.off("error", onError);
      const status = client.getTransactionStatus();
      client.release(
        connectionError ??
          releaseError ??
          (status === "I"
            ? undefined
            : new Error("The transaction did not end"))
      );
    }
  }

  return transaction as unknown as TDb["transaction"];
}
