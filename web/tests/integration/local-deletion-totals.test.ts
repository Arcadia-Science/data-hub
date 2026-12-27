import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { watcherEventsListResponse } from "@/lib/api/openapi";
import { instrumentRuns, watcherEvents, watchers } from "@/lib/db/schema";
import { api, closeTestDb, getTestDb, resetDb, seedTestUser } from "./helpers";
import {
  confirmBody,
  countedFiles,
  daysAgo,
  type FileRecord,
  type Fingerprint,
  putObject,
  readEventRows,
  readEvents,
  registerWatcher,
  reportResults,
  requestConfirm,
  result,
  seedFile,
  seedInstrument,
  seedRun,
  setPolicy,
  type TestInstrument,
  type TestRun,
} from "./local-deletion-fixtures";

// The events that count files deleted from, or left on, an instrument PC are
// running totals. However many files there are, and however the watcher splits
// its reports, a watcher has few of them, and they add up to what it reported.

let token = "";

beforeAll(async () => {
  await resetDb();
  ({ token } = await seedTestUser());
});

afterAll(async () => {
  await closeTestDb();
});

const TOTALS = ["local_files_deleted", "local_files_kept"] as const;

const totalDetails = async (instrument: TestInstrument) =>
  (await readEvents(instrument.watcherId, ...TOTALS)).map(
    (event) => event.details
  );

async function seedFiles(
  run: TestRun,
  count: number,
  values: Parameters<typeof seedFile>[2] = {}
): Promise<FileRecord[]> {
  const seeded: FileRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    seeded.push(await seedFile(run, `${i}.nd2`, values));
  }
  return seeded;
}

describe("a dry run", () => {
  const dryRun = { dry_run: true };

  // Files whose copy in S3 is the same, so a dry run would delete them.
  async function seedDeletable(run: TestRun, count: number) {
    const seeded = await seedFiles(run, count);
    let local: Fingerprint | undefined;
    for (const file of seeded) {
      local = await putObject(file, "the same bytes");
    }
    return { files: seeded, local: local as Fingerprint };
  }

  it("has one event for each outcome, over every run and request", async () => {
    const instrument = await seedInstrument(token, { mode: "dry_run" });
    const runs = [
      await seedRun(instrument),
      await seedRun(instrument),
      await seedRun(instrument),
    ];
    const seeded = [
      await seedDeletable(runs[0], 6),
      await seedDeletable(runs[1], 6),
      await seedDeletable(runs[2], 6),
    ];
    const check = (run: number, file: number, body = {}) =>
      requestConfirm(
        instrument,
        seeded[run].files[file].id,
        confirmBody(seeded[run].local, body)
      );

    // Back and forth between two runs, so each is met again after the other.
    for (let i = 0; i < 4; i += 1) {
      await check(0, i);
      await check(1, i);
    }
    // One file is no longer the same, and the rest are reported.
    await check(1, 4, { size_bytes: 1 });
    await reportResults(instrument, [
      result(seeded[1].files[5].id, "not_found", dryRun),
      result(seeded[2].files[0].id, "not_found", dryRun),
      result(seeded[2].files[1].id, "kept", dryRun),
    ]);
    await reportResults(instrument, [
      result(seeded[2].files[2].id, "kept", dryRun),
    ]);

    expect(await readEvents(instrument.watcherId, ...TOTALS)).toEqual([
      {
        eventType: "local_files_deleted",
        message:
          "Dry run: 8 files (0.8 KB) in 2 runs would be deleted from the instrument PC",
        details: {
          kind: "local_files_deleted",
          mode: "dry_run",
          dry_run: true,
          policy_version: 7,
          file_count: 8,
          run_count: 2,
          size_bytes: 800,
        },
      },
      {
        eventType: "local_files_kept",
        message:
          "Dry run: 5 files (0.5 KB) in 2 runs wouldn't be deleted from the instrument PC: 2 open in another program, 2 not found on the PC, 1 changed since the upload",
        details: {
          kind: "local_files_kept",
          mode: "dry_run",
          dry_run: true,
          policy_version: 7,
          file_count: 5,
          run_count: 2,
          size_bytes: 500,
          reasons: { changed: 1, not_found: 2, locked: 2 },
        },
      },
    ]);
  });

  it("starts over with a new version, and with a new watcher", async () => {
    const instrument = await seedInstrument(token, { mode: "dry_run" });
    const run = await seedRun(instrument);
    const seeded = await seedFiles(run, 3);
    const report = (watcher: TestInstrument, fileIndex: number, version = 7) =>
      reportResults(watcher, [
        result(seeded[fileIndex].id, "not_found", {
          ...dryRun,
          policy_version: version,
        }),
      ]);
    await report(instrument, 0);
    await report(instrument, 1);
    await setPolicy(instrument.id, { version: 8 });
    await report(instrument, 0, 8);

    expect(await totalDetails(instrument)).toMatchObject([
      { policy_version: 7, file_count: 2, run_count: 1 },
      { policy_version: 8, file_count: 1, run_count: 1 },
    ]);

    // The new watcher's events are its own. The run was counted under this
    // version, so the two watchers' runs still add up to one.
    await getTestDb()
      .update(watchers)
      .set({ deletedAt: new Date() })
      .where(eq(watchers.id, instrument.watcherId));
    const replaced = {
      ...instrument,
      watcherId: await registerWatcher(token, instrument.id),
    };
    await report(replaced, 1, 8);
    expect(await totalDetails(replaced)).toMatchObject([
      { policy_version: 8, file_count: 1, run_count: 0 },
    ]);
  });

  it("leaves the run's Last Updated alone", async () => {
    const instrument = await seedInstrument(token, { mode: "dry_run" });
    const run = await seedRun(instrument);
    const [file] = await seedFiles(run, 1);
    const readRun = async () => {
      const [row] = await getTestDb()
        .select()
        .from(instrumentRuns)
        .where(eq(instrumentRuns.id, run.id));
      return row;
    };
    const before = await readRun();

    await reportResults(instrument, [result(file.id, "not_found", dryRun)]);

    expect(await readRun()).toEqual({ ...before, localWouldKeepVersion: 7 });
  });
});

