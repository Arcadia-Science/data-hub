// The example files whose bytes are in the repository. The seed leaves them
// `detected`. This uploads them the way a watcher does, and the staging Lambda
// picks each one up from S3, marks it uploaded, and processes it.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { and, eq, inArray, or } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Scope } from "@/lib/api/scopes";
import type * as schema from "@/lib/db/schema";
import { files, instrumentRuns, personalAccessTokens } from "@/lib/db/schema";
import { FIXTURES_DIR, INSTRUMENT_FIXTURES } from "@/lib/db/seed";
import { settleWithConcurrency } from "@/lib/runs/settle-with-concurrency";
import { generateToken, getTokenPrefix, hashToken } from "@/lib/tokens";
import { describeError, ReseedError } from "./errors";

type Db = NodePgDatabase<typeof schema>;

const UPLOAD_CONCURRENCY = 4;
const UPLOAD_ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 5 * 60_000;
const TOKEN_LIFETIME_MS = 60 * 60_000;
const UPLOAD_SCOPES: Scope[] = ["runs:upload"];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export interface ExampleFile {
  contentType: string | null;
  filename: string;
  id: number;
  instrumentId: string;
  runId: string;
}

// Safe to print: the seed made every part of it up.
function labelOf(file: ExampleFile): string {
  return `${file.instrumentId} / ${file.runId} / ${file.filename}`;
}

/** The example files that the seed left waiting for an upload. */
export function findExampleFiles(db: Db): Promise<ExampleFile[]> {
  return db
    .select({
      contentType: files.contentType,
      filename: files.filename,
      id: files.id,
      instrumentId: instrumentRuns.instrumentId,
      runId: instrumentRuns.runId,
    })
    .from(files)
    .innerJoin(instrumentRuns, eq(files.instrumentRunId, instrumentRuns.id))
    .where(
      and(
        eq(files.status, "detected"),
        or(
          ...Object.entries(INSTRUMENT_FIXTURES).map(
            ([instrumentId, fixture]) =>
              and(
                eq(instrumentRuns.instrumentId, instrumentId),
                inArray(
                  files.filename,
                  fixture.files.map((file) => file.filename)
                )
              )
          )
        )
      )
    )
    .orderBy(files.id);
}

/**
 * Adds a token that can only ask for upload addresses, for an hour. It belongs
 * to nobody. Revoke it with `revokeUploadToken`; the expiry covers a reseed
 * that is cut off before that.
 */
export async function createUploadToken(
  db: Db
): Promise<{ id: string; plaintext: string }> {
  const plaintext = generateToken();
  const [row] = await db
    .insert(personalAccessTokens)
    .values({
      expiresAt: new Date(Date.now() + TOKEN_LIFETIME_MS),
      name: "Staging reseed uploads",
      scopes: UPLOAD_SCOPES,
      tokenHash: hashToken(plaintext),
      tokenPrefix: getTokenPrefix(plaintext),
    })
    .returning({ id: personalAccessTokens.id });
  if (!row) {
    throw new ReseedError("Could not add the upload token.");
  }
  return { id: row.id, plaintext };
}

export async function revokeUploadToken(db: Db, id: string): Promise<void> {
  await db
    .update(personalAccessTokens)
    .set({ revokedAt: new Date() })
    .where(eq(personalAccessTokens.id, id));
}

interface UploadTarget {
  apiUrl: string;
  rawBucket: string;
  token: string;
}

// Sends one request, and tries again after a dropped connection or a server
// error. The response's own text never reaches an error, because it can hold a
// signed address.
async function send(
  what: string,
  url: string | URL,
  init: RequestInit
): Promise<Response> {
  let problem = "";
  for (let attempt = 0; attempt < UPLOAD_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await sleep(1000 * 2 ** attempt);
    }
    try {
      const response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.ok) {
        return response;
      }
      problem = `status ${response.status}`;
      if (response.status < 500 && response.status !== 429) {
        break;
      }
    } catch (error) {
      problem = describeError(error);
    }
  }
  throw new ReseedError(`${what} failed: ${problem}`);
}

async function uploadExample(
  file: ExampleFile,
  { apiUrl, rawBucket, token }: UploadTarget
): Promise<void> {
  const bytes = await readFile(path.join(FIXTURES_DIR, file.filename));
  // Sent without a watcher version, so the answer is one address for the whole
  // file, never a multipart upload.
  const response = await send(
    "Asking for an upload address",
    `${apiUrl}/instruments/${encodeURIComponent(file.instrumentId)}/runs/${encodeURIComponent(file.runId)}/request-upload-url`,
    {
      body: JSON.stringify({
        content_type: file.contentType,
        filename: file.filename,
        size_bytes: bytes.length,
      }),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }
  );
  const answer = (await response.json()) as {
    already_uploaded: boolean;
    file_id: number;
    s3_bucket: string;
    upload_url?: string;
  };
  if (answer.file_id !== file.id) {
    throw new ReseedError(
      "The app answered for another file. Another reseed has replaced this one, or the app uses another database."
    );
  }
  // A processing run left over from an earlier reseed got to this file first.
  // It has the same name and the same bytes.
  if (answer.already_uploaded) {
    return;
  }
  if (answer.s3_bucket !== rawBucket || !answer.upload_url) {
    throw new ReseedError("The app stores files in another bucket.");
  }
  // The address is relative when the app keeps its files on the local disk.
  await send("Sending the file", new URL(answer.upload_url, apiUrl), {
    body: bytes,
    headers: file.contentType ? { "Content-Type": file.contentType } : {},
    method: "PUT",
  });
}

/** Uploads every file, and fails with a list if any of them didn't make it. */
export async function uploadExamples(
  examples: ExampleFile[],
  target: UploadTarget
): Promise<void> {
  const results = await settleWithConcurrency(
    examples,
    UPLOAD_CONCURRENCY,
    (file) => uploadExample(file, target)
  );
  const failures = results.flatMap((result, index) => {
    const file = examples[index];
    return result.status === "rejected" && file
      ? [`  ${labelOf(file)}: ${describeError(result.reason)}`]
      : [];
  });
  if (failures.length > 0) {
    throw new ReseedError(
      `${failures.length} of ${examples.length} files did not upload:\n${failures.join("\n")}`
    );
  }
}

/** Waits until the Lambda has processed every file. */
export async function waitForExamples(
  db: Db,
  examples: ExampleFile[],
  { pollMs = 5000, timeoutMs = 20 * 60_000 } = {}
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const rows = await db
      .select({ id: files.id, status: files.status })
      .from(files)
      .where(
        inArray(
          files.id,
          examples.map((file) => file.id)
        )
      );
    if (rows.length < examples.length) {
      throw new ReseedError(
        "The example files are gone. Another reseed has replaced them."
      );
    }
    const statusById = new Map(rows.map((row) => [row.id, row.status]));
    const unfinished = examples.filter(
      (file) => statusById.get(file.id) !== "completed"
    );
    if (unfinished.length === 0) {
      return;
    }
    const waiting = unfinished.filter(
      (file) => statusById.get(file.id) !== "failed"
    );
    // A failed file can still turn out well: the Lambda tries some errors again
    // by itself. So the others finish first.
    if (waiting.length === 0 || Date.now() >= deadline) {
      const list = unfinished
        .map((file) => `  ${labelOf(file)}: ${statusById.get(file.id)}`)
        .join("\n");
      throw new ReseedError(
        `${unfinished.length} of ${examples.length} files did not finish processing:\n${list}`
      );
    }
    await sleep(pollMs);
  }
}
