import { createReadStream } from "node:fs";
import type { Readable } from "node:stream";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadObjectCommand,
  NotFound,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { awsCredentialsProvider } from "@vercel/oidc-aws-credentials-provider";
import { PART_URL_EXPIRY_SECONDS } from "@/lib/multipart";
import {
  contentDispositionHeader,
  contentTypeForDownload,
  getLocalMirrorRoot,
  localAbortMultipartUpload,
  localCompleteMultipartUpload,
  localCreateMultipartUpload,
  localMirrorDownloadUrl,
  localMirrorHead,
  localMirrorUploadUrl,
  localObjectChecksum,
  localPartUploadUrl,
  MirrorMultipartError,
  mirrorRootForUploads,
  resolveMirrorPath,
} from "@/lib/s3-local-mirror";

// Canonical presigned-download window. Every download URL we hand out
// (single-file via `get_file_download_url`, run archive via
// `get_run_archive` / `download-archive`) shares this lifetime so callers
// — UI, MCP clients, the docs — can describe a single "URLs are good for
// 15 minutes" contract. Tests and the docs both pin against this constant
// to avoid drift.
export const PRESIGNED_DOWNLOAD_URL_EXPIRY_SECONDS = 15 * 60;
const DEFAULT_UPLOAD_EXPIRY_SECONDS = 60 * 60; // 1 hour — generous for large lab files over slow networks

function s3Region(): string {
  return process.env.AWS_REGION ?? "us-west-1";
}

// Singleton client — reused across requests within the same function instance.
// On Vercel, AWS_ROLE_ARN triggers OIDC federation for short-lived credentials.
// Locally / in tests, the SDK falls back to the default credential chain.
const s3 = new S3Client({
  region: s3Region(),
  credentials: process.env.AWS_ROLE_ARN
    ? awsCredentialsProvider({ roleArn: process.env.AWS_ROLE_ARN })
    : undefined,
  // The SDK otherwise signs a CRC32 of an empty body into presigned PUT and
  // UploadPart URLs. That algorithm has to match the CRC64NVME chosen when
  // the multipart upload was created, so the default checksum would make
  // every part fail.
  requestChecksumCalculation: "WHEN_REQUIRED",
});

// Origin `getPresignedDownloadUrl` signs against, named up front for the MCP
// Apps policy. Adding `endpoint` or `forcePathStyle` above means changing this.
export function s3BucketOrigin(bucket: string): string {
  return `https://${bucket}.s3.${s3Region()}.amazonaws.com`;
}

export function getS3RawDataBucket(): string {
  const bucket = process.env.S3_RAW_DATA_BUCKET;
  if (!bucket) {
    throw new Error("S3_RAW_DATA_BUCKET environment variable is not set");
  }
  return bucket;
}

// Processed bucket holds the artifacts the Lambda derives from raw files. The
// web app never writes to it; `POST …/runs/:runId/files` checks that a
// processed file's row names it.
export function getS3ProcessedBucket(): string {
  const bucket = process.env.S3_PROCESSED_BUCKET;
  if (!bucket) {
    throw new Error("S3_PROCESSED_BUCKET environment variable is not set");
  }
  return bucket;
}

// Archives bucket holds run-zip artifacts built by the Lambda. The web app
// reads (HEAD + presign) but never writes — Lambda is the only writer.
export function getS3ArchivesBucket(): string {
  const bucket = process.env.S3_ARCHIVES_BUCKET;
  if (!bucket) {
    throw new Error("S3_ARCHIVES_BUCKET environment variable is not set");
  }
  return bucket;
}

export type S3HeadResult =
  | { exists: true; sizeBytes: number | null }
  | { exists: false };

