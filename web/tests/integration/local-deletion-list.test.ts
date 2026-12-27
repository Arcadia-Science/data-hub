import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { backfillLocalFolder } from "@/lib/api/local-deletion/listing";
import { WATCHER_VERSION_HEADER } from "@/lib/api/watcher-compat";
import { files, instruments } from "@/lib/db/schema";
import { closeTestDb, getTestDb, resetDb, seedTestUser } from "./helpers";
import {
  daysAgo,
  FOLDER,
  listedIds,
  postToWatcher,
  readFile,
  readInstrument,
  requestList,
  STORED_FOLDER,
  seedFile,
  seedInstrument,
  seedRun,
  seedWaitingFile,
  setPolicy,
  updateFile,
} from "./local-deletion-fixtures";

// Which files a watcher is told to check for deletion
// (POST /watchers/:id/local-deletions/list), and the folder that older files get
// from the first request.

let token = "";

beforeAll(async () => {
  await resetDb();
  ({ token } = await seedTestUser());
});

afterAll(async () => {
  await closeTestDb();
});

describe("the list", () => {
  it("has the uploaded files of a run that has been quiet long enough", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument, { quietDays: 31 });
    const file = await seedFile(run, "a.nd2");
    const recent = await seedRun(instrument, { quietDays: 29 });
    await seedFile(recent, "b.nd2");

    expect(await requestList(instrument)).toEqual({
      mode: "delete",
      policy_version: 7,
      files: [{ file_id: file.id, relative_path: `${run.runId}/a.nd2` }],
    });
  });

  it("compares the folder the way Windows does", async () => {
    const instrument = await seedInstrument(token);
    const file = await seedFile(await seedRun(instrument), "a.nd2");

    expect(await listedIds(instrument, "d:/lab data/")).toEqual([file.id]);
  });

  it.each(["uploaded", "queued", "processing", "completed", "failed"] as const)(
    "has a file whose status is %s",
    async (status) => {
      const instrument = await seedInstrument(token);
      const file = await seedFile(await seedRun(instrument), "a.nd2", {
        status,
      });
      expect(await listedIds(instrument)).toEqual([file.id]);
    }
  );

  it("leaves out files that aren't in S3", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    await seedWaitingFile(run, "detected.nd2", { localFolder: STORED_FOLDER });
    await seedWaitingFile(run, "requested.nd2", {
      localFolder: STORED_FOLDER,
      status: "upload_requested",
      uploadRequestedAt: daysAgo(40),
    });
    await seedWaitingFile(run, "failed.nd2", {
      localFolder: STORED_FOLDER,
      status: "upload_failed",
      uploadFailedAt: daysAgo(40),
      uploadFailureReason: "upload_error",
    });
    // Partway through a multipart upload.
    await seedWaitingFile(run, "parts.nd2", {
      localFolder: STORED_FOLDER,
      multipartUploadId: "upload-1",
    });

    expect(await listedIds(instrument)).toEqual([]);
  });

  it("leaves out files from an unknown or another folder", async () => {
    const instrument = await seedInstrument(token);
    // Its older files were given a folder before.
    await requestList(instrument);
    const run = await seedRun(instrument);
    await seedFile(run, "unknown.nd2", { localFolder: null });
    await seedFile(run, "elsewhere.nd2", { localFolder: "e:\\other" });

    expect(await listedIds(instrument)).toEqual([]);
    // A folder that isn't one matches nothing, not even the unknown.
    expect(await listedIds(instrument, "")).toEqual([]);
    expect(await listedIds(instrument, "Data")).toEqual([]);
  });

  it("leaves out processed files, files a watcher never found, and other instruments", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    await seedFile(run, "plot.png", { category: "processed" });
    await seedFile(run, "lambda.csv", { detectedAt: null });
    const other = await seedInstrument(token);
    await seedFile(await seedRun(other), "a.nd2");

    expect(await listedIds(instrument)).toEqual([]);
  });

  it("includes runs and files that were deleted in Data Hub", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument, { deletedAt: new Date() });
    const file = await seedFile(run, "a.nd2");
    const dismissed = await seedFile(run, "b.nd2", { deletedAt: new Date() });

    expect(await listedIds(instrument)).toEqual([file.id, dismissed.id]);
  });

  it("leaves out files that are gone or kept, until a kept one may be tried again", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    const at = daysAgo(2);
    await seedFile(run, "deleted.nd2", {
      localState: "deleted",
      localStateAt: at,
    });
    await seedFile(run, "missing.nd2", {
      localState: "not_found",
      localStateAt: at,
    });
    await seedFile(run, "changed.nd2", {
      localCheckedVersion: 7,
      localKeptReason: "changed",
      localState: "kept",
      localStateAt: at,
    });
    const locked = {
      localKeptReason: "locked",
      localState: "kept",
      localStateAt: at,
    } as const;
    await seedFile(run, "later.nd2", {
      ...locked,
      localRetryAfter: daysAgo(-1),
    });
    const retry = await seedFile(run, "retry.nd2", {
      ...locked,
      localRetryAfter: daysAgo(1),
    });

    expect(await listedIds(instrument)).toEqual([retry.id]);
  });

  it("leaves out a file whose path another record is waiting to upload", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    const file = await seedFile(run, "a.nd2");
    const other = await seedRun(instrument, { quietDays: 2 });
    const waiting = await seedWaitingFile(other, "a.nd2", {
      relativePath: file.relativePath,
    });

    expect(await listedIds(instrument)).toEqual([]);

    await updateFile(waiting.id, { deletedAt: new Date() });
    expect(await listedIds(instrument)).toEqual([file.id]);
  });

  it("is empty when retention is off, and holds nothing back when it is on", async () => {
    const instrument = await seedInstrument(token, { mode: "off", version: 8 });
    const file = await seedFile(await seedRun(instrument), "a.nd2");
    expect(await requestList(instrument)).toEqual({
      mode: "off",
      policy_version: 8,
      files: [],
    });

    await setPolicy(instrument.id, { mode: "dry_run", version: 9 });
    expect(await requestList(instrument)).toMatchObject({
      mode: "dry_run",
      policy_version: 9,
      files: [{ file_id: file.id }],
    });
  });

  it("leaves out files a dry run has checked under this version", async () => {
    const instrument = await seedInstrument(token, { mode: "dry_run" });
    const run = await seedRun(instrument);
    await seedFile(run, "checked.nd2", { localCheckedVersion: 7 });
    const older = await seedFile(run, "older.nd2", { localCheckedVersion: 6 });

    expect(await listedIds(instrument)).toEqual([older.id]);
    // A watcher outside production does a dry run in this mode too, and would
    // otherwise be given the same files at every request.
    await setPolicy(instrument.id, { mode: "delete" });
    expect(await listedIds(instrument)).toEqual([older.id]);
  });

  it("holds at most 20 files, from the oldest runs first", async () => {
    const instrument = await seedInstrument(token);
    // Newest first, so the order of the list isn't the order of the IDs.
    const oldestFirst: number[] = [];
    for (let i = 0; i < 22; i += 1) {
      const run = await seedRun(instrument, { quietDays: 40 + i });
      oldestFirst.unshift((await seedFile(run, "a.nd2")).id);
    }

    expect(await listedIds(instrument)).toEqual(oldestFirst.slice(0, 20));
  });

  it("holds at most 20 files of one large run", async () => {
    const instrument = await seedInstrument(token);
    const large = await seedRun(instrument, { quietDays: 60 });
    const ids: number[] = [];
    for (let i = 0; i < 25; i += 1) {
      ids.push((await seedFile(large, `${i}.nd2`)).id);
    }
    await seedFile(await seedRun(instrument), "a.nd2");

    const listed = await listedIds(instrument);
    expect(new Set(listed).size).toBe(20);
    expect(ids).toEqual(expect.arrayContaining(listed));
  });
});

