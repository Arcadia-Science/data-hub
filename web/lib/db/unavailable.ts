// Tells "the database is unavailable" apart from every other database error,
// so a request can answer 503 instead of 500. Only connection-level failures,
// the pool's timeouts and our own time budget count. A wrong password or a TLS
// error stays a 500, so a misconfiguration never reads as "busy".

// Kept on `globalThis` so copies of this module in different bundle chunks
// share one set.
const MARKED_KEY = Symbol.for("data-hub.db.unavailable-errors");
const globalStore = globalThis as unknown as Record<
  typeof MARKED_KEY,
  WeakSet<object> | undefined
>;
globalStore[MARKED_KEY] ??= new WeakSet<object>();
const marked = globalStore[MARKED_KEY];

export const NOT_SENT_SEALED = "Not sent: the request was already answered";
export const NOT_SENT_BUDGET = "Not sent: the database time budget is used up";

// Thrown for the time budget and for statements refused after a 503. A
// "not sent" error proves the statement never reached the database.
export class DatabaseUnavailableError extends Error {
  readonly notSent: boolean;

  constructor(
    message: string,
    options?: { cause?: unknown; notSent?: boolean }
  ) {
    super(
      message,
      options?.cause === undefined ? undefined : { cause: options.cause }
    );
    this.name = "DatabaseUnavailableError";
    this.notSent = options?.notSent ?? false;
    marked.add(this);
  }
}

export function markUnavailable(error: unknown): void {
  if (typeof error === "object" && error !== null) {
    marked.add(error);
  }
}

const MAX_CAUSE_DEPTH = 8;

// Drizzle wraps the pg error as the `cause` of a `DrizzleQueryError`, and
// pg-pool wraps its connection timeout the same way.
function* causeChain(error: unknown): Generator<object> {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== "object" || current === null) {
      return;
    }
    yield current;
    current = (current as { cause?: unknown }).cause;
  }
}

export function isDatabaseUnavailable(error: unknown): boolean {
  for (const link of causeChain(error)) {
    if (marked.has(link)) {
      return true;
    }
  }
  return false;
}

interface PgLikeError {
  code?: unknown;
  message?: unknown;
  severity?: unknown;
}

function fieldsOf(error: unknown): PgLikeError {
  return typeof error === "object" && error !== null
    ? (error as PgLikeError)
    : {};
}

// A pg `DatabaseError` carries the server's severity. Its `name` is the
// lowercase string "error", so it can't be told apart by name.
function isServerError(error: unknown): boolean {
  return typeof fieldsOf(error).severity === "string";
}

const UNAVAILABLE_SQLSTATES = new Set(["53300", "57P01", "57P02", "57P03"]);

const SOCKET_ERROR_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNABORTED",
]);

// pg's own messages for a connection that died or was closed.
const NOT_QUERYABLE_MESSAGES = new Set([
  "Client has encountered a connection error and is not queryable",
  "Client was closed and is not queryable",
]);
const CONNECTION_LOST_MESSAGES = new Set([
  "Connection terminated",
  "Connection terminated unexpectedly",
  ...NOT_QUERYABLE_MESSAGES,
]);

// pg-pool's and pg's messages when no connection could be had in time.
const CONNECT_TIMEOUT_MESSAGES = new Set([
  "timeout exceeded when trying to connect",
  "Connection terminated due to connection timeout",
  "timeout expired",
]);

// PgBouncer closes a client that waited too long for a server connection.
const QUERY_WAIT_TIMEOUT = /query_wait_timeout/;

/** The connection failed or was refused, as opposed to the statement. */
export function isConnectionLevelFailure(error: unknown): boolean {
  const { code, message } = fieldsOf(error);
  if (isServerError(error) && typeof code === "string") {
    return code.startsWith("08") || UNAVAILABLE_SQLSTATES.has(code);
  }
  if (typeof code === "string" && SOCKET_ERROR_CODES.has(code)) {
    return true;
  }
  return typeof message === "string" && CONNECTION_LOST_MESSAGES.has(message);
}

/** A failure to check out a connection that means "unavailable". */
export function isUnavailableConnectFailure(error: unknown): boolean {
  const { message } = fieldsOf(error);
  return (
    isConnectionLevelFailure(error) ||
    (typeof message === "string" && CONNECT_TIMEOUT_MESSAGES.has(message))
  );
}

/**
 * True when the error shows the statement changed nothing: it was never sent,
 * or the server refused it before running it, or it failed with an ordinary
 * error that rolled back its own implicit transaction. A connection that died
 * mid-statement, including one our budget closed, proves nothing.
 */
export function provesNoEffect(error: unknown): boolean {
  if (error instanceof DatabaseUnavailableError) {
    return error.notSent;
  }
  const { code, message, severity } = fieldsOf(error);
  if (typeof message === "string" && NOT_QUERYABLE_MESSAGES.has(message)) {
    return true;
  }
  if (!isServerError(error)) {
    return false;
  }
  if (code === "53300" || code === "57P03") {
    return true;
  }
  if (
    code === "08P01" &&
    typeof message === "string" &&
    QUERY_WAIT_TIMEOUT.test(message)
  ) {
    return true;
  }
  return severity === "ERROR" && !isConnectionLevelFailure(error);
}

/**
 * One log line for an unavailable error: the message and SQLSTATE of the
 * first marked link. Never Drizzle's message, which holds the SQL and its
 * parameters.
 */
export function describeForLog(error: unknown): string {
  for (const link of causeChain(error)) {
    if (marked.has(link)) {
      const { code, message } = fieldsOf(link);
      const text = typeof message === "string" ? message : "unknown error";
      return typeof code === "string" ? `${text} (${code})` : text;
    }
  }
  return "unknown error";
}