// HeadObject wrapper that translates a "not in cache" response into a clean
// { exists: false }. Real failures (network, malformed request) propagate so
// the caller can surface a 5xx.
//
// Both 404 and 403 are treated as "not in cache":
//   - 404 is the normal missing-object response when the caller has
//     `s3:ListBucket` on the bucket-level ARN.
//   - 403 is what S3 returns for a missing key when the caller only has
//     `s3:GetObject` on `bucket/*` (S3 deliberately won't reveal key
//     existence without ListBucket). The IAM policy in `infra/template.yaml`
//     grants ListBucket so this shouldn't happen, but treating 403 as a
//     cache miss makes the route resilient to future policy drift.
//
// 403 is logged as a warning rather than silently swallowed: a real
// permissions regression (bucket policy change, role drift) would otherwise
// look like every download is a cache miss, with operators only noticing
// via "downloads slow / Lambda spend high" symptoms. The warning makes the
// drift visible without changing the behavior the route depends on.
export async function headS3Object(
  bucket: string,
  key: string
): Promise<S3HeadResult> {
  // Local-mirror branch: `fs.stat` against `<root>/<bucket>/<key>`.
  // Any error (ENOENT, traversal-rejected) collapses to a clean
  // `{ exists: false }` so the route's archive-cache HEAD logic
  // behaves the same as a real S3 cache miss.
  const localRoot = getLocalMirrorRoot();
  if (localRoot) {
    return localMirrorHead(localRoot, bucket, key);
  }

  try {
    const response = await s3.send(
      new HeadObjectCommand({ Bucket: bucket, Key: key })
    );
    return {
      exists: true,
      sizeBytes: response.ContentLength ?? null,
    };
  } catch (err) {
    if (err instanceof NotFound) {
      return { exists: false };
    }
    if (err instanceof S3ServiceException) {
      const status = err.$metadata?.httpStatusCode;
      if (status === 404) {
        return { exists: false };
      }
      if (status === 403) {
        console.warn(
          `headS3Object: 403 from S3 on s3://${bucket}/${key} — treating as cache miss. ` +
            `If this is steady-state, check that the caller's IAM grants s3:ListBucket ` +
            "on the bucket ARN (without it, S3 returns 403 for missing keys instead of 404)."
        );
        return { exists: false };
      }
    }
    throw err;
  }
}

export interface PresignedDownloadOptions {
  // Override the object's stored Content-Type. Watcher uploads of
  // uppercase extensions (`.PDF`) often land as `binary/octet-stream`.
  contentType?: string;
  // `inline` so browsers render PDFs in an iframe instead of downloading.
  // `filename` without this stays `attachment` (archive downloads).
  disposition?: "attachment" | "inline";
  expiresIn?: number;
  // Override the filename the browser saves the response under. Browsers
  // ignore the `<a download="…">` attribute on cross-origin URLs unless the
  // response carries an explicit `Content-Disposition: attachment` header,
  // so for archive downloads (S3 origin → user) we sign the URL with a
  // `response-content-disposition` query param. S3 echoes that header back
  // on the GET response, and the browser uses it as the saved filename.
  filename?: string;
}

export function embedDownloadOptions(
  filename: string,
  storedContentType: string | null | undefined
): Pick<PresignedDownloadOptions, "contentType" | "disposition" | "filename"> {
  return {
    contentType: contentTypeForDownload(storedContentType, filename),
    disposition: "inline",
    filename,
  };
}

