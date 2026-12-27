import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getRunLocalCopy } from "@/lib/api/local-deletion/run-copy";
import { fileDetail, instrumentDetail, runDetail } from "@/lib/api/openapi";
import { type files, instruments, watchers } from "@/lib/db/schema";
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
  listedIds,
  seedFile,
  seedInstrument,
  seedRun,
  seedWaitingFile,
  setPolicy,
  type TestInstrument,
  type TestRun,
} from "./local-deletion-fixtures";

// What became of a run's files on the instrument PC: worked out from the
// database, and what the REST API and the run page show of it. The MCP tools are
// in `mcp.test.ts`.

let token = "";
let cookie = "";

beforeAll(async () => {
  await resetDb();
  const user = await seedTestUser();
  ({ token } = user);
  cookie = await seedSessionCookie(user.userId);
});

afterAll(async () => {
  await closeTestDb();
});

/** An instrument in `delete` after 30 days, with a watcher that deletes. */
async function seedDeletingInstrument(): Promise<TestInstrument> {
  const instrument = await seedInstrument(token);
  await setWatcher(instrument, {
    runningWatchDirectory: FOLDER,
    watcherVersion: "1.6.0",
  });
  return instrument;
}

async function setWatcher(
  instrument: TestInstrument,
  values: Partial<typeof watchers.$inferInsert>
): Promise<void> {
  await getTestDb()
    .update(watchers)
    .set(values)
    .where(
      and(eq(watchers.instrumentId, instrument.id), isNull(watchers.deletedAt))
    );
}

const goneAt = (days: number) => ({
  localState: "deleted" as const,
  localStateAt: daysAgo(days),
});

describe("when a run's files are due", () => {
  // The date on the page and the watcher's list come from the same rule.
  async function expectDueAsListed(
    instrument: TestInstrument,
    run: TestRun,
    fileId: number,
    isDue: boolean
  ) {
    const listed = (await listedIds(instrument)).includes(fileId);
    const copy = await getRunLocalCopy(run);
    expect(listed).toBe(isDue);
    expect(copy.state).toBe(isDue ? "overdue" : "due");
    expect((copy.date?.getTime() ?? 0) <= Date.now()).toBe(isDue);
    return copy;
  }

  it.each([
    [30.01, true],
    [29.99, false],
  ])("agrees with the watcher's list after %d days", async (days, isDue) => {
    const instrument = await seedDeletingInstrument();
    const run = await seedRun(instrument, { quietDays: days });
    const file = await seedFile(run, "a.nd2");
    const { date } = await expectDueAsListed(instrument, run, file.id, isDue);
    const uploadedAt = file.uploadedAt?.getTime() ?? 0;
    expect(date?.getTime()).toBe(uploadedAt + 30 * 24 * 60 * 60 * 1000);
  });

  it("starts again with a late upload, a new file, or a file that came back", async () => {
    const instrument = await seedDeletingInstrument();
    for (const values of [
      { uploadedAt: daysAgo(2) },
      { detectedAt: daysAgo(2) },
      { localStateAt: daysAgo(2) },
      // Deleted in Data Hub, and still something that happened in the run.
      { deletedAt: daysAgo(1), detectedAt: daysAgo(2) },
    ]) {
      const run = await seedRun(instrument);
      const file = await seedFile(run, "a.nd2");
      await seedFile(run, "b.nd2", values);
      await expectDueAsListed(instrument, run, file.id, false);
    }
  });

  it("isn't moved by processing, or by a file leaving the PC", async () => {
    const instrument = await seedDeletingInstrument();
    const run = await seedRun(instrument);
    const file = await seedFile(run, "a.nd2");
    await seedFile(run, "plot.png", {
      category: "processed",
      uploadedAt: daysAgo(1),
    });
    await seedFile(run, "gone.nd2", goneAt(1));
    await expectDueAsListed(instrument, run, file.id, true);
  });
});

