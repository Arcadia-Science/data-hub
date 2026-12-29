// Which tables a staging reseed replaces, and how it empties them. Rows are
// deleted and not truncated: a truncate would lock out readers, cascade into the
// tables people set up, and start the file IDs again from 1.

import { count, getTableName, is, notInArray, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
// biome-ignore lint/performance/noNamespaceImport: every table of the schema is sorted into lab or kept
import * as schema from "@/lib/db/schema";
import { STAGING_INSTRUMENTS } from "@/lib/db/seed";
import { ReseedError } from "./errors";

type Db = NodePgDatabase<typeof schema>;

// `lab` tables hold what instruments and the people using them made, and a
// reseed replaces their rows. `kept` tables hold accounts, access and settings,
// and a reseed leaves their rows alone. A new table has to be added here:
// `tests/unit/reseed-staging-tables.test.ts` fails until it is, and so does the
// reseed.
export const TABLE_ROLES: Readonly<Record<string, "lab" | "kept">> = {
  archive_jobs: "lab",
  files: "lab",
  instrument_offline_alerts: "lab",
  instrument_runs: "lab",
  // Its seeded rows are updated in place, so alert choices keep pointing at
  // them. Only instruments that the seed doesn't know are deleted.
  instruments: "lab",
  notebooks: "lab",
  notifications: "lab",
  run_attributions: "lab",
  run_comments: "lab",
  run_notebook_links: "lab",
  watcher_config_revisions: "lab",
  watcher_events: "lab",
  watcher_heartbeats: "lab",
  watchers: "lab",

  // Accounts and sign-in. The seed adds its made-up teammates to `user`, and
  // removes the sign-ins and assistant tokens of everyone made up.
  account: "kept",
  jwks: "kept",
  session: "kept",
  user: "kept",
  verification: "kept",
  // AI assistants that connected over MCP.
  oauth_access_token: "kept",
  oauth_client: "kept",
  oauth_client_assertion: "kept",
  oauth_client_resource: "kept",
  oauth_consent: "kept",
  oauth_refresh_token: "kept",
  oauth_resource: "kept",
  // Access tokens, which the Lambda and the watchers sign in with.
  personal_access_tokens: "kept",
  // Settings.
  instrument_notification_subscriptions: "kept",
  linear_integration_config: "kept",
  linear_webhook_deliveries: "kept",
  notification_preferences: "kept",
  slack_app_config: "kept",
  slack_channel_config: "kept",
  slack_connections: "kept",
  watcher_release_config: "kept",
};

export function schemaTables(): PgTable[] {
  return (Object.values(schema) as unknown[]).filter((value) =>
    is(value, PgTable)
  );
}

/** The tables that `table` has a foreign key to, itself left out. */
export function referencedTables(table: PgTable): string[] {
  const name = getTableName(table);
  return getTableConfig(table)
    .foreignKeys.map((key) => getTableName(key.reference().foreignTable))
    .filter((referenced) => referenced !== name);
}

/**
 * The lab tables, each one before every lab table it has a foreign key to.
 * Deleting in this order breaks no foreign key.
 */
export function labTablesChildFirst(): PgTable[] {
  let remaining = schemaTables().filter((table) => {
    const role = TABLE_ROLES[getTableName(table)];
    if (!role) {
      throw new ReseedError(
        `Table ${getTableName(table)} is missing from TABLE_ROLES`
      );
    }
    return role === "lab";
  });
  const ordered: PgTable[] = [];
  while (remaining.length > 0) {
    const referenced = new Set(remaining.flatMap(referencedTables));
    const free = remaining.filter(
      (table) => !referenced.has(getTableName(table))
    );
    if (free.length === 0) {
      throw new ReseedError("The lab tables reference each other in a circle");
    }
    ordered.push(...free);
    remaining = remaining.filter((table) => !free.includes(table));
  }
  return ordered;
}

// Which rows of a lab table go: all of them, except the instruments that the
// seed puts back in place.
function rowsToDelete(table: PgTable) {
  if (getTableName(table) !== getTableName(schema.instruments)) {
    return;
  }
  return notInArray(
    schema.instruments.id,
    STAGING_INSTRUMENTS.map((instrument) => instrument.id)
  );
}

export interface TableCount {
  rows: number;
  table: string;
}

/** How many rows `deleteLabRows` would delete from each table. */
export async function countLabRows(db: Db): Promise<TableCount[]> {
  const counts: TableCount[] = [];
  for (const table of labTablesChildFirst()) {
    const [row] = await db
      .select({ rows: count() })
      .from(table)
      .where(rowsToDelete(table));
    counts.push({ rows: row?.rows ?? 0, table: getTableName(table) });
  }
  return counts;
}

/**
 * Stops other writes to the lab tables until the transaction ends. Reads carry
 * on. Without it, a watcher's heartbeat that lands between two of the deletes
 * would keep its watcher from being deleted, and the reseed would fail.
 */
export async function lockLabTables(tx: Db): Promise<void> {
  // A write that is already running should finish well within this.
  await tx.execute(sql`SET LOCAL lock_timeout = '30s'`);
  const tables = sql.join(labTablesChildFirst(), sql`, `);
  await tx.execute(sql`LOCK TABLE ${tables} IN SHARE ROW EXCLUSIVE MODE`);
}

export async function deleteLabRows(tx: Db): Promise<TableCount[]> {
  const counts: TableCount[] = [];
  for (const table of labTablesChildFirst()) {
    const result = await tx.delete(table).where(rowsToDelete(table));
    counts.push({ rows: result.rowCount ?? 0, table: getTableName(table) });
  }
  return counts;
}
