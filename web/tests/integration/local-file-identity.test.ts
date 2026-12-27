import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { restoreFiles } from "@/lib/api/file-deletion";
import { markFilesBackOnPc } from "@/lib/api/local-deletion/local-state";
import type { LocalState } from "@/lib/api/local-deletion/transitions";
import { reusedPathFilename } from "@/lib/api/run-file-identity";
import { WATCHER_VERSION_HEADER } from "@/lib/api/watcher-compat";
import { hasPgErrorCode, UNIQUE_VIOLATION } from "@/lib/db/pg-error";
import { files, instrumentRuns, instruments } from "@/lib/db/schema";
import {
  api,
  closeTestDb,
  getTestDb,
  resetDb,
  seedTestUser,
} from "@/tests/integration/helpers";
import { TEST_RAW_BUCKET } from "@/tests/integration/test-buckets";

// A file record whose file is gone from the instrument PC (`local_state` is
// `deleted` or `not_found`). These tests write that state straight to the table
// (local-deletion-results.test.ts covers how it gets there) and then report and
// request files the way a watcher does. The folder a watcher states with an
// upload is here too.

const instrumentId = "path-identity-instrument";
const watcherHeaders = { [WATCHER_VERSION_HEADER]: "1.5.0" };
const oldWatcher = { [WATCHER_VERSION_HEADER]: "1.0.0" };

const PATH = "capture/sample.tif";
const FIRST_AT = "2026-09-21T17:00:00.123456+00:00";
const LATER_AT = "2026-09-22T09:30:00.000000+00:00";
const CHECK_VIOLATION = "23514";

type NewFile = typeof files.$inferInsert;

interface Report {
  file_created_at?: string;
  filename: string;
  relative_path: string;
  size_bytes?: number;
}

let token = "";
let tokenId = "";
let runCounter = 0;

interface TestRun {
  id: string;
  runId: string;
}

async function seedRun(): Promise<TestRun> {
  runCounter += 1;
  const runId = `identity-${runCounter}`;
  const [run] = await getTestDb()
    .insert(instrumentRuns)
    .values({ instrumentId, runId, source: "watcher" })
    .returning({ id: instrumentRuns.id });
  return { id: run.id, runId };
}

function reported(
  sizeBytes: number,
  createdAt = FIRST_AT,
  path = PATH
): Report {
  return {
    relative_path: path,
    filename: path.slice(path.lastIndexOf("/") + 1),
    size_bytes: sizeBytes,
    file_created_at: createdAt,
  };
}

// The stored name of a different file at a path that was freed.
function reusedName(file: Report): string {
  return reusedPathFilename({
    filename: file.filename,
    relativePath: file.relative_path,
    sizeBytes: file.size_bytes ?? null,
    fileCreatedAt: file.file_created_at ? new Date(file.file_created_at) : null,
  });
}

async function report(
  run: TestRun,
  detected: Report[],
  headers: Record<string, string> = watcherHeaders
) {
  const res = await api(
    `/api/v1/instruments/${instrumentId}/runs/${run.runId}`,
    { method: "PATCH", token, headers, body: { detected_files: detected } }
  );
  expect(res.status).toBe(200);
}

function requestUpload(
  run: TestRun,
  file: object,
  headers: Record<string, string> = watcherHeaders
) {
  return api(
    `/api/v1/instruments/${instrumentId}/runs/${run.runId}/request-upload-url`,
    { method: "POST", token, headers, body: file }
  );
}

async function markUploaded(fileId: number) {
  const res = await api(`/api/v1/files/${fileId}`, {
    method: "PATCH",
    token,
    body: { status: "uploaded" },
  });
  expect(res.status).toBe(200);
}

// What the server records once the watcher has deleted the copy, or found none.
async function markGone(fileId: number, localState: LocalState = "deleted") {
  await getTestDb()
    .update(files)
    .set({
      localState,
      localStateAt: new Date("2026-10-01T00:00:00Z"),
      localConfirmedAt: new Date("2026-10-01T00:00:00Z"),
    })
    .where(eq(files.id, fileId));
}

