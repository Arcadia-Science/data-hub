import { and, count, eq, inArray, like, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
// biome-ignore lint/performance/noNamespaceImport: tests read many tables
import * as schema from "@/lib/db/schema";
import { STAGING_INSTRUMENTS, seedDevUser } from "@/lib/db/seed";
import { describeError, ReseedError } from "@/scripts/reseed-staging/errors";
import {
  type ExampleFile,
  waitForExamples,
} from "@/scripts/reseed-staging/examples";
import type { StagingTarget } from "@/scripts/reseed-staging/guard";
import { countLabRows } from "@/scripts/reseed-staging/lab-rows";
import {
  printCounts,
  processExamples,
  replaceLabRows,
} from "@/scripts/reseed-staging/reseed";
import {
  api,
  closeTestDb,
  getBaseUrl,
  getTestDb,
  resetDb,
} from "@/tests/integration/helpers";
import {
  CHANGED_INSTRUMENT,
  dumpEverything,
  dumpKeptRows,
  emptyLabTables,
  SIGN_IN_TABLES,
  seedStagingLikeDatabase,
  UNKNOWN_INSTRUMENT,
} from "@/tests/integration/staging-like-database";
import { TEST_RAW_BUCKET } from "@/tests/integration/test-buckets";

function target(): StagingTarget {
  const origin = getBaseUrl();
  return {
    apiUrl: `${origin}/api/v1`,
    archivesBucket: "staging-archives",
    databaseUrl: "",
    origin,
    rawBucket: TEST_RAW_BUCKET,
  };
}

let people: Awaited<ReturnType<typeof seedStagingLikeDatabase>>;

beforeEach(async () => {
  // The seed prints its progress.
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  people = await seedStagingLikeDatabase(getTestDb(), getBaseUrl());
});

afterAll(async () => {
  await resetDb();
  await closeTestDb();
});

// What a reseed wrote, without the IDs and times that differ on every run.
async function summarize() {
  const db = getTestDb();
  const names = await db
    .select({
      createdBy: schema.users.email,
      instrumentId: schema.instrumentRuns.instrumentId,
      runId: schema.instrumentRuns.runId,
    })
    .from(schema.runAttributions)
    .innerJoin(
      schema.instrumentRuns,
      eq(schema.instrumentRuns.id, schema.runAttributions.runId)
    )
    .innerJoin(schema.users, eq(schema.users.id, schema.runAttributions.userId))
    .orderBy(schema.instrumentRuns.instrumentId, schema.instrumentRuns.runId);
  const statuses = await db
    .select({
      bucket: schema.files.s3Bucket,
      instrumentId: schema.instrumentRuns.instrumentId,
      rows: count(),
      status: schema.files.status,
    })
    .from(schema.files)
    .innerJoin(
      schema.instrumentRuns,
      eq(schema.instrumentRuns.id, schema.files.instrumentRunId)
    )
    .groupBy(
      schema.files.s3Bucket,
      schema.instrumentRuns.instrumentId,
      schema.files.status
    )
    .orderBy(schema.instrumentRuns.instrumentId, schema.files.status);
  const comments = await db
    .select({ author: schema.users.email, body: schema.runComments.body })
    .from(schema.runComments)
    .innerJoin(schema.users, eq(schema.users.id, schema.runComments.userId))
    .orderBy(schema.runComments.body, schema.users.email);
  const users = await db
    .select({
      email: schema.users.email,
      id: schema.users.id,
      isAdmin: schema.users.isAdmin,
      name: schema.users.name,
    })
    .from(schema.users)
    .orderBy(schema.users.email);
  return {
    comments,
    names,
    statuses,
    toDelete: await countLabRows(db),
    users,
  };
}

describe("replacing the lab rows", () => {
  it("keeps what people set up, and gives the same lab every time", async () => {
    const db = getTestDb();
    expect(await emptyLabTables(db)).toEqual([]);
    const keptBefore = await dumpKeptRows(db);
    const [{ lastFileId }] = await db
      .select({ lastFileId: sql<number>`max(${schema.files.id})::int` })
      .from(schema.files);

    await replaceLabRows(db, target());

    expect(await dumpKeptRows(db)).toEqual(keptBefore);
    const first = await summarize();
    const [{ firstFileId }] = await db
      .select({ firstFileId: sql<number>`min(${schema.files.id})::int` })
      .from(schema.files);
    expect(firstFileId).toBeGreaterThan(lastFileId);

    await replaceLabRows(db, target());

    expect(await dumpKeptRows(db)).toEqual(keptBefore);
    expect(await summarize()).toEqual(first);
  });

  it("leaves only the seed's rows in the lab tables", async () => {
    const db = getTestDb();
    await replaceLabRows(db, target());

    const instruments = await db.select().from(schema.instruments);
    expect(instruments.map(({ id }) => id).sort()).toEqual(
      STAGING_INSTRUMENTS.map(({ id }) => id).sort()
    );
    const leftOver = await db
      .select()
      .from(schema.instrumentRuns)
      .where(eq(schema.instrumentRuns.runId, "a run from real use"));
    expect(leftOver).toEqual([]);
    expect(await emptyLabTables(db)).toEqual(["instrument_offline_alerts"]);
  });

  it("puts a seeded instrument back to how a new one starts", async () => {
    const db = getTestDb();
    await replaceLabRows(db, target());

    const rows = await db
      .select()
      .from(schema.instruments)
      .where(
        inArray(schema.instruments.id, [CHANGED_INSTRUMENT, "windows-test-pc"])
      );
    // The Windows one is a new row, so it shows what every column starts as.
    const changed = rows.find(({ id }) => id === CHANGED_INSTRUMENT);
    const fresh = rows.find(({ id }) => id === "windows-test-pc");
    expect(changed).toEqual({
      ...fresh,
      displayName: "Jolene FPLC",
      id: CHANGED_INSTRUMENT,
    });
  });

  it("gives nobody made up a way in, and nobody a new token", async () => {
    const db = getTestDb();
    const tokensBefore = await db.select().from(schema.personalAccessTokens);

    await replaceLabRows(db, target());

    const madeUp = await db
      .select()
      .from(schema.users)
      .where(like(schema.users.email, "%@example.com"));
    // The 25 teammates, and Alice from an earlier seed.
    expect(madeUp).toHaveLength(26);
    expect(madeUp.filter(({ isAdmin }) => isAdmin)).toEqual([]);
    expect(madeUp.find(({ id }) => id === people.bob.userId)?.name).toBe(
      "Bob Young"
    );
    const ids = new Set(madeUp.map(({ id }) => id));
    const everything = await dumpEverything(db);
    for (const table of SIGN_IN_TABLES) {
      const owners = everything[table]?.map(
        (row) => (row as { userId: string }).userId
      );
      expect(owners, table).toContain(people.person.userId);
      expect(
        owners?.filter((id) => ids.has(id)),
        table
      ).toEqual([]);
    }
    expect(await db.select().from(schema.personalAccessTokens)).toEqual(
      tokensBefore
    );
  });

  it("shares Alice's part between the real admins", async () => {
    const db = getTestDb();
    await replaceLabRows(db, target());

    for (const { userId } of [people.admin, people.secondAdmin]) {
      const [runs] = await db
        .select({ rows: count() })
        .from(schema.runAttributions)
        .where(eq(schema.runAttributions.userId, userId));
      const [comments] = await db
        .select({ rows: count() })
        .from(schema.runComments)
        .where(eq(schema.runComments.userId, userId));
      const [bell] = await db
        .select({ rows: count() })
        .from(schema.notifications)
        .where(eq(schema.notifications.userId, userId));
      expect(runs?.rows).toBeGreaterThan(0);
      expect(comments?.rows).toBeGreaterThan(0);
      expect(bell?.rows).toBe(16);
    }
    const others = await db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.userId, people.person.userId));
    expect(others).toEqual([]);
    const toAlice = await db
      .select()
      .from(schema.runComments)
      .where(like(schema.runComments.body, "%@Alice%"));
    expect(toAlice).toEqual([]);
  });

  it("changes nothing when it fails near the end", async () => {
    const db = getTestDb();
    await db.execute(sql`
      CREATE FUNCTION fail_reseed() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE unique_violation USING
          TABLE = TG_TABLE_NAME,
          MESSAGE = 'person@lab.example.org already exists';
      END $$
    `);
    // The notifications are the last thing the seed writes.
    await db.execute(sql`
      CREATE TRIGGER fail_reseed BEFORE INSERT ON notifications
      EXECUTE FUNCTION fail_reseed()
    `);
    try {
      const before = await dumpEverything(db);

      const error = await replaceLabRows(db, target()).catch(
        (reason: unknown) => reason
      );

      expect(describeError(error)).toBe("error 23505 on table notifications");
      expect(await dumpEverything(db)).toEqual(before);
    } finally {
      await db.execute(sql`DROP FUNCTION fail_reseed CASCADE`);
    }
  });

  it("waits for a watcher that is writing, and still deletes it", async () => {
    const db = getTestDb();
    const [watcher] = await db
      .select()
      .from(schema.watchers)
      .where(
        and(
          eq(schema.watchers.instrumentId, UNKNOWN_INSTRUMENT),
          eq(schema.watchers.status, "watching")
        )
      );
    let reseed: Promise<unknown> = Promise.resolve();
    await db.transaction(async (tx) => {
      await tx.insert(schema.watcherHeartbeats).values({
        status: "watching",
        timestamp: new Date(),
        watcherId: watcher.id,
      });
      reseed = replaceLabRows(db, target()).catch((error: unknown) => error);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    });

    expect(await reseed).toBeInstanceOf(Array);
    const left = await db
      .select()
      .from(schema.watchers)
      .where(eq(schema.watchers.id, watcher.id));
    expect(left).toEqual([]);
  });
});

