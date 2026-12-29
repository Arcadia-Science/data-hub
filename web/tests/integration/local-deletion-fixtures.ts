import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Crc64Nvme } from "@aws-sdk/crc64-nvme";
import { and, eq, inArray, sql } from "drizzle-orm";
import { expect } from "vitest";
import type { RetentionMode } from "@/lib/api/local-deletion/policy-transitions";
import {
  localDeletionConfirmResponse,
  localDeletionListResponse,
  localDeletionResultsResponse,
} from "@/lib/api/openapi";
import { WATCHER_VERSION_HEADER } from "@/lib/api/watcher-compat";
import {
  files,
  instrumentRuns,
  instruments,
  watcherEvents,
  watchers,
} from "@/lib/db/schema";
import { api, getTestDb } from "@/tests/integration/helpers";
import { TEST_RAW_BUCKET } from "@/tests/integration/test-buckets";

// Shared by the tests of deleting local files: an instrument with a retention
// setting, a watcher that registered for it, runs that have been quiet for a
// number of days, and the three requests the watcher makes.

// The folder as a watcher sends it, and as `files.local_folder` stores it.
export const FOLDER = "D:\\Lab Data";
export const STORED_FOLDER = "d:\\lab data";

const DAY_MS = 24 * 60 * 60 * 1000;
export const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);

const LOCAL_DELETION_WATCHER = { [WATCHER_VERSION_HEADER]: "1.6.0" };

type NewFile = typeof files.$inferInsert;
export type FileRecord = typeof files.$inferSelect;

export interface TestInstrument {
  id: string;
  token: string;
  watcherId: string;
}

let counter = 0;

/**
 * An instrument in a given mode with a registered watcher that has said it runs
 * 1.6.0. The mode is set after the watcher registers, because registering lowers
 * `delete`.
 */
export async function seedInstrument(
  token: string,
  policy: { days?: number | null; mode?: RetentionMode; version?: number } = {}
): Promise<TestInstrument> {
  counter += 1;
  const id = `local-deletion-${counter}`;
  await getTestDb()
    .insert(instruments)
    .values({ id, displayName: `Local Deletion ${counter}`, status: "active" });
  const watcherId = await registerWatcher(token, id);
  await setWatcherVersion(watcherId, "1.6.0");
  await setPolicy(id, { days: 30, mode: "delete", version: 7, ...policy });
  return { id, token, watcherId };
}

export async function registerWatcher(
  token: string,
  instrumentId: string
): Promise<string> {
  const res = await api("/api/v1/watchers/register", {
    method: "POST",
    token,
    body: { instrument_id: instrumentId, hostname: "LAB-PC-1" },
  });
  expect(res.status).toBe(201);
  return (await res.json()).watcher_id;
}

/** The version of the watcher's last heartbeat, or null before the first. */
export async function setWatcherVersion(
  watcherId: string,
  watcherVersion: string | null
): Promise<void> {
  await getTestDb()
    .update(watchers)
    .set({ watcherVersion })
    .where(eq(watchers.id, watcherId));
}

export async function setPolicy(
  instrumentId: string,
  policy: {
    days?: number | null;
    mode?: RetentionMode;
    /** When the setting last changed. */
    updatedAt?: Date;
    version?: number;
  }
): Promise<void> {
  await getTestDb()
    .update(instruments)
    .set({
      localRetentionDays: policy.days,
      localRetentionMode: policy.mode,
      localRetentionUpdatedAt: policy.updatedAt,
      localRetentionVersion: policy.version,
    })
    .where(eq(instruments.id, instrumentId));
}

export async function readInstrument(id: string) {
  const [row] = await getTestDb()
    .select()
    .from(instruments)
    .where(eq(instruments.id, id));
  return row;
}

export interface TestRun {
  id: string;
  instrumentId: string;
  /** How long ago its files were found and uploaded. */
  quietDays: number;
  runId: string;
}

