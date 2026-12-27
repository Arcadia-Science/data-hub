import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { countLocalFiles } from "@/lib/api/local-deletion/outcome-events";
import {
  getRetentionOverview,
  type RetentionTotals,
} from "@/lib/api/local-deletion/overview";
import { instrumentRuns, instruments, watchers } from "@/lib/db/schema";
import {
  api,
  closeTestDb,
  getTestDb,
  resetDb,
  seedSessionCookie,
  seedTestUser,
} from "./helpers";
import {
  confirmBody,
  putObject,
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
  updateFile,
} from "./local-deletion-fixtures";

// What the "Delete from the instrument PC" card reads, and when the watcher's
// Settings tab shows the card.

let token = "";
let adminId = "";
let adminCookie = "";
let memberCookie = "";

beforeAll(async () => {
  await resetDb();
  const member = await seedTestUser();
  ({ token } = member);
  memberCookie = await seedSessionCookie(member.userId);
  ({ userId: adminId } = await seedTestUser({
    isAdmin: true,
    name: "Ada Admin",
  }));
  adminCookie = await seedSessionCookie(adminId);
});

afterAll(async () => {
  await closeTestDb();
});

const NO_REASONS = {
  changed: 0,
  locked: 0,
  not_found: 0,
  read_only: 0,
  s3_no_checksum: 0,
  s3_unverified: 0,
  unsafe_path: 0,
};
const NOTHING: RetentionTotals = {
  bytes: 0,
  deleted: 0,
  notDeleted: NO_REASONS,
};

async function overviewOf(instrument: Pick<TestInstrument, "id">) {
  const overview = await getRetentionOverview(instrument.id);
  if (!overview) {
    throw new Error("The instrument has no overview");
  }
  return overview;
}

async function replaceWatcher(
  instrument: TestInstrument
): Promise<TestInstrument> {
  await getTestDb()
    .update(watchers)
    .set({ deletedAt: new Date() })
    .where(eq(watchers.id, instrument.watcherId));
  const watcherId = await registerWatcher(token, instrument.id);
  return { ...instrument, watcherId };
}

describe("the totals", () => {
  // Deletes a file the way the watcher does: a go, then the result.
  async function deleteFile(instrument: TestInstrument, version = 7) {
    const run = await seedRun(instrument);
    const file = await seedFile(run, "a.nd2");
    const local = await putObject(file, "the same bytes");
    const { go } = await requestConfirm(
      instrument,
      file.id,
      confirmBody(local, { policy_version: version })
    );
    expect(go).toBe(true);
    await reportResults(instrument, [
      result(file.id, "deleted", { policy_version: version }),
    ]);
  }

  it("add up what every watcher of the instrument did, for each run", async () => {
    const instrument = await seedInstrument(token);
    await deleteFile(instrument);
    await deleteFile(instrument);
    const run = await seedRun(instrument);
    const kept = await seedFile(run, "b.nd2");
    const missing = await seedFile(run, "c.nd2");
    await reportResults(instrument, [
      result(kept.id, "kept", { reason: "read_only" }),
      result(missing.id, "not_found"),
    ]);
    const replaced = await replaceWatcher(instrument);
    // Registering lowered the mode, which is not what this is about.
    await setPolicy(instrument.id, { mode: "delete", version: 7 });
    await deleteFile(replaced);
    // Another instrument's files don't count.
    await deleteFile(await seedInstrument(token));

    const overview = await overviewOf(instrument);

    expect(overview.totals).toEqual({
      dryRun: NOTHING,
      real: {
        bytes: 300,
        deleted: 3,
        notDeleted: { ...NO_REASONS, not_found: 1, read_only: 1 },
      },
    });
  });

  it("start again when the setting changes", async () => {
    const instrument = await seedInstrument(token);
    await deleteFile(instrument);
    await setPolicy(instrument.id, { version: 8 });
    expect((await overviewOf(instrument)).totals.real).toEqual(NOTHING);
    await deleteFile(instrument, 8);
    expect((await overviewOf(instrument)).totals.real.deleted).toBe(1);
  });

  it("tell a copy without a checksum from one Data Hub couldn't confirm", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    const file = {
      dryRun: false,
      instrumentRunId: run.id,
      policyVersion: 7,
      runId: run.runId,
      sizeBytes: 100,
    };
    await countLocalFiles(
      getTestDb(),
      instrument.watcherId,
      {
        outcomes: [
          { ...file, outcome: "s3_no_checksum" },
          { ...file, outcome: "s3_no_checksum" },
          { ...file, outcome: "s3_unverified" },
        ],
      },
      new Date()
    );
    expect((await overviewOf(instrument)).totals.real.notDeleted).toEqual({
      ...NO_REASONS,
      s3_no_checksum: 2,
      s3_unverified: 1,
    });
  });

  it("keep a dry run apart from what was really deleted", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    const file = await seedFile(run, "a.nd2");
    const locked = await seedFile(run, "b.nd2");
    const local = await putObject(file, "the same bytes");
    // A watcher outside production, in the mode `delete`.
    await requestConfirm(
      instrument,
      file.id,
      confirmBody(local, { dry_run: true, dry_run_reason: "environment" })
    );
    await reportResults(instrument, [
      result(locked.id, "kept", { dry_run: true }),
    ]);

    expect(await overviewOf(instrument)).toMatchObject({
      // A dry run leaves the files as they are, so none is kept now.
      keptNow: {},
      totals: {
        dryRun: {
          bytes: 100,
          deleted: 1,
          notDeleted: { ...NO_REASONS, locked: 1 },
        },
        real: NOTHING,
      },
      watcherDryRunReason: "environment",
    });
  });
});