describe("a run's PC copy", () => {
  it("counts the files that the run page shows, each once", async () => {
    const instrument = await seedDeletingInstrument();
    const run = await seedRun(instrument);
    await seedFile(run, "a.nd2", goneAt(3));
    await seedFile(run, "b.nd2", {
      localState: "not_found",
      localStateAt: daysAgo(4),
    });
    await seedFile(run, "c.nd2", {
      localKeptReason: "changed",
      localState: "kept",
      localStateAt: daysAgo(1),
    });
    await seedWaitingFile(run, "d.nd2");
    // Never on the PC, or nobody knows.
    await seedFile(run, "plot.png", { category: "processed" });
    await seedFile(run, "from-lambda.nd2", { detectedAt: null });
    // Deleted in Data Hub, so the files table hides them.
    const dismissed = { deletedAt: daysAgo(1) };
    await seedFile(run, "e.nd2", { ...goneAt(2), ...dismissed });
    await seedFile(run, "f.nd2", dismissed);
    await seedWaitingFile(run, "g.nd2", dismissed);

    const copy = await getRunLocalCopy(run);

    expect(copy).toMatchObject({
      filesDeleted: 1,
      filesKept: 1,
      filesNotFound: 1,
      filesNotUploaded: 1,
      filesUnchecked: 0,
      state: "partly_deleted",
    });
    // When the last of these files left, not when another was kept.
    const threeDaysAgo = daysAgo(3).getTime();
    expect(Math.abs((copy.date?.getTime() ?? 0) - threeDaysAgo)).toBeLessThan(
      60_000
    );
  });

  it("has no exceptions when the only files left are deleted in Data Hub", async () => {
    const run = await seedRun(await seedDeletingInstrument());
    await seedFile(run, "a.nd2", goneAt(3));
    await seedWaitingFile(run, "b.nd2", { deletedAt: daysAgo(1) });
    expect(await getRunLocalCopy(run)).toMatchObject({
      filesNotUploaded: 0,
      state: "deleted",
    });
  });

  it("doesn't count a file as left on the PC when its upload failed because it was gone", async () => {
    const run = await seedRun(await seedDeletingInstrument());
    await seedFile(run, "a.nd2", goneAt(3));
    const failed = (
      uploadFailureReason: typeof files.$inferInsert.uploadFailureReason
    ) => ({
      status: "upload_failed" as const,
      uploadFailedAt: daysAgo(5),
      uploadFailureReason,
    });
    await seedWaitingFile(run, "b.nd2", failed("folder_missing"));
    await seedWaitingFile(run, "c.nd2", failed("file_missing"));
    expect(await getRunLocalCopy(run)).toMatchObject({
      filesNotUploaded: 0,
      state: "deleted",
    });

    // The watcher found these, and couldn't send them.
    await seedWaitingFile(run, "d.nd2", failed("upload_error"));
    await seedWaitingFile(run, "e.nd2", failed("unsafe_path"));
    expect(await getRunLocalCopy(run)).toMatchObject({
      filesNotUploaded: 2,
      state: "partly_deleted",
    });
  });

  it("compares the files' folder with the one the watcher runs", async () => {
    const instrument = await seedDeletingInstrument();
    const run = await seedRun(instrument);
    await seedFile(run, "a.nd2");
    const stateIn = async (runningWatchDirectory: string | null) => {
      await setWatcher(instrument, { runningWatchDirectory });
      return (await getRunLocalCopy(run)).state;
    };
    expect(await stateIn(FOLDER)).toBe("overdue");
    // The same folder, written another way.
    expect(await stateIn("d:/lab data/")).toBe("overdue");
    expect(await stateIn("E:\\New Folder")).toBe("folder_changed");
    // Nothing is due until the watcher says which folder it runs.
    expect(await stateIn(null)).toBe("none");
  });

  it("is nothing for files from an unknown folder", async () => {
    const run = await seedRun(await seedDeletingInstrument());
    await seedFile(run, "a.nd2", { localFolder: null });
    expect((await getRunLocalCopy(run)).state).toBe("none");
  });

  it("promises a date only for a watcher that deletes", async () => {
    const instrument = await seedDeletingInstrument();
    const run = await seedRun(instrument);
    await seedFile(run, "a.nd2");
    const state = async () => (await getRunLocalCopy(run)).state;

    await setWatcher(instrument, { watcherVersion: "1.5.0" });
    expect(await state()).toBe("none");
    await setWatcher(instrument, {
      localDryRunReason: "environment",
      watcherVersion: "1.6.0",
    });
    expect(await state()).toBe("none");
    await setWatcher(instrument, { localDryRunReason: null });
    expect(await state()).toBe("overdue");
    for (const mode of ["off", "dry_run"] as const) {
      await setPolicy(instrument.id, { mode });
      expect(await state()).toBe("none");
    }
    await setPolicy(instrument.id, { mode: "delete" });
    await setWatcher(instrument, { deletedAt: new Date() });
    expect(await state()).toBe("none");
  });

  it("is kept when every file was kept, whatever the setting is now", async () => {
    const instrument = await seedDeletingInstrument();
    const run = await seedRun(instrument);
    await seedFile(run, "a.nd2", {
      localKeptReason: "locked",
      localState: "kept",
      localStateAt: daysAgo(1),
    });
    const kept = { date: null, filesKept: 1, state: "kept" };
    expect(await getRunLocalCopy(run)).toMatchObject(kept);

    // More days, so the run isn't due any more.
    await setPolicy(instrument.id, { days: 365 });
    expect(await getRunLocalCopy(run)).toMatchObject(kept);
    await setPolicy(instrument.id, { mode: "off" });
    expect(await getRunLocalCopy(run)).toMatchObject(kept);
  });

  it("still says what was deleted when retention is turned off partway through a run", async () => {
    const instrument = await seedDeletingInstrument();
    const run = await seedRun(instrument);
    await seedFile(run, "a.nd2", goneAt(1));
    await seedFile(run, "b.nd2");
    await seedFile(run, "c.nd2", { localFolder: null });
    // The watcher isn't done with the run yet.
    expect(await getRunLocalCopy(run)).toMatchObject({
      filesUnchecked: 2,
      state: "overdue",
    });

    for (const mode of ["off", "dry_run"] as const) {
      await setPolicy(instrument.id, { mode });
      expect(await getRunLocalCopy(run)).toMatchObject({
        filesDeleted: 1,
        filesUnchecked: 2,
        state: "partly_deleted",
      });
    }
  });
});