export async function seedRun(
  instrument: Pick<TestInstrument, "id">,
  opts: { deletedAt?: Date; quietDays?: number } = {}
): Promise<TestRun> {
  counter += 1;
  const quietDays = opts.quietDays ?? 40;
  const runId = `run_${counter}`;
  const [run] = await getTestDb()
    .insert(instrumentRuns)
    .values({
      createdAt: daysAgo(quietDays),
      deletedAt: opts.deletedAt,
      instrumentId: instrument.id,
      runId,
      source: "watcher",
    })
    .returning({ id: instrumentRuns.id });
  return { id: run.id, instrumentId: instrument.id, quietDays, runId };
}

/** A file the watcher found and uploaded from `FOLDER` when the run was active. */
export async function seedFile(
  run: TestRun,
  name: string,
  values: Partial<NewFile> = {}
): Promise<FileRecord> {
  const at = daysAgo(run.quietDays);
  const [row] = await getTestDb()
    .insert(files)
    .values({
      detectedAt: at,
      filename: name,
      instrumentRunId: run.id,
      localFolder: STORED_FOLDER,
      relativePath: `${run.runId}/${name}`,
      s3Bucket: TEST_RAW_BUCKET,
      s3Key: `${run.instrumentId}/${run.runId}/${name}`,
      sizeBytes: 100,
      status: "completed",
      uploadedAt: at,
      ...values,
    })
    .returning();
  return row;
}

/** A file the watcher found and never uploaded. */
export function seedWaitingFile(
  run: TestRun,
  name: string,
  values: Partial<NewFile> = {}
): Promise<FileRecord> {
  return seedFile(run, name, {
    localFolder: null,
    s3Bucket: null,
    s3Key: null,
    status: "detected",
    uploadedAt: null,
    ...values,
  });
}

export async function readFile(id: number): Promise<FileRecord> {
  const [row] = await getTestDb().select().from(files).where(eq(files.id, id));
  return row;
}

export async function updateFile(
  id: number,
  values: Partial<NewFile>
): Promise<void> {
  await getTestDb().update(files).set(values).where(eq(files.id, id));
}

export interface Fingerprint {
  crc64nvme: string;
  size_bytes: number;
}

export async function fingerprint(content: string): Promise<Fingerprint> {
  const body = Buffer.from(content);
  const checksum = new Crc64Nvme();
  checksum.update(body);
  return {
    crc64nvme: Buffer.from(await checksum.digest()).toString("base64"),
    size_bytes: body.length,
  };
}

function objectPath(file: FileRecord): string {
  // The test server's S3 stand-in, which global setup creates for each run.
  const root = process.env.__TEST_S3_MIRROR;
  if (!root) {
    throw new Error("__TEST_S3_MIRROR not set — global setup failed?");
  }
  return path.join(root, file.s3Bucket ?? "", file.s3Key ?? "");
}

/** Stores the file's object in the test server's S3 stand-in. */
export async function putObject(
  file: FileRecord,
  content: string
): Promise<Fingerprint> {
  const target = objectPath(file);
  // Another test file can have used the same key, and `breakObject` may have
  // left a folder here.
  await rm(target, { force: true, recursive: true });
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
  return await fingerprint(content);
}

/** Makes the S3 stand-in fail for the file's object: reading a folder throws. */
export async function breakObject(file: FileRecord): Promise<void> {
  const target = objectPath(file);
  await rm(target, { force: true, recursive: true });
  await mkdir(target, { recursive: true });
}

/**
 * Resolves once another connection waits for a lock in a query that is like
 * `statement`, which is how to know that a request has got as far as a row that
 * a test's transaction holds.
 */
export async function waitForLockWait(statement: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const waiting = await getTestDb().execute(
      sql`select 1 from pg_stat_activity
          where datname = current_database()
            and wait_event_type = 'Lock'
            and query ilike ${statement}`
    );
    if (waiting.rows.length > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`No query like ${statement} waited for a lock`);
}

// The watcher's requests. The replies are parsed with the API's own schemas.

