import type { ChildProcess } from "node:child_process";
import { execSync, spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { startLinearFakeServer } from "@arcadiascience/app-feedback-toolkit/testing";
import { Client, escapeIdentifier, Pool } from "pg";
import { CREATE_NATURAL_FILENAME_COLLATION } from "@/lib/db/collations";
import {
  TEST_PROCESSED_BUCKET,
  TEST_RAW_BUCKET,
} from "@/tests/integration/test-buckets";

const WEB_DIR = path.join(import.meta.dirname, "../..");

// The defaults match the CI Postgres service container and local dev. The
// variables are the ones the Python suites read, and they let two checkouts
// run at once: this suite drops the schema and truncates every table, so it
// must not share its database with another run.
const TEST_DB = process.env.DATA_HUB_TEST_PGDATABASE || "data_hub_test";
const PG_URL = (() => {
  const url = new URL("postgres://127.0.0.1");
  url.hostname = process.env.DATA_HUB_TEST_PGHOST || "127.0.0.1";
  url.port = process.env.DATA_HUB_TEST_PGPORT || "5432";
  url.username = process.env.DATA_HUB_TEST_PGUSER || "postgres";
  url.password = process.env.DATA_HUB_TEST_PGPASSWORD ?? "postgres";
  return url.href;
})();

let serverProcess: ChildProcess | null = null;
// Second server from the same build, with the Lambda Function URL pointed at
// `lambdaStubServer`. The main server leaves the URL unset.
let lambdaServerProcess: ChildProcess | null = null;
// Third server from the same build, connecting as a role that may open no
// connections, so every query fails the way an overloaded database does.
let dbDownServerProcess: ChildProcess | null = null;
// A login role with `CONNECTION LIMIT 0`. It is not a superuser, so the limit
// applies. It has a password because CI's Postgres asks for one and checks the
// limit only after sign-in, so every connection fails with 53300.
const NO_CONNECTIONS_ROLE = `${TEST_DB}_no_connections`;
const NO_CONNECTIONS_PASSWORD = "unused";
let lambdaStubServer: http.Server | null = null;
let slackCaptureServer: http.Server | null = null;
// Where the main server's stderr goes, so a test can check what the server
// logged (see `readServerLogSince` in helpers.ts). Removed at teardown.
let serverLogDir: string | null = null;
// The upload stand-in's folder, one per run. Removed at teardown.
let s3MirrorDir: string | null = null;
let closeLinearFake: (() => Promise<void>) | null = null;

// Captured Slack DM calls (chat.postMessage). Separate from the webhook buffer
// so tests can assert each channel independently.
interface CapturedDm {
  blocks?: unknown[];
  channel: string;
  text: string;
}
const capturedDms: CapturedDm[] = [];

// S3 location of one Lambda invocation, read from the synthetic S3 event the
// web app posts to the Function URL (see `invokeLambdaForFile`).
interface RecordedInvocation {
  bucket: string;
  key: string;
}
const lambdaInvocations: RecordedInvocation[] = [];

// How the stub answers the invocation for one S3 key. A key with no entry gets
// a 200. Set through `POST /respond` and cleared along with the invocations.
type LambdaResponsePlan = { status: number; hold?: boolean } | { reset: true };
const lambdaResponsePlans = new Map<string, LambdaResponsePlan>();

// Bind to port 0, let the OS assign a free port, then immediately release it.
// This avoids hardcoding a port that might collide with other services.
function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const { port } = addr;
        srv.close(() => resolve(port));
      } else {
        reject(new Error("Failed to get free port"));
      }
    });
    srv.on("error", reject);
  });
}

// Poll until the server responds with a non-5xx status. A 404 or redirect
// from the root URL is fine — it just means the app is up and routing works.
async function waitForServer(
  url: string,
  server: ChildProcess,
  timeoutMs = 120_000
) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (server.exitCode !== null) {
      throw new Error(
        `Server for ${url} exited with code ${server.exitCode} before it was ready`
      );
    }
    try {
      const res = await fetch(url);
      if (res.ok || res.status < 500) {
        return;
      }
    } catch {
      // server not ready yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(
    `Server at ${url} did not become ready within ${timeoutMs}ms`
  );
}

