import { EventEmitter } from "node:events";
import { sql } from "drizzle-orm";
import {
  DrizzleQueryError,
  TransactionRollbackError,
} from "drizzle-orm/errors";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { guardedTransaction } from "@/lib/db/transaction";

type Status = "I" | "T" | "E";

// Stands in for a checked-out pg client. It records each statement, keeps a
// transaction status the way ReadyForQuery does, and fails the statements
// named in `failOn`.
class FakeClient extends EventEmitter {
  failOn = new Map<string, Error>();
  released: { error: Error | undefined }[] = [];
  status: Status = "I";
  statements: string[] = [];

  query(config: { text: string }) {
    const text = config.text.trim().toLowerCase();
    this.statements.push(text);
    const failure = this.failOn.get(text);
    if (failure) {
      return Promise.reject(failure);
    }
    if (text.startsWith("begin")) {
      this.status = "T";
    } else if (text === "commit" || text === "rollback") {
      this.status = "I";
    }
    return Promise.resolve({ command: "SELECT", rows: [], fields: [] });
  }

  getTransactionStatus(): Status {
    return this.status;
  }

  release(error?: Error) {
    this.released.push({ error });
  }
}

function setup() {
  const client = new FakeClient();
  const pool = { connect: () => Promise.resolve(client) } as unknown as Pool;
  const db = drizzle.mock();
  const transaction = guardedTransaction(pool, db);
  return { client, transaction };
}

describe("guardedTransaction", () => {
  it("commits, returns the result and releases the connection", async () => {
    const { client, transaction } = setup();
    const result = await transaction(async (tx) => {
      await tx.execute(sql`select 1`);
      return "done";
    });

    expect(result).toBe("done");
    expect(client.statements).toEqual(["begin", "select 1", "commit"]);
    expect(client.released).toEqual([{ error: undefined }]);
  });

  it("sends the transaction config with BEGIN", async () => {
    const { client, transaction } = setup();
    await transaction(async () => undefined, {
      isolationLevel: "serializable",
      accessMode: "read only",
      deferrable: true,
    });

    expect(client.statements[0]).toBe(
      "begin isolation level serializable read only deferrable"
    );
  });

  it("releases the connection with an error when BEGIN fails", async () => {
    const { client, transaction } = setup();
    const failure = new Error("Connection terminated");
    client.failOn.set("begin", failure);
    const callback = async () => "never";

    const error = await transaction(callback).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DrizzleQueryError);
    expect((error as DrizzleQueryError).cause).toBe(failure);
    expect(client.statements).toEqual(["begin"]);
    expect(client.released).toHaveLength(1);
    expect(client.released[0]?.error).toBeInstanceOf(DrizzleQueryError);
  });

  it("rolls back and releases normally when the callback throws", async () => {
    const { client, transaction } = setup();
    const failure = new Error("callback failed");

    await expect(transaction(() => Promise.reject(failure))).rejects.toBe(
      failure
    );
    expect(client.statements).toEqual(["begin", "rollback"]);
    expect(client.released).toEqual([{ error: undefined }]);
  });

  it("rethrows the original error when ROLLBACK fails too", async () => {
    const { client, transaction } = setup();
    const failure = new Error("callback failed");
    client.failOn.set("rollback", new Error("Connection terminated"));

    await expect(transaction(() => Promise.reject(failure))).rejects.toBe(
      failure
    );
    expect(client.released).toHaveLength(1);
    expect(client.released[0]?.error).toBeInstanceOf(DrizzleQueryError);
  });

  it("releases with an error when COMMIT fails and the transaction is still open", async () => {
    const { client, transaction } = setup();
    client.failOn.set("commit", new Error("Connection terminated"));

    await expect(transaction(async () => "done")).rejects.toBeInstanceOf(
      DrizzleQueryError
    );
    expect(client.status).toBe("T");
    expect(client.released[0]?.error?.message).toBe(
      "The transaction did not end"
    );
  });

  it("keeps `tx.rollback()` working", async () => {
    const { client, transaction } = setup();

    await expect(
      transaction((tx) => {
        tx.rollback();
        return Promise.resolve();
      })
    ).rejects.toBeInstanceOf(TransactionRollbackError);
    expect(client.statements).toEqual(["begin", "rollback"]);
    expect(client.released).toEqual([{ error: undefined }]);
  });

  it("keeps nested transactions on savepoints", async () => {
    const { client, transaction } = setup();
    await transaction(async (tx) => {
      await tx.transaction(async (inner) => {
        await inner.execute(sql`select 2`);
      });
      await tx
        .transaction(() => Promise.reject(new Error("inner failed")))
        .catch(() => undefined);
    });

    expect(client.statements).toEqual([
      "begin",
      "savepoint sp1",
      "select 2",
      "release savepoint sp1",
      "savepoint sp1",
      "rollback to savepoint sp1",
      "commit",
    ]);
  });

  it("releases with the connection's error when the socket dies", async () => {
    const { client, transaction } = setup();
    const socketError = new Error("read ECONNRESET");

    await transaction(() => {
      client.emit("error", socketError);
      return Promise.resolve();
    });

    expect(client.released[0]?.error).toBe(socketError);
  });

  it("removes its error listener afterwards", async () => {
    const { client, transaction } = setup();
    await transaction(() => {
      expect(client.listenerCount("error")).toBe(1);
      return Promise.resolve();
    });
    client.failOn.set("begin", new Error("boom"));
    await transaction(async () => undefined).catch(() => undefined);

    expect(client.listenerCount("error")).toBe(0);
  });
});
