import { readFileSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Runs against the third server from global-setup.ts, whose database role may
// open no connections: every query fails with 53300, as it would when the
// database is overloaded. Each request should answer 503 with `Retry-After`,
// and the server should log one line with the pg message and code, never the
// SQL.

// Made up: the server fails looking it up, before it could tell.
const TOKEN = "dhub_not_a_real_token_for_the_unavailable_database";

function baseUrl(): string {
  const url = process.env.__TEST_DB_DOWN_BASE_URL;
  if (!url) {
    throw new Error("__TEST_DB_DOWN_BASE_URL not set — global setup failed?");
  }
  return url;
}

function logPath(): string {
  const file = process.env.__TEST_DB_DOWN_SERVER_LOG;
  if (!file) {
    throw new Error("__TEST_DB_DOWN_SERVER_LOG not set — global setup failed?");
  }
  return file;
}

// The server's stderr after `offset`. Its output reaches the file a little
// after the response.
async function logSince(offset: number): Promise<string> {
  await new Promise((r) => setTimeout(r, 500));
  return readFileSync(logPath()).subarray(offset).toString("utf8");
}

async function expectDatabaseBusy(response: Response) {
  expect(response.status).toBe(503);
  expect(response.headers.get("retry-after")).toBe("10");
  expect(await response.json()).toEqual({
    error: {
      code: "SERVICE_UNAVAILABLE",
      message: "The database is busy. Try again in 10 seconds.",
    },
  });
}

// The route logs one `[db]` line with the pg message and code. Better Auth may
// log its own startup failure, with its SQL, on the first request; that line
// isn't ours. The token lookup's SQL must appear nowhere, which it would if
// the route had failed with a 500.
function expectOneCleanLogLine(log: string) {
  const ours = log.split("\n").filter((line) => line.startsWith("[db]"));

  expect(ours).toHaveLength(1);
  expect(ours[0]).toMatch(
    /^\[db\] database unavailable, answered 503: .*\(53300\)$/
  );
  expect(ours[0]).not.toContain("Failed query");
  expect(log).not.toContain("personal_access_tokens");
}

describe("when the database refuses every connection", () => {
  it("answers a read with 503 and logs no SQL", async () => {
    const offset = statSync(logPath()).size;
    const response = await fetch(`${baseUrl()}/api/v1/instruments`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });

    await expectDatabaseBusy(response);
    expectOneCleanLogLine(await logSince(offset));
  });

  it("answers a watcher's events with 503, so the watcher keeps the batch", async () => {
    const offset = statSync(logPath()).size;
    const response = await fetch(
      `${baseUrl()}/api/v1/watchers/00000000-0000-4000-8000-000000000000/events`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          events: [
            {
              event_type: "error",
              message: "test event",
              timestamp: new Date().toISOString(),
            },
          ],
        }),
      }
    );

    await expectDatabaseBusy(response);
    expectOneCleanLogLine(await logSince(offset));
  });
});
