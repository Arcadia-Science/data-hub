import { setTimeout as sleep } from "node:timers/promises";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localRetention, localRetentionPreview } from "@/lib/api/openapi";
import { instruments, watchers } from "@/lib/db/schema";
import {
  api,
  closeTestDb,
  getTestDb,
  resetDb,
  seedSessionCookie,
  seedTestUser,
} from "./helpers";
import {
  daysAgo,
  FOLDER,
  readEvents,
  readInstrument,
  registerWatcher,
  seedFile,
  seedInstrument,
  seedRun,
  seedWaitingFile,
  setPolicy,
  setWatcherVersion,
  type TestInstrument,
} from "./local-deletion-fixtures";

// An instrument's retention setting: who may change it, what a change records,
// what a new watcher does to it, and the counts shown before a change.

interface Auth {
  cookie?: string;
  token?: string;
}

let watcherToken = "";
let adminToken = "";
let adminTokenId = "";
let adminCookie = "";
let adminId = "";

beforeAll(async () => {
  await resetDb();
  ({ token: watcherToken } = await seedTestUser());
  ({ token: adminToken, tokenId: adminTokenId } = await seedTestUser({
    scopes: ["watchers:admin"],
    tokenName: "Lab automation",
  }));
  ({ userId: adminId } = await seedTestUser({
    isAdmin: true,
    name: "Ada Admin",
  }));
  adminCookie = await seedSessionCookie(adminId);
});

afterAll(async () => {
  await closeTestDb();
});

const OFF = { days: null, mode: "off", version: 0 } as const;

const retentionPath = (instrumentId: string) =>
  `/api/v1/instruments/${instrumentId}/local-retention`;

const authOptions = (auth: Auth) => ({
  token: auth.token,
  headers: auth.cookie ? { Cookie: auth.cookie } : undefined,
});

const put = (
  instrumentId: string,
  body: unknown,
  auth: Auth = { token: adminToken }
) =>
  api(retentionPath(instrumentId), {
    method: "PUT",
    body,
    ...authOptions(auth),
  });

const getPreview = (
  instrumentId: string,
  days: number | string,
  auth: Auth = { token: adminToken }
) =>
  api(`${retentionPath(instrumentId)}/preview?days=${days}`, authOptions(auth));

async function save(instrumentId: string, body: unknown, auth?: Auth) {
  const res = await put(instrumentId, body, auth);
  expect(res.status).toBe(200);
  return localRetention.parse(await res.json());
}

const changes = (instrument: TestInstrument) =>
  readEvents(instrument.watcherId, "local_retention_changed");

describe("a new instrument", () => {
  it("keeps every file on its PC", async () => {
    const id = "fresh-instrument";
    await getTestDb().insert(instruments).values({ id, displayName: "Fresh" });
    expect(await readInstrument(id)).toMatchObject({
      localFolderBackfilledAt: null,
      localRetentionDays: null,
      localRetentionMode: "off",
      localRetentionUpdatedAt: null,
      localRetentionVersion: 0,
    });
  });
});