// Reports a file, uploads it, and then has it gone from the PC.
async function seedGone(
  run: TestRun,
  file: Report,
  localState: LocalState = "deleted"
) {
  await report(run, [file]);
  const upload = await requestUpload(run, file);
  expect(upload.status).toBe(200);
  const { file_id } = await upload.json();
  await markUploaded(file_id);
  await markGone(file_id, localState);
  return await readFile(file_id);
}

async function dismiss(fileId: number) {
  const res = await api(`/api/v1/files/${fileId}`, { method: "DELETE", token });
  expect(res.status).toBe(200);
}

async function restore(fileId: number) {
  const { results } = await restoreFiles(
    [fileId],
    { kind: "token", tokenId, tokenName: "Test User" },
    { includeLinked: false }
  );
  return results[0];
}

async function readFile(id: number) {
  const [row] = await getTestDb().select().from(files).where(eq(files.id, id));
  return row;
}

async function runFiles(run: TestRun) {
  return await getTestDb()
    .select()
    .from(files)
    .where(eq(files.instrumentRunId, run.id))
    .orderBy(files.id);
}

async function insertFile(run: TestRun, values: Partial<NewFile>) {
  const [row] = await getTestDb()
    .insert(files)
    .values({
      instrumentRunId: run.id,
      relativePath: PATH,
      filename: "sample.tif",
      ...values,
    })
    .returning();
  return row;
}

async function refusedWith(code: string, write: Promise<unknown>) {
  const error = await write.then(
    () => null,
    (err: unknown) => err
  );
  expect(hasPgErrorCode(error, code)).toBe(true);
}

const GONE = {
  localState: "deleted",
  localStateAt: new Date("2026-10-01T00:00:00Z"),
} as const;

