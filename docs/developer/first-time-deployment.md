# First-time deployment

Data Hub is self-hosted: before anyone can install a watcher or sign in, your team stands up the backend infrastructure. This guide walks through deploying one environment (`staging` shown; repeat the same steps for `production`) from scratch, in order. For the CI workflows and how subsequent deploys happen automatically, see [CI and deployment](ci-and-deployment.md). For how the pieces fit together at runtime, see [Architecture](architecture.md).

## What you'll deploy

| Resource | What it is | Where it runs |
| --- | --- | --- |
| **PostgreSQL database** | System of record for instruments, runs, files, watchers, and tokens. | Any PostgreSQL host (e.g. Render, Supabase, Neon). |
| **Web app + REST API** | The Next.js app that serves the dashboard, REST API, and MCP server. | Vercel. |
| **AWS infrastructure** | S3 buckets for raw/processed/archive data and the Lambda that preprocesses uploads. | AWS (via SAM). |

Give each environment (`staging`, `production`) its own database and its own AWS stack. They are independent deployments with independent data.

## Order of operations

The web app and the AWS stack depend on each other's outputs, so the web app goes up first (to mint a URL and an API key), then AWS, then the AWS outputs are fed back into the web app.

```mermaid
flowchart LR
    DB[(PostgreSQL)] --> Web[Vercel web app]
    Web -->|URL + API key| AWS[AWS S3 + Lambda]
    AWS -->|role ARN + function URL| Web
    Web --> Ready[Watchers can connect]
```