describe("a change of the setting", () => {
  it("is stored with who made it, and raises the version", async () => {
    const instrument = await seedInstrument(watcherToken, OFF);

    const saved = await save(
      instrument.id,
      { mode: "dry_run", days: 30 },
      { cookie: adminCookie }
    );

    expect(saved).toMatchObject({
      mode: "dry_run",
      days: 30,
      policy_version: 1,
    });
    const row = await readInstrument(instrument.id);
    expect(row).toMatchObject({
      localRetentionDays: 30,
      localRetentionMode: "dry_run",
      localRetentionUpdatedBy: adminId,
      localRetentionUpdatedByToken: null,
      localRetentionVersion: 1,
    });
    expect(row.localRetentionUpdatedAt?.toISOString()).toBe(saved.updated_at);
    expect(await changes(instrument)).toEqual([
      {
        eventType: "local_retention_changed",
        message:
          "Ada Admin changed the delete-from-PC setting from Off to Dry run after 30 days",
        details: {
          kind: "local_retention_changed",
          reason: "admin_change",
          from: { mode: "off", days: null },
          to: { mode: "dry_run", days: 30 },
          policy_version: 1,
          changed_by: { type: "user", id: adminId, name: "Ada Admin" },
        },
      },
    ]);
  });

  it("can be made by a token, which the event names", async () => {
    const instrument = await seedInstrument(watcherToken, OFF);

    await save(instrument.id, { mode: "delete", days: 1 });

    expect(await readInstrument(instrument.id)).toMatchObject({
      localRetentionUpdatedBy: null,
      localRetentionUpdatedByToken: adminTokenId,
    });
    expect((await changes(instrument))[0]).toMatchObject({
      message:
        "Lab automation changed the delete-from-PC setting from Off to Delete after 1 day",
      details: {
        changed_by: { type: "token", id: adminTokenId, name: "Lab automation" },
      },
    });
  });

  it("can go from any mode to any other, or change only the days", async () => {
    const instrument = await seedInstrument(watcherToken, OFF);
    const steps = [
      { mode: "delete", days: 10 },
      { mode: "off", days: 10 },
      { mode: "dry_run", days: 10 },
      { mode: "delete", days: 10 },
      { mode: "delete", days: 20 },
      { mode: "dry_run", days: 20 },
      { mode: "off", days: 20 },
    ];
    for (const [index, step] of steps.entries()) {
      expect(await save(instrument.id, step)).toMatchObject({
        ...step,
        policy_version: index + 1,
      });
    }
    expect(await changes(instrument)).toHaveLength(steps.length);
  });

  it("keeps the days when it is switched off without any", async () => {
    const instrument = await seedInstrument(watcherToken);
    expect(await save(instrument.id, { mode: "off" })).toMatchObject({
      mode: "off",
      days: 30,
      policy_version: 8,
    });
  });

  it("is nothing when the same setting is saved again", async () => {
    const instrument = await seedInstrument(watcherToken, { mode: "dry_run" });
    expect(
      await save(instrument.id, { mode: "dry_run", days: 30 })
    ).toMatchObject({ policy_version: 7 });
    expect(await changes(instrument)).toEqual([]);
  });

  it("is only in the columns when no watcher is attached", async () => {
    const id = "no-watcher-instrument";
    await getTestDb().insert(instruments).values({ id, displayName: "Alone" });
    expect(await save(id, { mode: "dry_run", days: 5 })).toMatchObject({
      policy_version: 1,
    });
    // Registering lowers this, whatever version the watcher turns out to be.
    expect(await save(id, { mode: "delete", days: 5 })).toMatchObject({
      policy_version: 2,
    });
    await registerWatcher(watcherToken, id);
    expect(await readInstrument(id)).toMatchObject({
      localRetentionMode: "dry_run",
      localRetentionVersion: 3,
    });
  });

  // Delete would otherwise start the moment such a watcher updates.
  it.each([
    [
      "1.5.0",
      "Dry run and Delete need watcher 1.6.0 or later. This instrument's watcher is on 1.5.0.",
    ],
    [
      null,
      "Dry run and Delete need watcher 1.6.0 or later. This instrument's watcher hasn't reported its version yet.",
    ],
  ])("can only be to Off with a watcher on %s", async (version, message) => {
    const instrument = await seedInstrument(watcherToken, OFF);
    await setWatcherVersion(instrument.watcherId, version);

    for (const mode of ["dry_run", "delete"]) {
      const res = await put(instrument.id, { mode, days: 5 });
      expect(res.status).toBe(409);
      expect((await res.json()).error).toEqual({
        code: "CONFLICT",
        message,
        details: {
          reason: "watcher_update_required",
          min_version: "1.6.0",
          watcher_version: version,
        },
      });
    }
    expect(await readInstrument(instrument.id)).toMatchObject({
      localRetentionMode: "off",
      localRetentionVersion: 0,
    });
    expect(await changes(instrument)).toEqual([]);

    await setPolicy(instrument.id, { mode: "delete", days: 5, version: 3 });
    expect(await save(instrument.id, { mode: "off" })).toMatchObject({
      mode: "off",
      policy_version: 4,
    });
  });

  it.each(["1.6.0", "1.7.2"])(
    "can be to any mode with a watcher on %s",
    async (version) => {
      const instrument = await seedInstrument(watcherToken, OFF);
      await setWatcherVersion(instrument.watcherId, version);
      for (const mode of ["dry_run", "delete", "off"]) {
        expect(await save(instrument.id, { mode, days: 5 })).toMatchObject({
          mode,
        });
      }
    }
  );

  it.each([
    { mode: "delete" },
    { mode: "dry_run", days: null },
    { mode: "delete", days: 0 },
    { mode: "delete", days: 366 },
    { mode: "delete", days: 1.5 },
    { mode: "off", days: 0 },
    { mode: "purge", days: 5 },
    { days: 5 },
  ])("is refused: %j", async (body) => {
    const instrument = await seedInstrument(watcherToken, OFF);
    expect((await put(instrument.id, body)).status).toBe(400);
    expect((await readInstrument(instrument.id)).localRetentionVersion).toBe(0);
  });

  it("is refused by the database too without valid days", async () => {
    const instrument = await seedInstrument(watcherToken, OFF);
    await expect(
      setPolicy(instrument.id, { mode: "delete" })
    ).rejects.toThrow();
    await expect(
      setPolicy(instrument.id, { mode: "delete", days: 366 })
    ).rejects.toThrow();
  });

  it("answers 404 for an instrument that doesn't exist", async () => {
    expect((await put("nowhere", { mode: "off" })).status).toBe(404);
  });
});

