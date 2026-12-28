# Scripts

All scripts require the `DATABASE_URL` environment variable (loaded automatically from `.env` via `dotenv`).

## Local-only safety gate

`reset-database.ts` and `seed-database.ts` are destructive. They refuse to run
unless `DATABASE_URL` is exactly:

```
postgres://postgres:postgres@127.0.0.1:5432/data-hub-local
```

This guard lives in `assert-local-db.ts` and protects `db:reseed` as well
(which chains reset → push → seed). If you genuinely need to run these
against a different database, update the expected URL in
`assert-local-db.ts` rather than removing the check.

`clear-run-file-records.ts` is the deliberate exception: it targets a
**remote** database on purpose, so it does not use the local-only gate. Its
guardrails are different (dry-run by default + explicit `--confirm`) — see
its section below. `reseed-staging/` targets staging and has a guard of its own,
also described below.

## `reset-database.ts`

Drops and recreates the `public` schema, wiping all tables and data. Used as the first step in a full database rebuild.

### Usage

```sh
npm run db:reset
```

After running, you'll need to recreate the schema.

```sh
npm run db:push
```

## `seed-database.ts`

Populates the database with a believable steady state: Alice Zimmerman
(`alice@example.com`, admin) + A–Z-first / Z–A-last teammates, the production
instrument catalog plus one pending instrument, watchers with
heartbeats/events, runs with realistic filenames, multi-author comments,
attributions, and archive jobs in each lifecycle state. Clears existing rows
first, then prints a sign-in email and a fresh PAT for API calls.

### Usage

```sh
# Seed on top of the current schema
npm run db:seed

# Reset → push → seed (the usual loop)
npm run db:reseed
```

The seed's final step drives the lambda over each fixture-bearing run so the
dashboard shows real processed artifacts. That step is **skipped** unless the
dev server is already running (see `process-seeded-fixtures.ts` below); the
seed prints a hint when it skips.

## `process-seeded-fixtures.ts`

Post-hoc fixture processing for when the seed skipped it (typically because
`npm run dev` wasn't up during `npm run db:reseed`). Mints a fresh PAT for the
dev user and drives the lambda's `data-hub-process` handler over the seeded
fixtures.

### Usage

```sh
# one terminal
npm run dev

# another terminal, once the dev server is reachable
npm run db:process-fixtures
```

## `clear-run-file-records.ts`

Hard-deletes run and file records (and everything that FK-references them:
`notifications`, `run_comments`, `run_attributions`, `archive_jobs`, `files`, `instrument_runs`) while **preserving `instruments` and `watchers`**, so lab instrument PCs stay registered and can be re-pointed between environments. 

Used to reset the long-lived "staging-as-prod" database before production cutover. It does **not** touch S3 — object deletion is a separate, manual step.

Unlike the scripts above, this one intentionally targets a remote database,
so it skips the local-only gate. Instead it is dry-run by default (prints row counts of both cleared and preserved tables), requires `--confirm` to delete, echoes the redacted target host, and refuses to run against the local dev database. All deletes run in a single transaction.

### Usage

```sh
# Dry run — verify target + counts, no changes
DATABASE_URL='<remote-url>' npm run db:clear-runs

# Commit the wipe
DATABASE_URL='<remote-url>' npm run db:clear-runs -- --confirm

# Also drop watcher heartbeats/events (kept by default)
DATABASE_URL='<remote-url>' npm run db:clear-runs -- --confirm --clear-watcher-activity
```

## `reseed-staging/`

Replaces staging's lab data (instruments, watchers, runs, files, comments, lab
notebooks, notifications) with the data `seed-database.ts` makes locally, and
leaves accounts, access tokens and settings alone. The `Reseed staging` workflow
runs it. [CI and deployment](../../docs/developer/ci-and-deployment.md#reseed-staging-reseed-stagingyml)
says what stays, what goes, and how it differs from the local seed.

It refuses to run unless:

- `--target staging` is passed,
- `DATABASE_URL`, `DATA_HUB_API_URL`, `S3_RAW_DATA_BUCKET` and
  `S3_ARCHIVES_BUCKET` are set, and `DATA_HUB_API_URL` isn't production's,
- the database holds that app's own MCP address in `oauth_resource`, and
- a real person is an admin there.

It doesn't read `web/.env`, so it can't pick up a local setting by accident.

| File | What it does |
| --- | --- |
| `run.ts` | The command: arguments, connection, and what it prints when it fails |
| `reseed.ts` | The steps, in order |
| `guard.ts` | The checks above |
| `lab-rows.ts` | Which tables are replaced, and deleting their rows |
| `examples.ts` | Uploads the example files and waits for the Lambda |
| `errors.ts` | Turns an error into text that is safe for a public log |

### Usage

```sh
# Count the rows it would delete, and change nothing
npm run db:reseed-staging -- --target staging --count-only

# Replace the lab data
npm run db:reseed-staging -- --target staging
```

## Helper modules (not run directly)

- `assert-local-db.ts` — the local-only safety gate imported by
  `reset-database.ts`, `seed-database.ts`, and `process-seeded-fixtures.ts`
  (see [Local-only safety gate](#local-only-safety-gate)).
- `test-watcher-tokens.ts` — the two access tokens of the
  [test watchers](../../docs/developer/local-development.md#test-watchers),
  which `seed-database.ts` adds after its rows.
- `process-fixtures.ts` — shared lambda probe/spawn logic imported by
  `seed-database.ts` and `process-seeded-fixtures.ts`.

## `generate-openapi.ts` and `generate-mcp-catalog.ts`

Write the OpenAPI document and the MCP catalog into `docs/site/src/lib/` as
`openapi.snapshot.json` and `mcp-catalog.snapshot.json`. The docs site renders
its API and MCP reference pages from those committed files, and CI fails when
they are out of date. Run `make docs-catalogs` from the repository root after
changing the REST API or the MCP tools, prompts, or resources. These two
scripts do not need `DATABASE_URL`.

## `check-mcp-compat.ts`

Compares two MCP catalog documents and lists the changes that would break a client holding the older tool list. The TypeScript lint workflow runs it on pull requests, with the base branch's `mcp-catalog.snapshot.json` and this branch's. It exits 1 when it finds a break, and 2 when it gets the wrong arguments. The rules are in `lib/mcp/catalog/compat.ts`.

```sh
make mcp-catalog-check-compat                        # against origin/staging
make mcp-catalog-check-compat BASE=origin/production

# or with two files
npm run mcp-catalog:check-compat -- <base.json> <head.json>
```

## `vercel-ignore-build.sh`

The Ignored Build Step for the web app's Vercel project (see `vercel.json`).
It skips the build when the only files changed since the last deployment are
under `docs/`, which has its own Vercel project.