describe("a run's last activity", () => {
  it.each([
    ["a file found later", { detectedAt: daysAgo(5) }],
    ["a late upload", { uploadedAt: daysAgo(5) }],
    ["a dismissed file", { detectedAt: daysAgo(5), deletedAt: new Date() }],
    [
      "a file that isn't uploaded",
      { status: "detected" as const, uploadedAt: null, detectedAt: daysAgo(5) },
    ],
    ["a file that came back to the PC", { localStateAt: daysAgo(5) }],
  ])("is moved by %s", async (_, values) => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    await seedFile(run, "a.nd2");
    await seedFile(run, "b.nd2", values);

    expect(await listedIds(instrument)).toEqual([]);
  });

  it.each([
    [
      "a processed file",
      {
        category: "processed" as const,
        detectedAt: daysAgo(5),
        uploadedAt: daysAgo(5),
      },
    ],
    [
      "a raw file that no watcher found",
      { detectedAt: null, uploadedAt: daysAgo(5) },
    ],
    [
      "a file that was deleted from the PC",
      { localState: "deleted" as const, localStateAt: daysAgo(5) },
    ],
  ])("isn't moved by %s", async (_, values) => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    const file = await seedFile(run, "a.nd2");
    await seedFile(run, "b.nd2", values);

    expect(await listedIds(instrument)).toEqual([file.id]);
  });
});

