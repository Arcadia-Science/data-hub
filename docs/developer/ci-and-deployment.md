# CI and deployment

## GitHub Actions

Six workflows run on pushes to `staging`/`production` and on pull requests targeting those branches. `apply-migrations.yml` runs on merges to `staging`/`production` that touch migration files, `deploy-lambda.yml` runs on merges that touch the Lambda or its infrastructure (see [Lambda (AWS)](#lambda-aws)), and `publish-watcher.yml` runs only on `watcher-v*` tag pushes and manual dispatch. `watcher-e2e.yml` is never part of a pull request: it runs as a job of `publish-watcher.yml` and on manual dispatch. `docs-screenshots.yml` runs monthly and on demand (see [Docs screenshots](local-development.md#docs-screenshots)). `reseed-staging.yml` runs only when someone starts it (see [Reseed staging](#reseed-staging-reseed-stagingyml)).

### Python lint and typecheck (`python-lint.yml`)

Runs when a change touches `lambda/`, `packages/`, `watcher/` (which includes the end-to-end suite in `watcher/e2e/`), the root `pyproject.toml`, `uv.lock`, the `Makefile` or the workflow itself.

1. Install dependencies with `uv sync --all-packages`.
2. `make py-lint` — Ruff linter and format check.
3. `make py-typecheck` — ty.

### Python tests (`python-test.yml`)

- Starts a Postgres 17 service container.
- Installs both Node.js 24 and Python packages.
- `make py-test-unit` — runs the pytest unit tests in parallel with pytest-xdist (`-n auto`, one worker per CPU). See [Testing](testing.md#parallel-runs).
  It includes `watcher/tests/test_e2e_catalog.py`, which checks that the watcher end-to-end tests and their transition catalog agree (see [Testing](testing.md#the-transition-catalog)). The end-to-end tests themselves are not run here.
- `make py-test-integration` — runs the integration tests in one process. They build and start a real Next.js production server, seed a test database, and exercise the Lambda and watcher against the live API.
- `make py-watcher-cli-catalog`, then fails if `docs/site/src/lib/cli-catalog.snapshot.json` changed. The docs site renders its watcher CLI reference from that committed file, so a change to the CLI or a watcher version bump has to commit the regenerated snapshot. The MCP docs bundle embeds the same page, so run `make docs-catalogs` and commit both files, or `docs-lint.yml` fails next.

### TypeScript lint and typecheck (`typescript-lint.yml`)

1. Install dependencies with `npm ci`.
2. `npm run lint:check` — Biome (via Ultracite), combined formatter + linter check.
3. `npm run typecheck` — TypeScript compiler.
4. `npm run openapi:generate` and `npm run mcp-catalog:generate`, then fails if `docs/site/src/lib/openapi.snapshot.json` or `mcp-catalog.snapshot.json` changed. The docs site renders its API and MCP reference pages from those committed files. Run `make docs-catalogs` and commit the result to fix a failure.
5. On pull requests only, `npm run mcp-catalog:check-compat` compares the MCP catalog snapshot on the base branch with this branch's and fails on a change that breaks a client holding the older tool list, such as a removed tool, a renamed parameter, a removed required field, or an output field that can now be null. Output schemas are opened first, so a new output field or enum value never fails it. See [Changing a tool's schema](../../web/lib/mcp/AGENTS.md#changing-a-tools-schema) for the rules. Run it locally with `make mcp-catalog-check-compat` (`BASE=origin/staging` by default). Adding the `mcp-breaking-change` label to the pull request skips the step, which is also how a release pull request into `production` passes when an intended break is already in `staging`. The workflow runs again when a label is added or removed.

### Docs lint, typecheck, and link check (`docs-lint.yml`)

Runs when `docs/**`, `web/components/display/**`, `web/lib/docs.ts`, `web/lib/mcp/docs/docs-bundle.snapshot.json`, `web/content/changelog/**`, or `web/microfrontends.json` changes. It works in `docs/site` with Node.js 24:

1. Install dependencies with `npm ci`.
2. `npm run lint:check` — Biome (via Ultracite), combined formatter + linter check.
3. `npm run typecheck` — generates page types (which also fails on bad MDX) and runs the TypeScript compiler.
4. `npm run check:links` — checks that the page names in `web/lib/docs.ts`, the `docs:` links in changelog entries, the GitHub links from the site to `docs/developer`, and the relative links inside `docs/developer` all point at something that exists. It does not check `#heading` anchors.
5. `npm run docs-bundle:generate`, then fails if `web/lib/mcp/docs/docs-bundle.snapshot.json` changed. The MCP server answers questions about Data Hub from that bundled copy of the docs pages (see [Docs over MCP](mcp-docs.md)). Run `make docs-catalogs` and commit the result to fix a failure.

### TypeScript tests (`typescript-test.yml`)

- Starts a Postgres 17 service container and Node.js 24.
- `make fe-test-unit` — runs `tests/unit/` and `tests/mcp/` (in-memory MCP protocol tests) together; no Postgres, no Next.js server, no global setup. See [Testing](testing.md).
- `make fe-test-integration` — runs Vitest integration tests that test the API routes and MCP server over HTTP against a real database.

### Infra template validation (`infra-validate.yml`)

Runs when `infra/**`, `deploy-lambda.yml`, `.github/scripts/check_sam_deploy_overrides.py`, or the `Makefile` changes:

1. `make sam-validate` — lints the three CloudFormation templates with cfn-lint.
2. `make sam-check-overrides` — runs the CI and Makefile `sam deploy` commands with dummy credentials and no reachable AWS endpoint, to catch parameter overrides SAM rejects before they reach AWS.

### Apply database migrations (`apply-migrations.yml`)

Triggered on pushes to `staging`/`production` (i.e. PR merges) that change files under `web/drizzle/`. The single job sets `environment: ${{ github.ref_name }}` so GitHub selects that environment's secrets and protection rules, then runs `npm run db:migrate` (Drizzle) against the environment's PostgreSQL database using the environment's `DATABASE_URL` secret. A per-branch `concurrency` group prevents overlapping migration runs.

Production is gated by a required-reviewer protection rule on the `production` GitHub environment, so production migrations pause for manual approval before applying. Each environment needs a `DATABASE_URL` secret pointing at its PostgreSQL database, and that database must accept connections from GitHub-hosted runners. On Render, the secret holds the external **direct** URL (port 5432), not the pool URL, so migrations skip the pool and its limits. The `DATABASE_URL` env var in Vercel is a different value: the external pool URL. See [Connection pooling](first-time-deployment.md#connection-pooling).

### Reseed staging (`reseed-staging.yml`)

Replaces staging's instruments, watchers, runs and files with the data that [the local seed](local-development.md#what-the-seed-builds) makes. **It deletes the lab data that is there for good**, so take a database backup first if anyone might need it.

To run it, open **Actions > Reseed staging > Run workflow** and type `staging`. Tick **Count the rows it would delete** to see how many rows would go from each table, without changing anything.

What stays and what goes:

- **Stays:** accounts, sessions, connected AI assistants, access tokens, Slack and Linear settings, notification preferences, and the watcher version setting. People also keep their alert choices for instruments that the seed has.
- **Goes:** every run, file, comment, watcher and lab notebook, everyone's in-app notifications, and any instrument that the seed doesn't have. The seed's own instruments go back to how a new one starts, so a retirement or a setting for deleting uploaded files is undone.

A real watcher that reports to staging has to be registered again afterwards. Its access token stays, but until then the token isn't limited to its own instrument, because that limit comes from the deleted registration.

Nothing runs the seeded watchers, so within minutes their instruments read as offline. Where staging's `instrument-offline-alerts` schedule is on, people who kept their alerts for those instruments are told so about half an hour after each reseed, in the bell and on Slack if they turned that on. Which deployments run it is under [Web application](#web-application-vercel).

`TABLE_ROLES` in [web/scripts/reseed-staging/lab-rows.ts](../../web/scripts/reseed-staging/lab-rows.ts) lists every table as one or the other. A unit test fails when a new table isn't in it.

How the data differs from local:

- The real admins on staging share what belongs to Alice locally: some runs, comments and lab notebooks, and a set of notifications each. With no real admin the reseed refuses to run, so sign in as one first.
- The made-up teammates (`@example.com`) are there, but nobody can sign in as one. They have no password and no token, and none is an admin. If an earlier seed left anyone made up with admin rights, a sign-in or a connected AI assistant, Alice included, the reseed takes those away. An access token that an earlier seed made stays, like every other access token, and works until an admin revokes it under **Settings → Access tokens**.
- Each instrument with example files keeps one failed run and one unprocessed run, as it does locally. The files that make them so are never uploaded to staging, so previewing, downloading or reprocessing one of those files fails.
- Nobody gets a new alert subscription. The pending instrument's watcher has no token.
- There is one more instrument, Windows Test PC, with no watcher and no runs.

It runs in two steps:

1. The rows are deleted and the new ones written in one transaction. Pages keep working meanwhile, and anything that writes lab data, such as a watcher's heartbeat, waits or is told to try again. If this step fails, nothing changes.
2. The example files (gel images, plate reader, qPCR and Aunty exports) are uploaded through `request-upload-url`, the way a watcher does it, and the job waits for the staging Lambda to process each one. The access token for this can only ask for upload addresses. It is revoked when the uploads end, and it expires after an hour if the run is cut off. If a file fails, the job fails and names it.

Running it again is safe after any failure.

Before it changes anything, the job checks that the database holds staging's own MCP address, which it works out from `DATA_HUB_API_URL`. So the origin of that secret has to be the origin in staging's `BETTER_AUTH_URL`. It uses the `staging` environment's `DATABASE_URL` and `DATA_HUB_API_URL` secrets and always runs the code on the `staging` branch.

The repository is public, and so are the logs. For a database error the job prints the error code and the table, and never the message, because it can hold emails and tokens.

### Watcher end-to-end tests (`watcher-e2e.yml`)

Runs the end-to-end suite described in [Testing](testing.md#end-to-end-tests-of-the-watcher): the real watcher against the real Next.js server and Postgres. It is not part of pull-request CI. It runs:

- through `workflow_call`, as the `e2e` job of `publish-watcher.yml`. That call passes the name of the artifact that holds the wheel the release built (`wheel-artifact: dist`), which the job downloads and hands to the suite in `DATA_HUB_E2E_WHEEL`, so the release is tested as built, and
- on `workflow_dispatch`, from the Actions tab on any branch, to try a change before it is promoted.

A push to `production` doesn't run it, so a watcher release runs the suite once, on its tag. A release with server changes only gets no end-to-end run unless you start one by hand.

The `linux` job (`ubuntu-latest`, 55-minute limit):

1. Starts a Postgres 17 service container and installs Node.js 24, `uv`, the web packages (`npm ci`) and the Python packages.
2. Downloads the wheel artifact, when one is named.
3. `make py-test-e2e`, with `DATA_HUB_E2E_ARTIFACTS` set to a folder under the runner's temp directory. The step has a 45-minute limit of its own, under the job's, so a hung test fails the step and the steps after it still run (a job that hits its own limit is cancelled with no chance to upload). `pytest` prints the stack of every thread when one test takes longer than 5 minutes (`-o faulthandler_timeout=300` in the Makefile target), which shows where a hang is.
4. If the tests fail or the job is cancelled, uploads that folder as the `watcher-e2e-linux-artifacts` artifact (kept 14 days): per failed test, or for the test that was running when the run was cancelled, the watcher logs and state database, the server log, the fault proxy's request log, and a listing of the S3 stand-in.

The `windows` job (`windows-latest`, 90-minute limit) runs the same suite against the real Windows service, with `DATA_HUB_E2E_DRIVER=service`. The suite installs the watcher with `uv tool install`, sets it up with `init` and `service install`, and drives the service from outside. It has the same triggers and inputs as the `linux` job.

The job is a matrix of three shards that run at the same time, each on its own runner (and so with its own Service Control Manager). A single runner would need longer than the step's limit: the service tests wait for the SCM's 60 and 120 second restarts, and every upgrade runs `uv` as `LocalSystem`. `fail-fast` is off, so a failure in one shard doesn't cancel the others. Every test file runs in exactly one shard:

| Shard | Runs |
| --- | --- |
| `service` | `test_windows_service.py`, what only a Windows service has. When you start the workflow by hand, also `test_test_watchers.py`, which installs the [test watchers](test-watchers-on-aws.md) of the commit from GitHub and drives them. A release skips that one, because it tests a developer tool |
| `updates-uploads` | `test_self_update.py`, `test_upload_auto.py` and `test_upload_queue.py`, the slow shared files |
| `rest` | everything else in `watcher/e2e`: it ignores the files the other two name, so a new test file is picked up here and can't be left out. A file that is renamed makes the shard that names it fail with "file or directory not found" |

Each shard's steps are:

1. Starts PostgreSQL. Windows runners cannot run service containers, so the job uses the PostgreSQL that the runner image ships. The readme for the Windows 2025 image, which `windows-latest` points to, lists it as version 17.11, a Windows service named `postgresql-x64-17` with start type Disabled, and a `PGBIN` folder with the client tools (see [the image readme](https://github.com/actions/runner-images/blob/main/images/windows/Windows2025-Readme.md)). The readme gives no command to start it. The `Start PostgreSQL` step (PowerShell) finds the service by the `postgresql-x64-*` name, sets its start type to Manual, starts it, and waits up to 90 seconds for `pg_isready` to succeed on port 5432. The readme gives the `postgres` password as `root`. The step uses that password once to set a random one for this run, masks it in the log, and passes it to later steps through `GITHUB_ENV`. If the image has no such service, the step fails with a message that says so.
2. Installs Node.js 24, `uv`, the web packages (`npm ci`) and the Python packages with `uv sync --all-packages --extra windows-service`. The extra adds pywin32, which installs only on Windows.
3. Downloads the wheel artifact, when one is named.
4. Runs `uv run pytest <the shard's files> -m e2e -v --durations=50 -o faulthandler_timeout=300`, the same command as `make py-test-e2e` with the shard's files. The job calls pytest directly because the image is not guaranteed to have `make`. `--durations=50` lists the 50 slowest tests at the end of the log, which shows where a shard's time goes. The step has a 75-minute limit of its own, so a hung test fails the step and the steps after it still run.
5. If the tests fail or the job is cancelled, exports the Event Log entries of the last three hours that are about the service to `event-log.txt`: the Application log's `DataHubWatcher` and `Python Service` entries, and the Service Control Manager's entries that name the service. The providers are in the query, so a busy log can't push the entries out before they are filtered. Then it uploads the folder as the `watcher-e2e-windows-<shard>-artifacts` artifact (kept 14 days). The suite writes its failure files to that folder, as it does for the `linux` job.

The harness reads its database settings from `DATA_HUB_TEST_PGHOST`, `DATA_HUB_TEST_PGPORT`, `DATA_HUB_TEST_PGUSER`, `DATA_HUB_TEST_PGPASSWORD` and `DATA_HUB_TEST_PGDATABASE`, and ignores the standard `PG*` variables. The job sets the first, second, third and fifth in its `env:` block, and step 1 sets the password.

The steps run in Git Bash, and the runner runs as an administrator, which `service install` needs. The target for each shard is under an hour.

### Publish watcher (`publish-watcher.yml`)

Triggered on `watcher-v*` tag pushes and manual `workflow_dispatch` from `production`. The `build` job's `if:` guard refuses dispatches from any other branch so a feature branch can't accidentally publish whatever version is in its `pyproject.toml`. Builds the `data-hub-watcher` package, tests it end to end, publishes it to PyPI via OIDC trusted publishing, and verifies the upload by installing the freshly published wheel into a clean venv. Four sequential jobs (a manual dispatch runs all of them again, the end-to-end tests included. To retry after a PyPI outage, use "Re-run failed jobs" on the failed run, which runs only the jobs that didn't pass):

1. **build** — Verifies the git tag matches `watcher/pyproject.toml` (`make py-check-watcher-version`), builds the wheel and sdist with `uv build --package data-hub-watcher`, and uploads them as a workflow artifact.
2. **e2e** — Calls [`watcher-e2e.yml`](#watcher-end-to-end-tests-watcher-e2eyml) with the `dist` artifact, so the end-to-end suite installs the wheel that is about to be published. It is a release gate: `publish` needs it, and the `linux` job and all three `windows` shards of `watcher-e2e.yml` must pass, so a failing test stops the release before the `pypi` environment asks for approval.
3. **publish** — Downloads the artifact and uploads it to PyPI with [`pypa/gh-action-pypi-publish`](https://github.com/pypa/gh-action-pypi-publish) using OIDC trusted publishing. Gated on the `pypi` GitHub deployment environment so reviewer-required releases can be enforced from the GitHub UI without editing the workflow file.
4. **verify** — In a fresh `uv venv`, installs `data-hub-watcher==<tag-version>` from PyPI and runs `data-hub-watcher --version` plus `python -c "import data_hub_watcher"` as a smoke test. Catches stale-mirror shadows and module-level import side-effect crashes.

See the [Watcher (PyPI)](#watcher-pypi) deployment section for the operator-facing release flow.

## Branch strategy

| Branch | Purpose |
| --- | --- |
| `staging` | Pre-production environment. PRs are merged here first. |
| `production` | Live environment. Changes are promoted from `staging`. |

Feature branches target `staging` via pull requests. CI runs on every PR and on merges to both branches.

## Deployment

Data Hub is self-hosted, running across three backend pieces per environment: a PostgreSQL database, the Next.js web app plus REST API on Vercel, and the AWS S3 + Lambda stack. To stand up a new environment from scratch, follow the step-by-step [First-time deployment](first-time-deployment.md) guide. This section is the reference for how each piece is deployed and how CI redeploys it afterward.

### Web application (Vercel)

The Next.js app is deployed on [Vercel](https://vercel.com). Every branch and commit generates a preview deployment. Merges to `staging` and `production` deploy to their respective environments automatically.

Preview deployments assume the staging web-app IAM role only. The production role must never trust `environment:preview` OIDC subjects — a preview is just a branch push, so that trust would bypass production branch protection. `infra/template.yaml` enforces this with the `AllowPreviewSubject` condition.

Environment variables are managed in the Vercel dashboard and can be pulled locally with:

```sh
cd web
vercel env pull
```

`web/vercel.json` also schedules three Vercel Cron jobs. Each calls a route under `web/app/api/cron/` with `Authorization: Bearer $CRON_SECRET`, and the route returns 401 when `CRON_SECRET` is unset or does not match:

| Cron | Schedule | What it does |
| --- | --- | --- |
| `/api/cron/upload-queue-sweep` | Every 5 minutes | Reverts files stuck in `upload_requested` when their instrument has had no online watcher for longer than the grace window. |
| `/api/cron/instrument-offline-alerts` | Every 5 minutes | Tells an instrument's subscribers when its badge has been Offline for 30 minutes, and again when it's back Online. It keeps each outage in `instrument_offline_alerts`, because the badge itself is never stored. When none has checked in for 5 minutes and at least two went quiet together (within an hour of the latest check-in), it holds back "not checking in" alerts that run and logs a warning, since that points to Data Hub not receiving heartbeats. A watcher that went quiet long before the others doesn't count. See `web/lib/instruments/offline-alerts.ts`. |
| `/api/cron/reprocess-queue` | Every minute | First puts files that the dispatcher started and that then stalled back in the queue, once per file. Then starts queued reprocessing files while fewer than the processing limit are in flight. It starts files that the other triggers miss: a slot freed by a stalled file, a request that gave up waiting for the dispatch lock, a dispatch that failed, and a file that went back to the queue after the Lambda answered 429. When `LAMBDA_FUNCTION_URL` or the AWS credentials are missing it does neither, and logs one warning per run while a startable file is queued. See [The reprocess queue](lambda.md#the-reprocess-queue). |

**Which deployments run the crons.** Vercel's cron documentation says cron jobs run only on production deployments, so a preview deployment never runs these. `staging` is a Vercel custom environment (the branch `staging` deploys to it), not the project's production environment. Vercel's Schedules documentation says static schedules in a custom environment start inactive. They run only after someone enables each one with `vercel schedules enable <name> --environment staging`, or turns on **Create New Schedules as Active** in the environment's settings. Check the project's **Schedules** page filtered to **Staging** to see whether they are active. Where they are not, nothing calls the routes:

- `upload-queue-sweep` does not revert files stuck in `upload_requested`.
- `instrument-offline-alerts` sends no offline or back-online notifications.
- `reprocess-queue` does not start a queued file after a stalled file frees its slot, after a dispatch gave up waiting for the lock, or after a 429 put a file back in the queue. It also does not put a stalled start back in the queue. A queued file still starts when another file completes or fails, and when a later reprocess request finds a free slot.

To start the queue by hand on any deployment, send `GET /api/cron/reprocess-queue` with `Authorization: Bearer $CRON_SECRET`. A preview deployment behind Vercel's deployment protection also needs a bypass token.

When a push changes only files under `docs/`, the web project skips its build. `web/vercel.json` sets `ignoreCommand` to `web/scripts/vercel-ignore-build.sh`, which compares the pushed commit with the last successful deployment and builds whenever any file outside `docs/` changed.

### Docs site

The docs site in `docs/site/` is its own Vercel project (`data-hub-docs`), separate from the web app. It is served at `/docs` on the web app's domain through [Vercel Microfrontends](https://vercel.com/docs/microfrontends). Both apps read the same routing config, `web/microfrontends.json`.

The project's settings:

| Setting | Value |
| --- | --- |
| Git repository | `Arcadia-Science/data-hub` |
| Root Directory | `docs/site` |
| Production branch | `production` |
| Include source files outside of the Root Directory in the Build Step | On (the build reads `web/microfrontends.json` and `web/components/display/`) |

Production deploys when `staging` is promoted to `production`, at the same moment as the web app changes the docs describe. Every other branch and pull request gets a preview deployment. `docs/site/vercel.json` sets `ignoreCommand` to `docs/site/scripts/vercel-ignore-build.sh`, which skips the build when nothing under `docs/site/`, `web/components/display/` or `web/microfrontends.json` changed since the last successful deployment. Changes to `docs/developer/` never rebuild the site, because the site does not render them.

The folder `web/components/display/` holds the parts of the web app that the docs site can draw too, such as the plate map. `docs/site/package.json` links to it as `@data-hub/display`, so both sites run the same code. It also holds `step-logic.ts`, which picks the step that the docs landing page shows while a reader scrolls. Its tests are in `web/tests/unit/`, because the docs site has no test runner.

- Files there may import only React and each other, because `@/` points to a different folder in each app. `web/tests/unit/display-imports.test.ts` checks this.
- The docs site can import every `.tsx` file in the folder. A plain `.ts` file also needs its own line under `exports` in the folder's `package.json`.
- `preserveSymlinks` in `docs/site/tsconfig.json` lets the type check find React for these files when `web/node_modules` is missing, as it is in CI and on Vercel.

The docs build needs the network only to download its fonts from Google Fonts, and it fails if it can't reach them. The API, MCP, and watcher CLI reference pages render from the three snapshot files in `docs/site/src/lib/`, which CI keeps in sync with the code (see the TypeScript lint and Python tests workflows above).

### Database (PostgreSQL)

Give each environment (`staging`, `production`) its own dedicated PostgreSQL instance on any Postgres host.

Merges to `staging`/`production` that change files under `web/drizzle/` automatically apply migrations via the [`apply-migrations.yml`](#apply-database-migrations-apply-migrationsyml) workflow (production is gated on manual approval). The commands below are for local runs or manual application:

```sh
cd web

# Generate migration files from schema changes.
npm run db:generate

# Apply migrations.
npm run db:migrate

# Or push directly (skips migration files).
npm run db:push
```

### Lambda (AWS)

The Lambda function is deployed as a Docker container image via [AWS SAM](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/). Infrastructure is defined in `infra/template.yaml` and includes:

- S3 buckets (`arcadia-data-hub-raw-{env}` and `arcadia-data-hub-processed-{env}`)
- The Lambda function (container image, 10,240 MB memory, 900 s timeout, function URL)
- S3 event triggers for each supported instrument
- IAM roles for Lambda execution, GitHub Actions deployment (OIDC), and Vercel web app S3 access (OIDC)

A separate bootstrap stack (`infra/bootstrap.yaml`) creates shared per-account resources — the per-environment ECR repositories, the GitHub OIDC identity provider, and the Vercel OIDC identity provider — and only needs to be deployed once (`make sam-bootstrap`).

Standing up the stack for the first time — the one-time bootstrap, building and pushing the image, the initial `make sam-deploy`, and wiring the GitHub environment secrets and Vercel outputs — is covered step by step in [First-time deployment](first-time-deployment.md). The rest of this section is the reference for deploys after the stack exists.

#### Automated deployment (`deploy-lambda.yml`)

On pushes to `staging` or `production`, the **Deploy Lambda** workflow:

1. Assumes the environment's deploy role via OIDC (no long-lived AWS keys).
2. Builds and pushes the Docker image to ECR.
3. Runs `sam deploy` to update the CloudFormation stack.

A per-branch `concurrency` group makes a second deploy wait for the first, because CloudFormation rejects an update to a stack that is already updating.

Secrets (`DATA_HUB_API_KEY`, etc.) are stored in GitHub environment secrets scoped to each environment.

> **Note:** The CI deploy role has intentionally narrow permissions — enough to push a new container image, update the existing CloudFormation stack, modify the data buckets' S3 event notifications, and update the data buckets' CORS configuration, but _not_ enough to create the stack from scratch or to add/remove S3 buckets or Lambda functions. Initial stack creation and structural infrastructure changes must be performed by an admin with broader AWS permissions. Once the stack exists, routine image-update deploys through CI work without issue.
>
> The deploy that first grants `s3:PutBucketCORS` must be run by an admin via `make sam-deploy` (CI can't grant itself a permission and use it in the same changeset). CORS edits after that roll out through CI.
>
> Lifecycle rules are the same kind of change. The CI role does not have `s3:PutLifecycleConfiguration`, so the raw bucket's rule that deletes unfinished multipart uploads after 7 days (`AbortIncompleteMultipartUploads` on `RawDataBucket`) has to be applied by an admin with `make sam-deploy`. Writing a lifecycle configuration replaces the whole configuration. Before that deploy, run `aws s3api get-bucket-lifecycle-configuration --bucket arcadia-data-hub-raw-<env>` and copy any rule that was added by hand into `infra/template.yaml`. The template defines the raw bucket's only lifecycle rule.
>
> The bucket policies that deny object writes from unapproved principals (`RawDataBucketPolicy`, `ProcessedDataBucketPolicy`, `ArchivesBucketPolicy`) are managed the same way: adding or changing them requires `s3:PutBucketPolicy`, which the CI role does **not** hold (by design — a routine CI role that could rewrite these policies could also disable the write protection). Apply changes to the deny lists via an admin `make sam-deploy`, not CI. The same policies also deny bucket-configuration actions (`s3:PutBucketPolicy`, `s3:DeleteBucketPolicy`, `s3:PutBucketAcl`, `s3:PutBucketPublicAccessBlock`, `s3:PutBucketVersioning`) to everyone except the account root and the admin principal named by the `AdminDeployPrincipalArn` stack parameter, so no other principal in the account can disable the write protection either.
>
> Staging roles carry a permissions boundary (`data-hub-boundary-staging`) that caps their permissions at the actions they already use and explicitly denies access to production buckets, production roles, the production Lambda function, and the production ECR repository. Managed-policy attachment, role creation, and trust-policy changes are admin-only in both environments — with them, a CI role could escalate itself to `AdministratorAccess`. Widening the boundary or changing those grants takes an admin `make sam-deploy`.
>
> The optional VPC, NAT gateway, and processing alarms are the same kind of change. CI cannot create a VPC, a NAT gateway, an SNS topic, or a CloudWatch alarm. The first deploy that turns `EnableS3Files` on, and any later change to that network or to the alarms, has to be an admin `make sam-deploy`. That deploy reads `ENABLE_S3_FILES` from `infra/.env.<env>`. The GitHub environment variable `ENABLE_S3_FILES` only affects later CI deploys, so set both to the same value, `true` or `false`, before the admin deploy. If they differ, the next CI deploy tries to add or remove the network, lacks the permission, and rolls back. The workflow passes the variable on every run, and an empty value is rejected, so a deploy that forgets it stops instead of deleting the network. `ALARM_EMAIL` is optional. A new address has to confirm the subscription from the message AWS sends.
>
> Roll out to production in this order:
>
> 1. Set the `production` GitHub environment variables, and the same values in `infra/.env.production`.
> 2. Run `make sam-deploy ENV=production` from the exact commit being promoted.
> 3. Push that commit to `production`.
>
> An admin deploy from an unmerged branch leaves a gap. Any push to `production` before the promotion, such as a hotfix, makes CI deploy the old template. That deploy tries to delete the alarms, lacks the permission, and rolls back.
>
> Turning `EnableS3Files` off later also needs an admin deploy. The execution role keeps its VPC permissions either way, because Lambda deletes the function's network interface with that role after the function leaves the VPC. That can take up to 20 minutes, which can outlast CloudFormation's delete attempts. A delete that fails during cleanup is dropped from the stack, the stack still reports `UPDATE_COMPLETE`, and a second deploy does not retry it. After turning the option off:
>
> 1. Check the stack events for `DELETE_FAILED`.
> 2. If the subnets or security group were left behind, wait for the function's network interface to disappear.
> 3. Delete the security group, the subnets, and the VPC by hand.
>
> If the function stays in the VPC and is idle for 14 days, Lambda reclaims that interface and the next invocation fails until the interface is recreated. S3 events retry on their own. A reprocess or archive build can fail once.
>
> The NAT gateway is about $39 a month per environment ($0.048 an hour, plus $0.005 an hour for its public IPv4 address, plus $0.048 per GB of API traffic). S3 reads use a free gateway endpoint and do not go through the NAT gateway. One NAT gateway serves both private subnets, so an outage in its availability zone cuts the Lambda off from the API; a second gateway would double the cost. Leave `EnableS3Files` at `false` unless the environment needs it.
>
> With `EnableS3Files` on, the raw bucket is also mounted in the Lambda at `/mnt/raw` through Amazon S3 Files. Lambda mounts the file system every time it starts an execution environment, before any code reads the mount. A broken file system policy, security group, or execution role therefore stops all processing, not only the files that would use the mount.
>
> The file system policy denies writes and root access to everyone, and denies mounting except for this environment's Lambda role through the stack's access point. The S3 Files sync role has the read and write permissions AWS documents, and the raw bucket policy exempts it from the write block, because S3 Files refuses to create the file system otherwise. Since nothing can write through the mount, the sync role never has a change to copy back.
>
> Turn `EnableS3Files` on in its own admin deploy, after this template is already live with it off. CloudFormation updates the raw bucket policy only after it creates the file system, so the sync role's exemption has to be in place from an earlier deploy. A deploy that upgrades the template and turns the mount on at once fails while creating `RawFilesFileSystem` with "does not have permission to call s3:HeadObject", and rolls back. S3 Files write actions are not in the CI role, so changing the file system policy takes an admin `make sam-deploy`. The staging boundary enforces this in staging. In production the CI role can edit its own inline policies, so there the rule relies on code review.
>
> The raw bucket's notification configuration turns on EventBridge delivery while the mount is on, because S3 replaces the whole configuration on every write and a later deploy would otherwise drop it.
>
> Opening a file on the mount imports metadata for every entry in each folder on its path: the root, the instrument folder, and the run folder. S3 Files never removes that metadata, and each entry is billed. Use the mount only for files that need it, and never list or walk folders there.
>
> Before the admin deploy that first creates the file system, check the raw bucket's `NumberOfObjects` metric in CloudWatch (`AWS/S3`, `StorageType=AllStorageTypes`). The metric counts old versions too. Above about 12 million objects, `RawFilesFileSystem` needs `AcceptBucketWarning: true`, and setting that later replaces the file system.
>
> Staging needs an admin deploy for this change even with `ENABLE_S3_FILES=false`. The permissions boundary changes either way, and the CI role does not have `iam:CreatePolicyVersion`. After the admin deploy, upload a test file to staging and confirm it processes.

#### Local deployment

Local deployment requires the following tools in addition to the [general prerequisites](getting-started.md#prerequisites):

- [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) — used for bootstrap commands and ECR login.
- [AWS SAM CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html) — used by `make sam-deploy` to package and deploy CloudFormation stacks. Install with `brew install aws-sam-cli` on macOS.
- AWS credentials configured (`aws configure` or environment variables) with permission to deploy the stack.

Create an environment-specific `.env` file if you haven't already (see [First-time deployment → Deploy the AWS infrastructure](first-time-deployment.md#4-deploy-the-aws-infrastructure) for details on each variable):

```sh
cp infra/.env.example infra/.env.staging
# Fill in the values in infra/.env.staging
```

Then build, push, and deploy:

```sh
# Build the container image.
make docker-build-lambda

# Tag and push to ECR.
make docker-push-lambda ENV=staging

# Deploy to staging (loads infra/.env.staging automatically).
make sam-deploy ENV=staging
```

#### The test watchers' stack

[infra/test-watchers.yaml](../../infra/test-watchers.yaml) is a stack of its own, `data-hub-test-watchers`, with the two machines of the [test watchers on AWS](test-watchers-on-aws.md). It is for staging only. An admin deploys it with `make test-watchers-deploy`, and no workflow does. A change to that file still starts `deploy-lambda.yml`, which runs for everything under `infra/` and deploys the main stack again.

#### S3 notifications

The raw bucket uses a single catch-all `ObjectCreated:*` notification on the Lambda. New instrument types do **not** need a new `LambdaConfiguration` entry — register a processor by `instrument_type` instead (see [Lambda → Adding a new instrument / processor](lambda.md#adding-a-new-instrument--processor)). Deploy the type-dispatch handler before changing notification filters when rolling this out to an environment that still has per-ID rules.

### Watcher (PyPI)

The `data-hub-watcher` Python package is published to [PyPI](https://pypi.org/project/data-hub-watcher/) so lab PCs can install and self-update via `uv tool install data-hub-watcher`. The full release flow — version bump, tag, approval, env-var roll-out, mandatory updates, and rollback — is documented in the admin-facing [Roll out watcher releases](https://datahub.arcadiascience.com/docs/watcher-releases) guide; this section is intentionally a pointer rather than a second source of truth so the two can't drift.

Trusted publishing is configured under **Project → Publishing** on PyPI for `Arcadia-Science/data-hub` and the workflow `publish-watcher.yml`; no API token lives in repo secrets. If trust is ever revoked or rotated, update it there and re-run the workflow.

## Running checks locally

Always run the full check suite before pushing:

```sh
make check
```

This is equivalent to:

```sh
make py-check    # py-format + py-lint + py-typecheck
make fe-check    # fe-format + fe-lint + fe-typecheck
make docs-check  # docs-format + docs-lint + docs-typecheck + docs-links
```

The `*-format` steps rewrite files, so review the diff afterward. The docs checks need `npm ci` in `docs/site/` first.
