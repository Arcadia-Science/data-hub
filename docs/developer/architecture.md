# Architecture

Data Hub is a platform for automatically ingesting, processing, and visualizing data from laboratory instruments. It is structured as a monorepo with four components that work together through S3, a REST API, and a shared Python library.

## System overview

```mermaid
flowchart LR
    W[Watcher] -->|raw files| S3[S3 raw]
    S3 -->|trigger| L[Lambda]
    W -->|heartbeats, runs| API[API]
    L -->|processed data| Sproc[S3 processed]
    L -->|results| API
    L -->|run-zip multipart| Sarc[S3 archives]
    API -->|presigned URLs| S3
    API -->|presigned URLs| Sarc
    API -->|build archive| L
    API --> DB[(PostgreSQL)]
    API --> UI[Web app]
    MCP[MCP clients] -->|tools, resources| API
```

## Components

| Directory | Package | Description |
| --- | --- | --- |
| `web/` | `data-hub-web` | Next.js web application, REST API, and MCP server. Deployed on Vercel. |
| `lambda/` | `data-hub-lambda` | AWS Lambda function triggered by S3 uploads. Runs instrument-specific processing pipelines. |
| `watcher/` | `data-hub-watcher` | CLI installed on lab instrument PCs. Detects new files, uploads them to S3, and reports status to the API. |
| `packages/shared/` | `data-hub-shared` | Shared Python library providing S3 utilities, instrument enums, and test infrastructure. |
| `packages/test-watchers/` | `data-hub-test-watchers` | Developer command that runs real watchers and puts them into any state, [locally](local-development.md#test-watchers) in containers and for staging [on AWS](test-watchers-on-aws.md). |

## Data flow

### Automatic upload (auto mode)

1. A lab instrument writes output files to a watched directory.
2. The **watcher** detects new stable files using filesystem events (`watchdog`).
3. It groups files into runs (by filename prefix or subdirectory) and reports each run to the **API**.
4. It uploads raw files to **S3** at the key `{instrument_id}/{run_id}/{filename}`. If an upload fails, the watcher retries it the next time it starts, and a user can also queue it from the run page (see manual mode below).
5. The S3 upload triggers the **Lambda** function.
6. Lambda downloads the file and dispatches to the appropriate instrument processor for preprocessing (e.g., extracting metadata).
7. Lambda creates/updates the run and files via the **API**. The API sends a **Slack** notification once per newly-created run.
8. Users view the run in the **web dashboard**.

### Manual upload (manual mode)

Steps 1–3 are the same, but the watcher does not upload immediately. Instead:

4. The server adds files to an upload queue.
5. Every 60 seconds, the watcher's upload worker polls the upload queue and uploads requested files. Auto-mode watchers poll the same queue from watcher 1.2.1.
6. Steps 5–8 from automatic mode follow.

## Key design decisions

- **S3 as the integration boundary.** The watcher and Lambda never communicate directly. S3 acts as a durable hand-off point: the watcher writes, Lambda reads.
- **API-driven coordination.** The watcher registers with the API, syncs its YAML config, and sends periodic heartbeats. This lets the web dashboard show watcher health and manage upload queues.
- **One active watcher per instrument.** A partial unique index on `watchers` allows one row per instrument where `deleted_at IS NULL`, so every read selects that row instead of counting or merging. `getInstrumentWatcherInfo` (`web/lib/api/instrument-watchers.ts`) reads it in one batch for any number of instruments and builds the `watcher` object, the `connection` (`online`, `restarting`, `connecting` or `offline`, with a reason when offline), and `pastWatcherCount` (the deregistered rows). `computeConnection` and `instrumentBadgeState` in `web/lib/instruments/connection.ts` hold the rules, with no database imports, so the web app, REST API, and MCP tools all derive the same answer.
- **Presigned URLs from the API.** The web app generates presigned S3 upload and download URLs so watchers and browsers can transfer files directly to/from S3 without routing data through the API. Files of 100 MB or more use a multipart upload (create, presigned part URLs, complete with a CRC64NVME checksum). On Vercel, the app assumes an IAM role via OIDC federation (no long-lived AWS credentials).
- **Lambda-built run archives.** The "Download all" actions on a run delegate to the Lambda, which streams files from the raw + processed buckets directly into a zip in a separate `arcadia-data-hub-archives-{env}` bucket via S3 multipart upload. The web app then 302s the browser to a short-lived presigned URL on that archive — bytes never traverse Vercel, eliminating Fast Origin Transfer for run downloads. Builds are cached at `runs/{instrument_id}/{run_id}/{fingerprint}.zip` and expire after 7 days. Every cache miss is dispatched asynchronously: the route inserts an `archive_jobs` row, schedules the Lambda invocation via `after()`, returns `202 { job_id }`, and the UI polls the same `/download-archive` URL (which HEADs S3 on each call) until the artifact appears — making the S3 object, not the row's `status`, the source of truth for "ready". See [Run archives](run-archives.md) for the full flow and runbook.
- **Google OAuth with database sessions.** Better Auth signs people in with Google Workspace and stores sessions in the `session` table, with a short-lived signed cookie cache so most page renders avoid a DB round-trip. The Drizzle adapter also writes `user` and `account` rows, so members and their linked Google identities stay queryable. Every Google sign-in is checked against `ALLOWED_EMAIL_DOMAINS` (`web/lib/allowed-email-domains.ts`, called from Better Auth's `user.validateUserInfo` option). The check compares the list with the `hd` claim in the Google profile, not with the email address, and refuses everyone while the variable is unset. It runs only at sign-in, so it doesn't end open sessions. An **Internal** Google consent screen is still recommended as a separate check on Google's side. `ADMIN_EMAILS` is a one-way promotion applied on sign-in, not an entry check. The `is_admin` flag is exposed on the session for cheap UI gating, but every privileged mutation re-reads it from the database, so a demotion takes effect on the next request instead of the next sign-in. Vercel preview deployments can proxy Google SSO through staging via Better Auth's `oAuthProxy` plugin (`OAUTH_PROXY_URL` / `OAUTH_PROXY_SECRET`) so each ephemeral preview URL need not be registered in Google Cloud Console. Non-production builds also enable email/password for the "Sign in (dev)" form, described in [Local development](local-development.md#sign-in-dev-only).
- **Public page metadata, gated bodies.** Routes commonly shared into Slack/Notion (dashboard, instruments, instrument and run detail, settings) are reachable without a session so link unfurlers can read `<head>` metadata; the page or layout renders a `SignInRequired` CTA in place of the real body when there's no session. `web/proxy.ts` redirects a signed-out visitor to `/login`, and back afterwards, for a watcher's pages, `/instruments/<id>/watcher` and everything below it, even though `/instruments` is public, because they show a computer's name, folder and config. `/watchers` and `/watchers/<id>` are gated the same way and only redirect: `/watchers` to Settings › Watchers for an admin (or to `/instruments` for a member), and `/watchers/<id>` to its instrument's watcher page. Three independent layers prevent search indexing: a `robots` field on the root layout, an `app/robots.ts` that disallows generic crawlers from the product (with `/docs`, the homepage, and icon files allowed so Google can show a favicon, plus an allow-list for Slack/Discord/LinkedIn unfurl bots), and an `X-Robots-Tag: noindex, nofollow` header on responses other than those icon files.
- **Shared library for contracts.** Instrument IDs, S3 utilities, and environment config live in `data-hub-shared` so they stay consistent across Lambda and the watcher without duplicating code.
- **Wildcard PAT scope for the legacy backfill.** Migration `0022_pat_scopes` backfilled every pre-existing token with `["*"]` so deployed watchers and the Lambda kept working once scope enforcement shipped. `POST /api/v1/tokens` rejects `*` from API callers, so every token minted since carries explicit least-privilege scopes. A token that registered a watcher gets only the Watcher preset's share of `*` and the coarse `:write` scopes; see [API key binding and rotation](watcher.md#api-key-binding-and-rotation). See [Security and permissions](https://datahub.arcadiascience.com/docs/security#token-scopes) for the scope vocabulary.
- **MCP Apps run report.** `/mcp/v1` also serves a `ui://data-hub/run-report` HTML View (built by `npm run mcp-apps:build` into a gitignored `web/mcp-apps/dist/run-report.html`) plus three app-only tools the host uses to fetch items, CSV pages, and JSON artifacts. See [MCP Apps](mcp-apps.md).
- **Usage analytics.** Production sends Vercel Web Analytics custom events from `web/lib/analytics/track.ts` (`VERCEL_ENV === "production"` only; local development prints them). Each event carries the Data Hub user id (or the token id, for calls made with a personal access token) and nothing that identifies a run, file, or search. MCP tools, resources, and prompts are wrapped once in `web/lib/mcp/analytics.ts`; `initialize` is `mcp_connect` with the client name and version. Web actions (claim, comment, download, search, reprocess, delete/restore, tokens, admin role) are recorded in the specific `/api/v1` route with `surface` `web` or `api`. The MCP tools `get_run_archive` and `get_file_download_url` also record `archive_downloaded` and `file_downloaded` with `surface` `mcp` and the client name, so downloads can be split by surface. `get_run_archive` records only the call that returns `ready`, not the calls that find the archive still building. Every surface counts download links handed out, not files fetched from S3. A signed-in full page load records `web_visit`; a new session records `sign_in`. A few events come from the browser through `web/lib/analytics/track-client.ts` and carry no user id: `file_previewed`, and `claim_prompt_shown` and `claim_prompt_answered` from the card that asks whether you ran a run you just downloaded. Read them in the Vercel Analytics Events panel, or group by `eventData/user_id` with the [Web Analytics API](https://vercel.com/docs/analytics/web-analytics-api). Automatic page views from `<Analytics />` stay anonymous and are separate from these events.
- **MCP for AI access (OAuth).** Streamable-HTTP MCP at `/mcp/v1` exposes tools, resources, and prompts. Clients use Better Auth as the OAuth AS (issuer `{BETTER_AUTH_URL}/api/auth`); discovery via `/.well-known/oauth-protected-resource` (incl. `/mcp/v1`), `/.well-known/oauth-authorization-server`, and `/.well-known/openid-configuration`, with consent at `/consent` (shows registered redirect hosts from the DB). Coarse scopes: transport requires `read` (WWW-Authenticate still advertises `read write` so clients request both); mutating tools need `write`. Access tokens must be JWTs with `aud` = `{origin}/mcp/v1` (clients pass RFC 8707 `resource` at token exchange); verified offline via JWKS (~1h), so revoking consent does not kill them immediately. Personal access tokens are not accepted on MCP. See [Local development](local-development.md#connecting-an-mcp-client) and the [MCP overview](https://datahub.arcadiascience.com/docs/mcp).
- **Integration tests against a real server.** The shared `testing.py` module spins up a real Next.js server backed by a Postgres database, so Lambda and watcher integration tests exercise the actual API surface.
- **Feedback runs on a shared package.** Everything behind the screens comes from [`@arcadiascience/app-feedback-toolkit`](https://www.npmjs.com/package/@arcadiascience/app-feedback-toolkit), a package other internal apps can use too: filing and listing reports, the connection to Linear, the webhook, the route handlers, and the `send_feedback`, `list_feedback`, and `get_feedback` MCP tools. Its source lives in Arcadia's software-factory repository, and the published package includes it. Reports live only in Linear. `web/lib/feedback.ts` tells the package how Data Hub signs people in, finds users, and sends notifications, and the route files under `web/app/api/v1/` wrap the package's handlers. Data Hub draws the screens itself, from its own components: the Send feedback window and Settings → Feedback are in `web/components/feedback/`, and Settings → Integrations → Linear is in `web/components/integrations/linear/`. Pages read with the package's server functions, and the browser makes changes through `web/lib/feedback-client.ts`. In production only, the package adds the `app:data-hub` label to each new report, which puts it in the software factory's Inbox. Change how feedback works in the package and bump its version here. Change how it looks here.