describe("who may change or preview the setting", () => {
  async function statuses(auth: Auth) {
    const instrument = await seedInstrument(watcherToken, OFF);
    const change = await put(instrument.id, { mode: "off", days: 5 }, auth);
    const preview = await getPreview(instrument.id, 5, auth);
    return [change.status, preview.status];
  }

  it("is an admin, or a token that lists watchers:admin", async () => {
    expect(await statuses({ cookie: adminCookie })).toEqual([200, 200]);
    expect(await statuses({ token: adminToken })).toEqual([200, 200]);
  });

  it("isn't a member who isn't an admin", async () => {
    const { userId } = await seedTestUser({ isAdmin: false });
    const cookie = await seedSessionCookie(userId);
    expect(await statuses({ cookie })).toEqual([403, 403]);
    expect(await statuses({})).toEqual([401, 401]);
  });

  it.each([["*"], ["watchers:write"], ["instruments:write"]])(
    "isn't a token with only %s",
    async (scope) => {
      const { token } = await seedTestUser({ scopes: [scope] });
      expect(await statuses({ token })).toEqual([403, 403]);
    }
  );

  it("isn't a watcher's token, even one that lists the scope", async () => {
    const { token } = await seedTestUser({
      scopes: ["watchers:report", "watchers:admin"],
    });
    const own = await seedInstrument(token, OFF);
    const change = await put(own.id, { mode: "delete", days: 1 }, { token });
    expect(change.status).toBe(403);
    expect((await getPreview(own.id, 1, { token })).status).toBe(403);
    expect((await readInstrument(own.id)).localRetentionMode).toBe("off");
  });
});

describe("a watcher that registers", () => {
  async function replaceWatcher(instrument: TestInstrument) {
    await getTestDb()
      .update(watchers)
      .set({ deletedAt: new Date() })
      .where(eq(watchers.id, instrument.watcherId));
    const watcherId = await registerWatcher(watcherToken, instrument.id);
    return { ...instrument, watcherId };
  }

  it("lowers Delete to a dry run, with the same days and a reason", async () => {
    const instrument = await seedInstrument(watcherToken, { mode: "delete" });

    const replaced = await replaceWatcher(instrument);

    expect(await readInstrument(instrument.id)).toMatchObject({
      localRetentionDays: 30,
      localRetentionMode: "dry_run",
      localRetentionVersion: 8,
    });
    const events = await changes(replaced);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      message:
        "The delete-from-PC setting went from Delete after 30 days to Dry run after 30 days because a new watcher registered",
      details: {
        reason: "new_registration",
        from: { mode: "delete", days: 30 },
        to: { mode: "dry_run", days: 30 },
        policy_version: 8,
        changed_by: { type: "token" },
      },
    });
    expect(await changes(instrument)).toEqual([]);
  });

  it.each(["off", "dry_run"] as const)("leaves %s alone", async (mode) => {
    const instrument = await seedInstrument(watcherToken, { mode });

    const replaced = await replaceWatcher(instrument);

    expect(await readInstrument(instrument.id)).toMatchObject({
      localRetentionDays: 30,
      localRetentionMode: mode,
      localRetentionVersion: 7,
    });
    expect(await changes(replaced)).toEqual([]);
  });

  it("lowers a change to Delete that is being saved as it registers", async () => {
    const instrument = await seedInstrument(watcherToken, { mode: "dry_run" });
    let replacing: ReturnType<typeof replaceWatcher> | undefined;

    await getTestDb().transaction(async (tx) => {
      await tx
        .update(instruments)
        .set({ localRetentionMode: "delete", localRetentionVersion: 8 })
        .where(eq(instruments.id, instrument.id));
      replacing = replaceWatcher(instrument);
      // Time for a registration that doesn't wait for the change to finish.
      await Promise.race([replacing, sleep(500)]);
    });
    await replacing;

    expect(await readInstrument(instrument.id)).toMatchObject({
      localRetentionMode: "dry_run",
      localRetentionVersion: 9,
    });
  });

  it("changes nothing when it is refused", async () => {
    const instrument = await seedInstrument(watcherToken, { mode: "delete" });

    const res = await api("/api/v1/watchers/register", {
      method: "POST",
      token: watcherToken,
      body: { instrument_id: instrument.id },
    });

    expect(res.status).toBe(409);
    expect((await readInstrument(instrument.id)).localRetentionMode).toBe(
      "delete"
    );
  });
});

