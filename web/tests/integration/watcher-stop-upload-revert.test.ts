import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  files,
  instrumentRuns,
  instruments,
  watcherEvents,
  watchers,
} from "@/lib/db/schema";
import {
  api,
  closeTestDb,
  getTestDb,
  resetDb,
  seedTestUser,
} from "@/tests/integration/helpers";

// A non-`watching` heartbeat (graceful `stopped` on shutdown) reverts the
// instrument's still-queued upload requests to `detected` so they don't sit
// stuck with no watcher to drain them. A `stopped` heartbeat marked
// `status_reason: "system_shutdown"` (Windows is restarting the PC) or
// `"auto_update"` (the watcher stops to install an update) is the exception:
// the requests stay queued for the watcher to drain after it starts again, and
// the cron sweep cancels them if it doesn't come back.

// Must match CRON_SECRET set on the test server in global-setup.ts.
const CRON_SECRET = "test-cron-secret";

const MINUTE_MS = 60 * 1000;

async function seedQueuedRun(
  instrumentId: string,
  runId: string,
  token: string
): Promise<number[]> {
  const db = getTestDb();
  await db.insert(instruments).values({
    id: instrumentId,
    displayName: `Instrument ${instrumentId}`,
    status: "active",
  });

  const created = await api(`/api/v1/instruments/${instrumentId}/runs`, {
    method: "POST",
    token,
    body: {
      run_id: runId,
      source: "watcher",
      detected_files: [
        { relative_path: "a.csv", filename: "a.csv", size_bytes: 1 },
        { relative_path: "b.csv", filename: "b.csv", size_bytes: 1 },
      ],
    },
  });
  expect(created.ok).toBe(true);

  const [run] = await db
    .select({ id: instrumentRuns.id })
    .from(instrumentRuns)
    .where(
      and(
        eq(instrumentRuns.instrumentId, instrumentId),
        eq(instrumentRuns.runId, runId)
      )
    );
  const rows = await db
    .select({ id: files.id })
    .from(files)
    .where(eq(files.instrumentRunId, run.id));
  const ids = rows.map((r) => r.id);

  await db
    .update(files)
    .set({ status: "upload_requested", uploadRequestedAt: new Date() })
    .where(inArray(files.id, ids));
  return ids;
}

async function insertWatcher(
  instrumentId: string,
  hostname: string
): Promise<string> {
  const [w] = await getTestDb()
    .insert(watchers)
    .values({
      instrumentId,
      hostname,
      status: "watching",
      lastHeartbeatAt: new Date(),
    })
    .returning({ id: watchers.id });
  return w.id;
}