export function postToWatcher(
  instrument: TestInstrument,
  action: string,
  body: unknown,
  headers: Record<string, string> = LOCAL_DELETION_WATCHER
): Promise<Response> {
  return api(
    `/api/v1/watchers/${instrument.watcherId}/local-deletions/${action}`,
    { method: "POST", token: instrument.token, headers, body }
  );
}

export async function requestList(
  instrument: TestInstrument,
  { folder = FOLDER, headers }: { folder?: string; headers?: HeaderMap } = {}
) {
  const res = await postToWatcher(
    instrument,
    "list",
    { watch_directory: folder },
    headers
  );
  expect(res.status).toBe(200);
  return localDeletionListResponse.parse(await res.json());
}

type HeaderMap = Record<string, string>;

/** The IDs of the listed files, in the order of the list. */
export async function listedIds(
  instrument: TestInstrument,
  folder = FOLDER
): Promise<number[]> {
  const { files: listed } = await requestList(instrument, { folder });
  return listed.map((file) => file.file_id);
}

export function confirmBody(
  file: Fingerprint,
  overrides: Record<string, unknown> = {}
) {
  return {
    watch_directory: FOLDER,
    policy_version: 7,
    ...file,
    dry_run: false,
    dry_run_reason: null,
    ...overrides,
  };
}

export async function requestConfirm(
  instrument: TestInstrument,
  fileId: number,
  body: ReturnType<typeof confirmBody>,
  headers?: HeaderMap
) {
  const res = await postToWatcher(
    instrument,
    `${fileId}/confirm`,
    body,
    headers
  );
  expect(res.status).toBe(200);
  return localDeletionConfirmResponse.parse(await res.json());
}

export function result(
  fileId: number,
  outcome: "deleted" | "kept" | "not_found",
  overrides: Record<string, unknown> = {}
) {
  return {
    file_id: fileId,
    outcome,
    reason: outcome === "kept" ? "locked" : null,
    dry_run: false,
    watch_directory: FOLDER,
    policy_version: 7,
    ...overrides,
  };
}

export async function reportResults(
  instrument: TestInstrument,
  results: ReturnType<typeof result>[]
): Promise<number[]> {
  const res = await postToWatcher(instrument, "results", { results });
  expect(res.status).toBe(200);
  return localDeletionResultsResponse.parse(await res.json()).acknowledged;
}

type EventType = (typeof watcherEvents.$inferSelect)["eventType"];

/** The watcher's events of the given types, oldest first. */
export async function readEvents(watcherId: string, ...types: EventType[]) {
  return await getTestDb()
    .select({
      details: watcherEvents.details,
      eventType: watcherEvents.eventType,
      message: watcherEvents.message,
    })
    .from(watcherEvents)
    .where(
      and(
        eq(watcherEvents.watcherId, watcherId),
        inArray(watcherEvents.eventType, types)
      )
    )
    .orderBy(watcherEvents.id);
}

/** The columns of an event that a running total must keep, or move. */
export async function readEventRows(watcherId: string, ...types: EventType[]) {
  return await getTestDb()
    .select()
    .from(watcherEvents)
    .where(
      and(
        eq(watcherEvents.watcherId, watcherId),
        inArray(watcherEvents.eventType, types)
      )
    )
    .orderBy(watcherEvents.id);
}

/**
 * What the events of the instrument's watcher add up to, the way a reader totals
 * them: by summing over the events. An event is a running total, so the number
 * of events doesn't say how often something was counted.
 */
export async function countedFiles(watcherId: string) {
  const counted = { bytes: 0, deleted: 0, kept: 0 };
  for (const { details, eventType } of await readEvents(
    watcherId,
    "local_files_deleted",
    "local_files_kept"
  )) {
    const { file_count, size_bytes } = details as {
      file_count: number;
      size_bytes: number;
    };
    counted.bytes += size_bytes;
    counted[eventType === "local_files_deleted" ? "deleted" : "kept"] +=
      file_count;
  }
  return counted;
}
