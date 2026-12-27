import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WATCHER_VERSION_HEADER } from "@/lib/api/watcher-compat";
import { api, closeTestDb, resetDb, seedTestUser } from "./helpers";
import {
  confirmBody,
  countedFiles,
  daysAgo,
  type FileRecord,
  FOLDER,
  listedIds,
  postToWatcher,
  putObject,
  readEvents,
  readFile,
  reportResults,
  requestConfirm,
  result,
  STORED_FOLDER,
  seedFile,
  seedInstrument,
  seedRun,
  seedWaitingFile,
  setPolicy,
  type TestInstrument,
  type TestRun,
  updateFile,
} from "./local-deletion-fixtures";

// What the watcher did with the files it was asked to check
// (POST /watchers/:id/local-deletions/results). Results can come twice, late, or
// out of order, so most of these say what must not change.

let token = "";

beforeAll(async () => {
  await resetDb();
  ({ token } = await seedTestUser());
});

afterAll(async () => {
  await closeTestDb();
});

const outcomeEvents = (instrument: TestInstrument) =>
  readEvents(instrument.watcherId, "local_files_deleted", "local_files_kept");

// A file the server gave a go for.
function seedConfirmed(
  run: TestRun,
  name = "a.nd2",
  goAt = new Date()
): Promise<FileRecord> {
  return seedFile(run, name, { localConfirmedAt: goAt });
}

describe("deleted", () => {
  it("is recorded after a go", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    const file = await seedFile(run, "a.nd2");
    const local = await putObject(file, "bytes");
    expect(
      await requestConfirm(instrument, file.id, confirmBody(local))
    ).toMatchObject({ go: true });

    expect(
      await reportResults(instrument, [result(file.id, "deleted")])
    ).toEqual([file.id]);

    const after = await readFile(file.id);
    expect(after).toMatchObject({
      localKeptReason: null,
      localRetryAfter: null,
      localState: "deleted",
    });
    expect(after.localStateAt?.getTime()).toBeGreaterThan(Date.now() - 60_000);
    // Data Hub keeps the file.
    expect(after).toMatchObject({
      deletedAt: null,
      s3Key: file.s3Key,
      status: "completed",
    });
    expect(await outcomeEvents(instrument)).toEqual([
      {
        eventType: "local_files_deleted",
        message: `Deleted 1 file (0.1 KB) of run ${run.runId} from the instrument PC`,
        details: {
          kind: "local_files_deleted",
          run_id: run.runId,
          mode: "delete",
          dry_run: false,
          policy_version: 7,
          file_count: 1,
          size_bytes: 100,
        },
      },
    ]);
  });

  it("needs a go for that file", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    await seedConfirmed(run, "a.nd2");
    const file = await seedFile(run, "b.nd2");

    expect(
      await reportResults(instrument, [result(file.id, "deleted")])
    ).toEqual([file.id]);

    expect((await readFile(file.id)).localState).toBeNull();
    expect(await outcomeEvents(instrument)).toEqual([]);
    const errors = await readEvents(instrument.watcherId, "error");
    expect(errors).toHaveLength(1);
    expect(errors[0].details).toEqual({
      kind: "local_deletion_without_go",
      run_id: run.runId,
      policy_version: 7,
      file_count: 1,
      examples: [file.relativePath],
    });
  });

  it("is accepted late, whatever the setting is by then", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    const file = await seedConfirmed(run, "a.nd2", daysAgo(3));
    await setPolicy(instrument.id, { mode: "off", version: 8 });

    await reportResults(instrument, [result(file.id, "deleted")]);

    expect((await readFile(file.id)).localState).toBe("deleted");
    expect((await outcomeEvents(instrument))[0].details).toMatchObject({
      policy_version: 7,
    });
  });
});