describe("the files kept now", () => {
  // Keeps a file the way the watcher does, which counts it for its run.
  async function keepFile(
    instrument: TestInstrument,
    run: TestRun,
    name: string,
    reason: "locked" | "read_only"
  ) {
    const file = await seedFile(run, name);
    await reportResults(instrument, [result(file.id, "kept", { reason })]);
    return file;
  }

  it("are counted by reason, whenever they were kept", async () => {
    const instrument = await seedInstrument(token);
    const run = await seedRun(instrument);
    await keepFile(instrument, run, "a.nd2", "read_only");
    const locked = await keepFile(instrument, run, "b.nd2", "locked");
    // Kept under the setting as it was, and by the watcher that was there then.
    await setPolicy(instrument.id, { version: 8 });
    const replaced = await replaceWatcher(instrument);
    await setPolicy(instrument.id, { mode: "delete", version: 7 });
    await keepFile(replaced, await seedRun(replaced), "a.nd2", "read_only");
    // Another instrument has a run with the same ID.
    const other = await seedInstrument(token);
    const namesake = await seedRun(other);
    await getTestDb()
      .update(instrumentRuns)
      .set({ runId: run.runId })
      .where(eq(instrumentRuns.id, namesake.id));
    await keepFile(other, namesake, "a.nd2", "locked");

    expect((await overviewOf(instrument)).keptNow).toEqual({
      locked: 1,
      read_only: 2,
    });

    // Deleted on a later try, so it isn't kept any more.
    await updateFile(locked.id, {
      localKeptReason: null,
      localRetryAfter: null,
      localState: "deleted",
    });
    expect((await overviewOf(instrument)).keptNow).toEqual({ read_only: 2 });
  });
});

describe("who changed the setting", () => {
  it("is the person who saved it", async () => {
    const instrument = await seedInstrument(token, {
      days: null,
      mode: "off",
      version: 0,
    });
    expect(await overviewOf(instrument)).toMatchObject({
      changedBy: null,
      policy: { updatedAt: null },
    });
    await api(`/api/v1/instruments/${instrument.id}/local-retention`, {
      method: "PUT",
      headers: { Cookie: adminCookie },
      body: { mode: "dry_run", days: 10 },
    });
    expect(await overviewOf(instrument)).toMatchObject({
      changedBy: { kind: "user", user: { displayName: "Ada Admin" } },
      policy: { days: 10, mode: "dry_run", version: 1 },
      steppedDown: false,
    });
  });

  it("is a new watcher when that lowered Delete, until the next change", async () => {
    const instrument = await seedInstrument(token);
    await replaceWatcher(instrument);
    expect(await overviewOf(instrument)).toMatchObject({
      policy: { mode: "dry_run", version: 8 },
      steppedDown: true,
    });

    // With no watcher attached, a change leaves no event. The newest one is
    // still about the new watcher.
    await setPolicy(instrument.id, { days: 60, version: 9 });
    expect((await overviewOf(instrument)).steppedDown).toBe(false);
  });
});

it("has no overview for an instrument that doesn't exist", async () => {
  expect(await getRetentionOverview("nowhere")).toBeNull();
});

describe("the watcher's Settings tab", () => {
  // Only the card says this. The changelog on every page may name the feature.
  const CARD = 'data-slot="card-title">Delete from the instrument PC<';
  const EDIT = 'aria-label="Edit Delete from PC setting"';

  async function settingsTab(
    instrument: TestInstrument,
    cookie: string,
    query = ""
  ) {
    const res = await api(
      `/instruments/${instrument.id}/watcher/settings${query}`,
      { headers: { Accept: "text/html", Cookie: cookie } }
    );
    expect(res.status).toBe(200);
    return (await res.text()).replaceAll("<!-- -->", "");
  }

  it("lets an admin change the setting, and a member read it", async () => {
    const instrument = await seedInstrument(token, { mode: "dry_run" });
    const admin = await settingsTab(instrument, adminCookie);
    expect(admin).toContain(CARD);
    expect(admin).toContain("Dry run after 30 days");
    expect(admin).toContain(EDIT);
    const member = await settingsTab(instrument, memberCookie);
    expect(member).toContain(CARD);
    expect(member).toContain("Dry run after 30 days");
    expect(member).not.toContain(EDIT);
  });

  it("has the card for the current watcher only", async () => {
    const instrument = await seedInstrument(token);
    const replaced = await replaceWatcher(instrument);
    const past = await settingsTab(
      instrument,
      adminCookie,
      `?watcher=${instrument.watcherId}`
    );
    expect(past).toContain("viewing a past watcher");
    expect(past).not.toContain(CARD);
    const current = await settingsTab(
      instrument,
      adminCookie,
      `?watcher=${replaced.watcherId}`
    );
    expect(current).toContain(CARD);
    expect(current).toContain("Switched to Dry run");
  });

  it("doesn't fail for an instrument nobody set retention on", async () => {
    const instrument = await seedInstrument(token, {
      days: null,
      mode: "off",
      version: 0,
    });
    await getTestDb()
      .update(instruments)
      .set({ localRetentionUpdatedAt: null })
      .where(eq(instruments.id, instrument.id));
    expect(await settingsTab(instrument, memberCookie)).toContain(CARD);
  });
});
