# Local development

A zero-credential workflow for iterating on the **web app + API + database** without standing up the watcher, Lambda, S3, Slack, or Google OAuth. Useful when you're working on UI, REST endpoints, MCP tools, or schema changes and don't care about the full ingestion pipeline.

For the full setup (Google OAuth, real AWS credentials, deployable artifacts) see [Getting started](getting-started.md).

## TL;DR

```sh
# 1. One-time: install dependencies and create the local Postgres database.
cd web && npm install && cd ..
createdb data-hub-local

# 2. Drop a minimal .env into web/ (see below).

# 3. Reset, push schema, seed.
make db-reseed

# 4. Start the dev server and open http://localhost:3000.
make dev
```

Sign in at `/login` using the "Sign in (dev)" button with the seeded `alice@example.com` email — the form submits a shared seed password invisibly; no Google Workspace needed.

## Prerequisites

- **PostgreSQL >= 15** running locally on `127.0.0.1:5432`, with a `postgres` user whose password is `postgres`. The reset and seed scripts refuse any other `DATABASE_URL` (see [web/scripts/README.md](../../web/scripts/README.md)).
- **Node.js 24** with npm 11. `npm ci` against the committed lockfile fails under npm 10.

Python, AWS CLI, Docker, and SAM are not required for this workflow. The optional [test watchers](#test-watchers) need Docker and `uv`.

## Minimal `.env`

Create `web/.env` with the following. The first two are mandatory; the rest are dummy values that let signed-URL generation and IAM-flagged code paths run without hitting AWS.

```sh
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/data-hub-local

# Any 32+ character string. Better Auth uses it to sign cookies / encrypt
# session data (also accepted as `BETTER_AUTH_SECRET`).
AUTH_SECRET=local-dev-secret-at-least-32-characters!!
# Public origin / OAuth issuer base (issuer = ${BETTER_AUTH_URL}/api/auth).
BETTER_AUTH_URL=http://localhost:3000

# Docs origin. Leave unset on Vercel, where Microfrontends serves /docs.
NEXT_PUBLIC_DOCS_BASE_URL=https://datahub.arcadiascience.com

# Dummy AWS credentials. The local-mirror branch in `web/lib/s3.ts`
# bypasses the AWS SDK entirely when LOCAL_S3_MIRROR is set, but a
# few server-side modules instantiate the SDK at import time so any
# non-empty values keep them happy.
AWS_ACCESS_KEY_ID=test-key
AWS_SECRET_ACCESS_KEY=test-secret
AWS_REGION=us-east-1
S3_RAW_DATA_BUCKET=test-raw-data-bucket
S3_PROCESSED_BUCKET=test-processed-data-bucket

# Filesystem-backed S3 mirror. When set (and NODE_ENV != production),
# `web/lib/s3.ts` swaps presigned-URL generation, HEAD checks, and
# server-side stream reads for `<root>/<bucket>/<key>` lookups, and
# the seed copies fixture bytes into the mirror so seeded runs
# render real bytes. Path is resolved relative to web/. See
# "Working with file bytes locally" below.
LOCAL_S3_MIRROR=../lambda/.local-s3
```

Explicitly **do not** set the following — leaving them unset is what makes the relevant features short-circuit cleanly:

- `LAMBDA_FUNCTION_URL` — file reprocessing and "Download all" buttons surface a 503 / "Lambda not configured" message instead of trying to invoke a Function URL. With a URL set, reprocessing queues files and starts at most `PROCESSING_CONCURRENCY_LIMIT` (10 by default) at a time; see [The reprocess queue](lambda.md#the-reprocess-queue). `make dev` does not run the reprocess-queue cron, so queued files start when a file completes or fails, or when a later reprocess request finds a free slot.
- `SLACK_BOT_TOKEN`, `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` — Slack DM/OAuth features are disabled when unset and no admin has saved them under Settings > Integrations. The Settings > Notifications page renders a "Connect to Slack" button that is inert without a client ID and secret.
- `AUTH_GOOGLE_ID` / `AUTH_GOOGLE_SECRET` / `ALLOWED_EMAIL_DOMAINS` — Google sign-in is unused locally; the non-production email/password path handles auth and checks none of these. Deployed environments need all three, from [Create a Google OAuth client](first-time-deployment.md#create-a-google-oauth-client) and [Choose who can sign in](first-time-deployment.md#choose-who-can-sign-in).
- `AWS_ROLE_ARN` — Vercel OIDC federation is for production. The local AWS SDK falls back to the static credentials above.
- `INTEGRATION_SECRETS_KEY` — only needed if you save a Slack or Linear secret from Settings. Generate 64 hex characters with `openssl rand -hex 32`. Without it, saving those secrets fails; reading a webhook URL that was stored as plaintext still works.

## Sign in (dev only)

`web/lib/auth.ts` enables Better Auth's `emailAndPassword` provider when `process.env.NODE_ENV !== "production"` (with sign-up disabled). The `/login` page renders a matching "Sign in (dev)" form under the Google button. The form accepts any seeded email and submits the shared seed password from `web/lib/dev-auth.ts` invisibly — `seedDevUser` / `seedTeammates` write a `credential` account row with that password hashed. `users.is_admin` is promoted from `ADMIN_EMAILS` on session create just like for Google sign-ins, so the seeded `alice@example.com` lands as a workspace admin.

Email/password is **not** enabled in production builds. The form is also conditionally rendered server-side, so a production `npm run build` never ships the affordance.

To sign in as a non-admin user instead, enter a seeded teammate email (Bob–Zoe) in the form.

## Using the seeded PAT

The seed script prints a personal access token after it finishes:

```
Or call the API with the seeded PAT:
  curl -H 'Authorization: Bearer dhub_<long-hex>' \
    http://localhost:3000/api/v1/instruments
```

The token carries the `*` (wildcard) scope so every v1 REST endpoint accepts it. Useful for curling the API or wiring up watchers/tools that still use PATs.

## Connecting an MCP client

MCP at `/mcp/v1` uses OAuth. Point the client at `http://localhost:3000/mcp/v1` with `BETTER_AUTH_URL=http://localhost:3000`. Clients discover the authorization server via `/.well-known/oauth-protected-resource` (resource-specific: `…/mcp/v1`) and `/.well-known/oauth-authorization-server`. Sign in with the local "Sign in (dev)" flow when prompted (it resumes the OAuth authorize request); on the consent screen grant `read`, and `write` if the client needs mutating tools. Transport requires only `read`; mutating tools additionally require `write`.

MCP does not accept personal access tokens. To try MCP by hand, use a real MCP client such as [MCP Inspector](https://github.com/modelcontextprotocol/inspector) and sign in through the normal OAuth flow. The `getMcpAccessToken` helper in `web/tests/integration/helpers.ts` is test-only (it needs `__TEST_DATABASE_URL` and `__TEST_AUTH_SECRET` and writes session and client rows straight into the database), so do not use it from scripts.

## Resetting

```sh
make db-reseed
```

This is `npm run db:reset && npm run db:push && npm run db:seed` under the hood:

| Command | What it does |
| --- | --- |
| `npm run db:reset` | `DROP SCHEMA public CASCADE; CREATE SCHEMA public` |
| `npm run db:push` | Re-apply the Drizzle schema in `web/lib/db/schema.ts` |
| `npm run db:seed` | Run `web/scripts/seed-database.ts` |

You can also run `npm run db:seed` on its own — it calls the schema-driven `clearAll()` first, so it's safe against an already-populated database.

## What the seed builds

| Entity | Count | Notes |
| --- | --- | --- |
| `user` | 26 | `alice@example.com` (admin) + Bob–Zoe teammates (`@example.com`) |
| `personal_access_tokens` | 4 | Wildcard scope, no expiry (Alice), `Lab PC token` (watcher scope), which the pending instrument's watcher registered with, and two for the [test watchers](#test-watchers) |
| `instruments` | 18 | Production catalog (10 active) + 7 made-up active instruments for the watcher states listed below + 1 pending for the activate-instrument UI |
| `watchers` | 18 | One current watcher for each of the 16 active and pending instruments that have one, plus 2 deregistered watchers. Their states are listed below |
| `watcher_heartbeats` | ~16,000 | Three watchers have a week of heartbeats: one every minute for Jolene FPLC, and one every five minutes for SpectraMax iD3 Plate Reader and Agilent 4150 TapeStation. Every other watching watcher has about 10, spread over the last hour |
| `watcher_events` | 144 | `watcher_started`, `config_synced`, and `file_uploaded` for each watching watcher, plus the history, restarts, missed heartbeats, and other states listed below |
| `watcher_config_revisions` | 8 | Pending, rejected, and edited-on-PC changes, each with the revision before it, plus the first revision of each deregistered watcher |
| `instrument_runs` | 138 | 8 per active instrument (17 active), plus 2 runs with files waiting for upload. Calendar-relative `acquired_at` (today, yesterday, this week, ~7d / ~10d / ~22d / earlier this month) so date-filter presets and today/this-week stats have distinct non-empty sets; alternating `lambda` / `watcher` source |
| `files` | 1–4 per run | Mix of `uploaded` / `completed` / `failed`. Fixture instruments (qPCR, gel doc, both SpectraMax readers) render the real fixture bytes in `LOCAL_S3_MIRROR`; other instruments use production-shaped synthetic filenames (see [Working with file bytes locally](#working-with-file-bytes-locally)) |
| `run_comments` | multi-author threads | Q&A / notes across Alice + teammates; richer threads on ~⅓ of runs |
| `run_attributions` | 1 per run | Rotated across Alice + teammates |
| `notebooks` | 5 | Synthetic Notion and ELN pages; one has no runs and one is deleted |
| `run_notebook_links` | 0–2 per run | Every other run is in one of the three lab notebooks with runs, every sixth run in two |
| `archive_jobs` | 3 | One each of `ready` / `building` / `failed` |
| `watcher_release_config` | 1 (singleton) | `1.4.3 / 0.1.0 / false` (the version most seeded watchers run; Colony Counter G runs 1.4.0 and Balance F runs 1.3.2, so one is behind and one needs an update before its settings can be edited) |

The watcher states are spread over these instruments. The seven made-up instruments have invented names and hostnames such as `LAB-PC-01`:

- **A week of history:** Jolene FPLC has one heartbeat a minute, three automatic-update restarts with rising versions, and one gap. SpectraMax iD3 Plate Reader and Agilent 4150 TapeStation have one heartbeat every five minutes and one gap each. Each missed-heartbeat gap ends with a `heartbeat_recovered` error. The SpectraMax iD3 Plate Reader also has a failed upload.
- **Shared computer:** Microplate Washer D (`LAB-PC-01`) and Shaker Incubator E (`lab-pc-01`). Shaker Incubator E is also in manual upload mode.
- **Past watcher beside a current one:** Aunty. **Only a deregistered watcher:** Spectrophotometer B. **Never had a watcher:** Centrifuge C.
- **Config changes:** InstantRaman has a pending change from a teammate, SpectraMax iD3 Plate Reader has a rejected change, and Agilent 4150 TapeStation has an edit made on the PC that awaits a restart.
- **Waiting for its watch folder:** Colony Counter G. **Stopped by someone:** Azure Cielo qPCR and InstantRaman. **Unresponsive:** Balance F, last heard from two hours before the seed runs.
- **Restarting:** Thermal Mixer H was stopped for an automatic update about four minutes before the seed runs. It reads as Restarting until 15 minutes after that stop, which is about 11 minutes after the seed runs, and then as Unresponsive.
- **Pending instrument:** its watcher registered with the `Lab PC token`.

Externally-visible identifiers used in URLs and API paths are deterministic across reseeds, so screenshots, bug reports, and `curl` examples stay stable. Instrument ids and display names mirror production (`agilent-4150-tapestation`, `instantraman`, `spectramax-id5-plate-reader`, …). Fixture-backed instruments keep realistic run ids (`Experiment_20260129`, `26.02.02_10.45.05`, `012926_AR_OD600`, …); other instruments use production-shaped synthetic run ids and filenames.

Surrogate UUIDs (watcher IDs, archive job IDs, the per-row primary keys on `instrument_runs` and `files`) and the PAT plaintext are regenerated on every reseed — the seed does not use Faker but it does call `crypto.randomUUID()` and `crypto.randomBytes()` where the schema needs server-side IDs.

## What's deliberately missing

Some features depend on services that aren't running in this workflow. Each one degrades cleanly rather than crashing the dashboard:

| Feature | Behavior locally | How to enable |
| --- | --- | --- |
| File download | Served from `LOCAL_S3_MIRROR` if set (real bytes for seeded qPCR / gel doc / plate reader runs out of the box; other instruments staged via `data-hub-process handler`). 404s when unset. See [Working with file bytes locally](#working-with-file-bytes-locally) | Point S3 env vars at a real bucket or LocalStack/MinIO |
| File upload (from watcher) | `request-upload-url` returns a same-origin URL routed to `/api/local-s3/...`; `PUT` writes bytes into the mirror | Same |
| Run archive ("Download all") | 503 "Archive builder is not configured" | Set `LAMBDA_FUNCTION_URL` + `S3_ARCHIVES_BUCKET` and grant `lambda:InvokeFunctionUrl` |
| File reprocessing | The reprocess endpoint returns null and no Lambda is invoked | Same |
| Slack channel notifications on new runs | `console.warn` only, no HTTP call | Configure an incoming webhook URL in Settings > Integrations (admins only) |
| Slack DM notifications / Connect to Slack | `console.warn` only; the "Connect to Slack" button redirects to Slack but the callback will error without credentials | Set `SLACK_BOT_TOKEN`, `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, or save them under Settings > Integrations |
| Feedback | The account menu hides Feedback, and sending a report returns an error | An admin saves a Linear OAuth app under Settings > Integrations. See [Set up Linear](first-time-deployment.md#set-up-linear) |
| Watcher uploads → Lambda → API loop | Not exercised end-to-end; the seed inserts the resulting rows directly. For Lambda-only smoke testing, see [Testing the Lambda end-to-end](#testing-the-lambda-end-to-end) below | [Test watchers](#test-watchers) cover the watcher and the API. Run the Lambda (`lambda.md`) for the rest |
| Sign in with Google | The button still renders but OAuth callback will 4xx without `AUTH_GOOGLE_ID` / `AUTH_GOOGLE_SECRET`, and Data Hub refuses the sign-in without `ALLOWED_EMAIL_DOMAINS` | `vercel env pull` per `getting-started.md` |

## Testing the Lambda end-to-end

Working on a `process_file()` module (or wiring up a brand new one — see [Lambda → Adding a new instrument](lambda.md#adding-a-new-instrument)) and want to run it against the local web app without standing up real S3? The lambda CLI ships a `handler` subcommand that drives `lambda_handler` end-to-end against a gitignored directory mirroring the S3 layout.

```sh
cd lambda

# Point the inner DataHubClient at the local dev API. The PAT is printed
# by `npm run db:seed` / `make db-reseed`.
export DATA_HUB_API_URL=http://localhost:3000/api/v1
export DATA_HUB_API_KEY=dhub_<paste-from-seed-output>

# instrument_id / run_id / filename match the kebab-case S3 key layout the
# real Lambda expects; --source is the local file you want "uploaded".
uv run data-hub-process handler \
  agilent-4150-tapestation \
  run-1 \
  sample.csv \
  --source ~/Downloads/sample.csv
```

What happens under the hood:

1. The CLI copies `--source` into `lambda/.local-s3/test-raw-data-bucket/<instrument-id>/<run-id>/<filename>`. That mirror directory is gitignored.
2. `AWS_S3_RAW_DATA_BUCKET` / `AWS_S3_PROCESSED_DATA_BUCKET` are set so `process_file()` modules see consistent bucket names.
3. `data_hub_shared.s3_utils.download_file` and `upload_file` are monkey-patched for the duration of the call to `shutil.copy2` from/to the mirror, and `object_content_length` returns the mirrored file's size — no boto3, no AWS credentials, no LocalStack.
4. A synthetic S3 event is built and `lambda_handler(event, ctx)` runs the same dispatch path production uses, calling the dev API at `localhost:3000` for the run/file upserts.

After it returns, navigate to `http://localhost:3000/instruments/<instrument-id>/runs/<run-id>` to inspect what landed; processed artifacts show up under `lambda/.local-s3/test-processed-data-bucket/...`.

Useful flags (`uv run data-hub-process handler --help` for the full list):

| Flag | Default | Purpose |
| --- | --- | --- |
| `--source FILE` | required | Local file to stage as the "uploaded" raw object. |
| `--mirror-root DIR` | `<repo>/lambda/.local-s3` (or `$LOCAL_S3_MIRROR`) | Where the mirror lives on disk. |
| `--raw-bucket NAME` | `test-raw-data-bucket` | First path segment under the mirror for the raw file. |
| `--processed-bucket NAME` | `test-processed-data-bucket` | First path segment for `upload_file` calls from the processor. |

The wiring lives in [lambda/src/data_hub_lambda/cli.py](../../lambda/src/data_hub_lambda/cli.py) (`handler` subcommand) and [lambda/src/data_hub_lambda/local_s3_mirror.py](../../lambda/src/data_hub_lambda/local_s3_mirror.py) (`patched_s3` context manager). The same patch surface backs the integration suite at [lambda/tests/integration/conftest.py](../../lambda/tests/integration/conftest.py), so anything that works under the CLI is exercised in CI too.

## Working with file bytes locally

`LOCAL_S3_MIRROR` makes the Next.js app share the same on-disk layout the lambda CLI writes to. When it's set (and `NODE_ENV != production`), the four helpers in [web/lib/s3.ts](../../web/lib/s3.ts) — `getPresignedDownloadUrl`, `getPresignedUploadUrl`, `headS3Object`, `getS3ObjectStream` — short-circuit AWS and serve from disk. Multipart uploads do the same: parts land under `<mirror>/.multipart/<upload-id>/`, and completing the upload joins them into `<mirror>/<bucket>/<key>` and checks the CRC64NVME checksum. A part PUT uses `?uploadId=&partNumber=` on the same local-s3 URL and returns an `ETag` header. The HTTP face of the mirror is a single catch-all at [web/app/api/local-s3/[bucket]/[...key]/route.ts](../../web/app/api/local-s3/%5Bbucket%5D/%5B...key%5D/route.ts) that handles GET (download with optional `Content-Disposition`) and PUT (writes bytes from the request body, for a whole file or for one part). It is for local use only: GET, HEAD, and PUT return 404 on a Vercel deployment, and `OPTIONS` answers the CORS preflight with 204 everywhere. A whole-file or part PUT that is cut off stores nothing, as with S3. The integration test harness uses the same route for uploads, through `INTEGRATION_TEST_S3_MIRROR` instead of `LOCAL_S3_MIRROR`: there a whole-file PUT and a part PUT work, and GET and HEAD still return 404. Note the folder is `local-s3` (no leading underscore) — the App Router treats `_`-prefixed folders as private and excludes them from routing.

What this gets you out of the box after `make db-reseed`:

| Instrument type | Seeded fixtures (cycled across runs) | Where they come from |
| --- | --- | --- |
| qPCR | `azure_cielo_qpcr_example.csv` | `lambda/tests/fixtures/` |
| Gel doc | `azure_600_gel_doc_{example,fluorescence,true_color}.tif` | `lambda/tests/fixtures/` |
| Plate reader (iD3 + iD5) | `spectramax_plate_reader_{endpoint,endpoint_flat,endpoint_sparse,fluorescence,kinetic,well_scan,luminescence}.xls`; Spectrum is `spectrum.xls` (96-well, iD5) and `spectrum_384.xls` (384-well + Endpoint, iD3) | `lambda/tests/fixtures/` |
| Other instruments | none — files 404 in the mirror | Stage real bytes via `data-hub-process handler` |

The seed cycles every available fixture for an instrument across its seeded runs (so gel-doc screenshots include Chemiluminescence, Fluorescence, and True Color Imaging, not eight copies of the same chemi TIFF). Each run gets one fixture copied to `<LOCAL_S3_MIRROR>/test-raw-data-bucket/<instrument-id>/<run-id>/<filename>`, so navigating to `/instruments/azure-cielo-qpcr/runs/Experiment_20260129` shows a real CSV in the file browser, the colony / plate-reader viewers fetch real bytes via `/api/v1/files/<id>/download`, and PNG / TIFF / PDF previews on `RunReportSection` render without 404s. Fixture-bearing runs only have the real fixture file — the synthetic CSV siblings other instruments still get are dropped so the UI only shows files that actually exist on disk.

When the dev API is reachable during seeding, the seed also drives `data-hub-process handler` over each fixture-bearing run so the dashboard renders processed artifacts (gel-doc PNGs, plate-reader CSVs, qPCR metadata) immediately after a reseed. If the API isn't up yet (`npm run db:reseed` ran before `npm run dev`), the seed prints a hint and skips the step — you can re-run it on its own once the dev server is reachable:

```sh
# in the terminal where the dev server is running
npm run dev
# in another terminal, after the dev server is reachable
npm run db:process-fixtures
```

`npm run db:process-fixtures` mints a fresh PAT for `alice@example.com`, re-derives the fixture-bearing `(instrument_id, run_id, filename)` triples from the database, and spawns `data-hub-process handler` for each. The wiring lives in [web/scripts/process-fixtures.ts](../../web/scripts/process-fixtures.ts) — it's the same module the seed calls — so anything that works during a reseed also works post-hoc.

For instrument types without a fixture (or new file types you're adding components for), the existing CLI flow stays the same: run `data-hub-process handler <instrument-id> <run-id> <filename> --source <FILE>` and the dashboard picks up the file the moment the API row lands.

Components don't need to change — every existing run viewer already fetches `/api/v1/files/<id>/download`, which 302s to whatever `getPresignedDownloadUrl` returns. New custom components for a specific instrument should follow the same pattern (`fetch("/api/v1/files/<id>/download")` for raw bytes, `<img src="/api/v1/files/<id>/download">` for images) and inherit local-mirror support automatically.

A few details worth knowing:

- Adding fixtures for more instruments means an `INSTRUMENT_FIXTURES` entry in [web/lib/db/seed.ts](../../web/lib/db/seed.ts) keyed by the kebab-case instrument id of a seeded instrument (`{ files: [{ filename, contentType }, …], runIds }`) pointing at files under `lambda/tests/fixtures/`. List every fixture you want cycled across seeded runs. The handler looks up the instrument and picks a processor by its `instrument_type`, so the seeded instrument needs a type that has a processor in `lambda/src/data_hub_lambda/processors.py`. Files for other types are skipped.
- The route is gated on `NODE_ENV !== "production"` AND `LOCAL_S3_MIRROR` set; either condition unmet returns 404 unconditionally, so a production build can never expose the filesystem.
- The matcher in [web/proxy.ts](../../web/proxy.ts) leaves out `/api/local-s3/`. When the proxy runs on a request, Next.js keeps only the first 10 MB of the body, which would cut every 64 MiB watcher upload part short and fail the upload's checksum.
- The MCP tool at `/mcp/v1` returns a relative `/api/local-s3/...` URL when the mirror is active — browsers resolve it against the current origin, but non-browser MCP clients on localhost may need to prefix with `http://localhost:3000`.

## Test watchers

This is about the local ones. For watchers that report to staging, see [Test watchers on AWS](test-watchers-on-aws.md).

A seeded watcher is only a row in the database, so it turns Unresponsive about five minutes after a reseed. `test-watchers` puts a real watcher behind each of the 10 instruments that the seed shows as online. Each one runs the watcher from your checkout, in a Docker container with the hostname of that instrument's PC. You can then put any of them into any state the app can show.

You need Docker, `uv sync --all-packages`, the web app running (`make dev`), and a database seeded with `make db-reseed`.

```sh
uv run test-watchers up --env local                                 # build the image and start all 10
uv run test-watchers status --env local                             # what the app shows, and what was asked for
uv run test-watchers set hina-microscope unresponsive --env local
uv run test-watchers drop-files jolene-fplc --env local             # one new run; --runs 3 for more
uv run test-watchers down --env local                               # stop them and delete the containers
```

`up` takes about 10 seconds once the image is built, and always starts over with 10 watchers that are online. Run it again after you change the watcher. The containers start again whenever Docker does, until you run `down`. A `set` usually takes 3 to 10 seconds.

| State | What the app shows | How it gets there |
| --- | --- | --- |
| `online` | Online | The watcher runs, with the settings the test watcher sent |
| `stopped` | Offline: `stopped` | A normal stop |
| `folder-missing` | Offline: `folder_missing` | Its watch folder is moved away |
| `no-settings` | Offline: `no_settings` | It is registered again and gets no settings |
| `settings-unavailable` | Offline: `settings_unavailable` | It loses its local database, and its requests for settings fail |
| `connecting` | Connecting. After 15 minutes, `never-checked-in` | It is registered again and not started |
| `never-checked-in` | Offline: `never_checked_in` | The same, 15 minutes ago |
| `unresponsive` | Offline: `unresponsive` | It was killed 5 minutes ago |
| `restarting` | Restarting. After 15 minutes, `unresponsive` | It is killed, and Data Hub is told that the PC is restarting. Requested uploads stay queued |
| `deregistered` | Offline: `deregistered` | It is deregistered |
| `change-applied` | Online, settings `applied` | A settings change is saved in Data Hub, and it applies it |
| `change-pending` | Offline: `stopped`, settings `pending` | It is stopped, then a settings change is saved |
| `change-rejected` | Online, settings `rejected` | A watch folder that doesn't exist is saved |

Two states can't be asked for. "Edited on the PC" needs a watcher older than 1.5.0, and the seeded TapeStation shows it only until its test watcher takes over. "Never had a watcher" is only true of an instrument that never had one, such as Centrifuge C.

What to expect:

- **Every `set` starts from `online`.** It brings the watcher online with its own settings first, so it undoes changes you made in the app, such as new settings.
- **Asking for the same state again changes nothing** while the app still shows it. The exceptions are `connecting` and `restarting`, whose 15 minutes start over.
- **Two commands for one instrument take turns.** The second one waits and wins.
- **A state lasts** until you ask for another, even if the watcher crashes. Restarting the container, a reseed, and deregistering the watcher in the app all bring it back to `online`.
- **You can reseed while they run.** They come back online by themselves within about a minute. Runs from `drop-files` come back too, because the files are still on the pretend PCs. `up` starts with empty ones.
- **`unresponsive` and `never-checked-in` are immediate.** The command changes the last heartbeat or the registration time in the database from `DATABASE_URL`, and refuses to unless that database is on your computer.
- **Agilent 4150 TapeStation, Shaker Incubator E and SpectraMax iD5 Plate Reader can delete uploaded files** from their pretend PCs, once you set the instrument to **Delete** in the app. The others do a [dry run](watcher.md#outside-production).
- **Files from `drop-files` have realistic names and a line of text inside**, so previews of images and reports don't work. Hina Microscope and Shaker Incubator E are in manual mode, so their files wait until you request them. Uploads need `LOCAL_S3_MIRROR`.

If a watcher does something you don't expect, `docker logs test-watcher-<instrument-id>` has its log and what the test watcher did.

### How test watchers work

The code is in [packages/test-watchers/](../../packages/test-watchers/). It is never published.

- **A program on each PC owns its state** (`program.py`). A command leaves a request for it and waits for the answer. The program writes down what it was asked for before it starts, so one that is killed halfway starts that state again. It keeps this in a folder in memory, which is empty after a restart of the container.
- **The states are tables** (`states.py`): the steps to each one, what the app shows then, and what it turns into by itself.
- **Each side has a token.** The watchers have one with the Watcher scopes, which can't deregister a watcher or save a change in Data Hub. When a state needs one of those, the program asks for it and the waiting command does it with its own token.
- **The tokens survive a reseed**, because nobody stores them. The seed and the command both work them out from `AUTH_SECRET` in `web/.env` ([web/scripts/test-watcher-tokens.ts](../../web/scripts/test-watcher-tokens.ts)). The seed adds them after its rows, so the watchers can't touch data that is still being written. Only `npm run db:seed` adds them, and it refuses any database but `data-hub-local`.
- **A watcher that gets a new ID also gets a new local database.** After a reseed, settings changes count from 1 again. A watcher that kept its database would take a new change for one it has already seen.

## Docs screenshots

The screenshots on the docs site are generated. `make docs-screenshots` seeds a separate database, starts the web app on its own port, opens each screen in a headless Chromium, and writes a light and a dark WebP file for it into `docs/site/public/images/`. The workflow [.github/workflows/docs-screenshots.yml](../../.github/workflows/docs-screenshots.yml) runs it on the first of every month and opens a pull request into `staging`. You can also start it from the Actions tab with **Run workflow**.

You need Postgres running with the same `postgres` login as above, `uv` (the sample files go through the Python processors), and the browser, which you install once:

```sh
cd web && npx playwright install chromium
```

```sh
make docs-screenshots                      # every screenshot
make docs-screenshots ONLY=home,my-runs    # only these
make docs-screenshots SKIP_SEED=1          # reuse the data from the last run
cd web && npm run docs:screenshots -- --serve   # seed and start the app, then wait
```

How it works:

- It uses its own database, `data_hub_screenshots`, and its own file mirror under `web/.docs-screenshots/`, so your local data is untouched and `make dev` can keep running.
- It runs the app with `next dev`, because the local file mirror that serves the gel images, PDFs, and plate maps is turned off in production builds. It restores `web/tsconfig.json` and `web/next-env.d.ts`, which `next dev` edits when it starts.
- The data is the same as `make db-reseed` ([web/scripts/seed-workspace.ts](../../web/scripts/seed-workspace.ts)), plus a few things only the screenshots need ([web/scripts/docs-screenshots/setup.ts](../../web/scripts/docs-screenshots/setup.ts)): realistic access tokens, a fake Linear workspace from the feedback package's test server, sample feedback reports, and a sample AI client for the sign-in approval screen. It also moves the seeded watchers to a current version, so the settings form is on, and marks the seed's waiting files uploaded, so Home shows no backlog. Shots that change data, such as the manual-upload run, the offline run with its waiting files, the deleted run, and the old runs whose files leave the instrument PC, undo their change when they finish.
- It signs in by writing a session row for Alice, so the dev-only sign-in form isn't needed.
- Dates are real, and every run rewrites every image. Before each shot it moves the seeded watcher heartbeats forward, because a watcher shows as offline after five minutes without one.
- It starts Chromium with `--font-render-hinting=none`. Without it, Chromium on Linux, which the workflow uses, spaces letters unevenly. The docs site serves the image files as they are, without Next.js image optimization, because its extra resize blurs the text. So the size of each file is what readers download.
- With `--serve`, it writes `web/.docs-screenshots/serve.json` with the app's address and a session cookie, so you can drive the app yourself while you work out the steps for a new shot.

If a screen fails, its old images stay. The run prints the failure, saves what the browser showed to `web/.docs-screenshots/failures/`, and writes `web/.docs-screenshots/summary.md`, which the workflow uses as the pull request description.

To add a screenshot:

1. Add an entry to [web/scripts/docs-screenshots/shots.ts](../../web/scripts/docs-screenshots/shots.ts). It names the page to open, the steps to reach the right state, and whether it is a full window or a close-up of one element.
2. Run `make docs-screenshots ONLY=<name>`.
3. Reference `![Alt text](/images/<name>.webp)` from a docs page. The docs site draws a browser frame around full windows and shows the light or dark image to match the reader's theme.
4. Commit the new images and `docs/site/src/lib/screenshots.generated.ts`, which the script writes.

If a docs page needs a screenshot the script can't take, such as one of a desktop app, list it under `MANUAL_SHOTS` in the same file with the date it was taken. The pull request then lists how old it is. There are none at the moment.

## Where the seed lives

- [web/lib/db/seed.ts](../../web/lib/db/seed.ts) — shared builder functions (`seedDevUser`, `seedInstruments`, `seedRuns`, etc.) plus a schema-driven `clearAll()`.
- [web/scripts/seed-workspace.ts](../../web/scripts/seed-workspace.ts) — the full seeded workspace, shared by `npm run db:seed` and the docs screenshots, and the variant for staging.
- [web/scripts/seed-database.ts](../../web/scripts/seed-database.ts) — the entry point that `npm run db:seed` runs. It also adds the tokens of the [test watchers](#test-watchers).
- [web/scripts/process-fixtures.ts](../../web/scripts/process-fixtures.ts) — shared probe/spawn logic for the post-seed handler step.
- [web/scripts/process-seeded-fixtures.ts](../../web/scripts/process-seeded-fixtures.ts) — `npm run db:process-fixtures` entry point for re-running the handler step on demand.
- [web/scripts/reseed-staging/](../../web/scripts/reseed-staging/) — puts the same data on staging without touching accounts or settings. Only the `Reseed staging` workflow runs it (see [CI and deployment](ci-and-deployment.md#reseed-staging-reseed-stagingyml)).

The same builders back the integration test harness in [web/tests/integration/helpers.ts](../../web/tests/integration/helpers.ts), so any new table added to `web/lib/db/schema.ts` is automatically included in `clearAll()`. It needs a new builder function only if you want the dev seed to fill it, and always an entry in `TABLE_ROLES` ([web/scripts/reseed-staging/lab-rows.ts](../../web/scripts/reseed-staging/lab-rows.ts)), which says whether a staging reseed empties it.

## Cross-links

- [Getting started](getting-started.md) — full setup with real Google OAuth and AWS credentials.
- [Architecture](architecture.md) — system overview and data flow.
- [REST API](https://datahub.arcadiascience.com/docs/api) — on-ramp and generated endpoints for the seeded PAT.
- [MCP](https://datahub.arcadiascience.com/docs/mcp) — Model Context Protocol tools at `/mcp/v1`.
