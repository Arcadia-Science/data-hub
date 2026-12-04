import { describe, expect, it } from "vitest";
import { statementKind } from "@/lib/db/statement-kind";

describe("statementKind", () => {
  it.each([
    ["select 1", "read"],
    ['select "id" from "runs" where "id" = $1', "read"],
    ["SELECT * FROM runs FOR UPDATE", "read"],
    ["values (1), (2)", "read"],
    ["table runs", "read"],
    ["show search_path", "read"],
    ["begin", "read"],
    ["begin isolation level serializable", "read"],
    ["start transaction", "read"],
    ["savepoint sp1", "read"],
    ["release savepoint sp1", "read"],
    ["rollback", "read"],
    ["rollback to savepoint sp1", "read"],
    ["abort", "read"],
    ["set local lock_timeout = '5s'", "read"],
    ["reset lock_timeout", "read"],
    ["discard all", "read"],
    ["deallocate all", "read"],
    ["select pg_advisory_xact_lock(hashtext($1))", "read"],
  ])("%s is a read", (text, kind) => {
    expect(statementKind(text)).toBe(kind);
  });

  it.each([
    ['insert into "runs" ("id") values ($1)', "write"],
    ['update "runs" set "status" = $1', "write"],
    ['delete from "runs" where "id" = $1', "write"],
    [
      "merge into runs using staged on true when matched then do nothing",
      "write",
    ],
    ["copy runs from stdin", "write"],
    ["select * into backup from runs", "write"],
    ["lock table runs", "write"],
    ["create table t (id int)", "write"],
    ["notify channel", "write"],
  ])("%s is a write", (text, kind) => {
    expect(statementKind(text)).toBe(kind);
  });

  it.each(["commit", "COMMIT;", "end", "end transaction"])(
    "%s is a commit",
    (text) => {
      expect(statementKind(text)).toBe("commit");
    }
  );

  it("reads a CTE that only selects, even with a row lock", () => {
    expect(
      statementKind(
        "with picked as (select id from files where status = 'queued' for update) select * from picked"
      )
    ).toBe("read");
    expect(
      statementKind(
        "with picked as (select id from files for no key update) select * from picked"
      )
    ).toBe("read");
  });

  it("counts a CTE that changes rows as a write", () => {
    expect(
      statementKind(
        "with moved as (update files set status = 'done' returning id) select count(*) from moved"
      )
    ).toBe("write");
    expect(
      statementKind(
        "with added as (insert into runs (id) values ($1) returning id) select id from added"
      )
    ).toBe("write");
    expect(
      statementKind("with gone as (delete from runs returning id) select 1")
    ).toBe("write");
  });

  it("skips leading comments, whitespace and parentheses", () => {
    expect(statementKind("  -- a note\n  select 1")).toBe("read");
    expect(statementKind("/* a note */ select 1")).toBe("read");
    expect(statementKind("(select 1) union (select 2)")).toBe("read");
    expect(
      statementKind("-- a note\n/* another */ (insert into t values (1))")
    ).toBe("write");
  });

  it("ignores a trailing semicolon", () => {
    expect(statementKind("select 1;")).toBe("read");
    expect(statementKind("select 1 ; \n")).toBe("read");
  });

  it("counts several statements as a write", () => {
    expect(statementKind("select 1; select 2")).toBe("write");
    expect(statementKind("begin; select 1; commit")).toBe("write");
  });

  it("counts an unknown keyword or missing text as a write", () => {
    expect(statementKind("vacuum runs")).toBe("write");
    expect(statementKind("")).toBe("write");
    expect(statementKind(undefined)).toBe("write");
    expect(statementKind(42)).toBe("write");
  });
});
