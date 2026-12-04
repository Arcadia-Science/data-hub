// Sorts a statement by whether it can change data, from its text alone. The
// request guard uses it to know whether a failed or cut-off statement might
// have stored something. Anything it can't place counts as a write, which is
// the safe direction: a write turns a would-be 503 into a 500.
//
// This assumes no `select` calls a function that writes. The only SQL
// functions in the migrations are `pg_temp` helpers.

export type StatementKind = "read" | "commit" | "write";

// Whitespace, comments and opening parentheses before the first keyword.
const LEADING = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|\()*/;
const TRAILING = /[\s;]+$/;
const FIRST_WORD = /^[a-z]+/i;
const ROW_LOCKS = /\bfor\s+(?:no\s+key\s+)?update\b/gi;
const WRITE_WORDS = /\b(?:insert|update|delete|merge|into)\b/i;
const INTO = /\binto\b/i;

// Statements that never change stored data. `begin`, `savepoint` and the
// like only shape a transaction; `rollback` throws work away.
const READS = new Set([
  "select",
  "values",
  "table",
  "show",
  "begin",
  "start",
  "savepoint",
  "release",
  "rollback",
  "abort",
  "set",
  "reset",
  "discard",
  "deallocate",
]);

export function statementKind(text: unknown): StatementKind {
  if (typeof text !== "string") {
    return "write";
  }
  const body = text.replace(LEADING, "").replace(TRAILING, "");
  // Several statements in one string: too hard to judge, so a write.
  if (body.includes(";")) {
    return "write";
  }
  const first = FIRST_WORD.exec(body)?.[0].toLowerCase() ?? "";
  if (first === "commit" || first === "end") {
    return "commit";
  }
  if (first === "with") {
    // `for update` locks rows without changing them.
    return WRITE_WORDS.test(body.replace(ROW_LOCKS, "")) ? "write" : "read";
  }
  if (first === "select" || first === "values" || first === "table") {
    // `select … into` creates a table.
    return INTO.test(body) ? "write" : "read";
  }
  return READS.has(first) ? "read" : "write";
}