// Safety rule 7.
describe("not found", () => {
  it("is undone when the file is seen again, with no second record", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    const fileCreatedAt = daysAgo(41);
    const file = await seedFile(run, "a.nd2", { fileCreatedAt });

    await reportResults(instrument, [result(file.id, "not_found")]);

    expect((await readFile(file.id)).localState).toBe("not_found");
    expect((await outcomeEvents(instrument))[0]).toMatchObject({
      eventType: "local_files_kept",
      details: { file_count: 1, reasons: { not_found: 1 } },
    });

    // The watcher finds the same file at the path after all.
    const res = await api(
      `/api/v1/instruments/${instrument.id}/runs/${run.runId}`,
      {
        method: "PATCH",
        token,
        headers: { [WATCHER_VERSION_HEADER]: "1.6.0" },
        body: {
          detected_files: [
            {
              relative_path: file.relativePath,
              filename: "a.nd2",
              size_bytes: file.sizeBytes,
              file_created_at: fileCreatedAt.toISOString(),
            },
          ],
        },
      }
    );
    expect(res.status).toBe(200);
    expect(await readFile(file.id)).toMatchObject({
      localState: null,
      s3Key: file.s3Key,
      status: "completed",
    });
    // It isn't due at once.
    expect(await listedIds(instrument)).toEqual([]);
  });

  it.each([
    ["another folder", STORED_FOLDER, "E:\\Moved"],
    ["a folder that isn't one", STORED_FOLDER, ""],
    ["a file whose folder isn't known", null, FOLDER],
    ["two unknown folders", null, ""],
  ])("is dropped for %s", async (_, localFolder, watch_directory) => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    const file = await seedFile(run, "a.nd2", { localFolder });

    expect(
      await reportResults(instrument, [
        result(file.id, "not_found", { watch_directory }),
      ])
    ).toEqual([file.id]);

    expect((await readFile(file.id)).localState).toBeNull();
    expect(await outcomeEvents(instrument)).toEqual([]);
  });

  it("means deleted when there was a go in the last day", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    const recent = await seedConfirmed(run, "a.nd2", daysAgo(0.9));
    const older = await seedConfirmed(run, "b.nd2", daysAgo(1.1));

    await reportResults(instrument, [
      result(recent.id, "not_found"),
      result(older.id, "not_found"),
    ]);

    expect((await readFile(recent.id)).localState).toBe("deleted");
    expect((await readFile(older.id)).localState).toBe("not_found");
    expect(
      (await outcomeEvents(instrument)).map((event) => event.eventType)
    ).toEqual(["local_files_deleted", "local_files_kept"]);
  });

  it("can't take the path from a file that isn't uploaded", async () => {
    const instrument = await seedInstrument(token);
    const file = await seedWaitingFile(await seedRun(instrument), "a.nd2", {
      localFolder: STORED_FOLDER,
    });

    await reportResults(instrument, [result(file.id, "not_found")]);

    expect((await readFile(file.id)).localState).toBeNull();
  });
});

