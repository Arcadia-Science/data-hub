import {
  type HeadObjectCommandOutput,
  NotFound,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { eq } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { confirmLocalDeletion } from "@/lib/api/local-deletion/confirm";
import { WATCHER_VERSION_HEADER } from "@/lib/api/watcher-compat";
import { files, instruments } from "@/lib/db/schema";
import { closeTestDb, getTestDb, resetDb, seedTestUser } from "./helpers";
import {
  breakObject,
  confirmBody,
  countedFiles,
  daysAgo,
  type FileRecord,
  type Fingerprint,
  fingerprint,
  postToWatcher,
  putObject,
  readEvents,
  readFile,
  requestConfirm,
  requestList,
  STORED_FOLDER,
  seedFile,
  seedInstrument,
  seedRun,
  seedWaitingFile,
  setPolicy,
  type TestInstrument,
  updateFile,
  waitForLockWait,
} from "./local-deletion-fixtures";

// The check before each deletion
// (POST /watchers/:id/local-deletions/:fileId/confirm). A go is the only thing
// that lets a watcher delete a file, so every way to a no-go has a test.

const GO = { go: true, dry_run: false, reason: null };
const DAY_MS = 24 * 60 * 60 * 1000;

type Tx = Parameters<
  Parameters<ReturnType<typeof getTestDb>["transaction"]>[0]
>[0];

let token = "";

beforeAll(async () => {
  await resetDb();
  ({ token } = await seedTestUser());
});

afterAll(async () => {
  await closeTestDb();
});

interface Confirmable {
  file: FileRecord;
  instrument: TestInstrument;
  /** The size and checksum of the file, on the PC and in S3. */
  local: Fingerprint;
}

// A file that is due, whose copy on the PC is the same as its object in S3.
async function seedConfirmable(
  policy: Parameters<typeof seedInstrument>[1] = {}
): Promise<Confirmable> {
  const instrument = await seedInstrument(token, policy);
  const file = await seedFile(await seedRun(instrument), "a.nd2");
  const local = await putObject(file, "the same bytes");
  return { file, instrument, local };
}

// What a confirm may change about a file.
function localColumns(file: FileRecord) {
  return {
    localCheckedVersion: file.localCheckedVersion,
    localConfirmedAt: file.localConfirmedAt,
    localKeptReason: file.localKeptReason,
    localRetryAfter: file.localRetryAfter,
    localState: file.localState,
    localStateAt: file.localStateAt,
  };
}

const outcomeEvents = (instrument: TestInstrument) =>
  readEvents(instrument.watcherId, "local_files_deleted", "local_files_kept");

async function expectNothingRecorded({ file, instrument }: Confirmable) {
  expect(localColumns(await readFile(file.id))).toEqual(localColumns(file));
  expect(
    await readEvents(
      instrument.watcherId,
      "local_files_deleted",
      "local_files_kept",
      "error"
    )
  ).toEqual([]);
}

describe("a go", () => {
  it("is given when the size and checksum equal S3's, and is remembered", async () => {
    const { file, instrument, local } = await seedConfirmable();

    expect(
      await requestConfirm(instrument, file.id, confirmBody(local))
    ).toEqual(GO);

    const after = await readFile(file.id);
    // The state waits for the watcher's result.
    expect(after.localState).toBeNull();
    expect(after.localConfirmedAt?.getTime()).toBeGreaterThan(
      Date.now() - 60_000
    );
    expect(await outcomeEvents(instrument)).toEqual([]);
  });

  it("is given for a kept file that may be tried again", async () => {
    const { file, instrument, local } = await seedConfirmable();
    await updateFile(file.id, {
      localKeptReason: "locked",
      localRetryAfter: daysAgo(1),
      localState: "kept",
      localStateAt: daysAgo(2),
    });

    expect(
      await requestConfirm(instrument, file.id, confirmBody(local))
    ).toEqual(GO);
    expect((await readFile(file.id)).localState).toBe("kept");
  });
});

// Safety rule 2.
describe("a file that isn't the same as its object in S3", () => {
  it.each([
    ["checksum", { crc64nvme: "AAAAAAAAAAA=" }],
    ["size", { size_bytes: 15 }],
  ])("is kept as changed when the %s differs", async (_, difference) => {
    const { file, instrument, local } = await seedConfirmable();

    expect(
      await requestConfirm(
        instrument,
        file.id,
        confirmBody({ ...local, ...difference })
      )
    ).toEqual({ go: false, dry_run: false, reason: "changed" });

    const after = await readFile(file.id);
    expect(after).toMatchObject({
      localCheckedVersion: 7,
      localConfirmedAt: null,
      localKeptReason: "changed",
      localRetryAfter: null,
      localState: "kept",
    });
    const [event, ...others] = await outcomeEvents(instrument);
    expect(others).toEqual([]);
    expect(event).toMatchObject({
      eventType: "local_files_kept",
      details: {
        mode: "delete",
        dry_run: false,
        policy_version: 7,
        file_count: 1,
        size_bytes: 100,
        reasons: { changed: 1 },
      },
    });
    // It isn't tried again under this version.
    expect((await requestList(instrument)).files).toEqual([]);
  });

  it("gets one more try under each new version, and is counted once", async () => {
    const { file, instrument, local } = await seedConfirmable();
    const changed = { ...local, crc64nvme: "AAAAAAAAAAA=" };
    const listed = async () =>
      (await requestList(instrument)).files.map((item) => item.file_id);
    await requestConfirm(instrument, file.id, confirmBody(changed));
    const kept = await readFile(file.id);
    const counted = await outcomeEvents(instrument);

    await setPolicy(instrument.id, { updatedAt: new Date(), version: 8 });
    expect(await listed()).toEqual([file.id]);
    expect(
      await requestConfirm(
        instrument,
        file.id,
        confirmBody(changed, { policy_version: 8 })
      )
    ).toEqual({ go: false, dry_run: false, reason: "changed" });
    expect(await readFile(file.id)).toEqual({
      ...kept,
      localCheckedVersion: 8,
    });
    expect(await outcomeEvents(instrument)).toEqual(counted);
    expect(await listed()).toEqual([]);

    // Someone put the uploaded file back.
    await setPolicy(instrument.id, { updatedAt: new Date(), version: 9 });
    expect(await listed()).toEqual([file.id]);
    expect(
      await requestConfirm(
        instrument,
        file.id,
        confirmBody(local, { policy_version: 9 })
      )
    ).toEqual(GO);
  });

  it("is kept when S3 has no object, and is tried again a day later", async () => {
    const instrument = await seedInstrument(token);
    const file = await seedFile(await seedRun(instrument), "missing.nd2");

    const askedAt = Date.now();
    expect(
      await requestConfirm(
        instrument,
        file.id,
        confirmBody(await fingerprint("bytes"))
      )
    ).toEqual({ go: false, dry_run: false, reason: "s3_unverified" });
    const answeredAt = Date.now();

    const after = await readFile(file.id);
    expect(after).toMatchObject({
      localConfirmedAt: null,
      localKeptReason: "s3_unverified",
      localState: "kept",
    });
    // A day after the moment of the check.
    const retryAt = after.localRetryAfter?.getTime() ?? 0;
    expect(retryAt).toBeGreaterThanOrEqual(askedAt + DAY_MS);
    expect(retryAt).toBeLessThanOrEqual(answeredAt + DAY_MS);
    expect((await outcomeEvents(instrument))[0].details).toMatchObject({
      reasons: { s3_unverified: 1 },
    });
    const errors = await readEvents(instrument.watcherId, "error");
    expect(errors).toHaveLength(1);
    expect(errors[0].details).toMatchObject({
      kind: "local_file_not_confirmed",
      file_count: 1,
      examples: [file.relativePath],
    });

    // Still missing a day later: put off again, and not counted again.
    await updateFile(file.id, { localRetryAfter: daysAgo(0) });
    await requestConfirm(
      instrument,
      file.id,
      confirmBody(await fingerprint("bytes"))
    );
    const again = await readFile(file.id);
    expect(again.localRetryAfter?.getTime()).toBeGreaterThan(Date.now());
    expect(again.localStateAt).toEqual(after.localStateAt);
    expect(await countedFiles(instrument.watcherId)).toMatchObject({ kept: 1 });
    expect(await readEvents(instrument.watcherId, "error")).toEqual(errors);
  });

  it("answers 503 and records nothing when S3 fails", async () => {
    const seeded = await seedConfirmable();
    await breakObject(seeded.file);

    const res = await postToWatcher(
      seeded.instrument,
      `${seeded.file.id}/confirm`,
      confirmBody(seeded.local)
    );

    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("60");
    await expectNothingRecorded(seeded);
    // It is listed again.
    expect((await requestList(seeded.instrument)).files).toHaveLength(1);
  });
});

// The stand-in for S3 that the test server uses always has a checksum and never
// refuses, so these run the check in this process with S3's answers faked.
describe("what S3 answers", () => {
  let send: MockInstance;

  beforeEach(() => {
    send = vi.spyOn(S3Client.prototype, "send");
  });

  afterEach(() => {
    send.mockRestore();
  });

  const answerWith = (output: Partial<HeadObjectCommandOutput>) =>
    send.mockResolvedValue(output);

  const s3Error = (httpStatusCode: number) =>
    new S3ServiceException({
      $fault: httpStatusCode >= 500 ? "server" : "client",
      $metadata: { httpStatusCode },
      message: "from the test",
      name: "TestError",
    });

  function confirm({ file, instrument, local }: Confirmable, dryRun = false) {
    return confirmLocalDeletion(
      { id: instrument.watcherId, instrumentId: instrument.id },
      file.id,
      {
        crc64nvme: local.crc64nvme,
        dryRun,
        folder: STORED_FOLDER,
        policyVersion: 7,
        sizeBytes: local.size_bytes,
      }
    );
  }

  it("is asked for during the request, with its checksum", async () => {
    const seeded = await seedConfirmable();
    answerWith({
      ChecksumCRC64NVME: seeded.local.crc64nvme,
      ContentLength: seeded.local.size_bytes,
    });

    expect(await confirm(seeded)).toEqual({
      dryRun: false,
      go: true,
      reason: null,
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].input).toEqual({
      Bucket: seeded.file.s3Bucket,
      ChecksumMode: "ENABLED",
      Key: seeded.file.s3Key,
    });
  });

  it.each([
    ["refuses with 403", () => send.mockRejectedValue(s3Error(403))],
    [
      "has no such object",
      () =>
        send.mockRejectedValue(
          new NotFound({ $metadata: {}, message: "from the test" })
        ),
    ],
  ])("keeps the file for a day when S3 %s", async (_, answer) => {
    const seeded = await seedConfirmable();
    answer();

    expect(await confirm(seeded)).toEqual({
      dryRun: false,
      go: false,
      reason: "s3_unverified",
    });
    expect(await readFile(seeded.file.id)).toMatchObject({
      localCheckedVersion: null,
      localConfirmedAt: null,
      localKeptReason: "s3_unverified",
      localRetryAfter: expect.any(Date),
      localState: "kept",
    });
    expect((await outcomeEvents(seeded.instrument))[0].details).toMatchObject({
      reasons: { s3_unverified: 1 },
    });
  });

  // Reading the file every day would never settle this.
  it("keeps the file until the setting changes when S3 has no checksum for it", async () => {
    const seeded = await seedConfirmable();
    const { file, instrument } = seeded;
    answerWith({ ContentLength: seeded.local.size_bytes });

    expect(await confirm(seeded)).toEqual({
      dryRun: false,
      go: false,
      reason: "s3_unverified",
    });

    const kept = await readFile(file.id);
    expect(kept).toMatchObject({
      localCheckedVersion: 7,
      localConfirmedAt: null,
      localKeptReason: "s3_unverified",
      localRetryAfter: null,
      localState: "kept",
    });
    const [event] = await outcomeEvents(instrument);
    expect(event.details).toMatchObject({ reasons: { s3_no_checksum: 1 } });
    expect(event.message).toContain(
      "without a checksum in Data Hub to compare with"
    );
    expect(await readEvents(instrument.watcherId, "error")).toHaveLength(1);
    expect((await requestList(instrument)).files).toEqual([]);

    await setPolicy(instrument.id, { updatedAt: new Date(), version: 8 });
    expect((await requestList(instrument)).files).toHaveLength(1);
  });

  it("tells an object without a checksum apart in a dry run", async () => {
    const noChecksum = await seedConfirmable();
    answerWith({ ContentLength: noChecksum.local.size_bytes });

    expect(await confirm(noChecksum, true)).toEqual({
      dryRun: true,
      go: false,
      reason: "s3_unverified",
    });

    expect(localColumns(await readFile(noChecksum.file.id))).toEqual({
      ...localColumns(noChecksum.file),
      localCheckedVersion: 7,
    });
    expect(
      (await outcomeEvents(noChecksum.instrument)).map((event) => event.details)
    ).toMatchObject([{ dry_run: true, reasons: { s3_no_checksum: 1 } }]);
  });

  it.each([
    ["fails with 500", s3Error(500)],
    ["is throttling with 503", s3Error(503)],
    ["can't be reached", new TypeError("fetch failed")],
  ])("gives no answer when S3 %s", async (_, error) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const seeded = await seedConfirmable();
    send.mockRejectedValue(error);

    expect(await confirm(seeded)).toBeNull();
    expect(await confirm(seeded, true)).toBeNull();
    await expectNothingRecorded(seeded);
    log.mockRestore();
  });

  it("gives up on S3 after ten seconds", async () => {
    const seeded = await seedConfirmable();
    answerWith({});
    const timeout = vi.spyOn(AbortSignal, "timeout");

    await confirm(seeded);

    expect(timeout).toHaveBeenCalledWith(10_000);
    expect(send.mock.calls[0][1]).toEqual({
      abortSignal: timeout.mock.results[0].value,
    });
    timeout.mockRestore();
  });

  it("isn't asked about a file that is refused anyway", async () => {
    const seeded = await seedConfirmable({ mode: "off" });

    expect(await confirm(seeded)).toMatchObject({ reason: "policy_changed" });
    expect(send).not.toHaveBeenCalled();
  });

  it("gives no go when retention is switched off while S3 answers", async () => {
    const seeded = await seedConfirmable();
    send.mockImplementation(async () => {
      await setPolicy(seeded.instrument.id, { mode: "off", version: 8 });
      return {
        ChecksumCRC64NVME: seeded.local.crc64nvme,
        ContentLength: seeded.local.size_bytes,
      };
    });

    expect(await confirm(seeded)).toEqual({
      dryRun: false,
      go: false,
      reason: "policy_changed",
    });
    await expectNothingRecorded(seeded);
  });

  // The second round of checks holds the setting and the file, so a change that
  // is being saved right then counts. Without that, the check reads what was
  // there before it and gives a go.
  it.each([
    [
      "the setting",
      (tx: Tx, { instrument }: Confirmable) =>
        tx
          .update(instruments)
          .set({ localRetentionMode: "off", localRetentionVersion: 8 })
          .where(eq(instruments.id, instrument.id)),
      '%from "instruments"%for share%',
    ],
    [
      "the file",
      (tx: Tx, { file }: Confirmable) =>
        tx
          .update(files)
          .set({ localState: "deleted", localStateAt: new Date() })
          .where(eq(files.id, file.id)),
      '%from "files"%for update%',
    ],
  ])(
    "waits for a change to %s that is being saved",
    async (_, change, lock) => {
      const seeded = await seedConfirmable();
      answerWith({
        ChecksumCRC64NVME: seeded.local.crc64nvme,
        ContentLength: seeded.local.size_bytes,
      });
      let answer: ReturnType<typeof confirm> | undefined;

      await getTestDb().transaction(async (tx) => {
        await change(tx, seeded);
        answer = confirm(seeded);
        // Saved only once the check waits for it.
        await waitForLockWait(lock);
      });

      expect(await answer).toMatchObject({
        go: false,
        reason: "policy_changed",
      });
      expect((await readFile(seeded.file.id)).localConfirmedAt).toBeNull();
    }
  );

  it("gives no go when another record starts to wait while S3 answers", async () => {
    const seeded = await seedConfirmable();
    const other = await seedRun(seeded.instrument, { quietDays: 2 });
    send.mockImplementation(async () => {
      await seedWaitingFile(other, "a.nd2", {
        relativePath: seeded.file.relativePath,
      });
      return {
        ChecksumCRC64NVME: seeded.local.crc64nvme,
        ContentLength: seeded.local.size_bytes,
      };
    });

    expect(await confirm(seeded)).toMatchObject({
      go: false,
      reason: "waiting_upload",
    });
    await expectNothingRecorded(seeded);
  });
});

