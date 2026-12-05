import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { DatabaseError } from "pg";
import { describe, expect, it } from "vitest";
import {
  DatabaseUnavailableError,
  describeForLog,
  isConnectionLevelFailure,
  isDatabaseUnavailable,
  isUnavailableConnectFailure,
  markUnavailable,
  NOT_SENT_BUDGET,
  provesNoEffect,
} from "@/lib/db/unavailable";

const require = createRequire(import.meta.url);

function serverError(
  code: string,
  message: string,
  severity = "ERROR"
): DatabaseError {
  return Object.assign(new DatabaseError(message, 0, "error"), {
    code,
    severity,
  });
}

function socketError(code: string): Error {
  return Object.assign(new Error(`read ${code}`), { code });
}

// The text Drizzle puts in its message: the SQL and its parameters.
function drizzleError(cause: unknown): DrizzleQueryError {
  return new DrizzleQueryError(
    'select "token_hash" from "personal_access_tokens" where "id" = $1',
    ["secret-parameter"],
    cause as Error
  );
}

describe("isDatabaseUnavailable", () => {
  it("finds a marked error down Drizzle's cause chain", () => {
    const pgError = socketError("ECONNRESET");
    markUnavailable(pgError);

    expect(isDatabaseUnavailable(drizzleError(pgError))).toBe(true);
  });

  it("finds pg-pool's wrapped connection timeout", () => {
    const inner = new Error("Connection terminated unexpectedly");
    markUnavailable(inner);
    const outer = new Error("Connection terminated due to connection timeout", {
      cause: inner,
    });

    expect(isDatabaseUnavailable(drizzleError(outer))).toBe(true);
  });

  it("is false for an error nothing marked", () => {
    expect(isDatabaseUnavailable(drizzleError(new Error("boom")))).toBe(false);
    expect(isDatabaseUnavailable(undefined)).toBe(false);
    expect(isDatabaseUnavailable("text")).toBe(false);
  });

  it("marks its own errors", () => {
    expect(
      isDatabaseUnavailable(
        drizzleError(new DatabaseUnavailableError(NOT_SENT_BUDGET))
      )
    ).toBe(true);
  });

  it("stops at a cause chain that loops", () => {
    const looped = new Error("loop") as Error & { cause?: unknown };
    looped.cause = looped;

    expect(isDatabaseUnavailable(looped)).toBe(false);
  });
});

describe("isConnectionLevelFailure", () => {
  it.each([
    ["08006", "connection failure"],
    ["08P01", "query_wait_timeout"],
    ["08P01", "no more connections allowed (max_client_conn)"],
    ["53300", "sorry, too many clients already"],
    ["57P01", "terminating connection due to administrator command"],
    ["57P02", "terminating connection due to crash of another server process"],
    ["57P03", "the database system is starting up"],
  ])("counts SQLSTATE %s", (code, message) => {
    expect(isConnectionLevelFailure(serverError(code, message, "FATAL"))).toBe(
      true
    );
  });

  it.each([
    "ECONNRESET",
    "EPIPE",
    "ETIMEDOUT",
    "ECONNREFUSED",
    "ENOTFOUND",
    "EAI_AGAIN",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "ECONNABORTED",
  ])("counts the socket error %s", (code) => {
    expect(isConnectionLevelFailure(socketError(code))).toBe(true);
  });

  it.each([
    "Connection terminated",
    "Connection terminated unexpectedly",
    "Client has encountered a connection error and is not queryable",
    "Client was closed and is not queryable",
  ])("counts pg's message %s", (message) => {
    expect(isConnectionLevelFailure(new Error(message))).toBe(true);
  });

  it.each([
    serverError("23505", "duplicate key value violates unique constraint"),
    serverError("28P01", "password authentication failed", "FATAL"),
    serverError("57014", "canceling statement due to statement timeout"),
    serverError("40P01", "deadlock detected"),
    new Error("self-signed certificate in certificate chain"),
    new Error("boom"),
  ])("leaves out %s", (error) => {
    expect(isConnectionLevelFailure(error)).toBe(false);
  });

  // A server error's code is its SQLSTATE: a socket code on one doesn't count.
  it("reads a server error's code only as a SQLSTATE", () => {
    expect(isConnectionLevelFailure(serverError("ECONNRESET", "odd"))).toBe(
      false
    );
  });
});