describe("kept", () => {
  it.each([
    ["locked", true],
    ["read_only", false],
    ["unsafe_path", false],
  ])("records %s", async (reason, isRetried) => {
    const instrument = await seedInstrument(token);
    const file = await seedFile(await seedRun(instrument), "a.nd2");

    await reportResults(instrument, [result(file.id, "kept", { reason })]);

    const after = await readFile(file.id);
    expect(after).toMatchObject({
      localKeptReason: reason,
      localState: "kept",
    });
    if (isRetried) {
      expect(after.localRetryAfter?.getTime()).toBeGreaterThan(
        daysAgo(-0.99).getTime()
      );
      expect(after.localCheckedVersion).toBeNull();
    } else {
      expect(after.localRetryAfter).toBeNull();
      expect(after.localCheckedVersion).toBe(7);
    }
    expect(await listedIds(instrument)).toEqual([]);
  });

  it("puts off a file that is still locked a day later, uncounted", async () => {
    const instrument = await seedInstrument(token);
    const file = await seedFile(await seedRun(instrument), "a.nd2");
    await reportResults(instrument, [result(file.id, "kept")]);
    await updateFile(file.id, { localRetryAfter: daysAgo(0) });
    expect(await listedIds(instrument)).toEqual([file.id]);

    await reportResults(instrument, [result(file.id, "kept")]);

    expect(await listedIds(instrument)).toEqual([]);
    expect(await countedFiles(instrument.watcherId)).toMatchObject({ kept: 1 });
  });

  it.each(["locked", "read_only", "unsafe_path"])(
    "gives a file that is %s one more try under a new version, uncounted",
    async (reason) => {
      const instrument = await seedInstrument(token);
      const file = await seedFile(await seedRun(instrument), "a.nd2");
      await reportResults(instrument, [result(file.id, "kept", { reason })]);
      const kept = await readFile(file.id);
      const counted = await outcomeEvents(instrument);

      await setPolicy(instrument.id, { updatedAt: new Date(), version: 8 });
      expect(await listedIds(instrument)).toEqual([file.id]);

      const again = result(file.id, "kept", { policy_version: 8, reason });
      await reportResults(instrument, [again]);
      const keptAgain = await readFile(file.id);
      expect(keptAgain).toMatchObject({
        localKeptReason: reason,
        localState: "kept",
        localStateAt: kept.localStateAt,
      });
      expect(await listedIds(instrument)).toEqual([]);
      expect(await outcomeEvents(instrument)).toEqual(counted);

      // A repeat changes nothing.
      await reportResults(instrument, [again]);
      expect(await readFile(file.id)).toEqual(keptAgain);
    }
  );

  it("leaves a file its try under the new version when a result comes late", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    const reported = await seedFile(run, "a.nd2");
    const locked = await seedFile(run, "b.nd2");
    const late = await seedFile(run, "c.nd2");
    const readOnly = (file: FileRecord) =>
      result(file.id, "kept", { reason: "read_only" });
    const reports = [readOnly(reported), result(locked.id, "kept")];
    await reportResults(instrument, reports);
    await setPolicy(instrument.id, { updatedAt: new Date(), version: 8 });

    // All were kept under version 7, and two are reported a second time.
    await reportResults(instrument, [...reports, readOnly(late)]);

    expect(await readFile(late.id)).toMatchObject({
      localCheckedVersion: 7,
      localKeptReason: "read_only",
    });
    expect((await listedIds(instrument)).sort()).toEqual(
      [reported.id, locked.id, late.id].sort()
    );
    expect(await countedFiles(instrument.watcherId)).toMatchObject({ kept: 3 });
  });

  it("is stored under no later version than the current one", async () => {
    const instrument = await seedInstrument(token);
    const file = await seedFile(await seedRun(instrument), "a.nd2");

    await reportResults(instrument, [
      result(file.id, "kept", {
        // More than the column can hold.
        policy_version: 3_000_000_000,
        reason: "read_only",
      }),
    ]);

    expect((await readFile(file.id)).localCheckedVersion).toBe(7);
  });

  it("is dropped for a file that isn't uploaded", async () => {
    const instrument = await seedInstrument(token);
    const file = await seedWaitingFile(await seedRun(instrument), "a.nd2", {
      localFolder: STORED_FOLDER,
    });

    await reportResults(instrument, [result(file.id, "kept")]);

    expect(await readFile(file.id)).toEqual(file);
    expect(await outcomeEvents(instrument)).toEqual([]);
  });

  it("needs a reason the watcher can give", async () => {
    const instrument = await seedInstrument(token);
    const file = await seedFile(await seedRun(instrument), "a.nd2");
    for (const reason of [null, "changed", "s3_unverified", "other"]) {
      const res = await postToWatcher(instrument, "results", {
        results: [result(file.id, "kept", { reason })],
      });
      expect(res.status).toBe(400);
    }
    expect((await readFile(file.id)).localState).toBeNull();
  });
});

