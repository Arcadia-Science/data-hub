import { getTableName } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  labTablesChildFirst,
  referencedTables,
  schemaTables,
  TABLE_ROLES,
} from "@/scripts/reseed-staging/lab-rows";

describe("the tables a staging reseed replaces", () => {
  it("sorts every table of the schema into lab or kept", () => {
    // A new table: add it to TABLE_ROLES in scripts/reseed-staging/lab-rows.ts.
    // `lab` if a reseed should empty it, `kept` if it holds accounts, access or
    // settings.
    expect(Object.keys(TABLE_ROLES).sort()).toEqual(
      schemaTables().map(getTableName).sort()
    );
  });

  it("deletes a table's rows before the rows they point at", () => {
    const order = labTablesChildFirst().map(getTableName);
    for (const table of labTablesChildFirst()) {
      const name = getTableName(table);
      for (const parent of referencedTables(table)) {
        if (TABLE_ROLES[parent] === "lab") {
          expect(
            order.indexOf(name),
            `${name} has a foreign key to ${parent}`
          ).toBeLessThan(order.indexOf(parent));
        }
      }
    }
    expect([...order].sort()).toEqual(
      Object.keys(TABLE_ROLES)
        .filter((name) => TABLE_ROLES[name] === "lab")
        .sort()
    );
  });

  it("has no kept row that points at a deleted one, besides alert choices", () => {
    // Deleting the parent would delete or change the kept row. Alert choices
    // point at instruments, and the seed's instruments stay in place.
    const pointers = schemaTables()
      .filter((table) => TABLE_ROLES[getTableName(table)] === "kept")
      .flatMap((table) =>
        referencedTables(table)
          .filter((parent) => TABLE_ROLES[parent] === "lab")
          .map((parent) => `${getTableName(table)} -> ${parent}`)
      );
    expect(pointers).toEqual([
      "instrument_notification_subscriptions -> instruments",
    ]);
  });
});