export async function getPresignedDownloadUrl(
  bucket: string,
  key: string,
  options: PresignedDownloadOptions | number = {}
): Promise<string> {
  // Backwards-compat: callers that passed a bare `expiresIn` number still work.
  const opts: PresignedDownloadOptions =
    typeof options === "number" ? { expiresIn: options } : options;
  const expiresIn = opts.expiresIn ?? PRESIGNED_DOWNLOAD_URL_EXPIRY_SECONDS;
  const disposition = contentDispositionHeader(opts.disposition, opts.filename);

  // Local-mirror branch: return a same-origin URL that points at
  // `/api/local-s3/...`. The 302 in `/api/v1/files/[fileId]/download`
  // and any `<img>` / `<iframe>` consumer of the embedded
  // `download_url` field both resolve relative URLs against the
  // current origin, so no consumer needs to know we swapped backends.
  if (getLocalMirrorRoot()) {
    return localMirrorDownloadUrl(bucket, key, {
      disposition: opts.disposition,
      filename: opts.filename,
    });
  }

  const command = new GetObjectCommand({
    Bucket: bucket,
    Key: key,
    ...(disposition && { ResponseContentDisposition: disposition }),
    ...(opts.contentType && { ResponseContentType: opts.contentType }),
  });
  return await getSignedUrl(s3, command, { expiresIn });
}

export async function getS3ObjectStream(
  bucket: string,
  key: string
): Promise<Readable> {
  // Local-mirror branch: open the file directly. `createReadStream`
  // emits the same `Readable` shape that the AWS SDK's `Body` does,
  // so the caller's `streamToBuffer` (in `lib/api/instrument-runs.ts`)
  // works without changes. ENOENT propagates as a thrown error,
  // matching the production behaviour where a missing object would
  // raise a `NoSuchKey` exception during `s3.send`.
  const localRoot = getLocalMirrorRoot();
  if (localRoot) {
    return createReadStream(resolveMirrorPath(localRoot, bucket, key));
  }

  const command = new GetObjectCommand({ Bucket: bucket, Key: key });
  const response = await s3.send(command);
  if (!response.Body) {
    throw new Error(`Empty response body for s3://${bucket}/${key}`);
  }
  return response.Body as Readable;
}

export async function getPresignedUploadUrl(
  bucket: string,
  key: string,
  contentType?: string,
  expiresIn: number = DEFAULT_UPLOAD_EXPIRY_SECONDS
): Promise<string> {
  // Stand-in branch: return a same-origin URL routed to the `PUT` handler in
  // `app/api/local-s3/[bucket]/[...key]/route.ts`, which writes the request
  // body to disk under the mirror root. Both the dev mirror and the
  // integration mirror (off when `VERCEL` is set) take this branch.
  // `contentType` is intentionally unused locally — the local route
  // doesn't enforce it the way a presigned PUT does.
  if (mirrorRootForUploads()) {
    return localMirrorUploadUrl(bucket, key);
  }

  const command = new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    ...(contentType && { ContentType: contentType }),
  });
  return await getSignedUrl(s3, command, { expiresIn });
}

export class MultipartUploadError extends Error {
  readonly code: string;
  readonly httpStatus: number;