describe("isUnavailableConnectFailure", () => {
  it.each([
    "timeout exceeded when trying to connect",
    "Connection terminated due to connection timeout",
    "timeout expired",
  ])("counts the pool timeout %s", (message) => {
    expect(isUnavailableConnectFailure(new Error(message))).toBe(true);
  });

  it("counts a connection-level failure", () => {
    expect(isUnavailableConnectFailure(socketError("ECONNREFUSED"))).toBe(true);
  });

  it("leaves out a wrong password and a TLS failure", () => {
    expect(
      isUnavailableConnectFailure(
        serverError("28P01", "password authentication failed", "FATAL")
      )
    ).toBe(false);
    expect(
      isUnavailableConnectFailure(
        new Error("self-signed certificate in certificate chain")
      )
    ).toBe(false);
  });
});

describe("provesNoEffect", () => {
  it("is true for statements that were never sent", () => {
    expect(
      provesNoEffect(
        new DatabaseUnavailableError(NOT_SENT_BUDGET, { notSent: true })
      )
    ).toBe(true);
    expect(
      provesNoEffect(new Error("Client was closed and is not queryable"))
    ).toBe(true);
    expect(
      provesNoEffect(
        new Error(
          "Client has encountered a connection error and is not queryable"
        )
      )
    ).toBe(true);
  });

  it("is true when the server refused the connection or the wait", () => {
    expect(provesNoEffect(serverError("53300", "too many", "FATAL"))).toBe(
      true
    );
    expect(provesNoEffect(serverError("57P03", "starting up", "FATAL"))).toBe(
      true
    );
    expect(
      provesNoEffect(serverError("08P01", "query_wait_timeout", "FATAL"))
    ).toBe(true);
  });

  it("is true for an ordinary statement error", () => {
    expect(provesNoEffect(serverError("23505", "duplicate key"))).toBe(true);
  });

  it("is false when the connection died mid-statement", () => {
    expect(provesNoEffect(new Error("Connection terminated"))).toBe(false);
    expect(provesNoEffect(socketError("ECONNRESET"))).toBe(false);
    expect(
      provesNoEffect(serverError("57P01", "terminating connection", "FATAL"))
    ).toBe(false);
    expect(
      provesNoEffect(serverError("08P01", "protocol violation", "FATAL"))
    ).toBe(false);
    expect(
      provesNoEffect(
        new DatabaseUnavailableError("budget ran out", {
          cause: new Error("Connection terminated"),
        })
      )
    ).toBe(false);
    expect(provesNoEffect(new Error("boom"))).toBe(false);
  });
});

describe("describeForLog", () => {
  it("logs the pg message and code, never Drizzle's SQL or parameters", () => {
    const pgError = serverError(
      "53300",
      "sorry, too many clients already",
      "FATAL"
    );
    markUnavailable(pgError);
    const line = describeForLog(drizzleError(pgError));

    expect(line).toBe("sorry, too many clients already (53300)");
    expect(line).not.toContain("Failed query:");
    expect(line).not.toContain("secret-parameter");
  });

  it("logs a message without a code", () => {
    const error = new DatabaseUnavailableError(NOT_SENT_BUDGET);

    expect(describeForLog(drizzleError(error))).toBe(NOT_SENT_BUDGET);
  });

  it("logs nothing from an error nothing marked", () => {
    expect(describeForLog(drizzleError(new Error("boom")))).toBe(
      "unknown error"
    );
  });
});

// The checks above match pg's messages exactly. If an upgrade rewords one,
// this says which.
describe("pg's error messages", () => {
  const pgClient = readFileSync(require.resolve("pg/lib/client.js"), "utf8");
  const pgPool = readFileSync(require.resolve("pg-pool"), "utf8");

  it.each([
    "timeout expired",
    "Connection terminated",
    "Connection terminated unexpectedly",
    "Client has encountered a connection error and is not queryable",
    "Client was closed and is not queryable",
  ])("pg still says %s", (message) => {
    expect(pgClient).toContain(`'${message}'`);
    expect(isUnavailableConnectFailure(new Error(message))).toBe(true);
  });

  it.each([
    "timeout exceeded when trying to connect",
    "Connection terminated due to connection timeout",
  ])("pg-pool still says %s", (message) => {
    expect(pgPool).toContain(`'${message}'`);
    expect(isUnavailableConnectFailure(new Error(message))).toBe(true);
  });
});