describe("deleting", () => {
  it("has one event per run for each outcome, whatever the batches", async () => {
    const instrument = await seedInstrument(token);
    const first = await seedRun(instrument);
    const second = await seedRun(instrument);
    const go = { localConfirmedAt: new Date() };
    const firstFiles = await seedFiles(first, 12, go);
    const secondFiles = await seedFiles(second, 5, go);

    // One at a time, as the watcher does.
    for (const file of firstFiles.slice(0, 9)) {
      await reportResults(instrument, [result(file.id, "deleted")]);
    }
    await reportResults(instrument, [
      result(firstFiles[9].id, "deleted"),
      result(firstFiles[10].id, "kept"),
      result(secondFiles[0].id, "deleted"),
      result(secondFiles[1].id, "deleted"),
    ]);
    await reportResults(instrument, [
      result(firstFiles[11].id, "kept", { reason: "read_only" }),
      result(secondFiles[2].id, "deleted"),
    ]);

    const events = await readEvents(instrument.watcherId, ...TOTALS);
    expect(events).toHaveLength(3);
    expect(events).toEqual(
      expect.arrayContaining([
        {
          eventType: "local_files_deleted",
          message: `Deleted 10 files (1.0 KB) of run ${first.runId} from the instrument PC`,
          details: {
            kind: "local_files_deleted",
            mode: "delete",
            dry_run: false,
            policy_version: 7,
            run_id: first.runId,
            file_count: 10,
            size_bytes: 1000,
          },
        },
        {
          eventType: "local_files_kept",
          message: `Didn't delete 2 files (0.2 KB) of run ${first.runId} from the instrument PC: 1 open in another program, 1 marked read-only`,
          details: {
            kind: "local_files_kept",
            mode: "delete",
            dry_run: false,
            policy_version: 7,
            run_id: first.runId,
            file_count: 2,
            size_bytes: 200,
            reasons: { locked: 1, read_only: 1 },
          },
        },
        {
          eventType: "local_files_deleted",
          message: `Deleted 3 files (0.3 KB) of run ${second.runId} from the instrument PC`,
          details: expect.objectContaining({
            run_id: second.runId,
            file_count: 3,
          }),
        },
      ])
    );
    expect(await countedFiles(instrument.watcherId)).toEqual({
      bytes: 1500,
      deleted: 13,
      kept: 2,
    });
  });

  it("counts a late result under the version it was given for", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    const seeded = await seedFiles(run, 2, { localConfirmedAt: new Date() });
    await setPolicy(instrument.id, { version: 8 });

    await reportResults(instrument, [
      result(seeded[0].id, "deleted"),
      result(seeded[1].id, "deleted", { policy_version: 8 }),
    ]);

    expect(await totalDetails(instrument)).toMatchObject([
      { policy_version: 7, file_count: 1 },
      { policy_version: 8, file_count: 1 },
    ]);
  });
});