  constructor(code: string, message: string, httpStatus = 400) {
    super(message);
    this.name = code;
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function asMultipartError(err: unknown): MultipartUploadError {
  if (err instanceof MultipartUploadError) {
    return err;
  }
  if (err instanceof MirrorMultipartError) {
    return new MultipartUploadError(err.code, err.message, err.httpStatus);
  }
  if (err instanceof S3ServiceException) {
    const status = err.$metadata.httpStatusCode ?? 500;
    return new MultipartUploadError(
      err.name,
      err.message,
      status >= 400 && status < 600 ? status : 500
    );
  }
  throw err;
}

export async function createMultipartUpload(
  bucket: string,
  key: string,
  contentType?: string
): Promise<string> {
  const mirror = mirrorRootForUploads();
  if (mirror) {
    return await localCreateMultipartUpload(mirror, bucket, key, contentType);
  }
  try {
    const response = await s3.send(
      new CreateMultipartUploadCommand({
        Bucket: bucket,
        Key: key,
        ...(contentType && { ContentType: contentType }),
        // Whole-file CRC64NVME is what S3 recommends. The watcher sends the
        // value when it finishes; S3 rejects the object if it does not match.
        ChecksumAlgorithm: "CRC64NVME",
        ChecksumType: "FULL_OBJECT",
      })
    );
    if (!response.UploadId) {
      throw new MultipartUploadError(
        "InternalError",
        "S3 did not return an upload id",
        500
      );
    }
    return response.UploadId;
  } catch (err) {
    throw asMultipartError(err);
  }
}

export async function getPresignedUploadPartUrl(
  bucket: string,
  key: string,
  uploadId: string,
  partNumber: number,
  expiresIn: number = PART_URL_EXPIRY_SECONDS
): Promise<string> {
  const mirror = mirrorRootForUploads();
  if (mirror) {
    return localPartUploadUrl(bucket, key, uploadId, partNumber);
  }
  const command = new UploadPartCommand({
    Bucket: bucket,
    Key: key,
    UploadId: uploadId,
    PartNumber: partNumber,
  });
  return await getSignedUrl(s3, command, { expiresIn });
}

export async function completeMultipartUpload(input: {
  bucket: string;
  key: string;
  uploadId: string;
  parts: { partNumber: number; etag: string }[];
  checksumCrc64nvme: string;
  sizeBytes: number;
}): Promise<void> {
  const mirror = mirrorRootForUploads();
  if (mirror) {
    try {
      await localCompleteMultipartUpload(
        mirror,
        input.uploadId,
        input.parts,
        input.checksumCrc64nvme,
        input.sizeBytes
      );
    } catch (err) {
      throw asMultipartError(err);
    }
    return;
  }
  try {
    await s3.send(
      new CompleteMultipartUploadCommand({
        Bucket: input.bucket,
        Key: input.key,
        UploadId: input.uploadId,
        MultipartUpload: {
          Parts: input.parts.map((part) => ({
            PartNumber: part.partNumber,
            ETag: part.etag,
          })),
        },
        ChecksumCRC64NVME: input.checksumCrc64nvme,
        ChecksumType: "FULL_OBJECT",
        MpuObjectSize: input.sizeBytes,
      })
    );
  } catch (err) {
    throw asMultipartError(err);
  }
}

export async function abortMultipartUpload(
  bucket: string,
  key: string,
  uploadId: string
): Promise<void> {
  const mirror = mirrorRootForUploads();
  if (mirror) {
    await localAbortMultipartUpload(mirror, uploadId);
    return;
  }
  try {
    await s3.send(
      new AbortMultipartUploadCommand({
        Bucket: bucket,
        Key: key,
        UploadId: uploadId,
      })
    );
  } catch (err) {
    if (err instanceof S3ServiceException && err.name === "NoSuchUpload") {
      return;
    }
    throw asMultipartError(err);
  }
}

/**
 * The size and whole-file CRC64NVME that S3 has for an object, read from S3 now.
 * Null when S3 has no such object or refuses to say (403, which is also the
 * answer for a missing key when the role can't list the bucket). Any other
 * failure throws, and so does `abortSignal`, which ends a slow request.
 */
export async function headObjectChecksum(
  bucket: string,
  key: string,
  options: { abortSignal?: AbortSignal } = {}
): Promise<{ sizeBytes: number; checksumCrc64nvme: string | null } | null> {
  const mirror = mirrorRootForUploads();
  if (mirror) {
    return await localObjectChecksum(mirror, bucket, key);
  }
  try {
    const response = await s3.send(
      new HeadObjectCommand({
        Bucket: bucket,
        Key: key,
        ChecksumMode: "ENABLED",
      }),
      options
    );
    if (
      response.ContentLength === null ||
      response.ContentLength === undefined
    ) {
      return null;
    }
    return {
      sizeBytes: response.ContentLength,
      checksumCrc64nvme: response.ChecksumCRC64NVME ?? null,
    };
  } catch (err) {
    if (
      err instanceof NotFound ||
      (err instanceof S3ServiceException &&
        (err.$metadata.httpStatusCode === 404 ||
          err.$metadata.httpStatusCode === 403))
    ) {
      return null;
    }
    throw asMultipartError(err);
  }
}