describe("the checks before a reseed", () => {
  it("refuses a database without staging's own address", async () => {
    const db = getTestDb();
    await db
      .delete(schema.oauthResources)
      .where(eq(schema.oauthResources.identifier, `${getBaseUrl()}/mcp/v1`));
    const before = await dumpEverything(db);

    await expect(replaceLabRows(db, target())).rejects.toThrow(
      "doesn't hold staging's MCP address"
    );
    await expect(printCounts(db, target())).rejects.toThrow(
      "doesn't hold staging's MCP address"
    );
    expect(await dumpEverything(db)).toEqual(before);
  });

  it("refuses when no real person is an admin", async () => {
    const db = getTestDb();
    await db
      .update(schema.users)
      .set({ isAdmin: false })
      .where(
        inArray(schema.users.id, [
          people.admin.userId,
          people.secondAdmin.userId,
        ])
      );
    const before = await dumpEverything(db);

    // Bob and Alice are still admins, but they are made up.
    await expect(replaceLabRows(db, target())).rejects.toThrow("no admin");
    expect(await dumpEverything(db)).toEqual(before);
  });

  it("only counts when asked to count", async () => {
    const db = getTestDb();
    const before = await dumpEverything(db);
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((line) => lines.push(line));

    await printCounts(db, target());

    expect(await dumpEverything(db)).toEqual(before);
    expect(lines).toContain("  instrument_runs: 2");
    // The seed puts the other one back in place.
    expect(lines).toContain("  instruments: 1");
    expect(lines.join("\n")).not.toMatch(/@|a run from real use|microscope/);
  });
});