// Safety rule 3.
describe("another record at the same path", () => {
  it.each([
    ["detected", {}],
    [
      "upload_requested",
      { status: "upload_requested", uploadRequestedAt: daysAgo(1) },
    ],
    [
      "upload_failed",
      {
        status: "upload_failed",
        uploadFailedAt: daysAgo(1),
        uploadFailureReason: "upload_error",
      },
    ],
  ] as const)("refuses while it is %s", async (_, values) => {
    const seeded = await seedConfirmable();
    const { file, instrument, local } = seeded;
    const other = await seedRun(instrument, { quietDays: 1 });
    await seedWaitingFile(other, "a.nd2", {
      relativePath: file.relativePath,
      ...values,
    });

    expect(
      await requestConfirm(instrument, file.id, confirmBody(local))
    ).toEqual({ go: false, dry_run: false, reason: "waiting_upload" });
    await expectNothingRecorded(seeded);
  });

  // A run folder renamed only in case is a new run to the watcher, and on
  // Windows both paths open the one file.
  it("refuses while its path differs only in case", async () => {
    const seeded = await seedConfirmable();
    const { file, instrument, local } = seeded;
    const other = await seedRun(instrument, { quietDays: 1 });
    await seedWaitingFile(other, "a.nd2", {
      relativePath: file.relativePath?.toUpperCase(),
    });

    expect((await requestList(instrument)).files).toEqual([]);
    expect(
      await requestConfirm(instrument, file.id, confirmBody(local))
    ).toEqual({ go: false, dry_run: false, reason: "waiting_upload" });
    await expectNothingRecorded(seeded);
  });

  it.each([
    ["is dismissed", { deletedAt: new Date() }],
    [
      "is gone from the PC",
      { localState: "not_found", localStateAt: new Date() },
    ],
    ["is at another path", { relativePath: "run_x/other.nd2" }],
    [
      "is uploaded",
      { s3Bucket: "bucket", status: "uploaded", uploadedAt: daysAgo(35) },
    ],
  ] as const)("doesn't matter when it %s", async (_, values) => {
    const { file, instrument, local } = await seedConfirmable();
    const other = await seedRun(instrument, { quietDays: 35 });
    await seedWaitingFile(other, "a.nd2", {
      relativePath: file.relativePath,
      ...values,
    });

    expect(
      await requestConfirm(instrument, file.id, confirmBody(local))
    ).toEqual(GO);
  });

  it("doesn't matter when it is another instrument's", async () => {
    const { file, instrument, local } = await seedConfirmable();
    const other = await seedInstrument(token);
    await seedWaitingFile(await seedRun(other), "a.nd2", {
      relativePath: file.relativePath,
    });

    expect(
      await requestConfirm(instrument, file.id, confirmBody(local))
    ).toEqual(GO);
  });
});