describe("the folder of older files", () => {
  const olderFile = { localFolder: null };

  it.each(["off", "dry_run", "delete"] as const)(
    "is the one in the first request, with retention %s",
    async (mode) => {
      const instrument = await seedInstrument(token, { mode });
      const file = await seedFile(
        await seedRun(instrument),
        "a.nd2",
        olderFile
      );
      const before = await readInstrument(instrument.id);

      await requestList(instrument);

      expect((await readFile(file.id)).localFolder).toBe(STORED_FOLDER);
      const after = await readInstrument(instrument.id);
      expect(after.localFolderBackfilledAt).not.toBeNull();
      // Nobody edited the instrument.
      expect(after.updatedAt).toEqual(before.updatedAt);
    }
  );

  it("is set once", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    const file = await seedFile(run, "a.nd2", olderFile);
    await requestList(instrument);

    // An older watcher uploads another file, and the folder changes.
    const later = await seedFile(run, "b.nd2", olderFile);
    await requestList(instrument, { folder: "E:\\Moved" });

    expect((await readFile(file.id)).localFolder).toBe(STORED_FOLDER);
    expect((await readFile(later.id)).localFolder).toBeNull();
  });

  it("goes only to files of this instrument that a watcher uploaded", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    const untouched = [
      await seedWaitingFile(run, "waiting.nd2"),
      await seedFile(run, "plot.png", { ...olderFile, category: "processed" }),
      await seedFile(run, "lambda.csv", { ...olderFile, detectedAt: null }),
      await seedFile(await seedRun(await seedInstrument(token)), "a.nd2", {
        ...olderFile,
      }),
    ];
    const known = await seedFile(run, "known.nd2", {
      localFolder: "e:\\earlier",
    });

    await requestList(instrument);

    for (const file of untouched) {
      expect((await readFile(file.id)).localFolder).toBeNull();
    }
    expect((await readFile(known.id)).localFolder).toBe("e:\\earlier");
  });

  it("waits for a request that names a folder", async () => {
    const instrument = await seedInstrument(token);
    const file = await seedFile(await seedRun(instrument), "a.nd2", olderFile);

    await requestList(instrument, { folder: " " });
    expect(
      (await readInstrument(instrument.id)).localFolderBackfilledAt
    ).toBeNull();

    await requestList(instrument);
    expect((await readFile(file.id)).localFolder).toBe(STORED_FOLDER);
  });

  it("is given by one of two requests that arrive together", async () => {
    const instrument = await seedInstrument(token);
    const file = await seedFile(await seedRun(instrument), "a.nd2", olderFile);

    await getTestDb().transaction(async (tx) => {
      // Another request is giving out its folder: it holds this lock until it
      // has finished.
      await tx
        .select({ id: instruments.id })
        .from(instruments)
        .where(eq(instruments.id, instrument.id))
        .for("no key update");
      await tx
        .update(files)
        .set({ localFolder: STORED_FOLDER })
        .where(eq(files.id, file.id));

      // This one answers without waiting for it.
      await requestList(instrument, { folder: "E:\\Moved" });
    });

    expect((await readFile(file.id)).localFolder).toBe(STORED_FOLDER);
    expect(
      (await readInstrument(instrument.id)).localFolderBackfilledAt
    ).toBeNull();
  });

  it("is given in steps when there are many files", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    const seeded = [
      await seedFile(run, "a.nd2", olderFile),
      await seedFile(run, "b.nd2", olderFile),
      await seedFile(run, "c.nd2", olderFile),
    ];
    const unknownCount = async () => {
      const rows = await Promise.all(seeded.map((file) => readFile(file.id)));
      return rows.filter((row) => row.localFolder === null).length;
    };

    await backfillLocalFolder(instrument.id, STORED_FOLDER, 2);
    expect(await unknownCount()).toBe(1);
    expect(
      (await readInstrument(instrument.id)).localFolderBackfilledAt
    ).toBeNull();

    await backfillLocalFolder(instrument.id, STORED_FOLDER, 2);
    expect(await unknownCount()).toBe(0);
    expect(
      (await readInstrument(instrument.id)).localFolderBackfilledAt
    ).not.toBeNull();
  });
});

describe("who may ask", () => {
  it.each([
    ["no version", {}],
    ["an older version", { [WATCHER_VERSION_HEADER]: "1.5.0" }],
  ])(
    "tells a watcher with %s that retention is off",
    async (_, headers: Record<string, string>) => {
      const instrument = await seedInstrument(token);
      const file = await seedFile(await seedRun(instrument), "a.nd2", {
        localFolder: null,
      });

      expect(await requestList(instrument, { headers })).toEqual({
        mode: "off",
        policy_version: 7,
        files: [],
      });
      // Its folder isn't given to the older files either.
      expect((await readFile(file.id)).localFolder).toBeNull();
    }
  );

  it("refuses another watcher's token on all three routes", async () => {
    const instrument = await seedInstrument(token);
    const file = await seedFile(await seedRun(instrument), "a.nd2");
    const { token: otherToken } = await seedTestUser();
    const other = await seedInstrument(otherToken);
    const intruder = { ...instrument, token: other.token };

    const replies = await Promise.all([
      postToWatcher(intruder, "list", { watch_directory: FOLDER }),
      postToWatcher(intruder, `${file.id}/confirm`, {}),
      postToWatcher(intruder, "results", { results: [] }),
    ]);

    expect(replies.map((res) => res.status)).toEqual([403, 403, 403]);
  });

  it("answers 404 to a deregistered watcher and 400 to a bad request", async () => {
    const instrument = await seedInstrument(token);
    expect((await postToWatcher(instrument, "list", {})).status).toBe(400);
    expect((await postToWatcher(instrument, "abc/confirm", {})).status).toBe(
      400
    );

    const gone = { ...instrument, watcherId: crypto.randomUUID() };
    expect(
      (await postToWatcher(gone, "list", { watch_directory: FOLDER })).status
    ).toBe(404);
  });
});