// A folder that holds a person's name, as a watcher on Windows can have it.
const PRIVATE_FOLDER = "c:\\users\\pat example\\exports";
const PRIVATE_NAME = /pat example/i;

/** A run with a deleted, a kept and an untouched file from a private folder. */
async function seedPrivateRun() {
  const instrument = await seedDeletingInstrument();
  // The watcher runs another folder now, so nothing else on a page names this
  // one.
  const run = await seedRun(instrument);
  const from = { localFolder: PRIVATE_FOLDER };
  const deleted = await seedFile(run, "a.csv", { ...from, ...goneAt(2) });
  const kept = await seedFile(run, "b.pdf", {
    ...from,
    localKeptReason: "read_only",
    localState: "kept",
    localStateAt: daysAgo(1),
  });
  return { deleted, instrument, kept, run };
}

describe("the REST API", () => {
  const get = async (path: string) => {
    const res = await api(path, { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toMatch(PRIVATE_NAME);
    expect(text).not.toContain("local_folder");
    return JSON.parse(text);
  };

  it("says what became of a run and of each file, without the folder", async () => {
    const { deleted, instrument, kept, run } = await seedPrivateRun();
    await seedFile(run, "plot.png", { category: "processed" });

    const body = runDetail.parse(
      await get(`/api/v1/instruments/${instrument.id}/runs/${run.runId}`)
    );

    expect(body.local_copy).toEqual({
      state: "partly_deleted",
      date: deleted.localStateAt?.toISOString(),
      files_deleted: 1,
      files_not_found: 0,
      files_kept: 1,
      files_not_uploaded: 0,
      files_unchecked: 0,
    });
    const fileOf = (name: string) =>
      body.files.find((file) => file.filename === name);
    expect(fileOf("a.csv")).toMatchObject({
      local_state: "deleted",
      local_kept_reason: null,
      local_state_at: deleted.localStateAt?.toISOString(),
    });
    expect(fileOf("b.pdf")).toMatchObject({
      local_state: "kept",
      local_kept_reason: "read_only",
      local_state_at: kept.localStateAt?.toISOString(),
    });
    expect(fileOf("plot.png")).toMatchObject({
      local_state: null,
      local_kept_reason: null,
      local_state_at: null,
    });
  });

  it("returns the same fields when a file changes", async () => {
    const { deleted } = await seedPrivateRun();
    const res = await api(`/api/v1/files/${deleted.id}`, {
      method: "PATCH",
      token,
      body: { metadata: { wells: 96 } },
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toMatch(PRIVATE_NAME);
    expect(fileDetail.parse(JSON.parse(text))).toMatchObject({
      local_state: "deleted",
      local_kept_reason: null,
      local_state_at: deleted.localStateAt?.toISOString(),
    });
  });

  it("returns an instrument's retention setting", async () => {
    const instrument = await seedDeletingInstrument();
    const updatedAt = daysAgo(3);
    await getTestDb()
      .update(instruments)
      .set({ localRetentionUpdatedAt: updatedAt })
      .where(eq(instruments.id, instrument.id));

    const body = instrumentDetail.parse(
      await get(`/api/v1/instruments/${instrument.id}`)
    );

    expect(body.local_retention).toEqual({
      mode: "delete",
      days: 30,
      policy_version: 7,
      updated_at: updatedAt.toISOString(),
    });
  });
});

describe("the run page", () => {
  async function runPage(instrument: TestInstrument, run: TestRun) {
    const res = await api(`/instruments/${instrument.id}/runs/${run.runId}`, {
      headers: { Accept: "text/html", Cookie: cookie },
    });
    expect(res.status).toBe(200);
    // React puts a comment between adjacent pieces of text.
    const html = (await res.text()).replaceAll("<!-- -->", "");
    // Every page carries the changelog, which can use the same words. So the
    // two lines are read from their own places.
    const [timestamps] =
      /Reported [A-Z][a-z]{2} [\s\S]*?<\/div>/.exec(html) ?? [];
    const [counts] = /\d+ waiting on the instrument PC[^<]*/.exec(html) ?? [];
    return { counts, html, timestamps };
  }

  it("shows the PC copy, the counts and why a file was kept, without the folder", async () => {
    const { instrument, run } = await seedPrivateRun();

    const { counts, html, timestamps } = await runPage(instrument, run);

    expect(timestamps).toMatch(
      />Deleted from the PC [A-Z][a-z]{2} \d+, (\d{4} )?\d+:\d\d [AP]M, except 1 file</
    );
    expect(counts).toBe(
      "0 waiting on the instrument PC · 1 deleted from the instrument PC · 1 kept on the instrument PC · 2 uploaded"
    );
    expect(html).toContain("Kept on the PC: marked read-only");
    // Both files are in the table, and the PDF and the CSV are report files too.
    expect(html).toContain("b.pdf");
    expect(html).not.toMatch(PRIVATE_NAME);
    expect(html).not.toContain("localFolder");
  });

  it("says nothing about the PC when there is nothing to report", async () => {
    const instrument = await seedDeletingInstrument();
    await setPolicy(instrument.id, { mode: "off" });
    const run = await seedRun(instrument);
    await seedFile(run, "a.csv");
    const off = await runPage(instrument, run);
    expect(off.timestamps).toContain("Updated ");
    expect(off.timestamps).not.toContain("the PC");
    expect(off.counts).toBe("0 waiting on the instrument PC · 1 uploaded");

    await setPolicy(instrument.id, { mode: "delete" });
    const due = await runPage(instrument, run);
    expect(due.timestamps).toContain(">Due to leave the PC ");
  });

  it("keeps what the watcher did on the page after retention is turned off", async () => {
    const instrument = await seedDeletingInstrument();
    const stopped = await seedRun(instrument);
    await seedFile(stopped, "a.csv", goneAt(1));
    await seedFile(stopped, "b.csv");
    await seedFile(stopped, "c.csv");
    const kept = await seedRun(instrument);
    await seedFile(kept, "a.csv", {
      localKeptReason: "changed",
      localState: "kept",
      localStateAt: daysAgo(1),
    });
    await setPolicy(instrument.id, { mode: "off" });

    const stoppedPage = await runPage(instrument, stopped);
    expect(stoppedPage.timestamps).toMatch(
      />Deleted from the PC [^<]*, except 2 files</
    );
    expect(stoppedPage.counts).toBe(
      "0 waiting on the instrument PC · 1 deleted from the instrument PC · 3 uploaded"
    );
    const keptPage = await runPage(instrument, kept);
    expect(keptPage.timestamps).toContain(">Kept on the PC: 1 file<");
    expect(keptPage.counts).toBe(
      "0 waiting on the instrument PC · 1 kept on the instrument PC · 1 uploaded"
    );
  });

  it("doesn't call a file deleted when the watcher didn't delete it", async () => {
    const instrument = await seedDeletingInstrument();
    const run = await seedRun(instrument);
    await seedFile(run, "a.csv", {
      localState: "not_found",
      localStateAt: daysAgo(1),
    });
    const { counts, timestamps } = await runPage(instrument, run);
    expect(timestamps).toContain(">Not found on the PC ");
    expect(counts).toBe("0 waiting on the instrument PC · 1 uploaded");
  });
});