describe("a file that is no longer due", () => {
  const NO_GO = { go: false, dry_run: false, reason: "policy_changed" };

  it.each([
    ["an older version", { policy_version: 6 }],
    ["a later version", { policy_version: 8 }],
  ])("refuses %s of the policy", async (_, overrides) => {
    const seeded = await seedConfirmable();
    expect(
      await requestConfirm(
        seeded.instrument,
        seeded.file.id,
        confirmBody(seeded.local, overrides)
      )
    ).toEqual(NO_GO);
    await expectNothingRecorded(seeded);
  });

  it("refuses when retention is off", async () => {
    const seeded = await seedConfirmable({ mode: "off" });
    expect(
      await requestConfirm(
        seeded.instrument,
        seeded.file.id,
        confirmBody(seeded.local)
      )
    ).toEqual(NO_GO);
    await expectNothingRecorded(seeded);
  });

  it.each([
    ["was dealt with", { localState: "deleted", localStateAt: daysAgo(1) }],
    ["wasn't there", { localState: "not_found", localStateAt: daysAgo(1) }],
    [
      "is kept until the setting changes",
      {
        localCheckedVersion: 7,
        localKeptReason: "changed",
        localState: "kept",
        localStateAt: daysAgo(1),
      },
    ],
    [
      "is kept until later",
      {
        localKeptReason: "locked",
        localRetryAfter: daysAgo(-1),
        localState: "kept",
        localStateAt: daysAgo(1),
      },
    ],
    ["has new activity in its run", { uploadedAt: daysAgo(1) }],
    ["came back to the PC", { localStateAt: daysAgo(1) }],
    ["isn't uploaded", { status: "detected" }],
    ["is a processed file", { category: "processed" }],
    ["wasn't found by a watcher", { detectedAt: null }],
  ] as const)("refuses a file that %s", async (_, values) => {
    const { file, instrument, local } = await seedConfirmable();
    await updateFile(file.id, values);

    expect(
      await requestConfirm(instrument, file.id, confirmBody(local))
    ).toEqual(NO_GO);
    expect((await readFile(file.id)).localConfirmedAt).toBeNull();
  });

  it("refuses another instrument's file and one that doesn't exist", async () => {
    const seeded = await seedConfirmable();
    const other = await seedInstrument(token);

    for (const fileId of [seeded.file.id, 999_999_999]) {
      expect(
        await requestConfirm(other, fileId, confirmBody(seeded.local))
      ).toEqual(NO_GO);
    }
    await expectNothingRecorded(seeded);
  });

  it.each([
    ["another folder", STORED_FOLDER, "E:\\Moved"],
    ["a folder that isn't one", STORED_FOLDER, ""],
    ["a file without a folder", null, "D:\\Lab Data"],
    ["neither side", null, ""],
  ])("refuses %s", async (_, localFolder, watch_directory) => {
    const { file, instrument, local } = await seedConfirmable();
    await updateFile(file.id, { localFolder });

    expect(
      await requestConfirm(
        instrument,
        file.id,
        confirmBody(local, { watch_directory })
      )
    ).toEqual({ go: false, dry_run: false, reason: "folder_mismatch" });
    expect((await readFile(file.id)).localConfirmedAt).toBeNull();
  });

  it("refuses a watcher older than 1.6.0", async () => {
    const seeded = await seedConfirmable();
    for (const headers of [{}, { [WATCHER_VERSION_HEADER]: "1.5.0" }]) {
      expect(
        await requestConfirm(
          seeded.instrument,
          seeded.file.id,
          confirmBody(seeded.local),
          headers as Record<string, string>
        )
      ).toEqual(NO_GO);
    }
    await expectNothingRecorded(seeded);
  });
});