1. [Provision a PostgreSQL database](#1-provision-a-postgresql-database).
2. [Deploy the web app to Vercel](#2-deploy-the-web-app-to-vercel).
3. [Bootstrap AWS](#3-bootstrap-aws-once-per-account) (once per account).
4. [Deploy the AWS infrastructure](#4-deploy-the-aws-infrastructure) for the environment.
5. [Finish wiring the web app](#5-finish-wiring-the-web-app) with the AWS stack outputs.

The web app deploys successfully before the AWS stack exists; its AWS-dependent features (uploads, reprocessing, run archives) don't work until step 5 wires the outputs back in.

## Prerequisites

Beyond the [general prerequisites](getting-started.md#prerequisites), you need:

- [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) — bootstrap commands and ECR login.
- [AWS SAM CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html) — used by `make sam-deploy` (`brew install aws-sam-cli` on macOS).
- **Admin-level AWS credentials** (`aws configure` or environment variables) for the initial deploy. The CI deploy role can update an existing stack but cannot create one from scratch.
- Access to the Vercel project and permission to set its environment variables.
- Permission to create a Google OAuth client for sign-in, in a Google Cloud project you control. You create it in [step 2](#create-a-google-oauth-client).

## 1. Provision a PostgreSQL database

Create a PostgreSQL database for the environment on any host you like — [Render](https://render.com), [Supabase](https://supabase.com), [Neon](https://neon.tech), or self-managed. Keep its connection string handy for the next step, and make sure the host accepts connections from Vercel and from GitHub-hosted runners (the [`apply-migrations.yml`](ci-and-deployment.md#apply-database-migrations-apply-migrationsyml) workflow connects from CI).

On Render, also turn on the connection pool. It needs a paid plan. On the database's **Info** page, under **General**, switch on **Connection Pool** and confirm. This restarts the database, and it is down for a few minutes (a few seconds if high availability is on), so pick a quiet moment. Render then adds an internal and an external pool URL. They match the internal and external direct URLs except for the port: 6432 instead of 5432. Vercel and GitHub-hosted runners are outside Render, so they use the external URLs: the web app gets the **external pool URL**, and migrations get the **external direct URL**. See [Connection pooling](#connection-pooling).

### Connection pooling

Render's connection pool is PgBouncer in transaction mode. A connection belongs to your code only while a transaction runs. Two statements outside a transaction can run on different database connections.

That rules out anything Postgres keeps on the connection between statements:

- A session-level `SET`. The next statement can run on a connection without the setting, and another request can get a connection that has it.
- `LISTEN` and `NOTIFY`.
- Session-level advisory locks (`pg_advisory_lock`).
- Temporary tables.
- Named prepared statements. Drizzle's `.prepare()` makes one, and so does a `pg` query with a `name`. Render doesn't say whether its PgBouncer supports them, so don't rely on them.

These are fine, because they end with the transaction:

- `pg_advisory_xact_lock`.
- `SET LOCAL`.
- Ordinary transactions, such as `db.transaction(...)` in Drizzle.

Local development and the integration tests use plain Postgres on port 5432 with no pool, so they can't catch a session-level feature that the pool breaks. Test a change like that on staging, which is pooled, before it reaches production.

Each URL has one job:

| URL | Port | Where it goes |
| --- | --- | --- |
| External pool URL | 6432 | The `DATABASE_URL` env var in Vercel. |
| External direct URL | 5432 | The `DATABASE_URL` secret in each GitHub environment, which [`apply-migrations.yml`](ci-and-deployment.md#apply-database-migrations-apply-migrationsyml) uses, and any manual `npm run db:migrate`. Migrations skip the pool, so a migration can use any Postgres feature, including the ones listed above. |

When the database restarts, the connections the web app holds can die. For an idle connection, the web app logs one `[db] idle pool client error` line and opens a new connection on the next query. A connection in use at that moment fails its queries, so that request gets an error, but the rest of the app keeps running.

#### When the database is busy

When the database is overloaded, a statement can wait in PgBouncer's queue for up to 120 seconds. That's PgBouncer's default, and Render doesn't let us change it. The watcher and the Lambda stop waiting after 30 seconds and send the request again, which adds load. So the web app limits how long a request waits and tells the client when to try again.

- **The budget.** Each `/api/v1` request and each MCP tool call gets 20 seconds of database time. Only time spent waiting on the database counts, not S3 or Lambda calls. When the budget runs out, the web app closes that connection, which ends the statement on our side, and the pool opens a new one later. pg's own `query_timeout` leaves the connection open, so it isn't safe inside a transaction. Pages, crons and scripts get no budget.
- **Write tracking.** The web app records whether each request may have stored something. A write that succeeds counts, even inside a transaction that later rolls back. So does a failed write outside a transaction, or a failed `COMMIT`, unless the error proves it never ran. Only the connection is closed, so a cut-off write can still finish on the server.
- **The answer.** When a request fails because the database is unavailable, and nothing was stored, `/api/v1` answers 503 with `Retry-After: 10` and the code `SERVICE_UNAVAILABLE`. An MCP tool returns "The database is busy. Try again in 10 seconds." as a tool error. "Unavailable" means a connection-level failure (SQLSTATE `08xxx`, `53300`, `57P01`–`57P03`, PgBouncer's `query_wait_timeout` and `max_client_conn`, or a socket error), a pool timeout, or the budget. A wrong password or a TLS error stays a 500, so a misconfiguration never reads as "busy". Every other failure is a 500, as before. The server logs one `[db] database unavailable` line with the pg message and code, never the SQL.
- **Session requests.** A request signed in with a browser session whose session lookup fails stays a 500. Better Auth drops the original error, so the web app can't tell an outage from a bug.
- **The watcher's events.** The events route inserts each batch inside a transaction. Under PgBouncer, `BEGIN` does the waiting, and a transaction that is cut off during `BEGIN` or the insert stores nothing, so the watcher gets a 503 and keeps the batch. An autocommit insert that is cut off might still land, so it would get a 500.

The code lives in `web/lib/db/`: `request-context.ts` holds the per-request state, `query-guard.ts` runs each statement, `guarded-pool.ts` wires both into the pool, and `web/lib/api/route-handler.ts` turns the result into the 503. `web/lib/db/transaction.ts` replaces `db.transaction`, because in drizzle-orm 0.45 a transaction whose `BEGIN` fails never gives its connection back to the pool. The budget usually runs out on `BEGIN`, so that leak would get much more frequent. Delete the file once Drizzle is on 1.0, which fixes it.

## 2. Deploy the web app to Vercel

The Next.js app (which also serves the REST API and MCP server) deploys on [Vercel](https://vercel.com). Every branch and commit generates a preview deployment; merges to `staging` and `production` deploy to those environments automatically.

### Create a Google OAuth client

Browser sign-in runs on Google OAuth, so the web app needs a client ID and secret before anyone can reach the dashboard. Create the client in [Google Cloud Console](https://console.cloud.google.com/apis/credentials). One client serves every environment as long as you register a redirect URI for each:

1. Configure the OAuth consent screen. Choose **Internal**, which accepts only accounts in your Google Workspace organization. **External** accepts any Google account, including personal ones.
2. Create an **OAuth client ID** credential with application type **Web application**.
3. Add one authorized redirect URI per environment. The path is always `/api/auth/callback/google` on your deployment's host, so a staging URI reads `https://your-staging-deployment.vercel.app/api/auth/callback/google`.
4. Copy the client ID and secret. They become `AUTH_GOOGLE_ID` and `AUTH_GOOGLE_SECRET` in the next section.

> **Note:** Google matches redirect URIs exactly, and Vercel gives each preview deployment its own URL. To sign in on previews, enable Better Auth's OAuth proxy (below) so Google callbacks to the staging host and the profile is handed back to the preview. For laptop work, use the dev-only sign-in, which needs no Google client at all: see [Local development](local-development.md#sign-in-dev-only).

### Choose who can sign in

Two settings decide who can sign in, and an account has to pass both:

- **The consent screen** is Google's check. You chose **Internal** or **External** above.
- **`ALLOWED_EMAIL_DOMAINS`** is Data Hub's own check, on every Google sign-in. Set it to your Google Workspace domain, such as `example.com`, or to several domains separated by commas.

Set `ALLOWED_EMAIL_DOMAINS` on Preview, staging and production before anyone signs in. While it is unset or empty, Data Hub refuses every Google sign-in. A preview runs the check itself, even when it signs in through the staging host, so it needs the variable too.

Data Hub compares the list with the Workspace domain that Google sends for the account (the `hd` claim), not with the email address. A personal Google account made on a company email address has no Workspace domain, so it is refused. `*` lets in any Google account, including personal ones. With an **External** consent screen and `*`, someone who has left can use a personal account on their old company address to get back into their old membership, with the role it had.

When Data Hub refuses a sign-in, the login page says why. The server logs an `[auth] refused` line that names the variable and the account's Workspace domain, so you can see what to add.

- **Upgrading an existing deployment:** set the variable before you deploy a version that has this check, or Google sign-ins stop working. People who are already signed in stay signed in, because only new sign-ins are checked.
- **Removing a domain:** this blocks the next sign-in from that domain. It doesn't end sessions that are already open, or disconnect AI clients that are already connected over MCP. To end both, delete that user's rows from the `session` and `oauth_refresh_token` tables. An AI client's current access token can keep working for up to an hour.

Vercel applies a changed variable only to new deployments, so redeploy after you change it.

`ADMIN_EMAILS` only grants the admin role. It doesn't let anyone in. [Who can sign in](https://datahub.arcadiascience.com/docs/security#who-can-sign-in) explains the same rules for operators and admins.

### Set the initial environment variables

In the Vercel dashboard, scoped to the environment, set at least the following. The AWS-related variables come later in [step 5](#5-finish-wiring-the-web-app); the full list lives in [Environment variables](getting-started.md#environment-variables).

| Vercel env var | Purpose |
| --- | --- |
| `DATABASE_URL` | Connection string from [step 1](#1-provision-a-postgresql-database). On Render, use the **external pool URL** (port 6432), not a direct URL. See [Connection pooling](#connection-pooling). |
| `AUTH_SECRET` | Session encryption key (generate a 32+ character random string). |
| `BETTER_AUTH_URL` | Public origin of this deployment and OAuth issuer base (issuer `{origin}/api/auth`; e.g. `https://your-staging-deployment.vercel.app`). |
| `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET` | Client ID and secret from the [OAuth client](#create-a-google-oauth-client) above. |
| `ALLOWED_EMAIL_DOMAINS` | Comma-separated Google Workspace domains whose accounts can sign in, such as `example.com`. See [Choose who can sign in](#choose-who-can-sign-in). |
| `ADMIN_EMAILS` | Comma-separated emails auto-promoted to admin on sign-in. This bootstraps the first admin, so set it before you sign in. |
| `CRON_SECRET` | Shared secret for Vercel Cron jobs. The upload-queue sweep, the instrument offline alerts, and the reprocess-queue cron (`web/vercel.json`) reject invocations without it. Without it the reprocess-queue cron is rejected, and a queued file can wait until the next reprocess request or the next file to finish. Nobody is told when an instrument goes offline either. |
| `INTEGRATION_SECRETS_KEY` | 64 hex characters (`openssl rand -hex 32`). Encrypts Slack and Linear secrets admins save in the database. Saving a secret fails until this is set. |
| `OAUTH_PROXY_URL` | Staging origin that owns the Google redirect URI (e.g. `https://your-staging-deployment.vercel.app`). Set on **Staging** and **Preview** to the same value. |
| `OAUTH_PROXY_SECRET` | Dedicated shared secret for the preview↔staging OAuth handoff (not `AUTH_SECRET`). Same value on Staging and Preview. |

Production does not need `OAUTH_PROXY_*` — register production's own `/api/auth/callback/google` URI and leave the proxy unset there. When `OAUTH_PROXY_URL` equals this deployment's `BETTER_AUTH_URL` (staging signing itself in), the proxy is a no-op.

You can pull the current values locally with:

```sh
cd web
vercel env pull
```

### Apply database migrations

Point Drizzle at the environment's database and apply the schema. After the first deploy, merges that touch `web/drizzle/` apply migrations automatically via CI; this initial run is manual:

```sh
cd web

# Apply committed migrations. On Render, use the external direct URL (port 5432).
DATABASE_URL='<direct-url>' npm run db:migrate
```

Don't use the `DATABASE_URL` you set in Vercel here: on Render that is the pool URL. See [Connection pooling](#connection-pooling).

### Create an API key for the Lambda

Sign in with an account listed in `ADMIN_EMAILS`, then create a personal access token under Settings. Use the **Lambda** scope preset (or an equivalent list that includes `instruments:read`, `runs:read`, `runs:create`, `runs:update`, `files:create`, `files:update`, and `archive-jobs:write`). The Lambda looks up each instrument's type before dispatching, so a token without `instruments:read` will 403 on every S3 event. DishCam also reads the run's file list, so a token without `runs:read` will 403 while pairing a stack with its `run.json`.

The AWS stack and the Lambda use this token as `DATA_HUB_API_KEY` to call the Data Hub API, so create it now and keep it for [step 4](#4-deploy-the-aws-infrastructure). See [Issue and revoke tokens](https://datahub.arcadiascience.com/docs/manage-tokens) for the token UI.

If you previously minted a Lambda token from an older preset that omitted `instruments:read` or `runs:read`, revoke it and create a new one with the updated Lambda preset, then update the `DATA_HUB_API_KEY` secret / SAM parameter for each environment. Confirm another instrument still processes before revoking the old token. Every processor shares it.

## 3. Bootstrap AWS (once per account)

A separate bootstrap stack (`infra/bootstrap.yaml`) creates shared, per-account resources: the per-environment ECR repositories, the GitHub OIDC identity provider, and the Vercel OIDC identity provider. Deploy it once per AWS account:

```sh
make sam-bootstrap
```

> **Note:** If your account already has an OIDC provider for `token.actions.githubusercontent.com` (from another project), the bootstrap stack fails with an `AWS::EarlyValidation::ResourceExistenceCheck` error. Remove the `GitHubOidcProvider` resource from `bootstrap.yaml` (or skip the bootstrap stack) and reuse the existing provider's ARN. Check with `aws iam list-open-id-connect-providers`.

## 4. Deploy the AWS infrastructure

The storage and processing layer — the S3 buckets and the data-processing Lambda — is defined in `infra/template.yaml` and deployed with [AWS SAM](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/). The stack creates the raw/processed S3 buckets, the Lambda function (container image, function URL), a catch-all S3 `ObjectCreated:*` notification on the raw bucket, and the IAM roles for Lambda execution, CI deploys (OIDC), and Vercel web app S3 access (OIDC).

**1. Get the bootstrap stack outputs.**

```sh
aws cloudformation describe-stacks \
  --stack-name data-hub-bootstrap \
  --region us-west-1 \
  --query "Stacks[0].Outputs"
```

Note `GitHubOidcProviderArn` and `VercelOidcProviderArn` for the steps below. The push step derives the ECR registry and per-environment repository name from your AWS account ID, so no ECR output is needed.

**2. Build and push the Docker image to ECR.**

```sh
make docker-build-lambda
make docker-push-lambda ENV=staging
```

This logs in to ECR, tags the image `staging-<short-sha>`, and pushes it. The ECR registry is derived from your AWS account ID automatically.

**3. Deploy the per-environment stack.**

Create `infra/.env.staging` from the template and fill it in:

```sh
cp infra/.env.example infra/.env.staging
```

```sh
ECR_IMAGE_URI=<image-uri-from-step-2>
DATA_HUB_API_URL=https://your-staging-deployment.vercel.app/api/v1
DATA_HUB_API_KEY=<api-key-from-step-2>
GITHUB_OIDC_PROVIDER_ARN=<github-oidc-arn-from-step-1>
VERCEL_OIDC_PROVIDER_ARN=<vercel-oidc-arn-from-step-1>
ADMIN_DEPLOY_PRINCIPAL_ARN=<admin-role-arn-pattern>
ENABLE_S3_FILES=false
ALARM_EMAIL=
```

`ADMIN_DEPLOY_PRINCIPAL_ARN` is the IAM role ARN pattern (wildcards allowed) of the principal that runs admin deploys; the bucket policies exempt it from the bucket-configuration deny. Use the role ARN form, not the `sts::assumed-role` session form — for SSO admin roles, find it with `aws iam list-roles --path-prefix /aws-reserved/sso.amazonaws.com/`.

`ENABLE_S3_FILES` is required. Use `false` unless this environment should put the Lambda in a VPC with a NAT gateway so it can mount the raw bucket. Deploy with `false` first even then, and turn it on in a later deploy (see [CI and deployment](ci-and-deployment.md)). That network is about $39 a month, and it only allows outbound HTTPS, so `DATA_HUB_API_URL` has to use `https://` on port 443. An empty value fails the deploy. `ALARM_EMAIL` is optional. When it is set, AWS emails that address to confirm the processing-alarm subscription.

Then deploy. The Makefile loads `infra/.env.staging` automatically when `ENV=staging` is set:

```sh
make sam-deploy ENV=staging
```

These `infra/.env.*` files are gitignored (only `infra/.env.example` is tracked).

**4. Configure GitHub environment secrets.**

These let CI handle every subsequent deploy. Grab the deploy role ARN:

```sh
aws cloudformation describe-stacks \
  --stack-name data-hub-staging \
  --region us-west-1 \
  --query "Stacks[0].Outputs[?OutputKey=='DeployRoleArn'].OutputValue" \
  --output text
```

In the GitHub repo, go to **Settings → Environments**, create a `staging` environment, and add:

| Secret | Value |
| --- | --- |
| `AWS_DEPLOY_ROLE_ARN` | Deploy role ARN from the stack output. |
| `GH_OIDC_PROVIDER_ARN` | GitHub OIDC provider ARN from the bootstrap stack. |
| `VERCEL_OIDC_PROVIDER_ARN` | Vercel OIDC provider ARN from the bootstrap stack. |
| `SAM_S3_BUCKET` | SAM CLI managed S3 bucket (see `sam deploy` output). |
| `DATA_HUB_API_URL` | Base API URL for the environment. On staging, use the same origin as `BETTER_AUTH_URL`, because the [staging reseed](ci-and-deployment.md#reseed-staging-reseed-stagingyml) looks for that address in the database. |
| `DATA_HUB_API_KEY` | API key for Lambda → Data Hub auth (also used by the archive-job callback). |

Also add environment **variables** (not secrets):

| Variable | Value |
| --- | --- |
| `ADMIN_DEPLOY_PRINCIPAL_ARN` | The same admin role ARN pattern used in `infra/.env.staging`. |
| `ENABLE_S3_FILES` | `true` or `false`. Must be set. An empty value fails the deploy so it cannot turn the network off by accident. |
| `ALARM_EMAIL` | Optional address for processing alarms. Leave unset for no email. |

The deploy workflow passes these to the stack on every run.

## 5. Finish wiring the web app

The AWS stack you just deployed exposes the outputs the web app needs to reach it. Read `WebAppRoleArn` and `DataHubFunctionUrl` from the stack, then set these in Vercel for the environment:

| Vercel env var | Source | Purpose |
| --- | --- | --- |
| `AWS_ROLE_ARN` | `WebAppRoleArn` stack output | Lets the web app generate presigned S3 URLs and SigV4-sign Lambda Function URL invocations via OIDC federation. |
| `LAMBDA_FUNCTION_URL` | `DataHubFunctionUrl` stack output | The Lambda Function URL for manual reprocessing and archive builds. |

The S3 bucket names default to `arcadia-data-hub-raw-<env>` and `arcadia-data-hub-archives-<env>`; override `S3_RAW_DATA_BUCKET` and `S3_ARCHIVES_BUCKET` in Vercel only if your stack uses different names. Also set `S3_PROCESSED_BUCKET` to `arcadia-data-hub-processed-<env>`. The Lambda registers each processed artifact through the API, which only accepts one in this bucket. The MCP Apps run report also has to name every origin in its content security policy, and processed artifacts are most of what it renders. Redeploy the web app (or push a commit) so it picks up the new variables.

### Set up Linear

Feedback reports are stored as Linear issues. An admin sets this up in the app after the deploy. Generate `INTEGRATION_SECRETS_KEY` first (`openssl rand -hex 32`) and set it on the deployment. Until then, the Linear page shows a warning and none of its steps open.

Open **Settings → Integrations** in Data Hub and choose **Configure** next to Linear. The page walks you through four steps, with the instructions for each:

1. **Connect your Linear app.** In Linear, create an OAuth application and turn on **Client credentials**. Paste its client ID and client secret into Data Hub and choose **Connect**. Data Hub checks them with Linear before it saves them, and says so if client credentials are off. You don't set scopes in Linear: the feedback package asks for `read`, `write`, and `issues:create`. `write` lets it create the `app:data-hub` label.
2. **Choose where reports go.** Choose the team that receives reports. Only public teams are listed, because Data Hub signs in to Linear as the app, and the app cannot see private teams. A project is optional. You can also pick one label for each kind of report (bug, feature request, other), from the team's labels or the workspace's labels. Choose **Save and turn on feedback**.
3. **Get status updates from Linear.** In Linear, create a webhook for the same team, paste the **Webhook URL** from the step, and turn on **Issues** only. Paste its signing secret into Data Hub and save. The step then shows when Linear last sent an update.
4. **Send a test report.** Choose **Send test report**, then move its issue to **Done** in Linear. The step confirms that the update and the notification arrived.

Until a team is saved, the Feedback item stays hidden and the feedback tools tell the caller that feedback is not set up. [Set up integrations](https://datahub.arcadiascience.com/docs/integrations#linear) has the full guide.

> **Note:** Slack channel notifications are configured after deploy, not via an environment variable. A workspace admin pastes the incoming webhook URL under Settings > Integrations (stored in the `slack_channel_config` table). Personal Slack DMs use `SLACK_BOT_TOKEN`, `SLACK_CLIENT_ID`, and `SLACK_CLIENT_SECRET`, or the same values saved under Settings > Integrations. A saved value wins over the environment variable. See [Environment variables](getting-started.md#environment-variables).

## After the backend is up

The environment is ready: lab operators can install watchers and start uploading. Point them at [Set up an instrument](https://datahub.arcadiascience.com/docs/set-up-an-instrument). Every subsequent deploy — web app, migrations, and Lambda — runs through CI; see [CI and deployment](ci-and-deployment.md) for the workflows, the automated Lambda deploy, and manual redeploys.
