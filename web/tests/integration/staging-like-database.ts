// A database that looks like staging before a reseed: real people and their
// settings, a token that lab rows point at, an instrument the seed doesn't know,
// a seeded instrument that someone changed, and lab rows left from real use.

import { getTableName, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
// biome-ignore lint/performance/noNamespaceImport: tests need the full schema module for Db typing
import * as schema from "@/lib/db/schema";
import {
  clearAll,
  SEED_ADMIN_EMAIL,
  SEED_ADMIN_NAME,
  seedDevUser,
  seedMcpResource,
} from "@/lib/db/seed";
import { schemaTables, TABLE_ROLES } from "@/scripts/reseed-staging/lab-rows";

type Db = NodePgDatabase<typeof schema>;

export const CHANGED_INSTRUMENT = "jolene-fplc";
export const UNKNOWN_INSTRUMENT = "someones-microscope";

export async function seedStagingLikeDatabase(db: Db, origin: string) {
  await clearAll(db);
  await seedMcpResource(db, origin);
  // A preview deployment stored another address here.
  await seedMcpResource(db, "https://another-deployment.example.org");

  const admin = await seedDevUser(db, {
    email: "first.admin@lab.example.org",
    isAdmin: true,
    name: "First Admin",
    scopes: ["runs:read"],
    tokenName: "Lab PC",
  });
  const secondAdmin = await seedDevUser(db, {
    email: "second.admin@lab.example.org",
    isAdmin: true,
    name: "Second Admin",
  });
  const person = await seedDevUser(db, {
    email: "person@lab.example.org",
    name: "Not An Admin",
  });
  // Bob is one of the seed's teammates. This one can sign in, and is an admin.
  const bob = await seedDevUser(db, {
    email: "bob@example.com",
    isAdmin: true,
    name: "Robert",
  });
  // The local seed's admin. The staging seed doesn't add her.
  const alice = await seedDevUser(db, {
    email: SEED_ADMIN_EMAIL,
    isAdmin: true,
    name: SEED_ADMIN_NAME,
  });
  for (const { userId } of [person, bob, alice]) {
    await connectAssistant(db, userId);
  }

  await db.insert(schema.slackChannelConfig).values({
    updatedBy: admin.userId,
    webhookUrl: "https://hooks.example.org/services/secret",
  });
  await db
    .insert(schema.slackAppConfig)
    .values({ clientId: "client", updatedBy: admin.userId });
  await db.insert(schema.slackConnections).values({
    slackTeamId: "T0",
    slackUserId: "U0",
    userId: person.userId,
  });
  await db
    .insert(schema.watcherReleaseConfig)
    .values({ latestVersion: "1.6.0", minSupportedVersion: "1.5.0" });
  await db
    .insert(schema.notificationPreferences)
    .values({ runsAllMuted: true, userId: person.userId });

  await db.insert(schema.instruments).values([
    {
      displayName: "Renamed By Someone",
      id: CHANGED_INSTRUMENT,
      instrumentType: "fplc",
      confirmedAt: new Date("2026-01-01T00:00:00Z"),
      createdAt: new Date("2026-01-01T00:00:00Z"),
      localFolderBackfilledAt: new Date("2026-02-01T00:00:00Z"),
      localRetentionDays: 30,
      localRetentionMode: "delete",
      localRetentionUpdatedAt: new Date("2026-02-01T00:00:00Z"),
      localRetentionUpdatedByToken: admin.tokenId,
      localRetentionVersion: 4,
      retiredAt: new Date("2026-03-01T00:00:00Z"),
      retiredBy: person.userId,
      status: "inactive",
    },
    { displayName: "Someone's Microscope", id: UNKNOWN_INSTRUMENT },
  ]);
  await db.insert(schema.instrumentNotificationSubscriptions).values([
    { instrumentId: CHANGED_INSTRUMENT, userId: person.userId },
    { enabled: false, instrumentId: CHANGED_INSTRUMENT, userId: admin.userId },
  ]);
  // Its instrument goes, so this choice goes with it.
  await db
    .insert(schema.instrumentNotificationSubscriptions)
    .values({ instrumentId: UNKNOWN_INSTRUMENT, userId: person.userId });

  for (const instrumentId of [CHANGED_INSTRUMENT, UNKNOWN_INSTRUMENT]) {
    await addLabRows(db, instrumentId, person.userId, admin.tokenId);
  }
  return { admin, bob, person, secondAdmin };
}

// A session, and the tokens of an AI assistant that was connected in it.
async function connectAssistant(db: Db, userId: string): Promise<void> {
  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + 24 * 60 * 60_000);
  const id = crypto.randomUUID();
  await db
    .insert(schema.sessions)
    .values({ expiresAt, id, token: `session-${id}`, userId });
  await db
    .insert(schema.oauthClients)
    .values({ clientId: id, id, redirectUris: [] });
  const grant = {
    clientId: id,
    createdAt,
    expiresAt,
    scopes: ["read", "offline_access"],
    sessionId: id,
    userId,
  };
  await db
    .insert(schema.oauthRefreshTokens)
    .values({ ...grant, id, token: `refresh-${id}` });
  await db
    .insert(schema.oauthAccessTokens)
    .values({ ...grant, id, refreshId: id, token: `access-${id}` });
}