describe("Heartbeat — revert upload queue on watcher stop", () => {
  // `token` sends the heartbeats, which binds each watcher to it. A token
  // bound to a watcher may create runs only on that watcher's instrument and
  // can't deregister watchers, so `runToken`, which no watcher is bound to,
  // seeds the runs and deregisters.
  let token: string;
  let runToken: string;

  beforeAll(async () => {
    await resetDb();
    ({ token } = await seedTestUser());
    ({ token: runToken } = await seedTestUser());
  });

  afterAll(async () => {
    await closeTestDb();
  });

  it("reverts queued files to detected when the watcher reports stopped", async () => {
    const instrumentId = "stop-revert-inst";
    const ids = await seedQueuedRun(instrumentId, "run-1", runToken);
    const watcherId = await insertWatcher(instrumentId, "lab-pc");

    const res = await api(`/api/v1/watchers/${watcherId}/heartbeat`, {
      method: "POST",
      token,
      body: { status: "stopped" },
    });
    expect(res.status).toBe(200);

    const db = getTestDb();
    const rows = await db
      .select({
        status: files.status,
        uploadRequestedAt: files.uploadRequestedAt,
      })
      .from(files)
      .where(inArray(files.id, ids));
    for (const r of rows) {
      expect(r.status).toBe("detected");
      expect(r.uploadRequestedAt).toBeNull();
    }

    const events = await db
      .select()
      .from(watcherEvents)
      .where(eq(watcherEvents.watcherId, watcherId));
    const revert = events.find(
      (e) =>
        (e.details as { kind?: string } | null)?.kind ===
        "upload_requests_cancelled"
    );
    expect(revert).toBeTruthy();
    expect(revert?.eventType).toBe("watcher_stopped");
    expect((revert?.details as { reason?: string } | undefined)?.reason).toBe(
      "watcher_stopped"
    );
    expect(
      (revert?.details as { cancelled_count?: number } | undefined)
        ?.cancelled_count
    ).toBe(2);
  });

  it("keeps queued files when the stopped heartbeat says Windows is shutting down", async () => {
    const instrumentId = "stop-keep-system-shutdown-inst";
    const ids = await seedQueuedRun(instrumentId, "run-1", runToken);
    const watcherId = await insertWatcher(instrumentId, "lab-pc");

    const res = await api(`/api/v1/watchers/${watcherId}/heartbeat`, {
      method: "POST",
      token,
      body: { status: "stopped", status_reason: "system_shutdown" },
    });
    expect(res.status).toBe(200);

    const db = getTestDb();
    const rows = await db
      .select({
        status: files.status,
        uploadRequestedAt: files.uploadRequestedAt,
      })
      .from(files)
      .where(inArray(files.id, ids));
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.status).toBe("upload_requested");
      expect(r.uploadRequestedAt).not.toBeNull();
    }

    // The heartbeat itself is recorded as for any stop, and no cancellation is.
    // The reason stays on the watcher, which is how the web app knows that this
    // stop is one it expects the watcher to return from.
    const [watcher] = await db
      .select({ status: watchers.status, statusReason: watchers.statusReason })
      .from(watchers)
      .where(eq(watchers.id, watcherId));
    expect(watcher.status).toBe("stopped");
    expect(watcher.statusReason).toBe("system_shutdown");
    const events = await db
      .select()
      .from(watcherEvents)
      .where(eq(watcherEvents.watcherId, watcherId));
    expect(events).toHaveLength(0);
  });

  it("keeps queued files when the stopped heartbeat says the watcher is stopping to update", async () => {
    const instrumentId = "stop-keep-auto-update-inst";
    const ids = await seedQueuedRun(instrumentId, "run-1", runToken);
    const watcherId = await insertWatcher(instrumentId, "lab-pc");

    const res = await api(`/api/v1/watchers/${watcherId}/heartbeat`, {
      method: "POST",
      token,
      body: { status: "stopped", status_reason: "auto_update" },
    });
    expect(res.status).toBe(200);

    const db = getTestDb();
    const rows = await db
      .select({
        status: files.status,
        uploadRequestedAt: files.uploadRequestedAt,
      })
      .from(files)
      .where(inArray(files.id, ids));
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.status).toBe("upload_requested");
      expect(r.uploadRequestedAt).not.toBeNull();
    }

    const [watcher] = await db
      .select({ status: watchers.status, statusReason: watchers.statusReason })
      .from(watchers)
      .where(eq(watchers.id, watcherId));
    expect(watcher.status).toBe("stopped");
    expect(watcher.statusReason).toBe("auto_update");
    const events = await db
      .select()
      .from(watcherEvents)
      .where(eq(watcherEvents.watcherId, watcherId));
    expect(events).toHaveLength(0);
  });

  it("keeps queued files when the restart reason has spaces around it", async () => {
    const instrumentId = "stop-keep-padded-reason-inst";
    const ids = await seedQueuedRun(instrumentId, "run-1", runToken);
    const watcherId = await insertWatcher(instrumentId, "lab-pc");

    const res = await api(`/api/v1/watchers/${watcherId}/heartbeat`, {
      method: "POST",
      token,
      body: { status: "stopped", status_reason: " auto_update " },
    });
    expect(res.status).toBe(200);

    const rows = await getTestDb()
      .select({ status: files.status })
      .from(files)
      .where(inArray(files.id, ids));
    for (const r of rows) {
      expect(r.status).toBe("upload_requested");
    }
  });

  it("reverts queued files when a stopped heartbeat gives any other reason", async () => {
    const instrumentId = "stop-revert-other-reason-inst";
    const ids = await seedQueuedRun(instrumentId, "run-1", runToken);
    const watcherId = await insertWatcher(instrumentId, "lab-pc");

    const res = await api(`/api/v1/watchers/${watcherId}/heartbeat`, {
      method: "POST",
      token,
      body: { status: "stopped", status_reason: "shutdown" },
    });
    expect(res.status).toBe(200);

    const rows = await getTestDb()
      .select({ status: files.status })
      .from(files)
      .where(inArray(files.id, ids));
    for (const r of rows) {
      expect(r.status).toBe("detected");
    }
  });

  // The sweep is what cancels the kept files, so it follows each restart
  // reason. The watcher reads Unresponsive at the same 15 minutes (see
  // `watchers.test.ts`).
  it.each(["system_shutdown", "auto_update"])(
    "lets the sweep cancel the kept files if the watcher doesn't come back from a %s stop",
    async (reason) => {
      const instrumentId = `stop-keep-then-sweep-${reason}-inst`;
      const ids = await seedQueuedRun(instrumentId, "run-1", runToken);
      const watcherId = await insertWatcher(instrumentId, "lab-pc");
      const db = getTestDb();

      const res = await api(`/api/v1/watchers/${watcherId}/heartbeat`, {
        method: "POST",
        token,
        body: { status: "stopped", status_reason: reason },
      });
      expect(res.status).toBe(200);

      // Just after the stop the sweep leaves the files alone, within its grace.
      const early = await api("/api/cron/upload-queue-sweep", {
        headers: { Authorization: `Bearer ${CRON_SECRET}` },
      });
      expect(early.status).toBe(200);
      const queuedRows = await db
        .select({ status: files.status })
        .from(files)
        .where(inArray(files.id, ids));
      for (const r of queuedRows) {
        expect(r.status).toBe("upload_requested");
      }
      const waiting = await api(`/api/v1/watchers/${watcherId}`, { token });
      expect((await waiting.json()).status).toBe("stopped");

      // 20 minutes later, with no heartbeat since, the sweep cancels them, and
      // the watcher shows as Unresponsive (`stale`).
      await db
        .update(watchers)
        .set({ lastHeartbeatAt: new Date(Date.now() - 20 * MINUTE_MS) })
        .where(eq(watchers.id, watcherId));
      const gone = await api(`/api/v1/watchers/${watcherId}`, { token });
      expect((await gone.json()).status).toBe("stale");
      const late = await api("/api/cron/upload-queue-sweep", {
        headers: { Authorization: `Bearer ${CRON_SECRET}` },
      });
      expect(late.status).toBe(200);
      const revertedRows = await db
        .select({ status: files.status })
        .from(files)
        .where(inArray(files.id, ids));
      for (const r of revertedRows) {
        expect(r.status).toBe("detected");
      }
      const events = await db
        .select()
        .from(watcherEvents)
        .where(eq(watcherEvents.watcherId, watcherId));
      const revert = events.find(
        (e) =>
          (e.details as { kind?: string } | null)?.kind ===
          "upload_requests_cancelled"
      );
      expect((revert?.details as { reason?: string } | undefined)?.reason).toBe(
        "watcher_offline_sweep"
      );
    }
  );

  it("records no event when the stopped watcher had nothing queued", async () => {
    const instrumentId = "stop-revert-empty-inst";
    // A run with no files queued for upload.
    await getTestDb().insert(instruments).values({
      id: instrumentId,
      displayName: "Empty instrument",
      status: "active",
    });
    const watcherId = await insertWatcher(instrumentId, "lab-pc");

    const res = await api(`/api/v1/watchers/${watcherId}/heartbeat`, {
      method: "POST",
      token,
      body: { status: "stopped" },
    });
    expect(res.status).toBe(200);

    const events = await getTestDb()
      .select()
      .from(watcherEvents)
      .where(eq(watcherEvents.watcherId, watcherId));
    expect(events).toHaveLength(0);
  });

  it("leaves the queue intact on a normal watching heartbeat", async () => {
    const instrumentId = "stop-revert-watching-inst";
    const ids = await seedQueuedRun(instrumentId, "run-1", runToken);
    const watcherId = await insertWatcher(instrumentId, "lab-pc");

    const res = await api(`/api/v1/watchers/${watcherId}/heartbeat`, {
      method: "POST",
      token,
      body: { status: "watching" },
    });
    expect(res.status).toBe(200);

    const rows = await getTestDb()
      .select({ status: files.status })
      .from(files)
      .where(inArray(files.id, ids));
    for (const r of rows) {
      expect(r.status).toBe("upload_requested");
    }
  });

  it("leaves the queue intact on a registered (startup) heartbeat", async () => {
    const instrumentId = "stop-revert-registered-inst";
    const ids = await seedQueuedRun(instrumentId, "run-1", runToken);
    const watcherId = await insertWatcher(instrumentId, "lab-pc");

    const res = await api(`/api/v1/watchers/${watcherId}/heartbeat`, {
      method: "POST",
      token,
      body: { status: "registered" },
    });
    expect(res.status).toBe(200);

    const db = getTestDb();
    const rows = await db
      .select({ status: files.status })
      .from(files)
      .where(inArray(files.id, ids));
    for (const r of rows) {
      expect(r.status).toBe("upload_requested");
    }

    const events = await db
      .select()
      .from(watcherEvents)
      .where(eq(watcherEvents.watcherId, watcherId));
    expect(events).toHaveLength(0);
  });

  it("reverts queued files when the watcher is deregistered (DELETE)", async () => {
    const instrumentId = "deregister-revert-inst";
    const ids = await seedQueuedRun(instrumentId, "run-1", runToken);
    const watcherId = await insertWatcher(instrumentId, "lab-pc");

    const res = await api(`/api/v1/watchers/${watcherId}`, {
      method: "DELETE",
      token: runToken,
    });
    expect(res.status).toBe(200);

    const db = getTestDb();
    const rows = await db
      .select({
        status: files.status,
        uploadRequestedAt: files.uploadRequestedAt,
      })
      .from(files)
      .where(inArray(files.id, ids));
    for (const r of rows) {
      expect(r.status).toBe("detected");
      expect(r.uploadRequestedAt).toBeNull();
    }

    const events = await db
      .select()
      .from(watcherEvents)
      .where(eq(watcherEvents.watcherId, watcherId));
    const revert = events.find(
      (e) =>
        (e.details as { kind?: string } | null)?.kind ===
        "upload_requests_cancelled"
    );
    expect(revert?.eventType).toBe("watcher_stopped");
    expect((revert?.details as { reason?: string } | undefined)?.reason).toBe(
      "watcher_deregistered"
    );
  });
});