describe("the preview", () => {
  async function preview(instrumentId: string, days: number) {
    const res = await getPreview(instrumentId, days);
    expect(res.status).toBe(200);
    return localRetentionPreview.parse(await res.json());
  }

  it("counts what Delete would do right away", async () => {
    const instrument = await seedInstrument(watcherToken, {
      ...OFF,
      version: 7,
    });
    const heartbeat = await api(
      `/api/v1/watchers/${instrument.watcherId}/heartbeat`,
      {
        method: "POST",
        token: watcherToken,
        body: { status: "watching", watch_directory: FOLDER },
      }
    );
    expect(heartbeat.status).toBe(200);
    const run = await seedRun(instrument, { quietDays: 40 });
    await seedFile(run, "a.nd2", { sizeBytes: 1000 });
    await seedFile(run, "b.nd2", { sizeBytes: 200 });
    await seedFile(run, "dismissed.nd2", {
      deletedAt: new Date(),
      sizeBytes: 30,
    });
    // A change of the setting gives kept files another try.
    await seedFile(run, "changed.nd2", {
      localCheckedVersion: 7,
      localKeptReason: "changed",
      localState: "kept",
      localStateAt: daysAgo(1),
      sizeBytes: 4000,
    });
    await seedFile(run, "locked.nd2", {
      localKeptReason: "locked",
      localRetryAfter: daysAgo(-0.5),
      localState: "kept",
      localStateAt: daysAgo(0.5),
      sizeBytes: 50_000,
    });
    await seedWaitingFile(run, "waiting.nd2");
    // The watcher found this one, and couldn't send it.
    const failed = {
      status: "upload_failed" as const,
      uploadFailedAt: daysAgo(39),
    };
    await seedWaitingFile(run, "failed.nd2", {
      ...failed,
      uploadFailureReason: "upload_error",
    });
    await seedFile(run, "unknown.nd2", { localFolder: null });
    await seedFile(run, "moved.nd2", { localFolder: "e:\\earlier" });
    await seedFile(run, "moved-too.nd2", { localFolder: "e:\\earlier" });
    // Nothing would happen to these. The first two weren't on the PC when the
    // watcher went to upload them.
    await seedWaitingFile(run, "missing.nd2", {
      ...failed,
      uploadFailureReason: "file_missing",
    });
    await seedWaitingFile(run, "renamed/missing.nd2", {
      ...failed,
      uploadFailureReason: "folder_missing",
    });
    await seedFile(run, "plot.png", { category: "processed" });
    await seedFile(run, "gone.nd2", {
      localState: "deleted",
      localStateAt: daysAgo(1),
    });
    const second = await seedRun(instrument, { quietDays: 20 });
    const blocked = await seedFile(second, "c.nd2", { sizeBytes: 5 });
    await seedFile(second, "d.nd2", { sizeBytes: 6 });
    await seedWaitingFile(await seedRun(instrument, { quietDays: 1 }), "c", {
      relativePath: blocked.relativePath,
    });

    expect(await preview(instrument.id, 30)).toEqual({
      days: 30,
      watch_directory: FOLDER,
      runs_due: 1,
      files_due: 5,
      bytes_due: 55_230,
      files_not_uploaded: 2,
      files_folder_unknown: 1,
      files_folder_changed: 2,
    });
    expect(await preview(instrument.id, 10)).toMatchObject({
      runs_due: 2,
      files_due: 6,
      bytes_due: 55_236,
    });
    expect(await preview(instrument.id, 50)).toMatchObject({
      runs_due: 0,
      files_due: 0,
      bytes_due: 0,
      files_not_uploaded: 0,
    });
  });

  it("has nothing due until the watcher says which folder it runs", async () => {
    const instrument = await seedInstrument(watcherToken, OFF);
    await seedFile(await seedRun(instrument), "a.nd2");

    expect(await preview(instrument.id, 30)).toMatchObject({
      watch_directory: null,
      files_due: 0,
      files_folder_changed: 1,
    });
  });

  it.each(["", "0", "366", "abc", "1.5"])("refuses days=%s", async (days) => {
    const instrument = await seedInstrument(watcherToken, OFF);
    expect((await getPreview(instrument.id, days)).status).toBe(400);
  });

  it("answers 404 for an instrument that doesn't exist", async () => {
    expect((await getPreview("nowhere", 5)).status).toBe(404);
  });
});