// At least one row in every lab table, pointing at each other, at a person and
// at a token wherever the schema allows.
async function addLabRows(
  db: Db,
  instrumentId: string,
  userId: string,
  tokenId: string
): Promise<void> {
  const [watcher] = await db
    .insert(schema.watchers)
    .values({ instrumentId, registeredByToken: tokenId, status: "watching" })
    .returning();
  await db.insert(schema.watchers).values({
    deletedAt: new Date(),
    deregisteredByToken: tokenId,
    instrumentId,
  });
  await db.insert(schema.watcherHeartbeats).values({
    status: "watching",
    timestamp: new Date(),
    watcherId: watcher.id,
  });
  await db.insert(schema.watcherEvents).values({
    eventType: "watcher_started",
    message: "Started",
    timestamp: new Date(),
    watcherId: watcher.id,
  });
  await db.insert(schema.watcherConfigRevisions).values({
    createdByToken: tokenId,
    revision: 1,
    settings: {},
    source: "pc",
    status: "applied",
    watcherId: watcher.id,
  });
  await db
    .insert(schema.instrumentOfflineAlerts)
    .values({ instrumentId, offlineSince: new Date() });
  const [run] = await db
    .insert(schema.instrumentRuns)
    .values({
      deletedAt: new Date(),
      deletedByToken: tokenId,
      instrumentId,
      runId: "a run from real use",
      source: "watcher",
      watcherId: watcher.id,
    })
    .returning();
  const [raw] = await db
    .insert(schema.files)
    .values({
      deletedAt: new Date(),
      deletedByToken: tokenId,
      filename: "real.csv",
      instrumentRunId: run.id,
      status: "completed",
    })
    .returning();
  await db.insert(schema.files).values({
    category: "processed",
    filename: "real.png",
    instrumentRunId: run.id,
    sourceFileId: raw.id,
    status: "uploaded",
  });
  const [comment] = await db
    .insert(schema.runComments)
    .values({ body: "From a token", runId: run.id, tokenId })
    .returning();
  await db.insert(schema.notifications).values([
    {
      actorTokenId: tokenId,
      commentId: comment.id,
      runId: run.id,
      type: "comment_attributed",
      userId,
    },
    { instrumentId, type: "instrument_offline", userId },
  ]);
  await db.insert(schema.archiveJobs).values({
    createdByToken: tokenId,
    fingerprint: "real",
    instrumentRunId: run.id,
  });
  await db.insert(schema.runAttributions).values({ runId: run.id, userId });
  const [notebook] = await db
    .insert(schema.notebooks)
    .values({
      createdByToken: tokenId,
      name: "Real notebook",
      ownerId: userId,
      updatedByToken: tokenId,
      url: `https://notes.example.org/${instrumentId}`,
      urlKey: `notes.example.org/${instrumentId}`,
    })
    .returning();
  await db.insert(schema.runNotebookLinks).values({
    createdByToken: tokenId,
    notebookId: notebook.id,
    runId: run.id,
  });
}

type Rows = Record<string, unknown[]>;

/** The kept tables whose rows let a person in. */
export const SIGN_IN_TABLES = [
  "account",
  "oauth_access_token",
  "oauth_refresh_token",
  "session",
];

async function dump(db: Db, wanted: (table: string) => boolean): Promise<Rows> {
  const rows: Rows = {};
  for (const table of schemaTables()) {
    const name = getTableName(table);
    if (wanted(name)) {
      const result = await db.execute<{ row: unknown }>(
        sql`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`
      );
      rows[name] = result.rows.map(({ row }) => row);
    }
  }
  return rows;
}

/** Every row of every table. */
export function dumpEverything(db: Db): Promise<Rows> {
  return dump(db, () => true);
}

/**
 * The rows a reseed must not change: the kept tables, without the made-up
 * people, the sign-ins and assistant tokens that belong to them, and the
 * choices for the instrument that goes.
 */
export async function dumpKeptRows(db: Db): Promise<Rows> {
  const kept = await dump(db, (table) => TABLE_ROLES[table] === "kept");
  const people = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(sql`${schema.users.email} LIKE '%@example.com'`);
  const madeUp = new Set(people.map(({ id }) => id));
  const without = (table: string, field: string, dropped: Set<string>) => {
    kept[table] = (kept[table] ?? []).filter(
      (row) => !dropped.has(String((row as Record<string, unknown>)[field]))
    );
  };
  without("user", "id", madeUp);
  for (const table of SIGN_IN_TABLES) {
    without(table, "userId", madeUp);
  }
  without(
    "instrument_notification_subscriptions",
    "instrument_id",
    new Set([UNKNOWN_INSTRUMENT])
  );
  return kept;
}

/** The lab tables with no rows. */
export async function emptyLabTables(db: Db): Promise<string[]> {
  const rows = await dump(db, (table) => TABLE_ROLES[table] === "lab");
  return Object.keys(rows).filter((table) => rows[table]?.length === 0);
}