describe("a file that is gone from the instrument PC", () => {
  beforeAll(async () => {
    await resetDb();
    ({ token, tokenId } = await seedTestUser({ tokenName: "Test User" }));
    await getTestDb().insert(instruments).values({
      id: instrumentId,
      displayName: "Path Identity Instrument",
      status: "active",
    });
  });

  afterAll(async () => {
    await closeTestDb();
  });

  // -------------------------------------------------------------------------
  // The same file turns up again
  // -------------------------------------------------------------------------

  describe("reported again as the same file", () => {
    it.each(["deleted", "not_found"] as const)(
      "maps back to its %s row and is on the PC again",
      async (localState) => {
        const run = await seedRun();
        const gone = await seedGone(run, reported(10), localState);
        const [before] = await getTestDb()
          .select({ updatedAt: instrumentRuns.updatedAt })
          .from(instrumentRuns)
          .where(eq(instrumentRuns.id, run.id));

        await report(run, [reported(10)]);

        const rows = await runFiles(run);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          id: gone.id,
          status: "uploaded",
          filename: "sample.tif",
          s3Key: gone.s3Key,
          localState: null,
          localKeptReason: null,
          localConfirmedAt: null,
        });
        // It says when the file came back.
        expect(rows[0].localStateAt?.getTime()).toBeGreaterThan(
          gone.localStateAt?.getTime() ?? 0
        );
        // Nothing in the run changed.
        const [after] = await getTestDb()
          .select({ updatedAt: instrumentRuns.updatedAt })
          .from(instrumentRuns)
          .where(eq(instrumentRuns.id, run.id));
        expect(after.updatedAt).toEqual(before.updatedAt);
      }
    );

    it("maps back through the report that creates a run too", async () => {
      const run = await seedRun();
      const gone = await seedGone(run, reported(10));

      const res = await api(`/api/v1/instruments/${instrumentId}/runs`, {
        method: "POST",
        token,
        headers: watcherHeaders,
        body: {
          run_id: run.runId,
          source: "watcher",
          detected_files: [reported(10)],
        },
      });

      expect(res.status).toBe(200);
      const rows = await runFiles(run);
      expect(rows.map((row) => [row.id, row.localState])).toEqual([
        [gone.id, null],
      ]);
    });

    it("answers already_uploaded to an upload request, and clears the state", async () => {
      const run = await seedRun();
      const gone = await seedGone(run, reported(10));

      const upload = await requestUpload(run, reported(10));

      expect(upload.status).toBe(200);
      expect(await upload.json()).toEqual({
        already_uploaded: true,
        file_id: gone.id,
        s3_bucket: TEST_RAW_BUCKET,
        s3_key: `${instrumentId}/${run.runId}/sample.tif`,
      });
      const rows = await runFiles(run);
      expect(rows.map((row) => [row.id, row.localState])).toEqual([
        [gone.id, null],
      ]);
    });

    it("holds its path again, so a changed file maps to it as before", async () => {
      const run = await seedRun();
      const gone = await seedGone(run, reported(10));
      await report(run, [reported(10)]);

      await report(run, [reported(900, LATER_AT)]);

      expect((await runFiles(run)).map((row) => row.id)).toEqual([gone.id]);
    });

    it("is the only file that changes: one still on the PC keeps its state", async () => {
      const run = await seedRun();
      const checkedAt = new Date("2026-10-01T00:00:00Z");
      const gone = await insertFile(run, GONE);
      const kept = await insertFile(run, {
        relativePath: "capture/kept.tif",
        filename: "kept.tif",
        localState: "kept",
        localKeptReason: "locked",
        localStateAt: checkedAt,
        localRetryAfter: checkedAt,
      });
      const unchecked = await insertFile(run, {
        relativePath: "capture/unchecked.tif",
        filename: "unchecked.tif",
        localConfirmedAt: checkedAt,
      });

      const changed = await markFilesBackOnPc(getTestDb(), [
        gone.id,
        kept.id,
        unchecked.id,
      ]);

      expect([...changed]).toEqual([gone.id]);
      expect((await readFile(gone.id)).localState).toBeNull();
      expect(await readFile(kept.id)).toEqual(kept);
      expect(await readFile(unchecked.id)).toEqual(unchecked);
    });

    it("stays gone when a different file is at the path", async () => {
      const run = await seedRun();
      const gone = await seedGone(run, reported(10));
      await report(run, [reported(20, LATER_AT)]);
      const [, current] = await runFiles(run);

      // The path belongs to the file on the PC, whatever is reported there.
      await report(run, [reported(10)]);
      const upload = await requestUpload(run, reported(10));

      expect((await upload.json()).file_id).toBe(current.id);
      expect(await runFiles(run)).toHaveLength(2);
      expect((await readFile(gone.id)).localState).toBe("deleted");
    });
  });

  // -------------------------------------------------------------------------
  // A different file at the path
  // -------------------------------------------------------------------------

  describe("whose path has a different file now", () => {
    it.each([
      ["another size", reported(900)],
      ["a later creation time", reported(10, LATER_AT)],
    ])(
      "leaves it a row, a name and an S3 key of its own: %s",
      async (_, file) => {
        const run = await seedRun();
        const gone = await seedGone(run, reported(10));

        await report(run, [file]);

        const rows = await runFiles(run);
        expect(rows).toHaveLength(2);
        const [old, fresh] = rows;
        expect(old).toEqual(gone);
        expect(fresh).toMatchObject({
          status: "detected",
          relativePath: PATH,
          filename: reusedName(file),
          sizeBytes: file.size_bytes,
          localState: null,
        });

        const upload = await requestUpload(run, file);
        expect(upload.status).toBe(200);
        const body = await upload.json();
        expect(body).toMatchObject({
          already_uploaded: false,
          file_id: fresh.id,
          s3_key: `${instrumentId}/${run.runId}/${reusedName(file)}`,
        });
        expect(body.s3_key).not.toBe(gone.s3Key);
        expect(await runFiles(run)).toHaveLength(2);
      }
    );

    it("gets the new row from an upload request alone", async () => {
      const run = await seedRun();
      const gone = await seedGone(run, reported(10));
      const file = reported(900, LATER_AT);

      const upload = await requestUpload(run, file);

      const body = await upload.json();
      expect(body.already_uploaded).toBe(false);
      expect(body.file_id).not.toBe(gone.id);
      expect(body.s3_key).toBe(
        `${instrumentId}/${run.runId}/${reusedName(file)}`
      );
      expect((await readFile(gone.id)).localState).toBe("deleted");

      // Asking again finds the same row.
      const again = await requestUpload(run, file);
      expect((await again.json()).file_id).toBe(body.file_id);
      expect(await runFiles(run)).toHaveLength(2);
    });

    it("can be reused again and again", async () => {
      const run = await seedRun();
      const versions = [1, 2, 3, 4, 5].map((day) =>
        reported(day * 10, `2026-09-0${day}T08:00:00.000000+00:00`)
      );
      for (const version of versions) {
        await seedGone(run, version);
      }

      const rows = await runFiles(run);
      expect(rows.map((row) => row.sizeBytes)).toEqual([10, 20, 30, 40, 50]);
      expect(rows.map((row) => row.filename)).toEqual([
        "sample.tif",
        ...versions.slice(1).map(reusedName),
      ]);
      expect(new Set(rows.map((row) => row.s3Key)).size).toBe(5);
      expect(rows.every((row) => row.relativePath === PATH)).toBe(true);
    });

    it("maps each earlier file back to its own row", async () => {
      const run = await seedRun();
      const versions = [
        reported(10),
        reported(20, LATER_AT),
        reported(30, "2026-09-23T08:00:00.000000+00:00"),
      ];
      const rows: Awaited<ReturnType<typeof seedGone>>[] = [];
      for (const version of versions) {
        rows.push(await seedGone(run, version));
      }

      for (const [index, version] of versions.entries()) {
        await report(run, [version]);
        const after = await runFiles(run);
        expect(after).toHaveLength(3);
        expect(
          after.filter((row) => row.localState === null).map((row) => row.id)
        ).toEqual([rows[index].id]);
        await markGone(rows[index].id);
      }
    });

    // A record from before watchers sent creation times has none.
    const undated = { ...reported(10), file_created_at: undefined };

    it.each(["active", "dismissed"] as const)(
      "is uploaded when the deleted file has the same size and no creation time, and its row is %s",
      async (row) => {
        const run = await seedRun();
        const gone = await seedGone(run, undated);
        if (row === "dismissed") {
          await dismiss(gone.id);
        }
        const before = await readFile(gone.id);

        await report(run, [reported(10)]);
        const upload = await requestUpload(run, reported(10));

        expect(upload.status).toBe(200);
        const body = await upload.json();
        expect(body).toMatchObject({
          already_uploaded: false,
          s3_key: `${instrumentId}/${run.runId}/${reusedName(reported(10))}`,
        });
        expect(body.file_id).not.toBe(gone.id);
        expect(await runFiles(run)).toHaveLength(2);
        expect(await readFile(gone.id)).toEqual(before);
      }
    );

    it("is taken for a file that wasn't found, when that one has no creation time", async () => {
      const run = await seedRun();
      const gone = await seedGone(run, undated, "not_found");

      const upload = await requestUpload(run, reported(10));

      expect(await upload.json()).toMatchObject({
        already_uploaded: true,
        file_id: gone.id,
      });
      expect(await runFiles(run)).toHaveLength(1);
      expect((await readFile(gone.id)).localState).toBeNull();
    });

    it("gets an S3 key of its own every time, when no creation time is known", async () => {
      const run = await seedRun();
      for (const isDismissed of [false, true, false, true, true]) {
        const gone = await seedGone(run, undated);
        if (isDismissed) {
          await dismiss(gone.id);
        }
      }

      const rows = await runFiles(run);
      expect(rows).toHaveLength(5);
      expect(new Set(rows.map((row) => row.s3Key)).size).toBe(5);
    });

    // Every path and name in a report is a query parameter, and Postgres takes at
    // most 65,535 in one query.
    it("is found in a report of thousands of files", async () => {
      const run = await seedRun();
      const gone = await seedGone(run, reported(10));
      const many = Array.from({ length: 6000 }, (_, index) =>
        reported(index, FIRST_AT, `capture/${index}.tif`)
      );

      await report(run, [reported(900), ...many]);

      const rows = await runFiles(run);
      expect(rows).toHaveLength(6002);
      expect(
        rows
          .filter((row) => row.relativePath === PATH)
          .map((row) => row.filename)
      ).toEqual([gone.filename, reusedName(reported(900))]);
    });

    it("checks the newest gone row first", async () => {
      const run = await seedRun();
      const values = {
        ...GONE,
        localState: "not_found",
        status: "uploaded",
        sizeBytes: null,
      } as const;
      const older = await insertFile(run, values);
      const newer = await insertFile(run, {
        ...values,
        filename: "sample~0a1b2c3d.tif",
      });

      // Neither row recorded a size or a time, so the report matches both.
      await report(run, [reported(10)]);

      expect((await readFile(newer.id)).localState).toBeNull();
      expect((await readFile(older.id)).localState).toBe("not_found");
    });

    it("still can't have two rows when two different files are reported at once", async () => {
      const run = await seedRun();
      await seedGone(run, reported(10));

      await Promise.all([
        report(run, [reported(20, LATER_AT)]),
        report(run, [reported(30, LATER_AT)]),
      ]);

      const rows = await runFiles(run);
      expect(rows.filter((row) => row.localState === null)).toHaveLength(1);
      expect(rows).toHaveLength(2);
    });

    // Gives the path to another file while `request` is reading or writing: the
    // request decides that the path is free, then waits for this transaction
    // and finds it taken.
    async function takePathDuring<T>(
      run: TestRun,
      request: () => Promise<T>
    ): Promise<T> {
      let pending: Promise<T> | undefined;
      await getTestDb().transaction(async (tx) => {
        await tx.insert(files).values({
          instrumentRunId: run.id,
          relativePath: PATH,
          filename: "sample~0a1b2c3d.tif",
          sizeBytes: 900,
        });
        pending = request();
        await waitForBlockedStatement();
      });
      return (await pending) as T;
    }

    it("keeps the path when the same file is reported at that moment, and the rest of the report counts", async () => {
      const run = await seedRun();
      const gone = await seedGone(run, reported(10));
      const other = reported(10, FIRST_AT, "capture/other.tif");
      const otherGone = await seedGone(run, other);

      await takePathDuring(run, () => report(run, [reported(10), other]));

      expect(await runFiles(run)).toHaveLength(3);
      expect((await readFile(gone.id)).localState).toBe("deleted");
      expect((await readFile(otherGone.id)).localState).toBeNull();
    });

    it("keeps the path when an upload of the same file is requested at that moment", async () => {
      const run = await seedRun();
      const gone = await seedGone(run, reported(10));

      const upload = await takePathDuring(run, () =>
        requestUpload(run, reported(10))
      );

      expect(upload.status).toBe(200);
      const [, current] = await runFiles(run);
      expect(await upload.json()).toMatchObject({
        already_uploaded: false,
        file_id: current.id,
      });
      expect((await readFile(gone.id)).localState).toBe("deleted");
    });
  });

  // -------------------------------------------------------------------------
  // Deleting and restoring files in Data Hub
  // -------------------------------------------------------------------------

  describe("deleted and restored in Data Hub", () => {
    it("comes back beside the file that has its path now, still gone", async () => {
      const run = await seedRun();
      const gone = await seedGone(run, reported(10));
      await report(run, [reported(20, LATER_AT)]);
      await dismiss(gone.id);

      expect(await restore(gone.id)).toMatchObject({ ok: true });

      const row = await readFile(gone.id);
      expect(row.deletedAt).toBeNull();
      expect(row.localState).toBe("deleted");
      expect((await runFiles(run)).map((r) => r.relativePath)).toEqual([
        PATH,
        PATH,
      ]);
    });

    it("doesn't stop a file on the PC from coming back to the path", async () => {
      const run = await seedRun();
      await seedGone(run, reported(10));
      await report(run, [reported(20, LATER_AT)]);
      const [, current] = await runFiles(run);
      await dismiss(current.id);

      expect(await restore(current.id)).toMatchObject({ ok: true });
      expect((await readFile(current.id)).deletedAt).toBeNull();
    });

    it("isn't named as the holder when a restore finds the path taken", async () => {
      const run = await seedRun();
      await seedGone(run, reported(10));
      await report(run, [reported(20, LATER_AT)]);
      const [, dismissed] = await runFiles(run);
      await dismiss(dismissed.id);
      await report(run, [reported(30, LATER_AT)]);
      const holder = (await runFiles(run)).at(-1);

      expect(await restore(dismissed.id)).toMatchObject({
        ok: false,
        details: { reason: "path_in_use", held_by: { id: holder?.id } },
      });
    });

    it("stays deleted in Data Hub when the same file is reported, and is on the PC again", async () => {
      const run = await seedRun();
      const gone = await seedGone(run, reported(10));
      await dismiss(gone.id);

      await report(run, [reported(10)]);

      let row = await readFile(gone.id);
      expect(row.deletedAt).not.toBeNull();
      expect(row.localState).toBeNull();
      expect(await runFiles(run)).toHaveLength(1);

      // An upload request does the same, and is refused as for any deleted file.
      await markGone(gone.id, "not_found");
      expect((await requestUpload(run, reported(10))).status).toBe(409);
      row = await readFile(gone.id);
      expect(row.deletedAt).not.toBeNull();
      expect(row.localState).toBeNull();
      expect(await runFiles(run)).toHaveLength(1);
    });

    it("leaves the path to a different file, under a name of its own", async () => {
      const run = await seedRun();
      const versions = [1, 2, 3, 4, 5].map((day) =>
        reported(day * 10, `2026-09-0${day}T08:00:00.000000+00:00`)
      );
      for (const version of versions) {
        const gone = await seedGone(run, version);
        await dismiss(gone.id);
      }

      const rows = await runFiles(run);
      expect(rows).toHaveLength(5);
      expect(new Set(rows.map((row) => row.s3Key)).size).toBe(5);
    });
  });

  // -------------------------------------------------------------------------
  // Watchers older than 1.1.0, which upload under the bare name only
  // -------------------------------------------------------------------------

  describe("for a watcher older than 1.1.0", () => {
    const ROOT = "sample.tif";

    it("maps the same file back, through a report and an upload request", async () => {
      const run = await seedRun();
      const file = reported(10, FIRST_AT, ROOT);
      const gone = await seedGone(run, file);

      await report(run, [file], oldWatcher);
      expect((await readFile(gone.id)).localState).toBeNull();

      await markGone(gone.id);
      const upload = await requestUpload(run, file, oldWatcher);
      expect(await upload.json()).toMatchObject({
        already_uploaded: true,
        file_id: gone.id,
      });
      expect((await readFile(gone.id)).localState).toBeNull();
      expect(await runFiles(run)).toHaveLength(1);
    });

    it("refuses a different file, because the name is taken", async () => {
      const run = await seedRun();
      const gone = await seedGone(run, reported(10, FIRST_AT, ROOT));
      const file = reported(900, LATER_AT, ROOT);

      await report(run, [file], oldWatcher);
      const upload = await requestUpload(run, file, oldWatcher);

      expect(upload.status).toBe(409);
      expect(await runFiles(run)).toEqual([gone]);
    });

    it("refuses a file of the same size as a deleted one without a creation time", async () => {
      const run = await seedRun();
      const file = reported(10, FIRST_AT, ROOT);
      const gone = await seedGone(run, { ...file, file_created_at: undefined });

      // It can't take another name. Refusing says so, where "already uploaded"
      // would not be true.
      await report(run, [file], oldWatcher);
      const upload = await requestUpload(run, file, oldWatcher);

      expect(upload.status).toBe(409);
      expect(await runFiles(run)).toEqual([gone]);
    });

    it("maps back to a row that was stored under a tagged name", async () => {
      const run = await seedRun();
      const tagged = await insertFile(run, {
        ...GONE,
        relativePath: ROOT,
        filename: "sample~0a1b2c3d.tif",
        status: "uploaded",
        sizeBytes: 10,
        fileCreatedAt: new Date(FIRST_AT),
      });

      const upload = await requestUpload(
        run,
        reported(10, FIRST_AT, ROOT),
        oldWatcher
      );

      expect(await upload.json()).toMatchObject({
        already_uploaded: true,
        file_id: tagged.id,
      });
      expect((await readFile(tagged.id)).localState).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // What the database refuses
  // -------------------------------------------------------------------------

  describe("in the database", () => {
    it.each(["deleted", "not_found"] as const)(
      "has one row on the PC at a path beside any number of %s ones",
      async (localState) => {
        const run = await seedRun();
        await insertFile(run, { ...GONE, localState });
        await insertFile(run, { ...GONE, localState, filename: "b.tif" });
        await insertFile(run, { filename: "c.tif" });

        await refusedWith(
          UNIQUE_VIOLATION,
          insertFile(run, { filename: "d.tif" })
        );
        // A kept file is on the PC, so it holds the path.
        await refusedWith(
          UNIQUE_VIOLATION,
          insertFile(run, {
            filename: "e.tif",
            localState: "kept",
            localKeptReason: "locked",
            localStateAt: new Date(),
          })
        );
      }
    );

    it("still holds its name and its S3 key", async () => {
      const run = await seedRun();
      const s3Key = `${instrumentId}/${run.runId}/sample.tif`;
      await insertFile(run, { ...GONE, status: "uploaded", s3Key });

      await refusedWith(
        UNIQUE_VIOLATION,
        insertFile(run, { relativePath: "other/sample.tif" })
      );
      await refusedWith(
        UNIQUE_VIOLATION,
        insertFile(run, { filename: "other.tif", s3Key })
      );
    });

    it.each<[string, Partial<NewFile>]>([
      ["a kept file without a reason", { ...GONE, localState: "kept" }],
      ["a reason on a deleted file", { ...GONE, localKeptReason: "locked" }],
      ["a reason on a file nobody checked", { localKeptReason: "locked" }],
      ["a state without a time", { localState: "deleted" }],
      [
        "a retry time on a deleted file",
        { ...GONE, localRetryAfter: new Date() },
      ],
      [
        "a retry time on a file nobody checked",
        { localRetryAfter: new Date() },
      ],
    ])("refuses %s", async (_, values) => {
      const run = await seedRun();
      await refusedWith(CHECK_VIOLATION, insertFile(run, values));
    });
  });
});

// -----------------------------------------------------------------------------
// The folder a watcher states with an upload request
// -----------------------------------------------------------------------------

describe("the folder a file is uploaded from", () => {
  beforeAll(async () => {
    await resetDb();
    ({ token, tokenId } = await seedTestUser({ tokenName: "Test User" }));
    await getTestDb().insert(instruments).values({
      id: instrumentId,
      displayName: "Path Identity Instrument",
      status: "active",
    });
  });

  afterAll(async () => {
    await closeTestDb();
  });

  async function folderAfter(
    run: TestRun,
    body: object,
    headers?: Record<string, string>
  ) {
    const res = await requestUpload(run, body, headers);
    expect(res.status).toBe(200);
    return (await readFile((await res.json()).file_id)).localFolder;
  }

  it("is stored on a file the request creates, in the form that compares equal", async () => {
    const run = await seedRun();
    expect(
      await folderAfter(run, { ...reported(10), watch_directory: "D:/Scans/" })
    ).toBe("d:\\scans");
  });

  it("is stored on a file the watcher reported first", async () => {
    const run = await seedRun();
    await report(run, [reported(10)]);
    expect(
      await folderAfter(run, {
        ...reported(10),
        watch_directory: "/data/Scans/",
      })
    ).toBe("/data/Scans");
    expect(await runFiles(run)).toHaveLength(1);
  });

  it("is stored for a request without a version header", async () => {
    const run = await seedRun();
    const body = { filename: "sample.tif", watch_directory: "D:\\Scans" };
    expect(await folderAfter(run, body, {})).toBe("d:\\scans");
    expect(
      await folderAfter(run, { ...body, watch_directory: "E:\\Scans" }, {})
    ).toBe("e:\\scans");
  });

  it("is stored when the upload goes in parts", async () => {
    const run = await seedRun();
    const res = await requestUpload(run, {
      ...reported(5000),
      watch_directory: "D:\\Scans",
    });
    const body = await res.json();
    expect(body.upload_type).toBe("multipart");
    expect((await readFile(body.file_id)).localFolder).toBe("d:\\scans");
  });

  it("is replaced by the next request until the file is uploaded", async () => {
    const run = await seedRun();
    const file = reported(10);
    expect(
      await folderAfter(run, { ...file, watch_directory: "D:\\Scans" })
    ).toBe("d:\\scans");
    expect(
      await folderAfter(run, { ...file, watch_directory: "E:\\Scans" })
    ).toBe("e:\\scans");
    // An upload from a folder the watcher doesn't name leaves it unknown.
    expect(await folderAfter(run, { ...file })).toBeNull();
    expect(
      await folderAfter(run, { ...file, watch_directory: "D:\\Scans" })
    ).toBe("d:\\scans");

    const [row] = await runFiles(run);
    await markUploaded(row.id);
    const res = await requestUpload(run, {
      ...file,
      watch_directory: "E:\\Scans",
    });
    expect((await res.json()).already_uploaded).toBe(true);
    expect((await readFile(row.id)).localFolder).toBe("d:\\scans");
  });

  it("stays as it was when the file is uploaded while another request is answered", async () => {
    const run = await seedRun();
    const file = reported(10);
    await folderAfter(run, { ...file, watch_directory: "D:\\Scans" });
    const [row] = await runFiles(run);

    // The request reads the file before the upload is saved, and writes after.
    let pending: ReturnType<typeof requestUpload> | undefined;
    await getTestDb().transaction(async (tx) => {
      await tx
        .update(files)
        .set({ status: "uploaded" })
        .where(eq(files.id, row.id));
      pending = requestUpload(run, { ...file, watch_directory: "E:\\Scans" });
      await waitForBlockedStatement();
    });

    expect((await pending)?.status).toBe(200);
    expect((await readFile(row.id)).localFolder).toBe("d:\\scans");
  });

  it("stays as it was when a file that was gone turns up in another folder", async () => {
    const run = await seedRun();
    const file = reported(10);
    await folderAfter(run, { ...file, watch_directory: "D:\\Scans" });
    const [row] = await runFiles(run);
    await markUploaded(row.id);
    await markGone(row.id);

    const res = await requestUpload(run, {
      ...file,
      watch_directory: "E:\\Scans",
    });

    expect((await res.json()).already_uploaded).toBe(true);
    expect(await readFile(row.id)).toMatchObject({
      localFolder: "d:\\scans",
      localState: null,
    });
  });

  it.each<[string, unknown]>([
    ["empty", ""],
    ["blank", "   "],
    ["null", null],
    ["a number", 7],
    ["an object", { folder: "D:\\Scans" }],
    ["a relative path", "scans"],
    ["with a null character", "D:\\Scans\u0000"],
    ["too long", `D:\\${"a".repeat(5000)}`],
  ])(
    "reads as unknown and never fails the upload when it is %s",
    async (_, value) => {
      const run = await seedRun();
      expect(
        await folderAfter(run, { ...reported(10), watch_directory: value })
      ).toBeNull();
    }
  );
});

// True once a statement on `files` waits for another transaction.
async function waitForBlockedStatement() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const waiting = await getTestDb().execute(
      sql`select 1 from pg_stat_activity
          where datname = current_database()
            and wait_event_type = 'Lock'
            and query ilike '%"files"%'`
    );
    if (waiting.rows.length > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("No statement on files ever waited for the transaction");
}