describe("the errors", () => {
  it("are one per run for files S3 couldn't confirm", async () => {
    const instrument = await seedInstrument(token);
    const first = await seedRun(instrument);
    const second = await seedRun(instrument);
    const seeded = await seedFiles(first, 5);
    const [other] = await seedFiles(second, 1);
    // None of them has an object in S3.
    for (const file of [...seeded, other]) {
      const answer = await requestConfirm(
        instrument,
        file.id,
        confirmBody({ crc64nvme: "AAAAAAAAAAA=", size_bytes: 1 })
      );
      expect(answer.reason).toBe("s3_unverified");
    }

    expect(await readEvents(instrument.watcherId, "error")).toEqual([
      {
        eventType: "error",
        message: `Data Hub couldn't confirm its own copies of 5 files of run ${first.runId}, so they stay on the instrument PC`,
        details: {
          kind: "local_file_not_confirmed",
          policy_version: 7,
          run_id: first.runId,
          file_count: 5,
          examples: seeded.slice(0, 3).map((file) => file.relativePath),
        },
      },
      {
        eventType: "error",
        message: `Data Hub couldn't confirm its own copy of ${other.relativePath}, so it stays on the instrument PC`,
        details: expect.objectContaining({
          run_id: second.runId,
          file_count: 1,
          examples: [other.relativePath],
        }),
      },
    ]);
    expect(await countedFiles(instrument.watcherId)).toMatchObject({ kept: 6 });
  });

  it("are one per run for deletions nobody approved", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    const seeded = await seedFiles(run, 5);
    await reportResults(instrument, [
      result(seeded[0].id, "deleted"),
      result(seeded[0].id, "deleted"),
      result(seeded[1].id, "deleted"),
    ]);
    for (const file of seeded.slice(2)) {
      await reportResults(instrument, [result(file.id, "deleted")]);
    }

    expect(await readEvents(instrument.watcherId, "error")).toEqual([
      {
        eventType: "error",
        message: `The watcher says it deleted 5 files of run ${run.runId} from the instrument PC, but Data Hub hadn't confirmed that it could`,
        details: {
          kind: "local_deletion_without_go",
          policy_version: 7,
          run_id: run.runId,
          file_count: 5,
          examples: seeded.slice(0, 3).map((file) => file.relativePath),
        },
      },
    ]);
  });
});

describe("a total in the event log", () => {
  it("moves to the time it last went up, and keeps its ID", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    const seeded = await seedFiles(run, 2, { localConfirmedAt: new Date() });
    await reportResults(instrument, [result(seeded[0].id, "deleted")]);
    const [first] = await readEventRows(instrument.watcherId, ...TOTALS);
    await getTestDb()
      .update(watcherEvents)
      .set({ timestamp: daysAgo(3) })
      .where(eq(watcherEvents.id, first.id));
    await getTestDb()
      .insert(watcherEvents)
      .values({
        watcherId: instrument.watcherId,
        eventType: "watcher_started",
        message: "Watcher started",
        timestamp: daysAgo(1),
      });
    // What a reader that looks back two days sees, newest first.
    const recent = async () => {
      const res = await api(
        `/api/v1/watchers/${instrument.watcherId}/events?since=${daysAgo(2).toISOString()}`,
        { token }
      );
      return watcherEventsListResponse
        .parse(await res.json())
        .data.map((event) => event.id);
    };
    const [started] = await recent();
    expect(await recent()).toEqual([started]);

    await reportResults(instrument, [result(seeded[1].id, "deleted")]);

    expect(await recent()).toEqual([first.id, started]);
    const [last] = await readEventRows(instrument.watcherId, ...TOTALS);
    expect(last).toMatchObject({ id: first.id, createdAt: first.createdAt });
    expect(last.timestamp.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });
});

describe("requests that arrive together", () => {
  it("add up in one event when they report different files of a run", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    const seeded = await seedFiles(run, 24, { localConfirmedAt: new Date() });

    await Promise.all(
      seeded.map((file) =>
        reportResults(instrument, [result(file.id, "deleted")])
      )
    );

    expect(await totalDetails(instrument)).toMatchObject([
      { file_count: 24, size_bytes: 2400 },
    ]);
  });

  it("count each run and file of a dry run once", async () => {
    const instrument = await seedInstrument(token, { mode: "dry_run" });
    const seeded: FileRecord[] = [];
    for (let i = 0; i < 3; i += 1) {
      seeded.push(...(await seedFiles(await seedRun(instrument), 6)));
    }
    const report = (file: FileRecord) =>
      reportResults(instrument, [
        result(file.id, "not_found", { dry_run: true }),
      ]);

    // Two watcher processes that go through the same files.
    await Promise.all([
      ...seeded.map(report),
      ...[...seeded].reverse().map(report),
    ]);

    expect(await totalDetails(instrument)).toMatchObject([
      { file_count: 18, reasons: { not_found: 18 }, run_count: 3 },
    ]);
  });
});
