// The log of a staging reseed is public, and database errors carry the values
// of the query that failed: names, emails, tokens. So nothing prints an error
// as it is. `describeError` gives the parts that are safe.

/** A failure whose message holds no values from staging, so it can be printed. */
export class ReseedError extends Error {
  override name = "ReseedError";
}

// Error codes (`23503`, `ECONNREFUSED`) and table names. Anything else in these
// fields is left out.
const SAFE_CODE = /^[A-Z0-9_]{1,40}$/;
const SAFE_TABLE = /^[a-z_]{1,63}$/;

function safe(value: unknown, pattern: RegExp): string | null {
  return typeof value === "string" && pattern.test(value) ? value : null;
}

export function describeError(error: unknown): string {
  if (error instanceof ReseedError) {
    return error.message;
  }
  // Drizzle wraps the database's error as the `cause` of its own.
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (typeof current !== "object" || current === null) {
      break;
    }
    const { cause, code, table } = current as Record<string, unknown>;
    const safeCode = safe(code, SAFE_CODE);
    if (safeCode) {
      const safeTable = safe(table, SAFE_TABLE);
      return safeTable
        ? `error ${safeCode} on table ${safeTable}`
        : `error ${safeCode}`;
    }
    current = cause;
  }
  return "an unexpected error. Its message is left out because it could hold staging data";
}