// Start `next start` on `port` from the finished build. It runs through `node`,
// not `npx`, so that the process stopped at teardown is the server itself and
// not a wrapper around it. `-H 127.0.0.1` keeps it off the machine's other
// interfaces: the upload stand-in at `/api/local-s3` takes unauthenticated
// PUTs. Nothing reads stdout, and an unread pipe stalls the server once full.
function startNextServer(port: number, env: NodeJS.ProcessEnv): ChildProcess {
  return spawn(
    process.execPath,
    [
      "--require",
      path.join(import.meta.dirname, "server-idle.cjs"),
      path.join(WEB_DIR, "node_modules/next/dist/bin/next"),
      "start",
      "-H",
      "127.0.0.1",
      "-p",
      String(port),
    ],
    { cwd: WEB_DIR, env, stdio: ["ignore", "ignore", "pipe"] }
  );
}

export async function setup() {
  // 1. Connect to the default `postgres` DB to create the test database.
  //    We can't use the test DB URL directly because it might not exist yet.
  const adminClient = new Client({ connectionString: `${PG_URL}/postgres` });
  await adminClient.connect();
  try {
    const existing = await adminClient.query(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      [TEST_DB]
    );
    if (existing.rows.length === 0) {
      await adminClient.query(`CREATE DATABASE ${escapeIdentifier(TEST_DB)}`);
    }
    // Roles belong to the whole cluster, so an earlier run may have made it.
    await adminClient.query(`
      DO $$
      BEGIN
        CREATE ROLE ${escapeIdentifier(NO_CONNECTIONS_ROLE)} LOGIN PASSWORD '${NO_CONNECTIONS_PASSWORD}' CONNECTION LIMIT 0;
      EXCEPTION WHEN duplicate_object THEN
        ALTER ROLE ${escapeIdentifier(NO_CONNECTIONS_ROLE)} LOGIN NOSUPERUSER PASSWORD '${NO_CONNECTIONS_PASSWORD}' CONNECTION LIMIT 0;
      END
      $$
    `);
  } finally {
    await adminClient.end();
  }

  const databaseUrl = `${PG_URL}/${TEST_DB}`;

  // Reset the public schema so `drizzle-kit push` always creates tables from
  // scratch. A persisted test DB with a prior Auth.js-shaped `user`/`account`
  // would otherwise force interactive column-rename prompts that `--force`
  // cannot answer in CI. Push also installs neither `pg_trgm` (needed by the
  // trigram GIN indexes) nor the `natural_filename` collation.
  const trgmClient = new Client({ connectionString: databaseUrl });
  await trgmClient.connect();
  try {
    await trgmClient.query("DROP SCHEMA public CASCADE");
    await trgmClient.query("CREATE SCHEMA public");
    await trgmClient.query("CREATE EXTENSION IF NOT EXISTS pg_trgm");
    await trgmClient.query(CREATE_NATURAL_FILENAME_COLLATION);
  } finally {
    await trgmClient.end();
  }

  // Stand up an in-process HTTP capture server so tests can assert on
  // outgoing Slack webhook calls and Slack Web API DMs without depending on
  // the real Slack API.
  //
  // The capture server handles:
  //   POST /webhook            — incoming webhook (slack_channel_config)
  //   GET  /captured           — read webhook capture buffer
  //   POST /clear              — reset webhook buffer
  //   POST /api/chat.postMessage — Web API DM capture (__TEST_SLACK_API_URL)
  //   GET  /dms/captured       — read DM capture buffer
  //   POST /dms/clear          — reset DM buffer
  //
  // Tests inspect captured payloads via helpers in helpers.ts.
  const captured: { text: string }[] = [];
  const slackPort = await getFreePort();
  slackCaptureServer = http.createServer((req, res) => {
    // --- Incoming webhook (existing) ---
    if (req.method === "POST" && req.url === "/webhook") {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        try {
          const parsed = JSON.parse(raw);
          if (typeof parsed.text === "string") {
            captured.push({ text: parsed.text });
          }
        } catch {
          // ignore non-JSON bodies; never thrown by sendSlackMessage
        }
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
      });
      return;
    }
    if (req.method === "GET" && req.url === "/captured") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(captured));
      return;
    }
    if (req.method === "POST" && req.url === "/clear") {
      captured.length = 0;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }

    // --- Slack Web API mock (chat.postMessage for DMs) ---
    // The @slack/web-api SDK sends chat.postMessage as
    // application/x-www-form-urlencoded with complex fields (e.g. `blocks`)
    // JSON-encoded as strings inside the form body.
    if (req.method === "POST" && req.url === "/api/chat.postMessage") {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        const params = new URLSearchParams(raw);
        const channel = params.get("channel") ?? "";

        // Tests inject Slack platform errors via a sentinel channel id of the
        // form `U_FAIL_<error_code>`. The WebClient surfaces `<error_code>` as
        // `err.data.error`, exercising the real failure-handling branches.
        if (channel.startsWith("U_FAIL_")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: channel.slice("U_FAIL_".length),
            })
          );
          return;
        }

        try {
          const text = params.get("text") ?? "";
          const blocksRaw = params.get("blocks");
          let blocks: unknown[] | undefined;
          if (blocksRaw) {
            try {
              blocks = JSON.parse(blocksRaw) as unknown[];
            } catch {
              // blocks not parseable — skip
            }
          }
          capturedDms.push({ channel, text, blocks });
        } catch {
          // ignore unparseable bodies
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, ts: "1234567890.000001" }));
      });
      return;
    }

    if (req.method === "GET" && req.url === "/dms/captured") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(capturedDms));
      return;
    }
    if (req.method === "POST" && req.url === "/dms/clear") {
      capturedDms.length = 0;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }

    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) =>
    slackCaptureServer?.listen(slackPort, "127.0.0.1", resolve)
  );
  const slackCaptureBaseUrl = `http://127.0.0.1:${slackPort}`;

  // Stand in for the Lambda Function URL. The real Function URL answers after
  // processing finishes; the stub records the call and answers at once.
  //   POST /invoke               — Function URL (LAMBDA_FUNCTION_URL)
  //   GET  /invocations          — read the recorded S3 locations
  //   POST /invocations/clear    — answer every held invocation, then reset
  //                                the record and the response plans
  //   POST /respond              — {"key", "status", "hold"?} answers the
  //                                invocation for that S3 key with an HTTP
  //                                status, and with `hold` only once it is
  //                                released;
  //                                {"key", "reset": true} closes the
  //                                connection without answering
  //   POST /release              — {"key"} answers the held invocations for
  //                                that S3 key
  const lambdaStubPort = await getFreePort();
  const heldResponses = new Map<string, (() => void)[]>();
  const release = (key: string) => {
    for (const answer of heldResponses.get(key) ?? []) {
      answer();
    }
    return heldResponses.delete(key);
  };
  lambdaStubServer = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/invoke") {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        let plan: LambdaResponsePlan | undefined;
        let key = "";
        try {
          const record = JSON.parse(raw).Records?.[0]?.s3;
          // The web app URL-encodes the key like a real S3 event does.
          key = decodeURIComponent(record.object.key.replaceAll("+", " "));
          lambdaInvocations.push({ bucket: record.bucket.name, key });
          plan = lambdaResponsePlans.get(key);
        } catch {
          // ignore bodies that are not an S3 event
        }
        if (plan && "reset" in plan) {
          req.socket.destroy();
          return;
        }
        const answer = () => {
          res.writeHead(plan?.status ?? 200, { "content-type": "text/plain" });
          res.end(plan ? "stub error" : "ok");
        };
        // The real Function URL answers when processing ends, so a plan can
        // hold the answer back while the file is still processing.
        if (plan?.hold) {
          heldResponses.set(key, [...(heldResponses.get(key) ?? []), answer]);
          return;
        }
        answer();
      });
      return;
    }
    if (req.method === "POST" && req.url === "/respond") {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        const { key, ...plan } = JSON.parse(raw) as {
          key: string;
        } & LambdaResponsePlan;
        lambdaResponsePlans.set(key, plan as LambdaResponsePlan);
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
      });
      return;
    }
    if (req.method === "POST" && req.url === "/release") {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        const { key } = JSON.parse(raw) as { key: string };
        res.writeHead(release(key) ? 200 : 404);
        res.end();
      });
      return;
    }
    if (req.method === "GET" && req.url === "/invocations") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(lambdaInvocations));
      return;
    }
    if (req.method === "POST" && req.url === "/invocations/clear") {
      // A server waiting for a held answer never goes idle, so `resetDb`
      // would wait forever.
      for (const key of heldResponses.keys()) {
        release(key);
      }
      lambdaInvocations.length = 0;
      lambdaResponsePlans.clear();
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) =>
    lambdaStubServer?.listen(lambdaStubPort, "127.0.0.1", resolve)
  );
  const lambdaStubUrl = `http://127.0.0.1:${lambdaStubPort}`;

  // 2. Push schema via drizzle-kit. --force skips the interactive confirmation
  //    prompt that drizzle-kit shows when it detects destructive changes.
  execSync("npx drizzle-kit push --force", {
    cwd: WEB_DIR,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: "pipe",
  });

  // 2a. Seed singleton config rows with stable defaults for integration
  //     tests. Individual tests assert against these values. Previously
  //     watcher release used WATCHER_* env vars and Slack channel used
  //     SLACK_WEBHOOK_URL; the source of truth is now the DB.
  const seedPool = new Pool({ connectionString: databaseUrl });
  try {
    await seedPool.query(`
      INSERT INTO watcher_release_config
        (id, latest_version, min_supported_version, mandatory)
      VALUES
        (true, '9.9.9', '0.1.0', false)
      ON CONFLICT (id) DO UPDATE SET
        latest_version = excluded.latest_version,
        min_supported_version = excluded.min_supported_version,
        mandatory = excluded.mandatory,
        updated_at = now()
    `);
    await seedPool.query(
      `
      INSERT INTO slack_channel_config (id, webhook_url)
      VALUES (true, $1)
      ON CONFLICT (id) DO UPDATE SET
        webhook_url = excluded.webhook_url,
        updated_at = now()
    `,
      [`${slackCaptureBaseUrl}/webhook`]
    );
  } finally {
    await seedPool.end();
  }

  // 3. Build and start the Next.js production server. We use a production
  //    build (`next build` + `next start`) rather than `next dev` because:
  //    - dev mode re-compiles on every request, making tests 5-10x slower
  //    - production mode matches the actual deployment behavior
  //
  //    AUTH_SECRET is required by Better Auth even though we bypass sessions
  //    in tests (PAT auth). AUTH_GOOGLE_* stubs prevent startup errors from
  //    the Google OAuth provider config.
  const linearFake = await startLinearFakeServer();
  closeLinearFake = linearFake.close;
  const linearFakeUrl = linearFake.url;

  s3MirrorDir = mkdtempSync(path.join(tmpdir(), "data-hub-test-s3-"));

  const authSecret = "test-secret-at-least-32-characters-long!!";
  const serverEnv: NodeJS.ProcessEnv = {
    ...process.env,
    DATABASE_URL: databaseUrl,
    AUTH_SECRET: authSecret,
    AUTH_GOOGLE_ID: "stub",
    AUTH_GOOGLE_SECRET: "stub",
    // Only for the build. Each server gets its own address when it starts.
    BETTER_AUTH_URL: "http://127.0.0.1",
    // Dummy AWS credentials so the S3 presigner can compute signatures
    // without hitting the real credential provider chain. getSignedUrl only
    // needs a key pair for HMAC signing — it never makes a network call.
    AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID ?? "test-key",
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY ?? "test-secret",
    AWS_REGION: process.env.AWS_REGION ?? "us-east-1",
    // Pinned, not taken from the shell: the tests register files in these
    // buckets by name, and the API refuses any other.
    S3_RAW_DATA_BUCKET: TEST_RAW_BUCKET,
    S3_PROCESSED_BUCKET: TEST_PROCESSED_BUCKET,
    // Multipart uploads call S3 for real. The integration server runs as
    // production, so LOCAL_S3_MIRROR is off. This directory is the stand-in,
    // and the small threshold lets tests finish a multipart upload quickly.
    INTEGRATION_TEST_S3_MIRROR: s3MirrorDir,
    MULTIPART_THRESHOLD_BYTES: "1024",
    MULTIPART_PART_SIZE_BYTES: "1024",
    // Watcher release-info defaults are seeded into the
    // `watcher_release_config` table above; the env-var fallback is gone.
    // Slack channel webhook URL is seeded into `slack_channel_config`
    // above so tests can assert on captured payloads without hitting Slack.
    // Stub bot token so sendSlackDm's guard passes; the WebClient is
    // redirected to the capture server via __TEST_SLACK_API_URL.
    SLACK_BOT_TOKEN: "xoxb-test-bot-token",
    __TEST_SLACK_API_URL: `${slackCaptureBaseUrl}/api/`,
    // Shared secret the cron sweep route checks. Tests send the same value
    // as a Bearer token (see upload-queue-sweep.test.ts).
    CRON_SECRET: "test-cron-secret",
    // Lets settings routes encrypt secrets they write. 32 bytes, hex.
    INTEGRATION_SECRETS_KEY: "a".repeat(64),
    __TEST_LINEAR_API_URL: linearFakeUrl,
  };
  // The variables below are set to "" rather than removed: `next build` and
  // `next start` fill in any variable missing from the environment from
  // `web/.env*`, so a removed one could come back from a developer's
  // `.env.local`. Every reader treats "" as unset.
  //
  // Blank the Lambda Function URL so "not configured" test cases work
  // regardless of the developer's local .env. Tests that need a stubbed
  // Lambda HTTP call use the second server started below (`lambdaApi` in
  // helpers.ts): the server's own `fetch` cannot be mocked from a test file.
  serverEnv.LAMBDA_FUNCTION_URL = "";
  // Likewise keep a developer's local limit from changing what the queue
  // tests count.
  serverEnv.PROCESSING_CONCURRENCY_LIMIT = "";
  // Pin the stall window to the default so a local override cannot make
  // the 21-minute backdate in files.test.ts look still in-flight.
  serverEnv.STALLED_PROCESSING_AFTER_MINUTES = "";
  // Blank AWS_ROLE_ARN as well so the SigV4 path in `lib/lambda.ts`
  // doesn't try to assume a Vercel OIDC role inside tests. The test
  // server still gets static AWS_ACCESS_KEY_ID/SECRET via the dummy
  // values plumbed above, which is enough to satisfy
  // `hasInvokeCredentials()` for any test that wants to exercise the
  // archive-builder configured path without standing up a real Lambda.
  serverEnv.AWS_ROLE_ARN = "";
  // The tests expect a server on no particular host, with no Slack app, no
  // archives bucket and no admins but the ones they seed.
  for (const name of [
    "ADMIN_EMAILS",
    "OAUTH_PROXY_SECRET",
    "OAUTH_PROXY_URL",
    "S3_ARCHIVES_BUCKET",
    "SLACK_CLIENT_ID",
    "SLACK_CLIENT_SECRET",
    "SLACK_TEAM_ID",
    "VERCEL",
    "VERCEL_ENV",
    "VERCEL_PROJECT_PRODUCTION_URL",
    "VERCEL_URL",
  ]) {
    serverEnv[name] = "";
  }

  execSync("npx next build", {
    cwd: WEB_DIR,
    env: serverEnv,
    stdio: "pipe",
  });

  // The port is chosen after the build, so nothing else has a minute to take it.
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  serverProcess = startNextServer(port, {
    ...serverEnv,
    BETTER_AUTH_URL: baseUrl,
  });

  // `console.warn` and `console.error` from the server's routes land here. A
  // route that only logs, such as the reprocess-queue cron's warning when the
  // Lambda is not configured, can be checked from the log.
  serverLogDir = mkdtempSync(path.join(tmpdir(), "data-hub-test-server-"));
  const serverLogPath = path.join(serverLogDir, "stderr.log");
  writeFileSync(serverLogPath, "");
  serverProcess.stderr?.on("data", (data: Buffer) => {
    appendFileSync(serverLogPath, data);
    const msg = data.toString();
    if (msg.includes("Error") || msg.includes("error")) {
      console.error("[next start stderr]", msg);
    }
  });

  await waitForServer(baseUrl, serverProcess);

  // A second server from the same build, with the Lambda Function URL set. The
  // test processes cannot mock the `fetch` the server makes, so the URL points
  // at the stub above. The processing limit is left unset so the default of 10
  // is what the queue tests exercise.
  const lambdaPort = await getFreePort();
  const lambdaBaseUrl = `http://127.0.0.1:${lambdaPort}`;
  // Set once the second server listens, so `getFreePort` can't hand the third
  // server the second one's port.
  let dbDownBaseUrl = "";
  const dbDownServerLogPath = path.join(
    path.dirname(serverLogPath),
    "db-down-stderr.log"
  );
  writeFileSync(dbDownServerLogPath, "");
  const lambdaServerLogPath = path.join(
    path.dirname(serverLogPath),
    "lambda-stderr.log"
  );
  writeFileSync(lambdaServerLogPath, "");
  try {
    lambdaServerProcess = startNextServer(lambdaPort, {
      ...serverEnv,
      BETTER_AUTH_URL: lambdaBaseUrl,
      LAMBDA_FUNCTION_URL: `${lambdaStubUrl}/invoke`,
    });
    lambdaServerProcess.stderr?.on("data", (data: Buffer) => {
      appendFileSync(lambdaServerLogPath, data);
      const msg = data.toString();
      if (msg.includes("Error") || msg.includes("error")) {
        console.error("[next start (lambda) stderr]", msg);
      }
    });
    await waitForServer(lambdaBaseUrl, lambdaServerProcess);

    // A third server whose database refuses every connection with 53300, for
    // the 503 that `withApiRoute` sends (database-unavailable.test.ts).
    const dbDownPort = await getFreePort();
    dbDownBaseUrl = `http://127.0.0.1:${dbDownPort}`;
    const noConnectionsUrl = new URL(databaseUrl);
    noConnectionsUrl.username = NO_CONNECTIONS_ROLE;
    noConnectionsUrl.password = NO_CONNECTIONS_PASSWORD;
    dbDownServerProcess = startNextServer(dbDownPort, {
      ...serverEnv,
      DATABASE_URL: noConnectionsUrl.toString(),
      BETTER_AUTH_URL: dbDownBaseUrl,
    });
    dbDownServerProcess.stderr?.on("data", (data: Buffer) => {
      appendFileSync(dbDownServerLogPath, data);
    });
    // The OpenAPI document is static, so the server answers it without a
    // database.
    await waitForServer(
      `${dbDownBaseUrl}/api/v1/openapi.json`,
      dbDownServerProcess
    );
  } catch (err) {
    // The first server and the stub are already running. Vitest does not
    // call the teardown when setup throws, so stop them here or they keep
    // running after the failed run.
    await teardown();
    throw err;
  }

  // Vitest global setup runs in a separate worker from tests. The only way
  // to pass dynamic values (port, DB URL) to test files is via process.env,
  // which Vitest propagates to test workers automatically.
  process.env.__TEST_BASE_URL = baseUrl;
  process.env.__TEST_LAMBDA_BASE_URL = lambdaBaseUrl;
  process.env.__TEST_LAMBDA_STUB_URL = lambdaStubUrl;
  process.env.__TEST_SERVER_LOG = serverLogPath;
  process.env.__TEST_LAMBDA_SERVER_LOG = lambdaServerLogPath;
  process.env.__TEST_DB_DOWN_BASE_URL = dbDownBaseUrl;
  process.env.__TEST_DB_DOWN_SERVER_LOG = dbDownServerLogPath;
  process.env.__TEST_DATABASE_URL = databaseUrl;
  process.env.__TEST_S3_MIRROR = s3MirrorDir;
  process.env.__TEST_AUTH_SECRET = authSecret;
  process.env.__TEST_SLACK_CAPTURE_URL = slackCaptureBaseUrl;
  process.env.__TEST_SLACK_DM_CAPTURE_URL = slackCaptureBaseUrl;
  // Propagate the Slack stubs to the Vitest test-worker process so that
  // library-level calls to `notifyRunCreated`/`notifyComment` (which invoke
  // `sendSlackDm` directly in-process) also route through the capture server
  // rather than the real Slack API or no-op on a missing token.
  process.env.__TEST_LINEAR_API_URL = linearFakeUrl;
  // Library helpers that open saved secrets in the test process need the same
  // key the server used to encrypt them.
  process.env.INTEGRATION_SECRETS_KEY = serverEnv.INTEGRATION_SECRETS_KEY;
  process.env.SLACK_BOT_TOKEN = "xoxb-test-bot-token";
  process.env.__TEST_SLACK_API_URL = `${slackCaptureBaseUrl}/api/`;
  // Point the `@/lib/db` singleton at the test DB so library helpers
  // imported directly into test files (e.g. `notifyRunCreated` from
  // `@/lib/api/notifications`) hit the same database as `getTestDb()`.
  // Without this they'd silently read the developer's local
  // `DATABASE_URL`, where the relations under test don't exist. The
  // spawned Next.js server already gets the test DB via `serverEnv`.
  process.env.DATABASE_URL = databaseUrl;

  return teardown;
}

