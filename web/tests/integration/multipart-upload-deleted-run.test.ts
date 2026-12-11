import { Crc64Nvme } from "@aws-sdk/crc64-nvme";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WATCHER_VERSION_HEADER } from "@/lib/api/watcher-compat";
import { files, instruments } from "@/lib/db/schema";
import {
  api,
  closeTestDb,
  getBaseUrl,
  getTestDb,
  resetDb,
  seedTestUser,
} from "@/tests/integration/helpers";

// A watcher that is uploading a large file in parts reads the 409 that
// refuses a deleted run, to report the run once and stop sending its files.
// The part-URL and complete routes give it the `run_deleted` reason. The abort
// route lets the watcher cancel the S3 upload it started, so the parts do not
// stay in the bucket until its lifecycle rule removes them.

const DELETED_RUN = {
  error: {
    code: "CONFLICT",
    message: "This run was deleted on Data Hub. Restore it to upload files.",
    details: { reason: "run_deleted" },
  },
};
const NOT_IN_PROGRESS = "This upload is no longer in progress";

describe("Multipart upload of a file in a deleted run", () => {
  let token: string;
  const instrumentId = "multipart-deleted-run-instrument";
  const runsPath = `/api/v1/instruments/${instrumentId}/runs`;
  // Watchers from 1.2.0 get a multipart upload for a file over the 1024-byte
  // threshold that global setup configures.
  const headers = { [WATCHER_VERSION_HEADER]: "1.2.0" };
  const completeBody = (uploadId: string) => ({
    upload_id: uploadId,
    checksum_crc64nvme: "AuUcyF784aU=",
    parts: [
      { part_number: 1, etag: '"unused"' },
      { part_number: 2, etag: '"unused"' },
    ],
  });

  beforeAll(async () => {
    await resetDb();
    ({ token } = await seedTestUser());
    await getTestDb().insert(instruments).values({
      id: instrumentId,
      displayName: "Multipart Deleted Run Instrument",
      status: "active",
    });
  });

  afterAll(async () => {
    await closeTestDb();
  });

  // A run with one file whose multipart upload has started.
  async function startUpload(runId: string) {
    const created = await api(runsPath, {
      method: "POST",
      token,
      body: {
        run_id: runId,
        source: "watcher",
        detected_files: [
          {
            relative_path: "parts.bin",
            filename: "parts.bin",
            size_bytes: 1500,
          },
        ],
      },
    });
    expect(created.status).toBe(201);
    const res = await api(`${runsPath}/${runId}/request-upload-url`, {
      method: "POST",
      token,
      headers,
      body: { filename: "parts.bin", size_bytes: 1500 },
    });
    expect(res.status).toBe(200);
    const started = await res.json();
    expect(started.upload_type).toBe("multipart");
    return {
      fileId: started.file_id as number,
      uploadId: started.upload_id as string,
    };
  }

  async function deleteRun(runId: string) {
    const res = await api(`${runsPath}/${runId}`, { method: "DELETE", token });
    expect(res.status).toBe(200);
  }

  async function storedUploadId(fileId: number) {
    const [row] = await getTestDb()
      .select({ multipartUploadId: files.multipartUploadId })
      .from(files)
      .where(eq(files.id, fileId));
    return row?.multipartUploadId;
  }

  const partUrls = (fileId: number, uploadId: string, partNumbers = [1]) =>
    api(`/api/v1/files/${fileId}/multipart-upload/part-urls`, {
      method: "POST",
      token,
      body: { upload_id: uploadId, part_numbers: partNumbers },
    });
  const complete = (fileId: number, uploadId: string) =>
    api(`/api/v1/files/${fileId}/multipart-upload/complete`, {
      method: "POST",
      token,
      body: completeBody(uploadId),
    });
  const abort = (fileId: number, uploadId: string) =>
    api(`/api/v1/files/${fileId}/multipart-upload`, {
      method: "DELETE",
      token,
      body: { upload_id: uploadId },
    });

  it("refuses part URLs and the finish with the run_deleted reason, and lets the abort through", async () => {
    const runId = "deleted-while-uploading";
    const { fileId, uploadId } = await startUpload(runId);
    await deleteRun(runId);

    const urls = await partUrls(fileId, uploadId);
    expect(urls.status).toBe(409);
    expect(await urls.json()).toEqual(DELETED_RUN);

    const finished = await complete(fileId, uploadId);
    expect(finished.status).toBe(409);
    expect(await finished.json()).toEqual(DELETED_RUN);

    // The refusals changed nothing: the upload is still open.
    expect(await storedUploadId(fileId)).toBe(uploadId);

    const cancelled = await abort(fileId, uploadId);
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toEqual({ file_id: fileId, aborted: true });
    expect(await storedUploadId(fileId)).toBeNull();
  });

  it("answers an abort for another upload ID with the usual conflict, not the run_deleted reason", async () => {
    const runId = "deleted-abort-wrong-upload";
    const { fileId, uploadId } = await startUpload(runId);
    await deleteRun(runId);

    const res = await abort(fileId, "not-the-upload-in-progress");

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: { code: "CONFLICT", message: NOT_IN_PROGRESS },
    });
    expect(await storedUploadId(fileId)).toBe(uploadId);
  });

  it("leaves a file that finished uploading before the run was deleted alone", async () => {
    const runId = "finished-then-deleted";
    const { fileId, uploadId } = await startUpload(runId);
    const body = Buffer.alloc(1500, 7);
    const checksum = new Crc64Nvme();
    checksum.update(body);
    const crc = Buffer.from(await checksum.digest()).toString("base64");
    const urls = await partUrls(fileId, uploadId, [1, 2]);
    expect(urls.status).toBe(200);
    const parts: { part_number: number; etag: string }[] = [];
    for (const part of (await urls.json()).parts) {
      const start = (part.part_number - 1) * 1024;
      const put = await fetch(`${getBaseUrl()}${part.upload_url}`, {
        method: "PUT",
        body: body.subarray(start, start + 1024),
      });
      expect(put.status).toBe(200);
      parts.push({
        part_number: part.part_number,
        etag: put.headers.get("etag") ?? "",
      });
    }
    const finished = await api(
      `/api/v1/files/${fileId}/multipart-upload/complete`,
      {
        method: "POST",
        token,
        body: { upload_id: uploadId, checksum_crc64nvme: crc, parts },
      }
    );
    expect(finished.status).toBe(200);
    await deleteRun(runId);

    const res = await abort(fileId, uploadId);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: { code: "CONFLICT", message: NOT_IN_PROGRESS },
    });
    const [row] = await getTestDb()
      .select({ status: files.status, s3Key: files.s3Key })
      .from(files)
      .where(eq(files.id, fileId));
    expect(row).toEqual({
      status: "uploaded",
      s3Key: `${instrumentId}/${runId}/parts.bin`,
    });
  });

  it("starts a fresh upload for the file once the run is restored", async () => {
    const runId = "deleted-then-restored";
    const { fileId, uploadId } = await startUpload(runId);
    await deleteRun(runId);
    expect((await abort(fileId, uploadId)).status).toBe(200);

    const restored = await api(`${runsPath}/${runId}/restore`, {
      method: "POST",
      token,
    });
    expect(restored.status).toBe(200);

    const res = await api(`${runsPath}/${runId}/request-upload-url`, {
      method: "POST",
      token,
      headers,
      body: { filename: "parts.bin", size_bytes: 1500 },
    });
    expect(res.status).toBe(200);
    const next = await res.json();
    expect(next.file_id).toBe(fileId);
    expect(next.upload_type).toBe("multipart");
    expect(next.upload_id).not.toBe(uploadId);
    expect((await partUrls(fileId, next.upload_id)).status).toBe(200);
  });

  it("gives the usual conflicts, without a reason, when the run was not deleted", async () => {
    const runId = "not-deleted";
    const { fileId, uploadId } = await startUpload(runId);
    const wrong = "not-the-upload-in-progress";

    for (const res of [
      await partUrls(fileId, wrong),
      await complete(fileId, wrong),
      await abort(fileId, wrong),
    ]) {
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: { code: "CONFLICT", message: NOT_IN_PROGRESS },
      });
    }
    expect(await storedUploadId(fileId)).toBe(uploadId);
  });
});
