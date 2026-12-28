import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  runCreated,
  runDeleted,
  runDetail,
  runListResponse,
  runUpdated,
} from "@/lib/api/openapi";
import { files, instrumentRuns, instruments } from "@/lib/db/schema";
import {
  api,
  clearCapturedSlackMessages,
  closeTestDb,
  getCapturedSlackMessages,
  getTestDb,
  resetDb,
  seedSessionCookie,
  seedTestUser,
  waitForServerIdle,
} from "@/tests/integration/helpers";

// What an operator reads in the Event Log when a deleted run refuses a request.
const DELETED_RUN_MESSAGE = {
  post: "This run was deleted on Data Hub. Restore it to add files.",
  patch: "This run was deleted on Data Hub. Restore it to make changes.",
  uploadUrl: "This run was deleted on Data Hub. Restore it to upload files.",
};

describe("Instrument Runs API", () => {
  let token: string;
  let tokenId: string;
  let userId: string;
  const instrumentId = "runs-test-instrument";

  beforeAll(async () => {
    await resetDb();
    ({ token, tokenId, userId } = await seedTestUser({
      tokenName: "Run Cleanup Bot",
    }));

    const db = getTestDb();
    await db.insert(instruments).values({
      id: instrumentId,
      displayName: "Runs Test Instrument",
      status: "active",
    });
  });

  afterAll(async () => {
    await closeTestDb();
  });

  // -------------------------------------------------------------------------
  // POST /api/v1/instruments/:instrumentId/runs
  // -------------------------------------------------------------------------

  it("POST creates a new run", async () => {
    const res = await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: { run_id: "run-001", source: "lambda" },
    });
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.instrument_id).toBe(instrumentId);
    expect(data.run_id).toBe("run-001");
    expect(data.source).toBe("lambda");
    expect(data.id).toBeTruthy();
    expect(data.metadata).toEqual({});
    // Drift guard: the live response must match its documented OpenAPI schema
    // (responses aren't validated at runtime, so this is the only backstop).
    runCreated.parse(data);
  });

  // Run creation is idempotent on (instrument_id, run_id). This handles the
  // race where a Lambda auto-creates a run that was already reported by the
  // watcher — the second call returns the existing record with 200 instead of 201.
  it("POST is idempotent — returns 200 for duplicate run_id", async () => {
    const res = await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: { run_id: "run-001", source: "lambda" },
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.run_id).toBe("run-001");
    runCreated.parse(data);
  });

  it("POST rejects missing run_id", async () => {
    const res = await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: { source: "lambda" },
    });
    expect(res.status).toBe(400);
  });

  it("POST rejects invalid source", async () => {
    const res = await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: { run_id: "run-bad-source", source: "invalid" },
    });
    expect(res.status).toBe(400);
  });

  it("POST returns 404 for nonexistent instrument", async () => {
    const res = await api("/api/v1/instruments/nonexistent/runs", {
      method: "POST",
      token,
      body: { run_id: "run-x", source: "lambda" },
    });
    expect(res.status).toBe(404);
  });

  // Watcher payloads can include detected_files alongside the run creation,
  // allowing atomic reporting of a run and its constituent files in a single
  // request. Files start in "detected" status (not yet uploaded to S3).
  it("POST with detected_files creates file records alongside the run", async () => {
    const res = await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: {
        run_id: "run-with-files",
        source: "watcher",
        detected_files: [
          {
            relative_path: "data_1.csv",
            filename: "data_1.csv",
            size_bytes: 1024,
          },
          {
            relative_path: "data_2.csv",
            filename: "data_2.csv",
            size_bytes: 2048,
          },
        ],
      },
    });
    expect(res.status).toBe(201);

    const detail = await api(
      `/api/v1/instruments/${instrumentId}/runs/run-with-files`,
      { token }
    );
    const detailData = await detail.json();
    expect(detailData.files.length).toBe(2);
  });

  // Path traversal guard: the watcher joins `relative_path` onto
  // its watch directory and reads the result, so a `..`/absolute path would
  // let an attacker exfiltrate arbitrary files from the instrument PC. The
  // API must reject such payloads before they ever reach the files table.
  it.each([
    "../../etc/passwd",
    "../escape.csv",
    "sub/../../escape.csv",
    "/etc/passwd",
    "C:\\Windows\\system32\\config\\SAM",
    "..\\..\\secret.csv",
  ])(
    "POST rejects detected_files with unsafe relative_path %s",
    async (bad) => {
      const res = await api(`/api/v1/instruments/${instrumentId}/runs`, {
        method: "POST",
        token,
        body: {
          run_id: `traversal-${encodeURIComponent(bad)}`,
          source: "watcher",
          detected_files: [{ relative_path: bad, filename: "passwd" }],
        },
      });
      expect(res.status).toBe(400);
    }
  );

  it("POST rejects detected_files with unsafe filename", async () => {
    const res = await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: {
        run_id: "traversal-filename",
        source: "watcher",
        detected_files: [
          { relative_path: "safe.csv", filename: "../../etc/passwd" },
        ],
      },
    });
    expect(res.status).toBe(400);
  });

  // -------------------------------------------------------------------------
  // GET /api/v1/instruments/:instrumentId/runs
  // -------------------------------------------------------------------------

  it("GET lists runs for an instrument with pagination", async () => {
    const res = await api(`/api/v1/instruments/${instrumentId}/runs`, {
      token,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.length).toBeGreaterThanOrEqual(2);
    expect(body.pagination).toBeTruthy();
    expect(body.pagination.total).toBeGreaterThanOrEqual(2);
    runListResponse.parse(body);
  });

  it("GET supports source filter", async () => {
    const res = await api(
      `/api/v1/instruments/${instrumentId}/runs?source=lambda`,
      { token }
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    for (const run of body.data) {
      expect(run.source).toBe("lambda");
    }
  });

  // -------------------------------------------------------------------------
  // GET /api/v1/instrument-runs (cross-instrument)
  // -------------------------------------------------------------------------

  it("GET /api/v1/instrument-runs lists runs across instruments", async () => {
    const res = await api("/api/v1/instrument-runs", { token });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.length).toBeGreaterThanOrEqual(2);
    expect(body.pagination).toBeTruthy();
    runListResponse.parse(body);
  });

  it("GET /api/v1/instrument-runs supports instrument_id filter", async () => {
    const res = await api(
      `/api/v1/instrument-runs?instrument_id=${instrumentId}`,
      { token }
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    for (const run of body.data) {
      expect(run.instrument_id).toBe(instrumentId);
    }
  });

  // -------------------------------------------------------------------------
  // GET /api/v1/instruments/:instrumentId/runs/:runId
  // -------------------------------------------------------------------------

  it("GET returns full run detail with files", async () => {
    const res = await api(`/api/v1/instruments/${instrumentId}/runs/run-001`, {
      token,
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.run_id).toBe("run-001");
    expect(data.instrument_id).toBe(instrumentId);
    expect(data).toHaveProperty("files");
    expect(data).toHaveProperty("metadata");
    runDetail.parse(data);
  });

  // Route handlers get the run ID already decoded, so a percent sign in the ID
  // must not be decoded a second time.
  it.each(["100% pure", "a#b?c", "with space", "%41"])(
    "GET finds a run whose ID is %j",
    async (specialRunId) => {
      const created = await api(`/api/v1/instruments/${instrumentId}/runs`, {
        method: "POST",
        token,
        body: { run_id: specialRunId, source: "lambda" },
      });
      expect(created.status).toBe(201);

      const res = await api(
        `/api/v1/instruments/${instrumentId}/runs/${encodeURIComponent(specialRunId)}`,
        { token }
      );
      expect(res.status).toBe(200);
      expect((await res.json()).run_id).toBe(specialRunId);
    }
  );

  it("GET returns 404 for nonexistent run", async () => {
    const res = await api(
      `/api/v1/instruments/${instrumentId}/runs/nonexistent-run`,
      { token }
    );
    expect(res.status).toBe(404);
  });

  // -------------------------------------------------------------------------
  // PATCH /api/v1/instruments/:instrumentId/runs/:runId
  // -------------------------------------------------------------------------

  // Metadata is a full replacement (not a deep merge). The Lambda writes the
  // complete metadata object after processing all files.
  it("PATCH updates run metadata", async () => {
    const res = await api(`/api/v1/instruments/${instrumentId}/runs/run-001`, {
      method: "PATCH",
      token,
      body: { metadata: { assay: "Bradford", plate: "96-well" } },
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.metadata).toEqual({ assay: "Bradford", plate: "96-well" });
    runUpdated.parse(data);
  });

  // The Hina Lambda writes run metadata only when this comes back empty.
  it("POST for an existing run returns the metadata written so far", async () => {
    const res = await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: { run_id: "run-001", source: "lambda" },
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.metadata).toEqual({ assay: "Bradford", plate: "96-well" });
    runCreated.parse(data);
  });

  it("PATCH rejects non-object metadata", async () => {
    const res = await api(`/api/v1/instruments/${instrumentId}/runs/run-001`, {
      method: "PATCH",
      token,
      body: { metadata: "not-an-object" },
    });
    expect(res.status).toBe(400);
  });

  it("PATCH returns 404 for nonexistent run", async () => {
    const res = await api(
      `/api/v1/instruments/${instrumentId}/runs/nonexistent`,
      { method: "PATCH", token, body: { metadata: {} } }
    );
    expect(res.status).toBe(404);
  });

  // -------------------------------------------------------------------------
  // DELETE /api/v1/instruments/:instrumentId/runs/:runId
  // -------------------------------------------------------------------------

  // Runs are soft-deleted (deleted_at set). Data Hub never hard-deletes runs
  // or S3 objects, so a soft-deleted run can always be restored.
  it("DELETE soft-deletes a run", async () => {
    const res = await api(`/api/v1/instruments/${instrumentId}/runs/run-001`, {
      method: "DELETE",
      token,
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.deleted_at).toBeTruthy();
    expect(data.run_id).toBe("run-001");
    // The token itself is recorded as the deleter, not its creator.
    expect(data.deleted_by).toBeNull();
    expect(data.deleted_by_token).toEqual({
      id: tokenId,
      name: "Run Cleanup Bot",
    });
    expect(data.already_applied).toBe(false);
    runDeleted.parse(data);
  });

  it("GET run detail names the token that deleted the run", async () => {
    const res = await api(`/api/v1/instruments/${instrumentId}/runs/run-001`, {
      token,
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.deleted_by).toBeNull();
    expect(data.deleted_by_token).toEqual({
      id: tokenId,
      name: "Run Cleanup Bot",
    });
    runDetail.parse(data);
  });

  it("restore clears whoever deleted the run", async () => {
    const res = await api(
      `/api/v1/instruments/${instrumentId}/runs/run-001/restore`,
      { method: "POST", token }
    );
    expect(res.status).toBe(200);

    const detail = await api(
      `/api/v1/instruments/${instrumentId}/runs/run-001`,
      { token }
    );
    const data = await detail.json();
    expect(data.deleted_at).toBeNull();
    expect(data.deleted_by).toBeNull();
    expect(data.deleted_by_token).toBeNull();

    // Put the run back in the deleted state the later tests expect.
    const again = await api(
      `/api/v1/instruments/${instrumentId}/runs/run-001`,
      {
        method: "DELETE",
        token,
      }
    );
    expect(again.status).toBe(200);
  });

  it("DELETE from a browser session records the user", async () => {
    const created = await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: { run_id: "run-by-person", source: "lambda" },
    });
    expect(created.status).toBe(201);

    const res = await api(
      `/api/v1/instruments/${instrumentId}/runs/run-by-person`,
      {
        method: "DELETE",
        headers: { Cookie: await seedSessionCookie(userId) },
      }
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.deleted_by).toBe(userId);
    expect(data.deleted_by_token).toBeNull();
    runDeleted.parse(data);
  });

  it("DELETE is idempotent — re-deleting an already-deleted run succeeds", async () => {
    const res = await api(`/api/v1/instruments/${instrumentId}/runs/run-001`, {
      method: "DELETE",
      token,
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.already_applied).toBe(true);
    expect(data.deleted_at).toBeTruthy();
    expect(data.run_id).toBe("run-001");
  });

  it("GET excludes soft-deleted runs by default", async () => {
    const res = await api(`/api/v1/instruments/${instrumentId}/runs`, {
      token,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    const found = body.data.find(
      (r: { run_id: string }) => r.run_id === "run-001"
    );
    expect(found).toBeFalsy();
  });

  it("GET with include_deleted=true includes soft-deleted runs", async () => {
    const res = await api(
      `/api/v1/instruments/${instrumentId}/runs?include_deleted=true`,
      { token }
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    const found = body.data.find(
      (r: { run_id: string }) => r.run_id === "run-001"
    );
    expect(found).toBeTruthy();
    expect(found.deleted_at).toBeTruthy();
  });

  it("PATCH returns 409 for soft-deleted run", async () => {
    const res = await api(`/api/v1/instruments/${instrumentId}/runs/run-001`, {
      method: "PATCH",
      token,
      body: { metadata: { should: "fail" } },
    });
    expect(res.status).toBe(409);
  });

  // A watcher that forgot a deleted run reports it again as a new run. The
  // server refuses that report, so the new file is not attached to the run.
  // Each test makes its own run, so it passes when it runs alone.
  describe("reports of a deleted run", () => {
    const runsPath = `/api/v1/instruments/${instrumentId}/runs`;
    const firstFile = {
      relative_path: "first.csv",
      filename: "first.csv",
      size_bytes: 1,
    };
    const secondFile = {
      relative_path: "second.csv",
      filename: "second.csv",
      size_bytes: 2,
    };

    // Reports a run with one file, as a watcher does, then deletes it.
    async function deletedRun(
      runId: string,
      acquiredAt?: string
    ): Promise<string> {
      const created = await api(runsPath, {
        method: "POST",
        token,
        body: {
          run_id: runId,
          source: "watcher",
          ...(acquiredAt && { acquired_at: acquiredAt }),
          detected_files: [firstFile],
        },
      });
      expect(created.status).toBe(201);
      const { id } = await created.json();
      const deleted = await api(`${runsPath}/${runId}`, {
        method: "DELETE",
        token,
      });
      expect(deleted.status).toBe(200);
      return id;
    }

    async function storedRun(runId: string) {
      const [row] = await getTestDb()
        .select()
        .from(instrumentRuns)
        .where(
          and(
            eq(instrumentRuns.instrumentId, instrumentId),
            eq(instrumentRuns.runId, runId)
          )
        );
      return row;
    }

    async function fileNames(runRowId: string) {
      const rows = await getTestDb()
        .select({ filename: files.filename })
        .from(files)
        .where(eq(files.instrumentRunId, runRowId));
      return rows.map((r) => r.filename).sort();
    }

    it("is refused for a watcher, and attaches no files", async () => {
      const runId = "run-deleted-watcher-report";
      const runRowId = await deletedRun(runId);

      const refused = await api(runsPath, {
        method: "POST",
        token,
        body: {
          run_id: runId,
          source: "watcher",
          detected_files: [firstFile, secondFile],
        },
      });
      expect(refused.status).toBe(409);
      expect((await refused.json()).error.code).toBe("CONFLICT");
      expect(await fileNames(runRowId)).toEqual(["first.csv"]);
    });

    it("is refused for a watcher's source even when the body carries nothing else", async () => {
      const runId = "run-deleted-watcher-no-files";
      await deletedRun(runId);

      const refused = await api(runsPath, {
        method: "POST",
        token,
        body: { run_id: runId, source: "watcher" },
      });
      expect(refused.status).toBe(409);
    });

    it("is refused for the Lambda's source when the body carries files", async () => {
      const runId = "run-deleted-lambda-with-files";
      const runRowId = await deletedRun(runId);

      const refused = await api(runsPath, {
        method: "POST",
        token,
        body: { run_id: runId, source: "lambda", detected_files: [secondFile] },
      });
      expect(refused.status).toBe(409);
      expect((await refused.json()).error.details).toEqual({
        reason: "run_deleted",
      });
      expect(await fileNames(runRowId)).toEqual(["first.csv"]);
    });

    it("is refused for the Lambda's source when the body carries an acquired_at", async () => {
      const runId = "run-deleted-lambda-with-acquired-at";
      await deletedRun(runId, "2026-03-02T08:00:00.000Z");

      const refused = await api(runsPath, {
        method: "POST",
        token,
        body: {
          run_id: runId,
          source: "lambda",
          acquired_at: "2026-03-01T08:00:00.000Z",
        },
      });
      expect(refused.status).toBe(409);
      expect((await storedRun(runId)).acquiredAt?.toISOString()).toBe(
        "2026-03-02T08:00:00.000Z"
      );
    });

    it("still returns the run to the Lambda's own call", async () => {
      const runId = "run-deleted-lambda-ensure-run";
      const runRowId = await deletedRun(runId);

      // What `ensure_run` in the Lambda sends: the run ID and the source.
      const res = await api(runsPath, {
        method: "POST",
        token,
        body: { run_id: runId, source: "lambda" },
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.id).toBe(runRowId);
      expect(data.run_id).toBe(runId);
      expect(await fileNames(runRowId)).toEqual(["first.csv"]);
      expect((await storedRun(runId)).deletedAt).not.toBeNull();
    });

    it("does not move the run's acquired_at earlier", async () => {
      const runId = "run-deleted-acquired-at";
      await deletedRun(runId, "2026-03-02T08:00:00.000Z");

      const refused = await api(runsPath, {
        method: "POST",
        token,
        body: {
          run_id: runId,
          source: "watcher",
          acquired_at: "2026-03-01T08:00:00.000Z",
          detected_files: [
            {
              ...secondFile,
              file_created_at: "2026-03-01T07:00:00.000Z",
            },
          ],
        },
      });
      expect(refused.status).toBe(409);
      expect((await storedRun(runId)).acquiredAt?.toISOString()).toBe(
        "2026-03-02T08:00:00.000Z"
      );
    });

    it("carries the run_deleted reason on every refusal of a deleted run", async () => {
      const runId = "run-deleted-every-refusal";
      await deletedRun(runId);

      const post = await api(runsPath, {
        method: "POST",
        token,
        body: {
          run_id: runId,
          source: "watcher",
          detected_files: [secondFile],
        },
      });
      const patch = await api(`${runsPath}/${runId}`, {
        method: "PATCH",
        token,
        body: { detected_files: [secondFile] },
      });
      const uploadUrl = await api(`${runsPath}/${runId}/request-upload-url`, {
        method: "POST",
        token,
        body: { filename: "second.csv", relative_path: "second.csv" },
      });

      const expected = [
        [post, DELETED_RUN_MESSAGE.post],
        [patch, DELETED_RUN_MESSAGE.patch],
        [uploadUrl, DELETED_RUN_MESSAGE.uploadUrl],
      ] as const;
      for (const [res, message] of expected) {
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({
          error: {
            code: "CONFLICT",
            message,
            details: { reason: "run_deleted" },
          },
        });
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Slack notification on run creation
//
// The web app fires one Slack message per newly-created run. The
// `onConflictDoNothing` upsert in the route guarantees "first time only", so
// duplicate POSTs (which return 200) must not re-notify. We use a separate
// describe block so the capture buffer is isolated from the rest of the suite.
// ---------------------------------------------------------------------------

describe("Run creation Slack notification", () => {
  let token: string;
  const instrumentId = "slack-notif-instrument";
  const instrumentDisplayName = "Slack Notification Instrument";

  beforeAll(async () => {
    ({ token } = await seedTestUser());
    const db = getTestDb();
    await db.insert(instruments).values({
      id: instrumentId,
      displayName: instrumentDisplayName,
      status: "active",
    });
  });

  beforeEach(async () => {
    await clearCapturedSlackMessages();
  });

  afterAll(async () => {
    await closeTestDb();
  });

  it("POST sends a Slack message on first-time run creation only", async () => {
    const runId = "slack-run-001";

    const first = await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: { run_id: runId, source: "lambda" },
    });
    expect(first.status).toBe(201);

    const duplicate = await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: { run_id: runId, source: "lambda" },
    });
    expect(duplicate.status).toBe(200);

    // Messages are sent after the response.
    await waitForServerIdle();
    const messages = await getCapturedSlackMessages();
    expect(messages).toHaveLength(1);
    expect(messages[0].text).toContain(instrumentDisplayName);
    expect(messages[0].text).toContain(runId);
    expect(messages[0].text).toContain(
      `/instruments/${instrumentId}/runs/${runId}`
    );
    expect(messages[0].text).toContain("View in Data Hub");
  });
});

// ---------------------------------------------------------------------------
// Run acquisition time
//
// `acquired_at` is the run's actual on-instrument timestamp (min of the
// constituent files' birthtimes). It is supplied by the watcher on POST
// and may move earlier — never later — via subsequent PATCHes when an
// out-of-order stable file reveals an earlier birthtime. The list query
// also sorts and date-filters on coalesce(acquired_at, created_at).
// ---------------------------------------------------------------------------

describe("Run acquired_at", () => {
  let token: string;
  const instrumentId = "acquired-at-instrument";

  beforeAll(async () => {
    ({ token } = await seedTestUser());
    const db = getTestDb();
    await db.insert(instruments).values({
      id: instrumentId,
      displayName: "Acquired-At Instrument",
      status: "active",
    });
  });

  afterAll(async () => {
    await closeTestDb();
  });

  it("POST stores explicit acquired_at and returns it on GET detail", async () => {
    const acquiredAt = "2025-01-15T08:30:00.000Z";
    const res = await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: {
        run_id: "explicit-acquired",
        source: "watcher",
        acquired_at: acquiredAt,
      },
    });
    expect(res.status).toBe(201);

    const detail = await api(
      `/api/v1/instruments/${instrumentId}/runs/explicit-acquired`,
      { token }
    );
    const data = await detail.json();
    expect(new Date(data.acquired_at).toISOString()).toBe(acquiredAt);
  });

  it("POST without acquired_at derives the floor from detected_files", async () => {
    const res = await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: {
        run_id: "derived-acquired",
        source: "watcher",
        detected_files: [
          {
            relative_path: "later.csv",
            filename: "later.csv",
            size_bytes: 10,
            file_created_at: "2025-02-01T12:00:00.000Z",
          },
          {
            relative_path: "earliest.csv",
            filename: "earliest.csv",
            size_bytes: 20,
            file_created_at: "2025-02-01T10:00:00.000Z",
          },
        ],
      },
    });
    expect(res.status).toBe(201);

    const detail = await api(
      `/api/v1/instruments/${instrumentId}/runs/derived-acquired`,
      { token }
    );
    const data = await detail.json();
    expect(new Date(data.acquired_at).toISOString()).toBe(
      "2025-02-01T10:00:00.000Z"
    );
  });

  it("PATCH with an earlier acquired_at moves the value backward", async () => {
    await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: {
        run_id: "patch-earlier",
        source: "watcher",
        acquired_at: "2025-03-10T12:00:00.000Z",
      },
    });

    const patch = await api(
      `/api/v1/instruments/${instrumentId}/runs/patch-earlier`,
      {
        method: "PATCH",
        token,
        body: { acquired_at: "2025-03-10T08:00:00.000Z" },
      }
    );
    expect(patch.status).toBe(200);
    const data = await patch.json();
    expect(new Date(data.acquired_at).toISOString()).toBe(
      "2025-03-10T08:00:00.000Z"
    );
  });

  it("PATCH with a later acquired_at is ignored (LEAST semantics)", async () => {
    await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: {
        run_id: "patch-later",
        source: "watcher",
        acquired_at: "2025-04-05T08:00:00.000Z",
      },
    });

    const patch = await api(
      `/api/v1/instruments/${instrumentId}/runs/patch-later`,
      {
        method: "PATCH",
        token,
        body: { acquired_at: "2025-04-05T20:00:00.000Z" },
      }
    );
    expect(patch.status).toBe(200);
    const data = await patch.json();
    expect(new Date(data.acquired_at).toISOString()).toBe(
      "2025-04-05T08:00:00.000Z"
    );
  });

  it("GET list orders by coalesce(acquired_at, created_at) by default", async () => {
    // Insert two backfilled runs whose acquired_at predates the runs
    // already created in this describe block. The default sort (desc)
    // should still place them after the current-day runs because their
    // acquired_at is older — even though they were inserted later (so
    // their created_at is newer).
    const newest = "9000-01-01T00:00:00.000Z";
    const oldest = "2010-01-01T00:00:00.000Z";

    await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: {
        run_id: "sort-newest",
        source: "watcher",
        acquired_at: newest,
      },
    });
    await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: {
        run_id: "sort-oldest",
        source: "watcher",
        acquired_at: oldest,
      },
    });

    const res = await api(
      `/api/v1/instruments/${instrumentId}/runs?per_page=100`,
      { token }
    );
    const body = await res.json();
    const ids: string[] = body.data.map((r: { run_id: string }) => r.run_id);
    expect(ids.indexOf("sort-newest")).toBeLessThan(ids.indexOf("sort-oldest"));
    // sort-newest should be first overall — its acquired_at (year 9000)
    // is later than every other run's acquired_at OR created_at.
    expect(ids[0]).toBe("sort-newest");
  });

  // Regression: drizzle's `gte`/`lte` against a raw SQL fragment skips the
  // column-level type coercion, so a JS Date would reach the driver untyped.
  // The implementation binds ISO strings explicitly and casts to timestamptz
  // on the server.
  it("GET list date_from/date_to filter against coalesce(acquired_at, created_at)", async () => {
    const res = await api(
      `/api/v1/instruments/${instrumentId}/runs?date_from=2009-01-01&date_to=2010-12-31&per_page=100`,
      { token }
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    const ids = body.data.map((r: { run_id: string }) => r.run_id);
    expect(ids).toContain("sort-oldest");
    expect(ids).not.toContain("sort-newest");
  });
});