describe("the example files", () => {
  // Does what the Lambda does with a file that lands in S3: registers it, then
  // moves it on to `outcome`.
  async function actAsLambda(
    file: ExampleFile,
    token: string,
    outcome: "completed" | "failed"
  ): Promise<void> {
    const registered = await api(
      `/api/v1/instruments/${file.instrumentId}/runs/${encodeURIComponent(file.runId)}/files`,
      {
        body: {
          filename: file.filename,
          s3_bucket: TEST_RAW_BUCKET,
          s3_key: `${file.instrumentId}/${file.runId}/${file.filename}`,
        },
        method: "POST",
        token,
      }
    );
    const { id, status } = await registered.json();
    expect({ id, status }).toEqual({ id: file.id, status: "uploaded" });
    for (const next of ["processing", outcome]) {
      const moved = await api(`/api/v1/files/${file.id}`, {
        body: { status: next },
        method: "PATCH",
        token,
      });
      expect(moved.status).toBe(200);
    }
  }

  it("are uploaded with a token that is revoked, and wait for the Lambda", async () => {
    const db = getTestDb();
    const lambda = await seedDevUser(db, {
      scopes: ["files:create", "files:update"],
    });
    const examples = await replaceLabRows(db, target());
    // 48 files, less an unprocessed and a failed run for each of the 5
    // instruments. The qPCR runs have three files each, and only the first
    // one of the failed run failed.
    expect(examples).toHaveLength(44);

    let token = "";
    const reseed = processExamples(db, target(), examples, (plaintext) => {
      token = plaintext;
    });
    // The Lambda only hears about a file once it is in S3, so it starts when the
    // upload token is revoked.
    await vi.waitFor(
      async () => {
        const [row] = await db
          .select()
          .from(schema.personalAccessTokens)
          .where(
            eq(schema.personalAccessTokens.name, "Staging reseed uploads")
          );
        expect(row?.revokedAt).toBeInstanceOf(Date);
        expect(row?.scopes).toEqual(["runs:upload"]);
        expect(row?.expiresAt).toBeInstanceOf(Date);
      },
      { interval: 200, timeout: 25_000 }
    );
    const refused = await api(
      `/api/v1/instruments/${examples[0].instrumentId}/runs/${examples[0].runId}/request-upload-url`,
      { body: { filename: "x.csv" }, method: "POST", token }
    );
    expect(refused.status).toBe(401);

    for (const file of examples) {
      await actAsLambda(file, lambda.token, "completed");
    }
    await reseed;
  }, 60_000);

  it("are named when the Lambda fails on one", async () => {
    const db = getTestDb();
    const lambda = await seedDevUser(db, {
      scopes: ["files:create", "files:update"],
    });
    const [good, bad] = await replaceLabRows(db, target());
    await actAsLambda(good, lambda.token, "completed");
    await actAsLambda(bad, lambda.token, "failed");

    const failure = await waitForExamples(db, [good, bad]).catch(
      (error: unknown) => error
    );

    expect(failure).toBeInstanceOf(ReseedError);
    expect(describeError(failure)).toBe(
      `1 of 2 files did not finish processing:\n  ${bad.instrumentId} / ${bad.runId} / ${bad.filename}: failed`
    );
  });

  it("are given up on when the Lambda never comes, or another reseed runs", async () => {
    const db = getTestDb();
    const examples = await replaceLabRows(db, target());
    await expect(
      waitForExamples(db, examples, { pollMs: 10, timeoutMs: 50 })
    ).rejects.toThrow("44 of 44 files did not finish processing");

    await replaceLabRows(db, target());
    await expect(waitForExamples(db, examples)).rejects.toThrow(
      "Another reseed has replaced them"
    );
  });
});