// Safety rule 6.
describe("a dry run", () => {
  const byMode = ["dry_run", {}] as const;
  const byWatcher = [
    "delete",
    { dry_run: true, dry_run_reason: "environment" },
  ] as const;

  it.each([byMode, byWatcher])(
    "in mode %s counts what would be deleted, and gives no go",
    async (mode, overrides) => {
      const { file, instrument, local } = await seedConfirmable({ mode });

      expect(
        await requestConfirm(instrument, file.id, confirmBody(local, overrides))
      ).toEqual({ go: false, dry_run: true, reason: "dry_run" });

      // Only the tally changed.
      expect(localColumns(await readFile(file.id))).toEqual({
        ...localColumns(file),
        localCheckedVersion: 7,
      });
      const events = await outcomeEvents(instrument);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        eventType: "local_files_deleted",
        details: {
          mode: "dry_run",
          dry_run: true,
          policy_version: 7,
          file_count: 1,
          run_count: 1,
          size_bytes: 100,
        },
      });

      // A second watcher process, or a repeat, isn't counted.
      await requestConfirm(instrument, file.id, confirmBody(local, overrides));
      expect(await outcomeEvents(instrument)).toEqual(events);
      expect((await requestList(instrument)).files).toEqual([]);
    }
  );

  it.each([byMode, byWatcher])(
    "in mode %s counts what would be kept, and changes no state",
    async (mode, overrides) => {
      const { file, instrument, local } = await seedConfirmable({ mode });
      const missing = await seedFile(await seedRun(instrument), "gone.nd2");

      expect(
        await requestConfirm(
          instrument,
          file.id,
          confirmBody({ ...local, size_bytes: 1 }, overrides)
        )
      ).toEqual({ go: false, dry_run: true, reason: "changed" });
      expect(
        await requestConfirm(
          instrument,
          missing.id,
          confirmBody(local, overrides)
        )
      ).toEqual({ go: false, dry_run: true, reason: "s3_unverified" });

      for (const before of [file, missing]) {
        expect(localColumns(await readFile(before.id))).toEqual({
          ...localColumns(before),
          localCheckedVersion: 7,
        });
      }
      const events = await outcomeEvents(instrument);
      expect(events.map((event) => event.details)).toMatchObject([
        {
          dry_run: true,
          file_count: 2,
          reasons: { changed: 1, s3_unverified: 1 },
          run_count: 2,
        },
      ]);
      expect(await readEvents(instrument.watcherId, "error")).toEqual([]);
    }
  );

  it("starts a new count with a new version", async () => {
    const { file, instrument, local } = await seedConfirmable({
      mode: "dry_run",
    });
    await requestConfirm(instrument, file.id, confirmBody(local));
    await setPolicy(instrument.id, { version: 8 });

    await requestConfirm(
      instrument,
      file.id,
      confirmBody(local, { policy_version: 8 })
    );

    const events = await outcomeEvents(instrument);
    expect(events.map((event) => event.details)).toMatchObject([
      { policy_version: 7, file_count: 1, run_count: 1 },
      { policy_version: 8, file_count: 1, run_count: 1 },
    ]);
  });
});