describe("a result that changes nothing", () => {
  it.each(["deleted", "not_found", "kept"] as const)(
    "is a second report of %s",
    async (outcome) => {
      const instrument = await seedInstrument(token);
      const run = await seedRun(instrument);
      const file =
        outcome === "deleted"
          ? await seedConfirmed(run)
          : await seedFile(run, "a.nd2");
      await reportResults(instrument, [result(file.id, outcome)]);
      const first = await readFile(file.id);
      const counted = await outcomeEvents(instrument);

      // Once more by itself, and twice in one request.
      expect(
        await reportResults(instrument, [result(file.id, outcome)])
      ).toEqual([file.id]);
      expect(
        await reportResults(instrument, [
          result(file.id, outcome),
          result(file.id, outcome),
        ])
      ).toEqual([file.id]);

      expect(await readFile(file.id)).toEqual(first);
      expect(await outcomeEvents(instrument)).toEqual(counted);
    }
  );

  it("is all but one of the reports that arrive together", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    const confirmed = [
      await seedConfirmed(run, "a.nd2"),
      await seedConfirmed(run, "b.nd2"),
      await seedConfirmed(run, "c.nd2"),
    ];
    const results = confirmed.map((file) => result(file.id, "deleted"));

    await Promise.all([
      reportResults(instrument, results),
      reportResults(instrument, [...results].reverse()),
      reportResults(instrument, results),
    ]);

    const events = await outcomeEvents(instrument);
    expect(events.map((event) => event.details)).toMatchObject([
      { file_count: 3, size_bytes: 300 },
    ]);
  });

  it("is one that arrives after the file was deleted", async () => {
    const instrument = await seedInstrument(token);
    const file = await seedConfirmed(await seedRun(instrument));
    await reportResults(instrument, [result(file.id, "deleted")]);
    const deleted = await readFile(file.id);

    await reportResults(instrument, [
      result(file.id, "kept"),
      result(file.id, "not_found"),
    ]);

    expect(await readFile(file.id)).toEqual(deleted);
    expect(await countedFiles(instrument.watcherId)).toEqual({
      bytes: 100,
      deleted: 1,
      kept: 0,
    });
  });

  it("is about a file of another instrument, or none", async () => {
    const instrument = await seedInstrument(token);
    const other = await seedInstrument(token);
    const file = await seedConfirmed(await seedRun(other));

    // Both are acknowledged, so the watcher stops sending them.
    expect(
      await reportResults(instrument, [
        result(file.id, "deleted"),
        result(999_999_999, "not_found"),
      ])
    ).toEqual([file.id, 999_999_999]);

    expect((await readFile(file.id)).localState).toBeNull();
    expect(await readEvents(instrument.watcherId, "error")).toEqual([]);
  });
});

// Safety rule 6.
describe("a dry run", () => {
  const dryRun = { dry_run: true };

  it.each(["dry_run", "delete"] as const)(
    "only counts, in mode %s",
    async (mode) => {
      const instrument = await seedInstrument(token, { mode });
      const run = await seedRun(instrument);
      const missing = await seedFile(run, "a.nd2");
      const locked = await seedFile(run, "b.nd2");
      const results = [
        result(missing.id, "not_found", dryRun),
        result(locked.id, "kept", dryRun),
      ];

      await reportResults(instrument, results);

      for (const before of [missing, locked]) {
        expect(await readFile(before.id)).toEqual({
          ...before,
          localCheckedVersion: 7,
        });
      }
      expect(await outcomeEvents(instrument)).toEqual([
        {
          eventType: "local_files_kept",
          message:
            "Dry run: 2 files (0.2 KB) in 1 run wouldn't be deleted from the instrument PC: 1 open in another program, 1 not found on the PC",
          details: {
            kind: "local_files_kept",
            mode: "dry_run",
            dry_run: true,
            policy_version: 7,
            file_count: 2,
            run_count: 1,
            size_bytes: 200,
            reasons: { locked: 1, not_found: 1 },
          },
        },
      ]);

      // Not counted twice, and not listed again.
      await reportResults(instrument, results);
      expect(await countedFiles(instrument.watcherId)).toMatchObject({
        kept: 2,
      });
      expect(await listedIds(instrument)).toEqual([]);
    }
  );

  it("isn't counted once the version has changed", async () => {
    const instrument = await seedInstrument(token, {
      mode: "dry_run",
      version: 8,
    });
    const file = await seedFile(await seedRun(instrument), "a.nd2");

    expect(
      await reportResults(instrument, [result(file.id, "not_found", dryRun)])
    ).toEqual([file.id]);

    expect(await readFile(file.id)).toEqual(file);
    expect(await outcomeEvents(instrument)).toEqual([]);
  });

  it.each([
    ["in another folder", {}, { watch_directory: "E:\\Moved" }],
    [
      "that is gone already",
      { localState: "deleted" as const, localStateAt: daysAgo(1) },
      {},
    ],
  ])("doesn't count a file %s as not found", async (_, values, overrides) => {
    const instrument = await seedInstrument(token, { mode: "dry_run" });
    const file = await seedFile(await seedRun(instrument), "a.nd2", values);

    expect(
      await reportResults(instrument, [
        result(file.id, "not_found", { ...dryRun, ...overrides }),
      ])
    ).toEqual([file.id]);

    expect(await readFile(file.id)).toEqual(file);
    expect(await outcomeEvents(instrument)).toEqual([]);
  });

  it("checks each kept file once, and leaves it as it was kept", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    const kept = { localState: "kept", localStateAt: daysAgo(2) } as const;
    const seeded = [
      await seedFile(run, "read-only.nd2", {
        ...kept,
        localCheckedVersion: 7,
        localKeptReason: "read_only",
      }),
      await seedFile(run, "retry-passed.nd2", {
        ...kept,
        localKeptReason: "locked",
        localRetryAfter: daysAgo(1),
      }),
      await seedFile(run, "retry-later.nd2", {
        ...kept,
        localKeptReason: "locked",
        localRetryAfter: daysAgo(-0.5),
      }),
    ];
    await setPolicy(instrument.id, {
      mode: "dry_run",
      updatedAt: new Date(),
      version: 8,
    });
    expect(await listedIds(instrument)).toEqual(seeded.map((file) => file.id));

    await reportResults(
      instrument,
      seeded.map((file) =>
        result(file.id, "kept", { ...dryRun, policy_version: 8 })
      )
    );

    for (const before of seeded) {
      expect(await readFile(before.id)).toEqual({
        ...before,
        localCheckedVersion: 8,
      });
    }
    expect(await countedFiles(instrument.watcherId)).toMatchObject({ kept: 3 });
    // Also not the one whose retry time has passed, which no dry run can move.
    expect(await listedIds(instrument)).toEqual([]);
  });

  it("can't have deleted anything", async () => {
    const instrument = await seedInstrument(token, { mode: "dry_run" });
    const file = await seedConfirmed(await seedRun(instrument));

    await reportResults(instrument, [result(file.id, "deleted", dryRun)]);

    expect((await readFile(file.id)).localState).toBeNull();
    expect(await readEvents(instrument.watcherId, "error")).toHaveLength(1);
  });
});