// Stops every process and stub that `setup` started. Vitest calls it after the
// run. `setup` also calls it when the second or third server fails to start,
// because Vitest does not run the teardown of a setup that threw.
async function teardown() {
  // A server can still write as it stops. Its log file is removed below, so
  // stop copying into it first.
  for (const server of [
    serverProcess,
    lambdaServerProcess,
    dbDownServerProcess,
  ]) {
    server?.stderr?.removeAllListeners("data");
  }
  if (serverProcess) {
    serverProcess.kill("SIGTERM");
    serverProcess = null;
  }
  if (lambdaServerProcess) {
    lambdaServerProcess.kill("SIGTERM");
    lambdaServerProcess = null;
  }
  if (dbDownServerProcess) {
    dbDownServerProcess.kill("SIGTERM");
    dbDownServerProcess = null;
  }
  if (lambdaStubServer) {
    lambdaStubServer.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      lambdaStubServer?.close((err) => (err ? reject(err) : resolve()))
    );
    lambdaStubServer = null;
  }
  if (slackCaptureServer) {
    await new Promise<void>((resolve, reject) =>
      slackCaptureServer?.close((err) => (err ? reject(err) : resolve()))
    );
    slackCaptureServer = null;
  }
  if (serverLogDir) {
    rmSync(serverLogDir, { recursive: true, force: true });
    serverLogDir = null;
  }
  if (s3MirrorDir) {
    rmSync(s3MirrorDir, { recursive: true, force: true });
    s3MirrorDir = null;
  }
  if (closeLinearFake) {
    await closeLinearFake();
    closeLinearFake = null;
  }
}