describe("why a watcher only does dry runs", () => {
  async function storedReason(watcherId: string) {
    const row = await getTestDb().query.watchers.findFirst({
      columns: { localDryRunReason: true },
      where: (watcher) => eq(watcher.id, watcherId),
    });
    return row?.localDryRunReason;
  }

  it("is stored with a confirm, and cleared by one that gives no reason", async () => {
    const { file, instrument, local } = await seedConfirmable();
    expect(await storedReason(instrument.watcherId)).toBeNull();

    await requestConfirm(
      instrument,
      file.id,
      confirmBody(local, { dry_run: true, dry_run_reason: "environment" })
    );
    expect(await storedReason(instrument.watcherId)).toBe("environment");

    await requestConfirm(instrument, file.id, confirmBody(local));
    expect(await storedReason(instrument.watcherId)).toBeNull();
  });
});

// The watcher asks for a new list at once after `policy_changed`, and hashes a
// file again whenever it is listed. So a file that the confirm refuses must not
// be on the next list, or it would come back forever and hold up the rest.
describe("the list and the confirm", () => {
  it("agree on every file while nothing changes", async () => {
    const instrument = await seedInstrument(token);
    // Its older files were given a folder before, so an unknown one stays.
    await requestList(instrument);
    const quiet = await seedRun(instrument);
    const deletedRun = await seedRun(instrument, { deletedAt: new Date() });
    const active = await seedRun(instrument, { quietDays: 29 });
    const returned = await seedRun(instrument);
    const at = daysAgo(2);
    const kept = { localState: "kept", localStateAt: at } as const;

    const listable = [
      await seedFile(quiet, "due.nd2"),
      await seedFile(quiet, "uploaded.nd2", { status: "uploaded" }),
      await seedFile(quiet, "dismissed.nd2", { deletedAt: at }),
      await seedFile(quiet, "retry.nd2", {
        ...kept,
        localKeptReason: "locked",
        localRetryAfter: daysAgo(1),
      }),
      await seedFile(quiet, "earlier-dry-run.nd2", { localCheckedVersion: 6 }),
      await seedFile(deletedRun, "deleted-run.nd2"),
    ];
    const blocked = await seedFile(quiet, "waiting.nd2");
    await seedWaitingFile(active, "waiting.nd2", {
      relativePath: blocked.relativePath,
    });
    const refused = [
      blocked,
      await seedFile(quiet, "moved.nd2", { localFolder: "e:\\earlier" }),
      await seedFile(quiet, "unknown.nd2", { localFolder: null }),
      await seedFile(quiet, "gone.nd2", {
        localState: "deleted",
        localStateAt: at,
      }),
      await seedFile(quiet, "missing.nd2", {
        localState: "not_found",
        localStateAt: at,
      }),
      await seedFile(quiet, "changed.nd2", {
        ...kept,
        localCheckedVersion: 7,
        localKeptReason: "changed",
      }),
      await seedFile(quiet, "later.nd2", {
        ...kept,
        localKeptReason: "locked",
        localRetryAfter: daysAgo(-1),
      }),
      await seedWaitingFile(quiet, "not-uploaded.nd2", {
        localFolder: STORED_FOLDER,
      }),
      await seedFile(quiet, "plot.png", { category: "processed" }),
      await seedFile(quiet, "lambda.csv", { detectedAt: null }),
      await seedFile(active, "recent.nd2"),
      await seedFile(returned, "back.nd2", { localStateAt: at }),
      await seedFile(returned, "beside-it.nd2"),
      await seedFile(await seedRun(await seedInstrument(token)), "other.nd2"),
    ];

    const { files: listed } = await requestList(instrument);
    expect(listed.map((file) => file.file_id).sort()).toEqual(
      listable.map((file) => file.id).sort()
    );

    // None of them has an object, so `s3_unverified` means that everything
    // before the comparison with S3 passed.
    const body = confirmBody(await fingerprint("bytes"));
    const reasons = async (seeded: FileRecord[]) => {
      const found: Record<string, string | null> = {};
      for (const file of seeded) {
        const answer = await requestConfirm(instrument, file.id, body);
        found[file.filename] = answer.reason;
      }
      return found;
    };
    expect(await reasons(listable)).toEqual(
      Object.fromEntries(
        listable.map((file) => [file.filename, "s3_unverified"])
      )
    );
    expect(await reasons(refused)).toEqual({
      "waiting.nd2": "waiting_upload",
      "moved.nd2": "folder_mismatch",
      "unknown.nd2": "folder_mismatch",
      "gone.nd2": "policy_changed",
      "missing.nd2": "policy_changed",
      "changed.nd2": "policy_changed",
      "later.nd2": "policy_changed",
      "not-uploaded.nd2": "policy_changed",
      "plot.png": "policy_changed",
      "lambda.csv": "policy_changed",
      "recent.nd2": "policy_changed",
      "back.nd2": "policy_changed",
      "beside-it.nd2": "policy_changed",
      "other.nd2": "policy_changed",
    });
  });

  it("agree on kept files, before and after the setting changes", async () => {
    const instrument = await seedInstrument(token);
    await setPolicy(instrument.id, { updatedAt: daysAgo(3) });
    const run = await seedRun(instrument);
    const kept = { localState: "kept", localStateAt: daysAgo(0.5) } as const;
    const settled = { ...kept, localCheckedVersion: 7 };
    // Tried half a day ago.
    const putOff = { ...kept, localRetryAfter: daysAgo(-0.5) };
    const seeded = [
      await seedFile(run, "a", { ...settled, localKeptReason: "changed" }),
      await seedFile(run, "b", { ...settled, localKeptReason: "read_only" }),
      await seedFile(run, "c", { ...settled, localKeptReason: "unsafe_path" }),
      await seedFile(run, "d", {
        ...settled,
        localKeptReason: "s3_unverified",
      }),
      await seedFile(run, "e", { ...putOff, localKeptReason: "locked" }),
      await seedFile(run, "f", { ...putOff, localKeptReason: "s3_unverified" }),
    ];
    const ids = seeded.map((file) => file.id);
    const local = await fingerprint("bytes");
    // What the list has, and why the confirm refuses each file. None of them has
    // an object, so `s3_unverified` means that everything before S3 passed.
    const ask = async (version: number) => {
      const { files: listed } = await requestList(instrument);
      const reasons = new Set<string | null>();
      for (const id of ids) {
        const body = confirmBody(local, { policy_version: version });
        reasons.add((await requestConfirm(instrument, id, body)).reason);
      }
      return { listed: listed.map((file) => file.file_id), reasons };
    };
    const none = { listed: [], reasons: new Set(["policy_changed"]) };

    expect(await ask(7)).toEqual(none);
    await setPolicy(instrument.id, { updatedAt: new Date(), version: 8 });
    expect(await ask(8)).toEqual({
      listed: ids,
      reasons: new Set(["s3_unverified"]),
    });
    expect(await ask(8)).toEqual(none);
  });

  it("don't let files that wait for an upload hold up the others", async () => {
    const instrument = await seedInstrument(token);
    const oldest = await seedRun(instrument, { quietDays: 90 });
    const later = await seedRun(instrument, { quietDays: 3 });
    for (let i = 0; i < 25; i += 1) {
      const file = await seedFile(oldest, `${i}.nd2`);
      await seedWaitingFile(later, `${i}.nd2`, {
        relativePath: file.relativePath,
      });
    }
    const behind = await seedFile(await seedRun(instrument), "behind.nd2");

    const { files: listed } = await requestList(instrument);
    expect(listed.map((file) => file.file_id)).toEqual([behind.id]);
  });
});