describe("a batch", () => {
  it("holds at most 100 results, and may be empty", async () => {
    const instrument = await seedInstrument(token);
    const res = await postToWatcher(instrument, "results", {
      results: Array.from({ length: 101 }, (_, i) =>
        result(i + 1, "not_found")
      ),
    });
    expect(res.status).toBe(400);
    expect(await reportResults(instrument, [])).toEqual([]);
  });

  it("isn't acknowledged for a watcher older than 1.6.0", async () => {
    const instrument = await seedInstrument(token);
    const file = await seedConfirmed(await seedRun(instrument));

    const res = await postToWatcher(
      instrument,
      "results",
      { results: [result(file.id, "deleted")] },
      { [WATCHER_VERSION_HEADER]: "1.5.0" }
    );

    expect(await res.json()).toEqual({ acknowledged: [] });
    expect((await readFile(file.id)).localState).toBeNull();
  });
});

// Watcher 1.6.0 doesn't report a file it deleted itself as an upload it gave up
// on. If one ever does, the report must not touch the file.
describe("an upload failure reported for an uploaded file", () => {
  it.each([
    ["was deleted from the PC", { localState: "deleted" as const }],
    ["is still on the PC", { localState: null }],
  ])("changes nothing when the file %s", async (_, values) => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    const requestedAt = daysAgo(40);
    const file = await seedFile(run, "a.nd2", {
      ...values,
      localConfirmedAt: new Date(),
      localStateAt: new Date(),
      status: "uploaded",
      uploadRequestedAt: requestedAt,
    });

    const res = await api(
      `/api/v1/watchers/${instrument.watcherId}/upload-failures`,
      {
        method: "POST",
        token,
        body: {
          files: [
            {
              file_id: file.id,
              requested_at: requestedAt.toISOString(),
              reason: "file_missing",
            },
            {
              run_id: run.runId,
              relative_path: file.relativePath,
              reason: "file_missing",
            },
          ],
        },
      }
    );

    expect(await res.json()).toEqual({ failed: 0, skipped: 2 });
    expect(await readFile(file.id)).toEqual(file);
    expect(await readEvents(instrument.watcherId, "uploads_failed")).toEqual(
      []
    );
  });
});
