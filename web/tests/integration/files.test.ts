import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adoptPreUploadFile } from "@/lib/api/files";
import { fileDeleted, fileDetail, runReprocessed } from "@/lib/api/openapi";
import {
  instrumentRuns,
  instruments,
  files as schemaFiles,
} from "@/lib/db/schema";
import {
  api,
  closeTestDb,
  getTestDb,
  resetDb,
  seedTestUser,
} from "@/tests/integration/helpers";
import {
  TEST_PROCESSED_BUCKET,
  TEST_RAW_BUCKET,
} from "@/tests/integration/test-buckets";

// Files have two distinct lifecycle paths through the status state machine:
//
//   Watcher path:  detected → [upload_requested →] uploaded → processing → completed|failed
//   Lambda path:   (created as "uploaded" via POST .../files) → processing → completed|failed
//
// The watcher path starts with files detected on a local filesystem that must
// be uploaded to S3. The Lambda path starts with files already in S3 (the
// Lambda function creates the file record after the S3 object exists).
//
// `fileId` tracks a watcher-path file; `lambdaFileId` tracks a Lambda-path file.
// Tests drive each through its full lifecycle to verify the state machine.
describe("Files API", () => {
  let token: string;
  let tokenId: string;
  // Use a processable instrument_type so reprocess eligibility reaches
  // the Lambda-config check (see `isProcessableInstrumentType`).
  const instrumentId = "akta-fplc";
  const runId = "files-test-run";
  let fileId: number;
  let secondFileId: number;
  let thirdFileId: number;
  let lambdaFileId: number;

  beforeAll(async () => {
    await resetDb();
    ({ token, tokenId } = await seedTestUser());

    const db = getTestDb();
    await db.insert(instruments).values({
      id: instrumentId,
      displayName: "Akta FPLC",
      status: "active",
      instrumentType: "fplc",
    });

    // Create a run with detected files (watcher path)
    await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: {
        run_id: runId,
        source: "watcher",
        detected_files: [
          {
            relative_path: "sample.csv",
            filename: "sample.csv",
            size_bytes: 512,
          },
          {
            relative_path: "sample2.csv",
            filename: "sample2.csv",
            size_bytes: 1024,
          },
          {
            relative_path: "sample3.csv",
            filename: "sample3.csv",
            size_bytes: 256,
          },
        ],
      },
    });

    // Fetch the run and store file IDs by filename for targeted assertions.
    const detail = await api(
      `/api/v1/instruments/${instrumentId}/runs/${runId}`,
      { token }
    );
    const detailData = await detail.json();
    const byName = (name: string) =>
      detailData.files.find((f: { filename: string }) => f.filename === name)
        ?.id;
    fileId = byName("sample.csv");
    secondFileId = byName("sample2.csv");
    thirdFileId = byName("sample3.csv");
  });

  afterAll(async () => {
    await closeTestDb();
  });

  // -------------------------------------------------------------------------
  // POST /api/v1/instruments/:instrumentId/runs/:runId/files (Lambda path)
  // -------------------------------------------------------------------------

  // Lambda creates files already in S3, so they start in "uploaded" status
  // rather than "detected". The s3_bucket/s3_key identify the S3 object.
  // We also write relative_path = filename so subsequent watcher detected_files
  // reports for the same path can dedup against the existing
  // (instrument_run_id, relative_path) partial unique index.
  it("POST creates a file with uploaded status (Lambda path)", async () => {
    const res = await api(
      `/api/v1/instruments/${instrumentId}/runs/${runId}/files`,
      {
        method: "POST",
        token,
        body: {
          s3_bucket: TEST_PROCESSED_BUCKET,
          s3_key: `${instrumentId}/${runId}/processed_output.csv`,
          filename: "processed_output.csv",
          content_type: "text/csv",
          size_bytes: 4096,
          category: "processed",
        },
      }
    );
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.status).toBe("uploaded");
    expect(data.s3_bucket).toBe(TEST_PROCESSED_BUCKET);
    expect(data.category).toBe("processed");
    expect(data.relative_path).toBe("processed_output.csv");
    lambdaFileId = data.id;
    // Drift guard: live responses must match their documented OpenAPI schemas
    // (responses aren't validated at runtime, so this is the only backstop).
    fileDetail.parse(data);
  });

  // Reconcile case 1: the watcher reported a detected row first, then the
  // Lambda fires after the file lands in S3. The Lambda path must adopt the
  // existing row (UPDATE in place) instead of inserting a parallel one — this
  // is the duplicate-row bug fix.
  it("POST adopts an existing detected row (reconcile in place)", async () => {
    const reconcileRunId = "files-reconcile-detected-run";
    const filename = "reconcile_detected.csv";

    // Watcher path: create a run with a detected file.
    await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: {
        run_id: reconcileRunId,
        source: "watcher",
        detected_files: [
          {
            relative_path: `subfolder/${filename}`,
            filename,
            size_bytes: 256,
          },
        ],
      },
    });

    const detail = await api(
      `/api/v1/instruments/${instrumentId}/runs/${reconcileRunId}`,
      { token }
    );
    const detailData = await detail.json();
    const detectedFile = detailData.files.find(
      (f: { filename: string }) => f.filename === filename
    );
    expect(detectedFile.status).toBe("detected");
    expect(detectedFile.s3_key).toBeNull();
    const detectedFileId = detectedFile.id;

    // Lambda path: same filename. Should UPDATE the detected row, not insert.
    const res = await api(
      `/api/v1/instruments/${instrumentId}/runs/${reconcileRunId}/files`,
      {
        method: "POST",
        token,
        body: {
          s3_bucket: TEST_RAW_BUCKET,
          s3_key: `${instrumentId}/${reconcileRunId}/${filename}`,
          filename,
          content_type: "text/csv",
          size_bytes: 256,
        },
      }
    );

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.id).toBe(detectedFileId);
    expect(data.status).toBe("uploaded");
    expect(data.s3_key).toBe(`${instrumentId}/${reconcileRunId}/${filename}`);
    expect(data.uploaded_at).toBeTruthy();
    // The watcher's relative_path is preserved, not overwritten.
    expect(data.relative_path).toBe(`subfolder/${filename}`);

    // Verify only one active row exists for this (run, filename) pair.
    const after = await api(
      `/api/v1/instruments/${instrumentId}/runs/${reconcileRunId}`,
      { token }
    );
    const afterData = await after.json();
    const matching = afterData.files.filter(
      (f: { filename: string }) => f.filename === filename
    );
    expect(matching).toHaveLength(1);
    expect(matching[0].id).toBe(detectedFileId);
  });

  // Reconcile case 2: a Lambda retry hits an already-uploaded row. Status
  // must not regress and the same id must be returned (idempotent).
  it("POST returns existing row unchanged when already uploaded (Lambda retry)", async () => {
    // Drive the previously-adopted row to "processing" so we can verify the
    // reconcile path doesn't regress beyond uploaded either.
    const reconcileRunId = "files-reconcile-detected-run";
    const filename = "reconcile_detected.csv";

    // Find the existing row's id.
    const detail = await api(
      `/api/v1/instruments/${instrumentId}/runs/${reconcileRunId}`,
      { token }
    );
    const detailData = await detail.json();
    const existing = detailData.files.find(
      (f: { filename: string }) => f.filename === filename
    );
    expect(existing.status).toBe("uploaded");

    // Re-POST with the same filename — simulating a Lambda retry.
    const res = await api(
      `/api/v1/instruments/${instrumentId}/runs/${reconcileRunId}/files`,
      {
        method: "POST",
        token,
        body: {
          s3_bucket: TEST_RAW_BUCKET,
          s3_key: `${instrumentId}/${reconcileRunId}/${filename}`,
          filename,
        },
      }
    );

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.id).toBe(existing.id);
    expect(data.status).toBe("uploaded");
  });

  // The Lambda omits content_type/size_bytes when registering a raw upload.
  // Adoption must keep what the watcher's detected_files report recorded —
  // overwriting with null is how the .AZE backlog lost its sizes.
  it("POST adoption preserves existing size_bytes and content_type when omitted", async () => {
    const adoptRunId = "files-adopt-preserve-run";
    const sizedFile = "preserve_size.aze";
    const typedFile = "preserve_type.aze";

    await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: {
        run_id: adoptRunId,
        source: "watcher",
        detected_files: [
          {
            relative_path: sizedFile,
            filename: sizedFile,
            size_bytes: 7_340_032,
          },
          {
            relative_path: typedFile,
            filename: typedFile,
            size_bytes: 1024,
          },
        ],
      },
    });

    const detail = await api(
      `/api/v1/instruments/${instrumentId}/runs/${adoptRunId}`,
      { token }
    );
    const detailData = await detail.json();
    const typed = detailData.files.find(
      (f: { filename: string }) => f.filename === typedFile
    );

    // Give one detected row a content type while it is still pre-upload.
    const patchRes = await api(`/api/v1/files/${typed.id}`, {
      method: "PATCH",
      token,
      body: { content_type: "application/octet-stream" },
    });
    expect(patchRes.status).toBe(200);

    // Lambda path adopts both rows, omitting size_bytes and content_type.
    for (const filename of [sizedFile, typedFile]) {
      const res = await api(
        `/api/v1/instruments/${instrumentId}/runs/${adoptRunId}/files`,
        {
          method: "POST",
          token,
          body: {
            s3_bucket: TEST_RAW_BUCKET,
            s3_key: `${instrumentId}/${adoptRunId}/${filename}`,
            filename,
          },
        }
      );
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.status).toBe("uploaded");
      if (filename === sizedFile) {
        expect(data.size_bytes).toBe(7_340_032);
        expect(data.content_type).toBeNull();
      } else {
        expect(data.size_bytes).toBe(1024);
        expect(data.content_type).toBe("application/octet-stream");
      }
    }
  });

  // Idempotent on s3_key via a partial unique index. This prevents duplicate
  // file records when the Lambda retries after a timeout.
  it("POST is idempotent on s3_key — returns 200 for duplicate", async () => {
    const res = await api(
      `/api/v1/instruments/${instrumentId}/runs/${runId}/files`,
      {
        method: "POST",
        token,
        body: {
          s3_bucket: TEST_PROCESSED_BUCKET,
          s3_key: `${instrumentId}/${runId}/processed_output.csv`,
          filename: "processed_output.csv",
          category: "processed",
        },
      }
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.id).toBe(lambdaFileId);
  });

  it("POST rejects missing required fields", async () => {
    const res = await api(
      `/api/v1/instruments/${instrumentId}/runs/${runId}/files`,
      {
        method: "POST",
        token,
        body: { filename: "test.csv" },
      }
    );
    expect(res.status).toBe(400);
  });

  it("POST returns 404 for nonexistent run", async () => {
    const res = await api(
      `/api/v1/instruments/${instrumentId}/runs/nonexistent-run/files`,
      {
        method: "POST",
        token,
        body: {
          s3_bucket: "b",
          s3_key: "k",
          filename: "f.csv",
        },
      }
    );
    expect(res.status).toBe(404);
  });

  // Pins the scope check on authorizeToken (PAT-only helper used by this
  // route). A valid PAT without files:create must not reach the create /
  // adopt logic — the same surface a browser session with `*` used to
  // abuse via S3 location injection (ENG-1455).
  it("POST returns 403 without files:create scope", async () => {
    const { token: scopedToken } = await seedTestUser({
      scopes: ["files:read"],
    });

    const res = await api(
      `/api/v1/instruments/${instrumentId}/runs/${runId}/files`,
      {
        method: "POST",
        token: scopedToken,
        body: {
          s3_bucket: TEST_RAW_BUCKET,
          s3_key: `${instrumentId}/${runId}/scope-denied.csv`,
          filename: "scope-denied.csv",
        },
      }
    );
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error.code).toBe("FORBIDDEN");
    expect(body.error.message).toMatch(/missing required scope: files:create/);
  });

  // Download links are signed for whatever location a row holds, so the
  // route must only store the file's own: `<instrument>/<run>/<filename>` in
  // the bucket for its category (ENG-2275).
  describe("POST only stores the file's own S3 location", () => {
    const locRunId = "files-location-run";
    const otherRunId = "files-location-other-run";

    async function runUuid(id: string): Promise<string> {
      const [row] = await getTestDb()
        .select({ id: instrumentRuns.id })
        .from(instrumentRuns)
        .where(
          and(
            eq(instrumentRuns.instrumentId, instrumentId),
            eq(instrumentRuns.runId, id)
          )
        );
      return row.id;
    }

    function postFile(id: string, body: Record<string, unknown>) {
      return api(`/api/v1/instruments/${instrumentId}/runs/${id}/files`, {
        method: "POST",
        token,
        body,
      });
    }

    beforeAll(async () => {
      for (const id of [locRunId, otherRunId]) {
        await api(`/api/v1/instruments/${instrumentId}/runs`, {
          method: "POST",
          token,
          body: { run_id: id, source: "lambda" },
        });
      }
    });

    const BAD_LOCATIONS: [
      label: string,
      body: () => Record<string, unknown>,
      message: RegExp,
    ][] = [
      [
        "a key under another instrument",
        () => ({
          s3_bucket: TEST_RAW_BUCKET,
          s3_key: `another-instrument/${locRunId}/a.csv`,
          filename: "a.csv",
        }),
        /s3_key must be/,
      ],
      [
        "a key under another run of this instrument",
        () => ({
          s3_bucket: TEST_RAW_BUCKET,
          s3_key: `${instrumentId}/${otherRunId}/a.csv`,
          filename: "a.csv",
        }),
        /s3_key must be/,
      ],
      [
        "a key in a folder below the run's",
        () => ({
          s3_bucket: TEST_RAW_BUCKET,
          s3_key: `${instrumentId}/${locRunId}/nested/a.csv`,
          filename: "a.csv",
        }),
        /s3_key must be/,
      ],
      [
        "a key whose name isn't the filename",
        () => ({
          s3_bucket: TEST_RAW_BUCKET,
          s3_key: `${instrumentId}/${locRunId}/b.csv`,
          filename: "a.csv",
        }),
        /s3_key must be/,
      ],
      [
        "a filename with a slash",
        () => ({
          s3_bucket: TEST_RAW_BUCKET,
          s3_key: `${instrumentId}/${locRunId}/nested/a.csv`,
          filename: "nested/a.csv",
        }),
        /filename must not contain/,
      ],
      [
        "a bucket Data Hub doesn't use",
        () => ({
          s3_bucket: "someone-elses-bucket",
          s3_key: `${instrumentId}/${locRunId}/a.csv`,
          filename: "a.csv",
        }),
        /s3_bucket must be Data Hub's raw bucket/,
      ],
      [
        "a raw file in the processed bucket",
        () => ({
          s3_bucket: TEST_PROCESSED_BUCKET,
          s3_key: `${instrumentId}/${locRunId}/a.csv`,
          filename: "a.csv",
        }),
        /s3_bucket must be Data Hub's raw bucket/,
      ],
      [
        "a processed file in the raw bucket",
        () => ({
          s3_bucket: TEST_RAW_BUCKET,
          s3_key: `${instrumentId}/${locRunId}/a.csv`,
          filename: "a.csv",
          category: "processed",
        }),
        /s3_bucket must be Data Hub's processed bucket/,
      ],
    ];

    it.each(BAD_LOCATIONS)(
      "rejects %s and stores nothing",
      async (_label, body, message) => {
        const sent = body();
        const res = await postFile(locRunId, sent);
        expect(res.status).toBe(400);
        const data = await res.json();
        expect(data.error.code).toBe("VALIDATION_ERROR");
        expect(data.error.message).toMatch(message);

        const rows = await getTestDb()
          .select({ id: schemaFiles.id })
          .from(schemaFiles)
          .where(
            and(
              eq(schemaFiles.instrumentRunId, await runUuid(locRunId)),
              eq(schemaFiles.filename, String(sent.filename))
            )
          );
        expect(rows).toHaveLength(0);
      }
    );

    it("leaves a pre-upload row with that filename alone", async () => {
      const filename = "waiting.csv";
      await api(`/api/v1/instruments/${instrumentId}/runs/${locRunId}`, {
        method: "PATCH",
        token,
        body: {
          detected_files: [
            { relative_path: filename, filename, size_bytes: 8 },
          ],
        },
      });

      const res = await postFile(locRunId, {
        s3_bucket: TEST_RAW_BUCKET,
        s3_key: `another-instrument/${otherRunId}/${filename}`,
        filename,
      });
      expect(res.status).toBe(400);

      const [row] = await getTestDb()
        .select()
        .from(schemaFiles)
        .where(
          and(
            eq(schemaFiles.instrumentRunId, await runUuid(locRunId)),
            eq(schemaFiles.filename, filename)
          )
        );
      expect(row.status).toBe("detected");
      expect(row.s3Bucket).toBeNull();
      expect(row.s3Key).toBeNull();
    });

    // A file's location is set once, when it leaves pre-upload. If the
    // watcher's PATCH and processing land between the route's read and its
    // write, the adopt must change nothing.
    it("doesn't adopt a row that left pre-upload after it was read", async () => {
      const filename = "moved-on.csv";
      const [row] = await getTestDb()
        .insert(schemaFiles)
        .values({
          instrumentRunId: await runUuid(locRunId),
          relativePath: filename,
          filename,
          status: "detected",
        })
        .returning();
      const canonicalKey = `${instrumentId}/${locRunId}/${filename}`;
      // What the watcher's PATCH and the Lambda's processing leave behind.
      await getTestDb()
        .update(schemaFiles)
        .set({
          status: "processing",
          s3Bucket: TEST_RAW_BUCKET,
          s3Key: canonicalKey,
          uploadedAt: new Date(),
          processingStartedAt: new Date(),
        })
        .where(eq(schemaFiles.id, row.id));

      const adopt = await adoptPreUploadFile(row.id, {
        s3Bucket: TEST_PROCESSED_BUCKET,
        s3Key: `${instrumentId}/${otherRunId}/${filename}`,
        category: "processed",
        uploadedAt: new Date(),
      });
      expect(adopt.kind).toBe("moved_on");

      const [after] = await getTestDb()
        .select()
        .from(schemaFiles)
        .where(eq(schemaFiles.id, row.id));
      expect(after.status).toBe("processing");
      expect(after.s3Bucket).toBe(TEST_RAW_BUCKET);
      expect(after.s3Key).toBe(canonicalKey);
      expect(after.category).toBe("raw");

      // Finish the row so it doesn't count toward the processing limit the
      // reprocess tests below rely on.
      await getTestDb()
        .update(schemaFiles)
        .set({ status: "completed", processedAt: new Date() })
        .where(eq(schemaFiles.id, row.id));
    });

    // A row dismissed between the route's read and its write no longer
    // blocks a new row, so the route inserts one instead of returning it.
    it("doesn't adopt a row that was dismissed after it was read", async () => {
      const filename = "dismissed-meanwhile.csv";
      const [row] = await getTestDb()
        .insert(schemaFiles)
        .values({
          instrumentRunId: await runUuid(locRunId),
          relativePath: filename,
          filename,
          status: "detected",
          deletedAt: new Date(),
        })
        .returning();

      const adopt = await adoptPreUploadFile(row.id, {
        s3Bucket: TEST_RAW_BUCKET,
        s3Key: `${instrumentId}/${locRunId}/${filename}`,
        category: "raw",
        uploadedAt: new Date(),
      });
      expect(adopt.kind).toBe("dismissed");

      const [after] = await getTestDb()
        .select()
        .from(schemaFiles)
        .where(eq(schemaFiles.id, row.id));
      expect(after.status).toBe("detected");
      expect(after.s3Key).toBeNull();
    });

    it("adopts a row that is still pre-upload", async () => {
      const filename = "still-waiting.csv";
      const [row] = await getTestDb()
        .insert(schemaFiles)
        .values({
          instrumentRunId: await runUuid(locRunId),
          relativePath: filename,
          filename,
          status: "upload_requested",
          uploadRequestedAt: new Date(),
        })
        .returning();

      const adopt = await adoptPreUploadFile(row.id, {
        s3Bucket: TEST_RAW_BUCKET,
        s3Key: `${instrumentId}/${locRunId}/${filename}`,
        category: "raw",
        uploadedAt: new Date(),
      });
      expect(adopt.kind).toBe("adopted");
      if (adopt.kind === "adopted") {
        expect(adopt.row.status).toBe("uploaded");
        expect(adopt.row.s3Key).toBe(`${instrumentId}/${locRunId}/${filename}`);
      }
    });

    // `uq_files_s3_key` spans every run. A row stored in another run before
    // this check existed, holding this run's key, must not be handed back.
    it("returns 409 when another run's row already holds the key", async () => {
      const filename = "claimed.csv";
      const canonicalKey = `${instrumentId}/${locRunId}/${filename}`;
      await getTestDb()
        .insert(schemaFiles)
        .values({
          instrumentRunId: await runUuid(otherRunId),
          relativePath: filename,
          filename,
          status: "uploaded",
          s3Bucket: TEST_RAW_BUCKET,
          s3Key: canonicalKey,
          uploadedAt: new Date(),
        });

      const res = await postFile(locRunId, {
        s3_bucket: TEST_RAW_BUCKET,
        s3_key: canonicalKey,
        filename,
      });
      expect(res.status).toBe(409);
      const data = await res.json();
      expect(data.error.code).toBe("CONFLICT");
      expect(data.error.message).toMatch(/already uses this S3 key/);
    });
  });

  // -------------------------------------------------------------------------
  // PATCH /api/v1/files/:fileId — watcher path (detected → uploaded)
  // -------------------------------------------------------------------------

  // Watcher path: detected → uploaded. The S3 location is derived server-side,
  // so the hostile s3_bucket / s3_key sent here must be ignored and the
  // canonical location rebuilt from DB state.
  it("PATCH transitions detected → uploaded and derives the S3 location", async () => {
    const res = await api(`/api/v1/files/${fileId}`, {
      method: "PATCH",
      token,
      body: {
        status: "uploaded",
        s3_bucket: "attacker-controlled-bucket",
        s3_key: "someones-private-data/secret-export.csv",
        content_type: "text/csv",
        size_bytes: 512,
      },
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe("uploaded");
    expect(data.s3_bucket).toBe(TEST_RAW_BUCKET);
    expect(data.s3_key).toBe(`${instrumentId}/${runId}/sample.csv`);
    expect(data.uploaded_at).toBeTruthy();
    fileDetail.parse(data);
  });

  // Watchers send an explicit null content_type for extensions the OS has no
  // MIME mapping for (e.g. `.AZE`). The PATCH must accept it and leave the
  // column untouched rather than reject the mark-uploaded call.
  it("PATCH accepts an explicit null content_type", async () => {
    const nullCtRunId = "files-null-content-type-run";
    const filename = "Experiment_20000101000000.AZE";

    await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: {
        run_id: nullCtRunId,
        source: "watcher",
        detected_files: [
          { relative_path: filename, filename, size_bytes: 2048 },
        ],
      },
    });

    const detail = await api(
      `/api/v1/instruments/${instrumentId}/runs/${nullCtRunId}`,
      { token }
    );
    const detailData = await detail.json();
    const detected = detailData.files.find(
      (f: { filename: string }) => f.filename === filename
    );

    const res = await api(`/api/v1/files/${detected.id}`, {
      method: "PATCH",
      token,
      body: { status: "uploaded", content_type: null },
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe("uploaded");
    expect(data.content_type).toBeNull();
    expect(data.size_bytes).toBe(2048);
    fileDetail.parse(data);
  });

  it("PATCH transitions uploaded → processing", async () => {
    const res = await api(`/api/v1/files/${fileId}`, {
      method: "PATCH",
      token,
      body: { status: "processing" },
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe("processing");
    expect(data.processing_started_at).toBeTruthy();
    fileDetail.parse(data);
  });

  it("PATCH transitions processing → completed with metadata", async () => {
    const res = await api(`/api/v1/files/${fileId}`, {
      method: "PATCH",
      token,
      body: {
        status: "completed",
        metadata: { plate_type: "96-well", read_mode: "absorbance" },
      },
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe("completed");
    expect(data.processed_at).toBeTruthy();
    expect(data.metadata).toEqual({
      plate_type: "96-well",
      read_mode: "absorbance",
    });
  });

  // The Lambda sends a final status again after a transient error, and the
  // first attempt may have been saved with only its response lost.
  it("PATCH accepts a repeat of completed and keeps the first processed_at", async () => {
    const db = getTestDb();
    const [before] = await db
      .select({ processedAt: schemaFiles.processedAt })
      .from(schemaFiles)
      .where(eq(schemaFiles.id, fileId));

    const res = await api(`/api/v1/files/${fileId}`, {
      method: "PATCH",
      token,
      body: {
        status: "completed",
        metadata: { plate_type: "96-well", read_mode: "absorbance" },
      },
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe("completed");
    expect(data.metadata).toEqual({
      plate_type: "96-well",
      read_mode: "absorbance",
    });
    expect(new Date(data.processed_at).getTime()).toBe(
      before.processedAt?.getTime()
    );
  });

  it("PATCH still rejects a change between the two final statuses", async () => {
    const res = await api(`/api/v1/files/${fileId}`, {
      method: "PATCH",
      token,
      body: { status: "failed", error_message: "too late" },
    });
    expect(res.status).toBe(409);
  });

  // "completed" and "failed" only repeat or restart: the state machine
  // forbids any other transition to prevent data corruption.
  it("PATCH rejects invalid status transition (completed → uploaded)", async () => {
    const res = await api(`/api/v1/files/${fileId}`, {
      method: "PATCH",
      token,
      body: { status: "uploaded" },
    });
    expect(res.status).toBe(409);
  });

  it("PATCH transitions processing → failed with error_message", async () => {
    // Use the Lambda-created file for this test path
    // First transition to processing
    await api(`/api/v1/files/${lambdaFileId}`, {
      method: "PATCH",
      token,
      body: { status: "processing" },
    });

    const res = await api(`/api/v1/files/${lambdaFileId}`, {
      method: "PATCH",
      token,
      body: {
        status: "failed",
        error_message: "Parser could not recognize file format",
      },
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe("failed");
    expect(data.error_message).toBe("Parser could not recognize file format");
  });

  it("PATCH accepts a repeat of failed and keeps the first processed_at", async () => {
    const db = getTestDb();
    const [before] = await db
      .select({ processedAt: schemaFiles.processedAt })
      .from(schemaFiles)
      .where(eq(schemaFiles.id, lambdaFileId));

    const res = await api(`/api/v1/files/${lambdaFileId}`, {
      method: "PATCH",
      token,
      body: {
        status: "failed",
        error_message: "Parser could not recognize file format",
      },
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe("failed");
    expect(data.error_message).toBe("Parser could not recognize file format");
    expect(new Date(data.processed_at).getTime()).toBe(
      before.processedAt?.getTime()
    );

    const rejected = await api(`/api/v1/files/${lambdaFileId}`, {
      method: "PATCH",
      token,
      body: { status: "completed" },
    });
    expect(rejected.status).toBe(409);
  });

  it("PATCH returns 404 for nonexistent file", async () => {
    const res = await api("/api/v1/files/999999", {
      method: "PATCH",
      token,
      body: { status: "uploaded" },
    });
    expect(res.status).toBe(404);
  });

  // Watcher cancel path: after giving up on a queued file the
  // watcher reverts it upload_requested → detected, which must clear
  // upload_requested_at so the row leaves the upload queue.
  it("PATCH transitions upload_requested → detected and clears upload_requested_at", async () => {
    const db = getTestDb();
    await db
      .update(schemaFiles)
      .set({ status: "upload_requested", uploadRequestedAt: new Date() })
      .where(eq(schemaFiles.id, thirdFileId));

    const res = await api(`/api/v1/files/${thirdFileId}`, {
      method: "PATCH",
      token,
      body: { status: "detected" },
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe("detected");
    expect(data.upload_requested_at).toBeNull();
  });

  // -------------------------------------------------------------------------
  // DELETE /api/v1/files/:fileId
  // -------------------------------------------------------------------------

  it("DELETE soft-deletes a detected file", async () => {
    const res = await api(`/api/v1/files/${secondFileId}`, {
      method: "DELETE",
      token,
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.deleted_at).toBeTruthy();
    expect(data.already_applied).toBe(false);
    expect(data.linked).toEqual([]);
    fileDeleted.parse(data);
  });

  it("DELETE is idempotent — re-dismissing an already-deleted file succeeds", async () => {
    const res = await api(`/api/v1/files/${secondFileId}`, {
      method: "DELETE",
      token,
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.already_applied).toBe(true);
    expect(data.deleted_at).toBeTruthy();
  });

  // A file that reached S3 can be deleted too. Its row records the token that
  // did it, and the object stays in the bucket. These tests use runs of their
  // own, because `fileId` must stay active for the reprocess tests below.
  describe("DELETE of a file that is past upload", () => {
    async function seedUploadedFile(runName: string, filename: string) {
      const deleteRunId = `delete-${runName}`;
      await api(`/api/v1/instruments/${instrumentId}/runs`, {
        method: "POST",
        token,
        body: { run_id: deleteRunId, source: "lambda" },
      });
      const created = await api(
        `/api/v1/instruments/${instrumentId}/runs/${deleteRunId}/files`,
        {
          method: "POST",
          token,
          body: {
            s3_bucket: TEST_RAW_BUCKET,
            s3_key: `${instrumentId}/${deleteRunId}/${filename}`,
            filename,
            size_bytes: 10,
          },
        }
      );
      expect(created.status).toBe(201);
      return { runId: deleteRunId, file: await created.json() };
    }

    it("soft-deletes an uploaded file and records the token that did it", async () => {
      const { file } = await seedUploadedFile("uploaded", "data.csv");
      expect(file.status).toBe("uploaded");

      const res = await api(`/api/v1/files/${file.id}`, {
        method: "DELETE",
        token,
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.deleted_at).toBeTruthy();
      expect(data.already_applied).toBe(false);
      // The response names the token the way a deleted run does.
      expect(data.deleted_by).toBeNull();
      expect(data.deleted_by_token).toEqual({
        id: tokenId,
        name: expect.any(String),
      });
      fileDeleted.parse(data);

      const [row] = await getTestDb()
        .select()
        .from(schemaFiles)
        .where(eq(schemaFiles.id, file.id));
      expect(row.deletedAt).not.toBeNull();
      expect(row.deletedBy).toBeNull();
      expect(row.deletedByToken).toBe(tokenId);
      // The row keeps its S3 location, so the object stays reachable.
      expect(row.s3Key).toBe(file.s3_key);
      expect(row.status).toBe("uploaded");
    });

    it.each(["queued", "processing"] as const)(
      "returns 409 for a file that is %s",
      async (status) => {
        const { file } = await seedUploadedFile(status, "data.csv");
        await getTestDb()
          .update(schemaFiles)
          .set({
            status,
            processingStartedAt: status === "processing" ? new Date() : null,
            queuedAt: status === "queued" ? new Date() : null,
          })
          .where(eq(schemaFiles.id, file.id));

        const res = await api(`/api/v1/files/${file.id}`, {
          method: "DELETE",
          token,
        });
        expect(res.status).toBe(409);
        const data = await res.json();
        expect(data.error.code).toBe("CONFLICT");
        expect(data.error.message).toContain("Wait for processing to finish");
        expect(data.error.details.reason).toBe("file_processing");

        const [row] = await getTestDb()
          .select({ deletedAt: schemaFiles.deletedAt })
          .from(schemaFiles)
          .where(eq(schemaFiles.id, file.id));
        expect(row.deletedAt).toBeNull();
      }
    );

    it("returns 409 with run_deleted for a file of a deleted run", async () => {
      const { runId: goneRunId, file } = await seedUploadedFile(
        "gone",
        "data.csv"
      );
      await api(`/api/v1/instruments/${instrumentId}/runs/${goneRunId}`, {
        method: "DELETE",
        token,
      });

      const res = await api(`/api/v1/files/${file.id}`, {
        method: "DELETE",
        token,
      });
      expect(res.status).toBe(409);
      const data = await res.json();
      expect(data.error.details.reason).toBe("run_deleted");

      const [row] = await getTestDb()
        .select({ deletedAt: schemaFiles.deletedAt })
        .from(schemaFiles)
        .where(eq(schemaFiles.id, file.id));
      expect(row.deletedAt).toBeNull();
    });
  });

  it("DELETE returns 404 for nonexistent file", async () => {
    const res = await api("/api/v1/files/999999", {
      method: "DELETE",
      token,
    });
    expect(res.status).toBe(404);
  });

  // -------------------------------------------------------------------------
  // POST /api/v1/files/:fileId/reprocess
  //
  // At this point in the test lifecycle:
  //   fileId (sample.csv)             → completed, has S3 info
  //   secondFileId (sample2.csv)      → detected, soft-deleted
  //   thirdFileId (sample3.csv)       → detected, not deleted
  //   lambdaFileId (processed_output) → failed processed artifact, has S3 info
  // Uploaded eligibility is covered by a dedicated run/file created below.
  // -------------------------------------------------------------------------

  it("REPROCESS returns 401 without auth", async () => {
    const res = await api(`/api/v1/files/${lambdaFileId}/reprocess`, {
      method: "POST",
    });
    expect(res.status).toBe(401);
  });

  it("REPROCESS returns 400 for invalid file ID", async () => {
    const res = await api("/api/v1/files/abc/reprocess", {
      method: "POST",
      token,
    });
    expect(res.status).toBe(400);
  });

  it("REPROCESS returns 404 for nonexistent file", async () => {
    const res = await api("/api/v1/files/999999/reprocess", {
      method: "POST",
      token,
    });
    expect(res.status).toBe(404);
  });

  it("REPROCESS returns 409 for non-reprocessable status (detected)", async () => {
    const res = await api(`/api/v1/files/${thirdFileId}/reprocess`, {
      method: "POST",
      token,
    });
    expect(res.status).toBe(409);
    const data = await res.json();
    expect(data.error.message).toContain("detected");
  });

  it("REPROCESS returns 409 for soft-deleted file", async () => {
    const res = await api(`/api/v1/files/${secondFileId}/reprocess`, {
      method: "POST",
      token,
    });
    expect(res.status).toBe(409);
    const data = await res.json();
    expect(data.error.message).toContain("soft-deleted");
  });

  // Create a dedicated run, add a failed file, then soft-delete the run
  // to verify the parent-run guard without affecting other tests.
  it("REPROCESS returns 409 when parent run is soft-deleted", async () => {
    // Create a run and a file via the Lambda path.
    const deletedRunId = "reprocess-deleted-run";
    await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: { run_id: deletedRunId, source: "lambda" },
    });
    const createFileRes = await api(
      `/api/v1/instruments/${instrumentId}/runs/${deletedRunId}/files`,
      {
        method: "POST",
        token,
        body: {
          s3_bucket: TEST_RAW_BUCKET,
          s3_key: `${instrumentId}/${deletedRunId}/data.csv`,
          filename: "data.csv",
        },
      }
    );
    const createdFile = await createFileRes.json();

    // Transition the file to "failed" so it would normally be reprocessable.
    await api(`/api/v1/files/${createdFile.id}`, {
      method: "PATCH",
      token,
      body: { status: "processing" },
    });
    await api(`/api/v1/files/${createdFile.id}`, {
      method: "PATCH",
      token,
      body: { status: "failed", error_message: "intentional failure" },
    });

    // Soft-delete the parent run.
    await api(`/api/v1/instruments/${instrumentId}/runs/${deletedRunId}`, {
      method: "DELETE",
      token,
    });

    const res = await api(`/api/v1/files/${createdFile.id}/reprocess`, {
      method: "POST",
      token,
    });
    expect(res.status).toBe(409);
    const data = await res.json();
    expect(data.error.message).toContain("parent run");
  });

  it("REPROCESS returns 409 for a processed artifact", async () => {
    const res = await api(`/api/v1/files/${lambdaFileId}/reprocess`, {
      method: "POST",
      token,
    });
    expect(res.status).toBe(409);
    const data = await res.json();
    expect(data.error.message).toContain("processed");
  });

  // These tests verify that reprocessable statuses (uploaded, failed, and
  // completed) pass all validation guards. They return 503 because the
  // test server has no LAMBDA_FUNCTION_URL configured.
  it("REPROCESS returns 503 for failed file when Lambda is not configured", async () => {
    const failedRunId = "reprocess-failed-raw-run";
    await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: { run_id: failedRunId, source: "lambda" },
    });
    const createFileRes = await api(
      `/api/v1/instruments/${instrumentId}/runs/${failedRunId}/files`,
      {
        method: "POST",
        token,
        body: {
          s3_bucket: TEST_RAW_BUCKET,
          s3_key: `${instrumentId}/${failedRunId}/raw.csv`,
          filename: "raw.csv",
        },
      }
    );
    expect(createFileRes.status).toBe(201);
    const createdFile = await createFileRes.json();
    await api(`/api/v1/files/${createdFile.id}`, {
      method: "PATCH",
      token,
      body: { status: "processing" },
    });
    await api(`/api/v1/files/${createdFile.id}`, {
      method: "PATCH",
      token,
      body: { status: "failed", error_message: "parser error" },
    });

    const res = await api(`/api/v1/files/${createdFile.id}/reprocess`, {
      method: "POST",
      token,
    });
    expect(res.status).toBe(503);
    const data = await res.json();
    expect(data.error.message).toContain("not configured");
  });

  it("REPROCESS returns 503 for completed file when Lambda is not configured", async () => {
    const res = await api(`/api/v1/files/${fileId}/reprocess`, {
      method: "POST",
      token,
    });
    expect(res.status).toBe(503);
    const data = await res.json();
    expect(data.error.message).toContain("not configured");
  });

  it("REPROCESS returns 503 for uploaded file when Lambda is not configured", async () => {
    const uploadedRunId = "reprocess-uploaded-run";
    await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: { run_id: uploadedRunId, source: "lambda" },
    });
    const createFileRes = await api(
      `/api/v1/instruments/${instrumentId}/runs/${uploadedRunId}/files`,
      {
        method: "POST",
        token,
        body: {
          s3_bucket: TEST_RAW_BUCKET,
          s3_key: `${instrumentId}/${uploadedRunId}/stuck.csv`,
          filename: "stuck.csv",
        },
      }
    );
    expect(createFileRes.status).toBe(201);
    const createdFile = await createFileRes.json();
    expect(createdFile.status).toBe("uploaded");

    const res = await api(`/api/v1/files/${createdFile.id}/reprocess`, {
      method: "POST",
      token,
    });
    expect(res.status).toBe(503);
    const data = await res.json();
    expect(data.error.message).toContain("not configured");
  });

  it("REPROCESS returns 409 for instrument without a Lambda processor", async () => {
    // Defaults to instrument_type=generic, which has no processor.
    const noProcessorId = "files-no-processor-instrument";
    const db = getTestDb();
    await db.insert(instruments).values({
      id: noProcessorId,
      displayName: "No Processor Instrument",
      status: "active",
    });
    const noProcessorRunId = "reprocess-no-processor-run";
    await api(`/api/v1/instruments/${noProcessorId}/runs`, {
      method: "POST",
      token,
      body: { run_id: noProcessorRunId, source: "lambda" },
    });
    const createFileRes = await api(
      `/api/v1/instruments/${noProcessorId}/runs/${noProcessorRunId}/files`,
      {
        method: "POST",
        token,
        body: {
          s3_bucket: TEST_RAW_BUCKET,
          s3_key: `${noProcessorId}/${noProcessorRunId}/data.csv`,
          filename: "data.csv",
        },
      }
    );
    expect(createFileRes.status).toBe(201);
    const createdFile = await createFileRes.json();

    const res = await api(`/api/v1/files/${createdFile.id}/reprocess`, {
      method: "POST",
      token,
    });
    expect(res.status).toBe(409);
    const data = await res.json();
    expect(data.error.message).toContain("no Lambda processor");
  });

  it("REPROCESS returns 409 for a generic-typed instrument even with a known ID", async () => {
    // Same ID shape as a formerly allowlisted FPLC, but typed generic so
    // type-based gating must refuse reprocess (mirrors jolene-fplc in seed).
    const genericFplcId = "files-generic-fplc";
    const db = getTestDb();
    await db.insert(instruments).values({
      id: genericFplcId,
      displayName: "Generic FPLC",
      status: "active",
      instrumentType: "generic",
    });
    const genericRunId = "reprocess-generic-fplc-run";
    await api(`/api/v1/instruments/${genericFplcId}/runs`, {
      method: "POST",
      token,
      body: { run_id: genericRunId, source: "lambda" },
    });
    const createFileRes = await api(
      `/api/v1/instruments/${genericFplcId}/runs/${genericRunId}/files`,
      {
        method: "POST",
        token,
        body: {
          s3_bucket: TEST_RAW_BUCKET,
          s3_key: `${genericFplcId}/${genericRunId}/chromatogram.pdf`,
          filename: "chromatogram.pdf",
        },
      }
    );
    expect(createFileRes.status).toBe(201);
    const createdFile = await createFileRes.json();

    const res = await api(`/api/v1/files/${createdFile.id}/reprocess`, {
      method: "POST",
      token,
    });
    expect(res.status).toBe(409);
    const data = await res.json();
    expect(data.error.message).toContain("generic");
    expect(data.error.message).toContain("no Lambda processor");
  });

  it("REPROCESS returns 409 for a file that is still processing", async () => {
    const inflightRunId = "reprocess-inflight-run";
    await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: { run_id: inflightRunId, source: "lambda" },
    });
    const createFileRes = await api(
      `/api/v1/instruments/${instrumentId}/runs/${inflightRunId}/files`,
      {
        method: "POST",
        token,
        body: {
          s3_bucket: TEST_RAW_BUCKET,
          s3_key: `${instrumentId}/${inflightRunId}/inflight.csv`,
          filename: "inflight.csv",
        },
      }
    );
    expect(createFileRes.status).toBe(201);
    const createdFile = await createFileRes.json();
    await api(`/api/v1/files/${createdFile.id}`, {
      method: "PATCH",
      token,
      body: { status: "processing" },
    });

    const res = await api(`/api/v1/files/${createdFile.id}/reprocess`, {
      method: "POST",
      token,
    });
    expect(res.status).toBe(409);
    const data = await res.json();
    expect(data.error.message).toContain("still processing");
  });

  it("REPROCESS returns 503 for a stalled processing file when Lambda is not configured", async () => {
    const stalledRunId = "reprocess-stalled-run";
    await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: { run_id: stalledRunId, source: "lambda" },
    });
    const createFileRes = await api(
      `/api/v1/instruments/${instrumentId}/runs/${stalledRunId}/files`,
      {
        method: "POST",
        token,
        body: {
          s3_bucket: TEST_RAW_BUCKET,
          s3_key: `${instrumentId}/${stalledRunId}/stalled.csv`,
          filename: "stalled.csv",
        },
      }
    );
    expect(createFileRes.status).toBe(201);
    const createdFile = await createFileRes.json();
    await api(`/api/v1/files/${createdFile.id}`, {
      method: "PATCH",
      token,
      body: { status: "processing" },
    });

    const db = getTestDb();
    await db
      .update(schemaFiles)
      .set({
        processingStartedAt: new Date(Date.now() - 21 * 60 * 1000),
      })
      .where(eq(schemaFiles.id, createdFile.id));

    const res = await api(`/api/v1/files/${createdFile.id}/reprocess`, {
      method: "POST",
      token,
    });
    expect(res.status).toBe(503);
    const data = await res.json();
    expect(data.error.message).toContain("not configured");
  });

  it("REPROCESS returns 503 for a processing file with no start timestamp", async () => {
    const legacyRunId = "reprocess-legacy-processing-run";
    await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: { run_id: legacyRunId, source: "lambda" },
    });
    const createFileRes = await api(
      `/api/v1/instruments/${instrumentId}/runs/${legacyRunId}/files`,
      {
        method: "POST",
        token,
        body: {
          s3_bucket: TEST_RAW_BUCKET,
          s3_key: `${instrumentId}/${legacyRunId}/legacy.csv`,
          filename: "legacy.csv",
        },
      }
    );
    expect(createFileRes.status).toBe(201);
    const createdFile = await createFileRes.json();
    await api(`/api/v1/files/${createdFile.id}`, {
      method: "PATCH",
      token,
      body: { status: "processing" },
    });

    const db = getTestDb();
    await db
      .update(schemaFiles)
      .set({ processingStartedAt: null })
      .where(eq(schemaFiles.id, createdFile.id));

    const res = await api(`/api/v1/files/${createdFile.id}/reprocess`, {
      method: "POST",
      token,
    });
    expect(res.status).toBe(503);
    const data = await res.json();
    expect(data.error.message).toContain("not configured");
  });

  // -------------------------------------------------------------------------
  // POST /api/v1/instruments/:instrumentId/runs/:runId/reprocess
  // -------------------------------------------------------------------------

  it("RUN REPROCESS queues only raw files", async () => {
    const skipRunId = "reprocess-skip-processed-run";
    await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: { run_id: skipRunId, source: "lambda" },
    });
    const rawRes = await api(
      `/api/v1/instruments/${instrumentId}/runs/${skipRunId}/files`,
      {
        method: "POST",
        token,
        body: {
          s3_bucket: TEST_RAW_BUCKET,
          s3_key: `${instrumentId}/${skipRunId}/stack.pdf`,
          filename: "stack.pdf",
        },
      }
    );
    const processedRes = await api(
      `/api/v1/instruments/${instrumentId}/runs/${skipRunId}/files`,
      {
        method: "POST",
        token,
        body: {
          s3_bucket: TEST_PROCESSED_BUCKET,
          s3_key: `${instrumentId}/${skipRunId}/stack-preview.pdf`,
          filename: "stack-preview.pdf",
          category: "processed",
        },
      }
    );
    expect(rawRes.status).toBe(201);
    expect(processedRes.status).toBe(201);
    const processedFile = await processedRes.json();

    const res = await api(
      `/api/v1/instruments/${instrumentId}/runs/${skipRunId}/reprocess`,
      { method: "POST", token }
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    runReprocessed.parse(data);
    // Lambda is not configured, so the raw file is attempted and fails.
    // The processed file must not be in that set. It is a `.pdf`, which the
    // FPLC processor reads, so only its category keeps it out.
    expect(data.files_queued).toBe(0);
    expect(data.files_failed).toBe(1);

    const db = getTestDb();
    const [processed] = await db
      .select({ status: schemaFiles.status })
      .from(schemaFiles)
      .where(eq(schemaFiles.id, processedFile.id));
    expect(processed?.status).toBe("uploaded");
  });

  // `reprocessRun` selects eligible files in SQL rather than reusing
  // `isStalledProcessing`, so this is the only cover for that predicate.
  it("RUN REPROCESS picks up stalled files and leaves in-flight ones alone", async () => {
    const mixedRunId = "reprocess-mixed-processing-run";
    await api(`/api/v1/instruments/${instrumentId}/runs`, {
      method: "POST",
      token,
      body: { run_id: mixedRunId, source: "lambda" },
    });

    async function addProcessingFile(filename: string) {
      const createRes = await api(
        `/api/v1/instruments/${instrumentId}/runs/${mixedRunId}/files`,
        {
          method: "POST",
          token,
          body: {
            s3_bucket: TEST_RAW_BUCKET,
            s3_key: `${instrumentId}/${mixedRunId}/${filename}`,
            filename,
          },
        }
      );
      expect(createRes.status).toBe(201);
      const created = await createRes.json();
      await api(`/api/v1/files/${created.id}`, {
        method: "PATCH",
        token,
        body: { status: "processing" },
      });
      return created.id as number;
    }

    // `.pdf` because the FPLC processor reads nothing else, and a whole-run
    // reprocess leaves out files the processor does not read.
    const stalledId = await addProcessingFile("stalled.pdf");
    const inFlightId = await addProcessingFile("in-flight.pdf");

    const db = getTestDb();
    const stalledStartedAt = new Date(Date.now() - 21 * 60 * 1000);
    await db
      .update(schemaFiles)
      .set({ processingStartedAt: stalledStartedAt })
      .where(eq(schemaFiles.id, stalledId));

    const res = await api(
      `/api/v1/instruments/${instrumentId}/runs/${mixedRunId}/reprocess`,
      { method: "POST", token }
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    runReprocessed.parse(data);
    // Lambda is not configured locally, so every eligible file reaches the
    // 503 path. Only the stalled file should have been eligible at all.
    expect(data.files_queued).toBe(0);
    expect(data.files_failed).toBe(1);

    const [inFlight] = await db
      .select({
        status: schemaFiles.status,
        processingStartedAt: schemaFiles.processingStartedAt,
      })
      .from(schemaFiles)
      .where(eq(schemaFiles.id, inFlightId));
    expect(inFlight?.status).toBe("processing");
    expect(inFlight?.processingStartedAt?.getTime()).toBeGreaterThan(
      stalledStartedAt.getTime()
    );
  });
});
