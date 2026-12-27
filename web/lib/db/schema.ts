import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const instrumentStatusEnum = pgEnum("instrument_status", [
  "pending",
  "active",
  "inactive",
]);

export const watcherStatusEnum = pgEnum("watcher_status", [
  "registered",
  "watching",
  "stopped",
  // Running but not watching: the watch folder is missing at startup. The
  // watcher keeps heartbeating and checking for config changes so a fix
  // made in the web app can reach it. `watchers.status_reason` says why.
  "waiting",
]);

// Where a watcher config revision came from: an admin in the web app (or the
// REST API / MCP), or the watcher's own config file on the instrument PC.
export const watcherConfigRevisionSourceEnum = pgEnum(
  "watcher_config_revision_source",
  ["web", "pc"]
);

// `pending` until the watcher reports a result. `superseded` means a newer
// revision replaced it before it was applied (or, for a PC edit that lost an
// offline conflict, that it was kept only as history).
export const watcherConfigRevisionStatusEnum = pgEnum(
  "watcher_config_revision_status",
  ["pending", "applied", "rejected", "superseded"]
);

export const watcherEventTypeEnum = pgEnum("watcher_event_type", [
  "watcher_started",
  "watcher_stopped",
  "file_uploaded",
  "upload_failed",
  "run_reported",
  "config_synced",
  "error",
  // Auto-update lifecycle events emitted by the in-process updater. See
  // `watcher/src/data_hub_watcher/updater.py` for the state machine.
  "update_started",
  "update_succeeded",
  "update_failed",
  // The server cancelled requested uploads because their run was deleted.
  // Only the server writes this type, the watcher never sends it.
  "upload_requests_cancelled",
  // The watcher reported files it gave up on, and the server marked them
  // `upload_failed`: one event per run and reason. Only the server writes it.
  "uploads_failed",
  // Local retention, written only by the server (`lib/api/local-deletion/`).
  // Files the watcher deleted from the instrument PC, or in a dry run
  // (`details.dry_run`) would have deleted.
  "local_files_deleted",
  // Files that were due to be deleted from the PC and weren't: left alone, or
  // not there. In a dry run, files that would not have been deleted.
  "local_files_kept",
  // Someone changed the instrument's retention setting, or a new watcher's
  // registration moved it from Delete to Dry run.
  "local_retention_changed",
]);

export const uploadModeEnum = pgEnum("upload_mode", ["auto", "manual"]);

export const instrumentRunSourceEnum = pgEnum("instrument_run_source", [
  "lambda",
  "watcher",
]);

export const instrumentTypeEnum = pgEnum("instrument_type", [
  "generic",
  "plate_reader",
  "gel_doc",
  "qpcr",
  "tape_station",
  "hina_microscope",
  "epson_v700_scanner",
  "instant_raman",
  "fplc",
  "dishcam",
  "aunty",
]);

export const VALID_INSTRUMENT_TYPES = instrumentTypeEnum.enumValues;
export type InstrumentType = (typeof VALID_INSTRUMENT_TYPES)[number];

export const fileCategoryEnum = pgEnum("file_category", ["raw", "processed"]);

export const fileStatusEnum = pgEnum("file_status", [
  "detected",
  "upload_requested",
  // The watcher gave up on the file: it isn't on the instrument PC, its upload
  // kept failing, or its path is outside the watch folder. The reason is in
  // `upload_failure_reason`. Requesting the file again moves it back to
  // `upload_requested`.
  "upload_failed",
  "uploaded",
  "queued",
  "processing",
  "completed",
  "failed",
]);

// Why the watcher gave up on a file (`files.status = 'upload_failed'`).
export const uploadFailureReasonEnum = pgEnum("upload_failure_reason", [
  // The file's folder is no longer on the instrument PC (renamed or moved).
  "folder_missing",
  // The folder is there but the file isn't.
  "file_missing",
  // The upload failed every time the watcher tried.
  "upload_error",
  // The path points outside the watch folder.
  "unsafe_path",
]);

// What happened to the copy of a file on the instrument PC. The moves between
// these are in `lib/api/local-deletion/transitions.ts`.
export const fileLocalStateEnum = pgEnum("file_local_state", [
  // The watcher deleted it, after the server confirmed the same bytes in S3.
  "deleted",
  // The watcher looked for it and it wasn't there.
  "not_found",
  // It was due to be deleted and was left alone. The reason is in
  // `local_kept_reason`.
  "kept",
]);

// Why a file was left on the instrument PC (`files.local_state = 'kept'`).
export const fileLocalKeptReasonEnum = pgEnum("file_local_kept_reason", [
  // It isn't the same as the copy in S3 any more.
  "changed",
  // Another program had it open.
  "locked",
  // It is marked read-only.
  "read_only",
  // Its path leaves the watch folder or goes through a link.
  "unsafe_path",
  // S3 couldn't confirm that it holds the file.
  "s3_unverified",
]);

// What happens to an instrument's uploaded files on its PC once their run has
// been quiet for `instruments.local_retention_days`. The changes between these
// are in `lib/api/local-deletion/policy-transitions.ts`.
export const localRetentionModeEnum = pgEnum("local_retention_mode", [
  // Nothing. The default.
  "off",
  // Every check runs and nothing is deleted. The results are counted.
  "dry_run",
  // The watcher deletes each file that the server confirms is in S3.
  "delete",
]);

// Why a watcher only does dry runs, whatever its instrument's setting says.
export const watcherDryRunReasonEnum = pgEnum("watcher_dry_run_reason", [
  // It isn't connected to production, and its PC didn't opt in to deleting.
  "environment",
]);

export const archiveJobStatusEnum = pgEnum("archive_job_status", [
  "pending",
  "building",
  "ready",
  "failed",
]);

export const users = pgTable("user", {
  // Better Auth-generated user ID (preserved across the Auth.js migration).
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  // Display name from Google profile (or seed).
  name: text("name").notNull(),
  // Google / credential email address.
  email: text("email").notNull().unique(),
  // Whether the email has been verified (Google SSO always sets true).
  emailVerified: boolean("emailVerified").notNull().default(false),
  // Profile image URL from Google.
  image: text("image"),
  createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
  // Workspace-wide admin flag. Bootstrapped from the `ADMIN_EMAILS` env var
  // at sign-in (see `web/lib/auth.ts`); subsequent toggles happen via the
  // admin-only `/settings/members` page. Used to gate session-authenticated
  // mutations (PAT create/delete, instrument edits, member toggles). PAT-
  // authenticated requests are unaffected — they're still authorized by
  // `personal_access_tokens.scopes`.
  isAdmin: boolean("is_admin").notNull().default(false),
});

export const accounts = pgTable(
  "account",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("userId")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // Provider's account ID, or the user id for `credential` accounts.
    accountId: text("accountId").notNull(),
    // Only Better Auth 1.7.0–1.7.2 wrote this; 1.7.3+ identifies accounts by
    // `providerId` and `accountId` again. Must stay nullable, because new rows
    // leave it empty.
    issuer: text("issuer"),
    // OAuth provider id (e.g. `google`) or `credential` for email/password.
    providerId: text("providerId").notNull(),
    accessToken: text("accessToken"),
    refreshToken: text("refreshToken"),
    idToken: text("idToken"),
    accessTokenExpiresAt: timestamp("accessTokenExpiresAt", { mode: "date" }),
    refreshTokenExpiresAt: timestamp("refreshTokenExpiresAt", {
      mode: "date",
    }),
    scope: text("scope"),
    // Hashed password for `credential` accounts (dev email/password only).
    password: text("password"),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
  },
  (account) => [index("idx_accounts_user_id").on(account.userId)]
);

export const sessions = pgTable(
  "session",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    // Opaque session token (also the session cookie value).
    token: text("token").notNull().unique(),
    userId: text("userId")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expiresAt", { mode: "date" }).notNull(),
    ipAddress: text("ipAddress"),
    userAgent: text("userAgent"),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
  },
  (session) => [index("idx_sessions_user_id").on(session.userId)]
);

export const verifications = pgTable(
  "verification",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expiresAt", { mode: "date" }).notNull(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
  },
  (verification) => [
    index("idx_verification_identifier").on(verification.identifier),
  ]
);

// Singleton row of server-advertised watcher release metadata, served by
// `GET /api/v1/watchers/:id/update-check` and edited via the admin-only
// `/settings/watchers` page. Previously sourced from the
// `WATCHER_LATEST_VERSION` / `WATCHER_MIN_SUPPORTED_VERSION` /
// `WATCHER_MANDATORY_UPDATE` env vars.
//
// The `id boolean PRIMARY KEY DEFAULT true` + check constraint is the
// standard Postgres singleton trick — schema-level guarantee of at most
// one row, so callers don't need any `LIMIT 1` discipline and concurrent
// upserts collapse onto the same row via `ON CONFLICT (id) DO UPDATE`.
//
// When the table is empty (fresh deploy, before any admin has saved) the
// update-check endpoint returns `latest_version: null`, the same
// "no update info available" sentinel watchers already understand.
export const watcherReleaseConfig = pgTable(
  "watcher_release_config",
  {
    id: boolean("id").primaryKey().default(true),
    // Required to advertise a release. NULL → watchers skip the upgrade
    // attempt.
    latestVersion: text("latest_version"),
    // Optional floor enforced on the heartbeat path: watchers reporting an
    // installed version below this are rejected with 426 Upgrade Required
    // (see `app/api/v1/watchers/[watcherId]/heartbeat/route.ts`) so they
    // can't continue checking in without self-updating first.
    minSupportedVersion: text("min_supported_version"),
    // When true, the release skips the watcher's activity-window guard so
    // mid-acquisition PCs upgrade immediately. Has no effect when
    // `latest_version` is NULL — `update-check` collapses it to false on
    // read so the wire response stays self-consistent.
    mandatory: boolean("mandatory").notNull().default(false),
    updatedAt: timestamp("updated_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    // The admin who last saved this row. NULL only after a deleted user
    // cascade — the route always stamps the authenticated user id on
    // write.
    updatedBy: text("updated_by").references(() => users.id, {
      onDelete: "set null",
    }),
  },
  (config) => [
    check("watcher_release_config_singleton", sql`${config.id} = true`),
  ]
);

// Singleton row holding the org-wide Slack incoming webhook URL for
// channel notifications on new runs. Edited in the admin-only "Channel
// posts" section on `/settings/integrations/slack`. Previously sourced from
// the `SLACK_WEBHOOK_URL` env var.
//
// When the table is empty (or `webhook_url` is NULL) channel notifications
// are disabled — `sendSlackMessage` becomes a no-op. New values are stored
// encrypted with the `PREFIX` marker from `lib/crypto/integration-secrets.ts`.
// A value without that marker is a legacy plaintext URL and is still used
// until an admin saves again.
export const slackChannelConfig = pgTable(
  "slack_channel_config",
  {
    id: boolean("id").primaryKey().default(true),
    webhookUrl: text("webhook_url"),
    updatedAt: timestamp("updated_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    updatedBy: text("updated_by").references(() => users.id, {
      onDelete: "set null",
    }),
  },
  (config) => [
    check("slack_channel_config_singleton", sql`${config.id} = true`),
  ]
);

// Slack app credentials for DMs and "Connect Slack". A null column falls
// back to the matching environment variable. Bot token and client secret
// are encrypted; client id and team id are not secrets.
export const slackAppConfig = pgTable(
  "slack_app_config",
  {
    id: boolean("id").primaryKey().default(true),
    botToken: text("bot_token"),
    clientId: text("client_id"),
    clientSecret: text("client_secret"),
    teamId: text("team_id"),
    updatedAt: timestamp("updated_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    updatedBy: text("updated_by").references(() => users.id, {
      onDelete: "set null",
    }),
  },
  (config) => [check("slack_app_config_singleton", sql`${config.id} = true`)]
);

export const personalAccessTokens = pgTable(
  "personal_access_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // The admin who created the token. NULL after that user is deleted, and
    // for tokens created by code that does not set it. A token acts as itself,
    // so this is a record of who made it and never an acting identity.
    createdBy: text("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    // Set when an admin revokes the token. The row is kept so audit columns
    // that reference it can still show the token's name.
    revokedAt: timestamp("revoked_at", {
      withTimezone: true,
      mode: "date",
    }),
    // User-provided label (e.g., "Plate Reader PC", "Lambda production").
    name: text("name").notNull(),
    // SHA-256 hash of the token. The plaintext token is shown once at creation
    // and never stored.
    tokenHash: text("token_hash").notNull().unique(),
    // First 8 characters of the token, stored for display purposes
    // (e.g., `dhub_a1b2...`).
    tokenPrefix: text("token_prefix").notNull(),
    // Permission scopes granted to this token (e.g., `runs:read`,
    // `files:write`). The wildcard `*` matches everything and is used as
    // the backfill value for pre-scope tokens. New tokens created via the
    // API always carry an explicit, non-wildcard scope list. Enforcement
    // happens in each v1 route via `authorize(request, "<scope>")`.
    scopes: text("scopes").array().notNull().default(sql`ARRAY['*']::text[]`),
    // Updated on each API call authenticated with this token.
    lastUsedAt: timestamp("last_used_at", {
      withTimezone: true,
      mode: "date",
    }),
    // Optional expiry. NULL means no expiry.
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
  },
  (token) => [
    index("idx_personal_access_tokens_created_by").on(token.createdBy),
  ]
);

export const instruments = pgTable(
  "instruments",
  {
    // Kebab-case identifier (e.g., `spectramax-id3-plate-reader`). Also used as
    // the first segment of the S3 key (`{instrument_id}/{run_id}/{filename}`).
    id: text("id").primaryKey(),
    // Human-readable name (e.g., "SpectraMax iD3 Plate Reader").
    displayName: text("display_name").notNull(),
    // New instruments registered via the watcher CLI start as `pending` until
    // confirmed by an admin.
    status: instrumentStatusEnum("status").notNull().default("active"),
    // Categorises the instrument for variant-specific UI (e.g., plate reader
    // runs display a plate map grid). Defaults to "generic" for existing rows.
    instrumentType: instrumentTypeEnum("instrument_type")
      .notNull()
      .default("generic"),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    // When an admin confirmed the instrument (its status went from `pending`
    // to `active`). NULL for an instrument that was never pending, and for
    // one confirmed before this column existed. A watcher can't start until
    // its instrument is confirmed, so a `registered` watcher's first check-in
    // is due `FIRST_CHECK_IN_GRACE_MS` after the later of its registration and
    // this (see `computeEffectiveStatus`).
    confirmedAt: timestamp("confirmed_at", {
      withTimezone: true,
      mode: "date",
    }),
    // When the instrument was retired (status set to `inactive`). NULL while
    // active/pending; cleared again on reactivation. Distinct from `updatedAt`,
    // which any edit bumps.
    retiredAt: timestamp("retired_at", {
      withTimezone: true,
      mode: "date",
    }),
    // Who retired the instrument, captured from the acting session/PAT user.
    // NULL while active and for rows retired before this column existed.
    // `set null` on user deletion so removing a user never blocks on history.
    retiredBy: text("retired_by").references(() => users.id, {
      onDelete: "set null",
    }),
    // Set instead of `retiredBy` when a personal access token retired the
    // instrument. At most one of the two is set.
    retiredByToken: uuid("retired_by_token").references(
      () => personalAccessTokens.id,
      { onDelete: "restrict" }
    ),
    // Whether uploaded files are deleted from the instrument PC. The code is in
    // `lib/api/local-deletion/`.
    localRetentionMode: localRetentionModeEnum("local_retention_mode")
      .notNull()
      .default("off"),
    // How many days a run must be quiet before its files are due. Kept while
    // the mode is `off`, so it can be offered again. NULL until someone sets it.
    localRetentionDays: smallint("local_retention_days"),
    // Goes up by one with every change of the mode or the days. A watcher sends
    // back the version it was given, so an answer to an earlier setting is
    // recognized. 0 until the first change.
    localRetentionVersion: integer("local_retention_version")
      .notNull()
      .default(0),
    // When the mode or the days last changed, and who changed them. After a new
    // watcher moved the mode from `delete` to `dry_run`, that is the token the
    // watcher registered with. At most one of the two actors is set.
    localRetentionUpdatedAt: timestamp("local_retention_updated_at", {
      withTimezone: true,
      mode: "date",
    }),
    localRetentionUpdatedBy: text("local_retention_updated_by").references(
      () => users.id,
      { onDelete: "set null" }
    ),
    localRetentionUpdatedByToken: uuid(
      "local_retention_updated_by_token"
    ).references(() => personalAccessTokens.id, { onDelete: "restrict" }),
    // When the files uploaded before watcher 1.6.0 had all been given the
    // folder that the first 1.6.0 watcher named (`files.local_folder`). NULL
    // until then. It happens once for each instrument.
    localFolderBackfilledAt: timestamp("local_folder_backfilled_at", {
      withTimezone: true,
      mode: "date",
    }),
  },
  (instrument) => [
    check(
      "instruments_one_retirer",
      sql`num_nonnulls(${instrument.retiredBy}, ${instrument.retiredByToken}) <= 1`
    ),
    check(
      "instruments_one_local_retention_updater",
      sql`num_nonnulls(${instrument.localRetentionUpdatedBy}, ${instrument.localRetentionUpdatedByToken}) <= 1`
    ),
    check(
      "instruments_local_retention_days_in_range",
      sql`${instrument.localRetentionDays} is null or ${instrument.localRetentionDays} between 1 and 365`
    ),
    check(
      "instruments_local_retention_on_has_days",
      sql`${instrument.localRetentionMode} = 'off' or ${instrument.localRetentionDays} is not null`
    ),
    // Trigram GIN index backing the case-insensitive `ilike '%…%'` display-name
    // match in global search. Requires the `pg_trgm` extension (created in
    // migration 0029).
    index("idx_instruments_display_name_trgm").using(
      "gin",
      sql`${instrument.displayName} gin_trgm_ops`
    ),
  ]
);

export const watchers = pgTable(
  "watchers",
  {
    // The watcher_id returned to the CLI on registration.
    id: uuid("id").primaryKey().defaultRandom(),
    instrumentId: text("instrument_id")
      .notNull()
      .references(() => instruments.id),
    // The hostname of the machine running the watcher.
    hostname: text("hostname"),
    // OS description (e.g., "Windows 11 23H2").
    osInfo: text("os_info"),
    // Installed watcher package version (PEP 440, e.g. "1.0.0"). Reported on
    // every heartbeat. NULL until a watcher running >= 0.3.0 first checks in.
    watcherVersion: text("watcher_version"),
    // SHA-256 of the last-pushed config YAML.
    configChecksum: text("config_checksum"),
    // The raw YAML text of the watcher's config file, stored verbatim as
    // pushed by the watcher.
    configYaml: text("config_yaml"),
    // Updated on each heartbeat.
    lastHeartbeatAt: timestamp("last_heartbeat_at", {
      withTimezone: true,
      mode: "date",
    }),
    // `stale` is computed at query time, never stored. See
    // `computeEffectiveStatus` in `lib/api/watcher-status.ts`: a `watching` or
    // `waiting` watcher goes stale after 5 minutes without a heartbeat, and a
    // `stopped` one only if it stopped for a restart and is not back in 15.
    status: watcherStatusEnum("status").notNull().default("registered"),
    // Why the watcher is `waiting` (`no_settings`, `settings_unavailable`, or
    // the problem with its folder), or why it is `stopped` for a restart
    // (`system_shutdown` or `auto_update`). NULL otherwise, including for any
    // other stop.
    statusReason: text("status_reason"),
    // The watch folder the watcher runs, as its last heartbeat gave it. For
    // display only. Kept when a heartbeat doesn't name a folder, and NULL until
    // one does.
    runningWatchDirectory: text("running_watch_directory"),
    // Why the watcher does a dry run although its instrument's retention mode is
    // `delete`, as it said the last time it asked to delete a file. NULL when it
    // gave no reason, or never asked. For display only.
    localDryRunReason: watcherDryRunReasonEnum("local_dry_run_reason"),
    // Highest revision number in `watcher_config_revisions` for this
    // watcher. NULL until the first revision exists.
    configRevision: integer("config_revision"),
    // Highest revision the watcher reports it has applied, from the
    // heartbeat or the revision result call.
    appliedConfigRevision: integer("applied_config_revision"),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    // Soft-delete marker. NULL means active; non-NULL means deregistered.
    deletedAt: timestamp("deleted_at", {
      withTimezone: true,
      mode: "date",
    }),
    // Who deregistered this watcher (the soft-delete actor), captured from the
    // acting session/PAT user. NULL while active and for rows deregistered
    // before this column existed. `set null` on user deletion so removing a
    // user never blocks on history.
    deregisteredBy: text("deregistered_by").references(() => users.id, {
      onDelete: "set null",
    }),
    // Set instead of `deregisteredBy` when a personal access token
    // deregistered the watcher. At most one of the two is set.
    deregisteredByToken: uuid("deregistered_by_token").references(
      () => personalAccessTokens.id,
      { onDelete: "restrict" }
    ),
    // PAT that registered this watcher. Watcher-scoped ops (heartbeat, config,
    // events, upload-queue, update-check) require the same PAT. NULL for
    // pre-binding rows (claimed trust-on-first-use) and session registrations.
    // Revoking the token clears this column in the same transaction so a
    // replacement token can re-claim via TOFU. A binding to a revoked token
    // is also treated as no binding, to cover requests that raced the revoke.
    registeredByToken: uuid("registered_by_token").references(
      () => personalAccessTokens.id,
      { onDelete: "set null" }
    ),
  },
  (watcher) => [
    check(
      "watchers_one_deregisterer",
      sql`num_nonnulls(${watcher.deregisteredBy}, ${watcher.deregisteredByToken}) <= 1`
    ),
    // Partial unique index — at most one active watcher per instrument.
    // Doubles as the lookup index used by getWatcherList / findActiveWatcher.
    uniqueIndex("uq_watchers_active_instrument_id")
      .on(watcher.instrumentId)
      .where(sql`${watcher.deletedAt} is null`),
  ]
);

// Every change to a watcher's editable settings, from the web app or from
// the config file on the instrument PC. `watchers.config_yaml` still holds
// the watcher's own latest report; this table is the history and the queue
// of changes waiting for the watcher to pick up.
export const watcherConfigRevisions = pgTable(
  "watcher_config_revisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    watcherId: uuid("watcher_id")
      .notNull()
      .references(() => watchers.id),
    // Starts at 1 per watcher and goes up by 1 for each change.
    revision: integer("revision").notNull(),
    source: watcherConfigRevisionSourceEnum("source").notNull(),
    // Only the web-editable fields (`WatcherConfigSettings` in
    // `web/lib/api/watcher-config/settings.ts`), with YAML key names.
    settings: jsonb("settings").notNull(),
    status: watcherConfigRevisionStatusEnum("status").notNull(),
    // Why the watcher rejected the change, or why it was superseded.
    statusReason: text("status_reason"),
    // Who made the change. A `pc` revision records the watcher's token. At
    // most one of the two is set.
    createdBy: text("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    createdByToken: uuid("created_by_token").references(
      () => personalAccessTokens.id,
      { onDelete: "restrict" }
    ),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
    // When the status left `pending`.
    resolvedAt: timestamp("resolved_at", {
      withTimezone: true,
      mode: "date",
    }),
  },
  (revision) => [
    check(
      "watcher_config_revisions_one_creator",
      sql`num_nonnulls(${revision.createdBy}, ${revision.createdByToken}) <= 1`
    ),
    // Doubles as the lookup index for "latest revision" and the history list.
    unique("uq_watcher_config_revisions_watcher_revision").on(
      revision.watcherId,
      revision.revision
    ),
  ]
);

export const watcherHeartbeats = pgTable(
  "watcher_heartbeats",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    watcherId: uuid("watcher_id")
      .notNull()
      .references(() => watchers.id),
    // Client-reported timestamp.
    timestamp: timestamp("timestamp", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    // Status string from the heartbeat payload (e.g., `watching`, `stopping`).
    status: text("status").notNull(),
    // Included so heartbeat history is interpretable without joining the
    // watcher config.
    uploadMode: uploadModeEnum("upload_mode"),
    filesUploadedSinceLast: integer("files_uploaded_since_last").default(0),
    // Manual mode only.
    runsReportedSinceLast: integer("runs_reported_since_last").default(0),
    errorsSinceLast: integer("errors_since_last").default(0),
    uptimeSeconds: integer("uptime_seconds"),
    // Server-side receive time.
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
  },
  (heartbeat) => [
    index("idx_watcher_heartbeats_watcher_id_timestamp").on(
      heartbeat.watcherId,
      heartbeat.timestamp.desc()
    ),
  ]
);

export const watcherEvents = pgTable(
  "watcher_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    watcherId: uuid("watcher_id")
      .notNull()
      .references(() => watchers.id),
    eventType: watcherEventTypeEnum("event_type").notNull(),
    // Human-readable summary (e.g., "Uploaded 2026-03-26_experiment.xls to S3").
    message: text("message").notNull(),
    // Structured event data. Shape varies by event_type.
    details: jsonb("details"),
    // Set on an event that is a running total, such as the files deleted from
    // the instrument PC: it names what is counted, and the watcher has one row
    // for it. That row's message, details and `timestamp` change as the count
    // goes up (`lib/api/local-deletion/outcome-events.ts`). NULL for an event
    // that happened once.
    totalKey: text("total_key"),
    // Client-reported event time. For a running total, when it last went up.
    timestamp: timestamp("timestamp", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    // Server-side receive time.
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
  },
  (event) => [
    // Two requests that count at the same moment add to the same row.
    uniqueIndex("uq_watcher_events_watcher_id_total_key")
      .on(event.watcherId, event.totalKey)
      .where(sql`${event.totalKey} is not null`),
    index("idx_watcher_events_watcher_id_timestamp").on(
      event.watcherId,
      event.timestamp.desc()
    ),
    index("idx_watcher_events_watcher_id_event_type").on(
      event.watcherId,
      event.eventType
    ),
  ]
);

export const instrumentRuns = pgTable(
  "instrument_runs",
  {
    // Surrogate primary key. The natural key is (instrument_id, run_id).
    id: uuid("id").primaryKey().defaultRandom(),
    instrumentId: text("instrument_id")
      .notNull()
      .references(() => instruments.id),
    // The run identifier — derived by the Lambda function for auto-mode runs
    // (e.g., filename without extension), or by the watcher's run detection
    // logic for manual-mode runs (e.g., shared prefix, directory name).
    runId: text("run_id").notNull(),
    // How the run was created: `lambda` (auto-created when a file arrives in
    // S3 without a pre-existing run) or `watcher` (reported by the watcher).
    source: instrumentRunSourceEnum("source").notNull().default("lambda"),
    // Set when the run was reported by a watcher. NULL for Lambda-created runs.
    watcherId: uuid("watcher_id").references(() => watchers.id),
    // Run-level metadata, written via
    // PATCH /api/v1/instruments/:instrumentId/runs/:runId. Typically set by
    // the Lambda function after processing all files in a run. Stored as a
    // flat object; multi-valued properties use JSON arrays.
    metadata: jsonb("metadata").notNull().default({}),
    // When the run was first created (reported by watcher or auto-created by
    // Lambda) — i.e. when Data Hub learned about it.
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
    // When the run actually happened on the instrument PC, derived by the
    // watcher from the minimum file creation time (st_birthtime where
    // available, else mtime). NULL for Lambda-created runs and runs reported
    // by older watchers; the UI and list queries fall back to created_at.
    acquiredAt: timestamp("acquired_at", {
      withTimezone: true,
      mode: "date",
    }),
    updatedAt: timestamp("updated_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    // Soft-delete marker. NULL means active; non-NULL means deleted. Queries
    // should filter on this column to exclude deleted runs. Soft-delete is the
    // only delete mode in Data Hub — S3 objects and file rows are never
    // hard-deleted, so a soft-deleted run can always be restored.
    deletedAt: timestamp("deleted_at", {
      withTimezone: true,
      mode: "date",
    }),
    // Who soft-deleted this run, captured from the acting session/PAT user.
    // NULL while active, and stays NULL for runs deleted before this column
    // existed. `set null` on user deletion so removing a user never blocks on
    // historical deletions. Cleared again on restore.
    deletedBy: text("deleted_by").references(() => users.id, {
      onDelete: "set null",
    }),
    // Set instead of `deletedBy` when a personal access token deleted the
    // run. At most one of the two is set. Cleared again on restore.
    deletedByToken: uuid("deleted_by_token").references(
      () => personalAccessTokens.id,
      { onDelete: "restrict" }
    ),
    // The last version of the instrument's retention setting under which a dry
    // run counted this run among those with files it would delete, and among
    // those with files it wouldn't. They let the dry run's totals count each run
    // once.
    localWouldDeleteVersion: integer("local_would_delete_version"),
    localWouldKeepVersion: integer("local_would_keep_version"),
  },
  (run) => [
    check(
      "instrument_runs_one_deleter",
      sql`num_nonnulls(${run.deletedBy}, ${run.deletedByToken}) <= 1`
    ),
    unique("uq_instrument_runs_instrument_id_run_id").on(
      run.instrumentId,
      run.runId
    ),
    index("idx_instrument_runs_instrument_id_created_at").on(
      run.instrumentId,
      run.createdAt.desc()
    ),
    index("idx_instrument_runs_active")
      .on(run.instrumentId, run.createdAt.desc())
      .where(sql`${run.deletedAt} is null`),
    // Supports the default list sort/filter on coalesce(acquired_at,
    // created_at). Expression must match the buildRunListQuery sort key.
    index("idx_instrument_runs_active_acquired_at")
      .on(
        run.instrumentId,
        sql`coalesce(${run.acquiredAt}, ${run.createdAt}) desc`
      )
      .where(sql`${run.deletedAt} is null`),
    index("idx_instrument_runs_metadata_gin").using("gin", run.metadata),
    // Trigram GIN index backing the case-insensitive `ilike '%…%'` run-id
    // match in global search (and the dashboard run search). Requires the
    // `pg_trgm` extension (created in migration 0029). Without it these
    // substring scans are sequential.
    index("idx_instrument_runs_run_id_trgm").using(
      "gin",
      sql`${run.runId} gin_trgm_ops`
    ),
  ]
);

export const files = pgTable(
  "files",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    instrumentRunId: uuid("instrument_run_id")
      .notNull()
      .references(() => instrumentRuns.id),
    // Path relative to the watcher's watch directory (e.g.,
    // `20260325_data_file_1.csv` or `20260325_testing/data_file_1.csv`). For
    // Lambda-created files this is set to `filename` so both writers dedup
    // against the same `(instrument_run_id, relative_path)` partial unique
    // index, which covers active rows whose file is on the instrument PC. A
    // dismissed row, or one whose file is gone from the PC (`local_state`),
    // keeps its path while a different file reported there gets a row of its
    // own. May be NULL for very old rows predating that contract.
    relativePath: text("relative_path"),
    // NULL until the file is uploaded to S3.
    s3Bucket: text("s3_bucket"),
    // NULL until the file is uploaded to S3.
    s3Key: text("s3_key"),
    // Stored name, also used in the S3 key. A 1.1.0 watcher reporting the
    // same name from another folder gets a `~<hash>` suffix, and so does a
    // different file at the path of one that is gone from the instrument PC.
    filename: text("filename").notNull(),
    // MIME type.
    contentType: text("content_type"),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    // Set while a multipart upload is in progress. Cleared when the upload
    // finishes or is cancelled. A new request for the same file aborts this
    // id first so an older upload cannot become the current object version.
    multipartUploadId: text("multipart_upload_id"),
    // Distinguishes raw uploads from Lambda-generated artifacts.
    category: fileCategoryEnum("category").notNull().default("raw"),
    // detected → upload_requested → uploaded → processing → completed | failed
    // A file the watcher gives up on goes to `upload_failed` instead of
    // `uploaded`, and a new request moves it back to `upload_requested`.
    // Reprocessing goes through `queued`: a reprocess request marks the file
    // `queued`, and the dispatcher in `lib/api/file-reprocessing.ts` moves it
    // to `processing` once fewer than the concurrency limit are in flight.
    status: fileStatusEnum("status").notNull().default("detected"),
    // Instrument-specific key-value metadata extracted by the Lambda function
    // from this file. Stored as a flat object; multi-valued properties use
    // JSON arrays.
    metadata: jsonb("metadata").notNull().default({}),
    // Human-readable error: why processing failed (status = 'failed') or why
    // the watcher gave up on the upload (status = 'upload_failed'). NULL
    // otherwise.
    errorMessage: text("error_message"),
    // Why the watcher gave up on the file. Set exactly when status =
    // 'upload_failed' (the `files_upload_failure_matches_status` check).
    uploadFailureReason: uploadFailureReasonEnum("upload_failure_reason"),
    // When the server marked the file `upload_failed`.
    uploadFailedAt: timestamp("upload_failed_at", {
      withTimezone: true,
      mode: "date",
    }),
    // When the watcher first detected this file on the local filesystem. NULL
    // for Lambda-created files.
    detectedAt: timestamp("detected_at", {
      withTimezone: true,
      mode: "date",
    }),
    // When a user requested upload of this file via the web UI. NULL for
    // auto-mode and Lambda-created files.
    uploadRequestedAt: timestamp("upload_requested_at", {
      withTimezone: true,
      mode: "date",
    }),
    // Who made the current upload request: the signed-in user, the owner of
    // the personal access token, or the MCP user. Set and cleared together
    // with `upload_requested_at`, and used to tell that person if it fails.
    uploadRequestedBy: text("upload_requested_by").references(() => users.id, {
      onDelete: "set null",
    }),
    // Set when a watcher reports the file and says it will upload it itself
    // (auto mode, watcher 1.4.5 and later). Such a file reads "Waiting to
    // upload" rather than "Not uploaded". Cleared when the file uploads or
    // fails, and by every path that cancels upload requests.
    autoUploadExpectedAt: timestamp("auto_upload_expected_at", {
      withTimezone: true,
      mode: "date",
    }),
    // When the file was confirmed uploaded to S3. For Lambda-created files,
    // equals created_at.
    uploadedAt: timestamp("uploaded_at", {
      withTimezone: true,
      mode: "date",
    }),
    // When the Lambda function finished processing this file (regardless of
    // success or failure).
    processedAt: timestamp("processed_at", {
      withTimezone: true,
      mode: "date",
    }),
    // Set every time the file enters `processing`. Together with the Lambda's
    // 900s hard limit this tells in-flight work from a processor that died
    // without reporting back. NULL predates the column and counts as stalled.
    processingStartedAt: timestamp("processing_started_at", {
      withTimezone: true,
      mode: "date",
    }),
    // When a reprocess request put the file in the queue. The dispatcher
    // starts the oldest `queued_at` first. Set while status = 'queued', NULL
    // otherwise.
    queuedAt: timestamp("queued_at", {
      withTimezone: true,
      mode: "date",
    }),
    // Names the start that the reprocess dispatcher made. The dispatcher sets
    // a fresh ID when it moves a file from `queued` to `processing`, and its
    // own later writes to the file match on that ID. The Lambda's own
    // processing -> processing update keeps it. Every other change of the
    // file's start clears it: a start from an S3 upload, a final status, a new
    // reprocess request, a cancel, and a requeue. NULL means the dispatcher
    // did not start the file's current run of processing.
    dispatchId: uuid("dispatch_id"),
    // How many times the dispatcher has put this file back in the queue after
    // its start stalled. The reprocess-queue cron does that once. A manual
    // reprocess resets the count.
    stallRequeues: smallint("stall_requeues").notNull().default(0),
    // On-disk creation time of the file, reported by the watcher
    // (st_birthtime where available, else st_mtime). NULL for
    // Lambda-created files and rows predating this column.
    fileCreatedAt: timestamp("file_created_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
    // Per-file soft-delete. NULL means active. A deleted file keeps its row,
    // its S3 object and its name, and a restore clears this column again.
    deletedAt: timestamp("deleted_at", {
      withTimezone: true,
      mode: "date",
    }),
    // Who deleted the file: the signed-in user. NULL while active, and for a
    // file deleted before this column existed or by a caller with no user.
    // `set null` on user deletion so removing a user never blocks on history.
    // Cleared again on restore.
    deletedBy: text("deleted_by").references(() => users.id, {
      onDelete: "set null",
    }),
    // Set instead of `deletedBy` when a personal access token deleted the
    // file. At most one of the two is set (`files_one_deleter`). Cleared
    // again on restore.
    deletedByToken: uuid("deleted_by_token").references(
      () => personalAccessTokens.id,
      { onDelete: "restrict" }
    ),
    // The raw file this processed file was made from, set by the Lambda when
    // it registers the output. Deleting a raw file offers its linked files
    // through this column. NULL for raw files, for outputs that more than one
    // raw file can write (qPCR's, named for the run), and for a processed file
    // that no single raw file could be matched to.
    // `set null` because file rows are never hard-deleted, so this only fires
    // if one is removed by hand.
    sourceFileId: bigint("source_file_id", { mode: "number" }).references(
      (): AnyPgColumn => files.id,
      { onDelete: "set null" }
    ),
    // The watch folder the uploaded bytes were read from, as the watcher gave
    // it with its upload request. Stored in the form `normalizeWatchPath`
    // returns (`localFolderFrom` in `lib/api/local-deletion/local-folder.ts`),
    // so two folders are the same when the text is equal. NULL means unknown.
    localFolder: text("local_folder"),
    // What happened to the copy on the instrument PC. NULL means nobody has
    // checked since the file was last reported, so it doesn't promise that the
    // file is there. A `deleted` or `not_found` file is gone from the PC and
    // holds its path only against the same file (`run-file-identity.ts`). It is
    // still an active file in Data Hub, with its name and its S3 object.
    localState: fileLocalStateEnum("local_state"),
    // Why the file was left on the PC. Set exactly when `local_state` is `kept`.
    localKeptReason: fileLocalKeptReasonEnum("local_kept_reason"),
    // When `local_state` or its reason last changed, including back to NULL
    // because the same file was found on the PC again.
    localStateAt: timestamp("local_state_at", {
      withTimezone: true,
      mode: "date",
    }),
    // When a `kept` file may be tried again: a day after the last try. NULL means
    // that only a new version of the retention setting gives it another try.
    localRetryAfter: timestamp("local_retry_after", {
      withTimezone: true,
      mode: "date",
    }),
    // When the server last told the watcher to delete the copy on the PC.
    // Cleared when the same file is found there again.
    localConfirmedAt: timestamp("local_confirmed_at", {
      withTimezone: true,
      mode: "date",
    }),
    // The version of the instrument's retention setting under which a dry run
    // last checked the file, or under which it was `kept` with no
    // `local_retry_after`. The file isn't listed again under that version.
    localCheckedVersion: integer("local_checked_version"),
  },
  (file) => [
    check(
      "files_one_deleter",
      sql`num_nonnulls(${file.deletedBy}, ${file.deletedByToken}) <= 1`
    ),
    // Finds the processed files made from a raw file. Raw files have no
    // source, so the index covers only the rows that do.
    index("idx_files_source_file_id")
      .on(file.sourceFileId)
      .where(sql`${file.sourceFileId} is not null`),
    // Paths are unique within a run among the active rows whose file is on the
    // instrument PC. A dismissed file (`deleted_at` set) gives up its path, and
    // so does one that is gone from the PC, so a different file that a watcher
    // later finds there can be stored. `onPcSql` in
    // `lib/api/local-deletion/local-state.ts` is the same rule for queries. The
    // null check is needed: `not in` is null for a null state, and an index
    // leaves out a row whose condition is null.
    uniqueIndex("uq_files_on_pc_instrument_run_id_relative_path")
      .on(file.instrumentRunId, file.relativePath)
      .where(
        sql`${file.relativePath} is not null and ${file.deletedAt} is null and (${file.localState} is null or ${file.localState} not in ('deleted', 'not_found'))`
      ),
    // Shared dedup key between watcher and Lambda writers: filenames are
    // unique per active row within a run. That includes a row whose file is
    // gone from the instrument PC, because its S3 key is built from the name.
    // The watcher's request-upload-url
    // already keys lookups on (instrument_run_id, filename); this index
    // enforces uniqueness so the Lambda path cannot insert a parallel row
    // when the watcher has already reported a detected file.
    uniqueIndex("uq_files_active_instrument_run_id_filename")
      .on(file.instrumentRunId, file.filename)
      .where(sql`${file.deletedAt} is null`),
    uniqueIndex("uq_files_s3_key")
      .on(file.s3Key)
      .where(sql`${file.s3Key} is not null`),
    index("idx_files_instrument_run_id").on(file.instrumentRunId),
    index("idx_files_status_instrument_run_id").on(
      file.status,
      file.instrumentRunId
    ),
    // NOTE: A non-unique partial index on (instrument_run_id) WHERE
    // deleted_at IS NULL was previously named `idx_files_active`. It was
    // dropped in migration 0012 because the leading column of
    // `uq_files_active_instrument_run_id_filename` (same predicate) covers
    // the same lookup pattern.
    index("idx_files_upload_queue")
      .on(file.uploadRequestedAt)
      .where(
        sql`${file.uploadRequestedAt} is not null and ${file.uploadedAt} is null and ${file.deletedAt} is null`
      ),
    index("idx_files_metadata_gin").using("gin", file.metadata),
    // Files a watcher said it will upload. Few rows at any time, so the
    // manual-mode heartbeat that clears the mark (`clearAutoUploadMarks`)
    // stays cheap on instruments with many files.
    index("idx_files_auto_upload_expected")
      .on(file.instrumentRunId)
      .where(sql`${file.autoUploadExpectedAt} is not null`),
    // The files a watcher may be asked to delete from its PC, for the list it
    // asks for every minute (`listFilesToCheck` in
    // `lib/api/local-deletion/listing.ts`). A file leaves the index once it is
    // gone from the PC. The folder and the checked version are columns of it, so
    // files left in an earlier watch folder, and files a dry run has been through
    // or that were kept until the setting changes, are skipped without being
    // read.
    index("idx_files_local_copies")
      .on(
        file.instrumentRunId,
        file.localFolder,
        sql`coalesce(${file.localCheckedVersion}, 0)`
      )
      .where(
        sql`${file.localFolder} is not null and (${file.localState} is null or ${file.localState} = 'kept')`
      ),
    // Files that aren't uploaded yet, by path in lower case. A copy on the PC
    // isn't deleted while another file record for its path still needs it
    // (`waitingUploadAtPathSql` in `lib/api/local-deletion/conditions.ts`).
    index("idx_files_waiting_upload_path")
      .on(sql`lower(${file.relativePath})`)
      .where(
        sql`${file.status} in ('detected', 'upload_requested', 'upload_failed') and ${file.deletedAt} is null`
      ),
    // The upload-failure columns are set exactly when the file is
    // `upload_failed`. The status is compared as text so the migration that
    // adds the enum value can add this check in the same transaction.
    check(
      "files_upload_failure_matches_status",
      sql`(${file.status}::text = 'upload_failed') = (${file.uploadFailureReason} is not null and ${file.uploadFailedAt} is not null)`
    ),
    // Only a file that isn't uploaded yet can be waiting for an auto upload.
    check(
      "files_auto_upload_mark_before_upload",
      sql`${file.autoUploadExpectedAt} is null or ${file.status}::text in ('detected', 'upload_requested')`
    ),
    // A requester belongs to a request.
    check(
      "files_upload_requester_has_request",
      sql`${file.uploadRequestedBy} is null or ${file.uploadRequestedAt} is not null`
    ),
    // A reason belongs to a `kept` file, and every `kept` file has one. These
    // compare with `is not distinct from`, because a check whose result is null
    // passes.
    check(
      "files_local_kept_reason_matches_state",
      sql`(${file.localState} is not distinct from 'kept') = (${file.localKeptReason} is not null)`
    ),
    check(
      "files_local_state_has_time",
      sql`${file.localState} is null or ${file.localStateAt} is not null`
    ),
    // Only a file that was left on the PC is tried again.
    check(
      "files_local_retry_is_for_kept",
      sql`${file.localRetryAfter} is null or ${file.localState} is not distinct from 'kept'`
    ),
    // Trigram GIN index backing the case-insensitive `ilike '%…%'` filename
    // match used by global search and the per-run files table. Scoped to
    // active rows since both callers filter out soft-deleted files. Requires
    // the `pg_trgm` extension (created in migration 0029).
    index("idx_files_filename_trgm")
      .using("gin", sql`${file.filename} gin_trgm_ops`)
      .where(sql`${file.deletedAt} is null`),
  ]
);

// Markdown notes on a run, written by a person or a token. Any authenticated
// user can read and create comments; only the author may edit one. Delete is
// for the author or a signed-in admin, and the admin path is not pinned to the
// author in SQL (it checks the admin flag instead).
// Soft-delete via `deletedAt` matches the run/file model so historical
// comments aren't lost. `editedAt` is set on body edits so the UI can
// label edited comments without a separate audit table.
export const runComments = pgTable(
  "run_comments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    runId: uuid("run_id")
      .notNull()
      .references(() => instrumentRuns.id, { onDelete: "cascade" }),
    // Author. Exactly one of `userId` and `tokenId` is set: a person, or a
    // personal access token that posted through the API. Comments stay with
    // the user (`cascade`) because the author check requires one of the two.
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    tokenId: uuid("token_id").references(() => personalAccessTokens.id, {
      onDelete: "restrict",
    }),
    // Markdown source. Length-capped at the route layer (10 000 chars) as a
    // cheap guard against abuse; no DB-side limit so we can raise it later
    // without a migration.
    body: text("body").notNull(),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    // Distinct from updatedAt so we can render an "edited" affordance only
    // for body changes (a future column-level edit wouldn't trip this).
    editedAt: timestamp("edited_at", {
      withTimezone: true,
      mode: "date",
    }),
    deletedAt: timestamp("deleted_at", {
      withTimezone: true,
      mode: "date",
    }),
    // The person who deleted the comment: its author, or an admin removing
    // someone else's. NULL while active, and for comments deleted before this
    // column existed. An empty `deleted_by` on a deleted comment written by a
    // token means the token deleted it: only the token or an admin can, and
    // admin deletes are recorded. `set null` on user deletion so removing a
    // user never blocks on history.
    deletedBy: text("deleted_by").references(() => users.id, {
      onDelete: "set null",
    }),
  },
  (comment) => [
    check(
      "run_comments_one_author",
      sql`num_nonnulls(${comment.userId}, ${comment.tokenId}) = 1`
    ),
    index("idx_run_comments_run_id_created_at").on(
      comment.runId,
      comment.createdAt.desc()
    ),
    index("idx_run_comments_user_id").on(comment.userId),
    // The cross-run feed orders every active comment by recency. The
    // per-run index above can't serve that scan.
    index("idx_run_comments_created_at_active")
      .on(comment.createdAt.desc(), comment.id.desc())
      .where(sql`${comment.deletedAt} is null`),
    // Trigram GIN index backing global-search `ilike '%…%'` on comment bodies.
    // Scoped to active rows; requires `pg_trgm` (created in migration 0029).
    index("idx_run_comments_body_trgm")
      .using("gin", sql`${comment.body} gin_trgm_ops`)
      .where(sql`${comment.deletedAt} is null`),
  ]
);

// Cached run-archive zip builds. Producers (Vercel route + Lambda callback)
// share rows on the partial unique `(instrument_run_id, fingerprint)` index
// while a build is in flight, so two simultaneous "Download all" clicks
// attach to the same job and only invoke the Lambda once. The fingerprint
// is sha256 over the sorted `(file_id, s3_key)` pairs the archive will
// contain, so adding/removing a file produces a fresh job + fresh cached
// object instead of accidentally serving a stale zip.
export const archiveJobs = pgTable(
  "archive_jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    instrumentRunId: uuid("instrument_run_id")
      .notNull()
      .references(() => instrumentRuns.id, { onDelete: "cascade" }),
    fingerprint: text("fingerprint").notNull(),
    archiveBucket: text("archive_bucket"),
    archiveKey: text("archive_key"),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    status: archiveJobStatusEnum("status").notNull().default("pending"),
    errorMessage: text("error_message"),
    // The user who triggered the build, if invoked via session auth. NULL
    // for token-authenticated callers (MCP, watcher, etc).
    createdBy: text("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    // Set instead of `createdBy` when a personal access token triggered the
    // build. At most one of the two is set.
    createdByToken: uuid("created_by_token").references(
      () => personalAccessTokens.id,
      { onDelete: "restrict" }
    ),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
    completedAt: timestamp("completed_at", {
      withTimezone: true,
      mode: "date",
    }),
  },
  (job) => [
    check(
      "archive_jobs_one_creator",
      sql`num_nonnulls(${job.createdBy}, ${job.createdByToken}) <= 1`
    ),
    // At most one in-flight job per (run, fingerprint). Concurrent callers
    // ON CONFLICT DO NOTHING and then SELECT the existing row.
    uniqueIndex("uq_archive_jobs_inflight")
      .on(job.instrumentRunId, job.fingerprint)
      .where(sql`${job.status} in ('pending', 'building')`),
    // Lookup path used by the route's cache check (find an existing ready
    // archive without hitting S3).
    index("idx_archive_jobs_run_fingerprint_status").on(
      job.instrumentRunId,
      job.fingerprint,
      job.status
    ),
  ]
);

// Notification trigger taxonomy. `run_created` fires once per newly-created
// run for every user who has an enabled per-instrument subscription;
// `comment_attributed` and `comment_participated` fire on a new comment for
// run attributees and prior commenters respectively. The `attributed`
// variant takes precedence when a single recipient qualifies under both
// rules so the popover doesn't show the same comment twice. `generic` rows
// are free-text messages posted by integrations via the dispatch endpoint.
// `feedback_submitted` and `feedback_updated` are also anchor-less (`runId`
// NULL). Their `feedbackId` is the Linear issue id. `instrument_offline` and
// `instrument_back_online` go to an instrument's subscribers when its badge has
// been Offline for 30 minutes, and when it's Online again. They carry
// `instrumentId` instead of a run.
export const notificationTypeEnum = pgEnum("notification_type", [
  "run_created",
  "comment_attributed",
  "comment_participated",
  "generic",
  "feedback_submitted",
  "feedback_updated",
  "upload_failed",
  "instrument_offline",
  "instrument_back_online",
]);

// One row per user holding the global notification toggles. Created on
// first *write* (via the upsert in `notifications.updatePreferences`);
// readers fall back to `DEFAULT_PREFERENCES` when no row exists so the
// settings form can always render concrete values without a write-path
// query.
export const notificationPreferences = pgTable("notification_preferences", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  // In-app delivery: mute for new-run notifications. When true, suppresses
  // every `run_created` notification in the bell regardless of the user's
  // `instrument_notification_subscriptions` rows. It doesn't touch offline
  // alerts, Slack, or comment notifications, which have their own toggles.
  runsAllMuted: boolean("runs_all_muted").notNull().default(false),
  // Receive an in-app notification when someone comments on a run the user is
  // attributed to (via `run_attributions`).
  commentsAttributedEnabled: boolean("comments_attributed_enabled")
    .notNull()
    .default(true),
  // Receive an in-app notification when someone comments on a run the user has
  // previously commented on (excluding the user's own follow-ups).
  commentsParticipatedEnabled: boolean("comments_participated_enabled")
    .notNull()
    .default(true),
  // Receive in-app `generic` notifications posted by integrations via the
  // dispatch endpoint. Defaults on: unlike the run/comment triggers these
  // are always addressed to the recipient, so they're expected to be
  // low-volume.
  genericEnabled: boolean("generic_enabled").notNull().default(true),
  // Slack delivery toggles — independent of the in-app toggles above so a
  // user can receive a notification type via Slack only, in-app only, both,
  // or neither. All default false; connecting Slack (via OAuth) flips them to
  // true as the opt-in signal.
  slackRunsEnabled: boolean("slack_runs_enabled").notNull().default(false),
  slackCommentsAttributedEnabled: boolean("slack_comments_attributed_enabled")
    .notNull()
    .default(false),
  slackCommentsParticipatedEnabled: boolean(
    "slack_comments_participated_enabled"
  )
    .notNull()
    .default(false),
  slackGenericEnabled: boolean("slack_generic_enabled")
    .notNull()
    .default(false),
  // In-app: admins hear about new feedback; reporters hear when theirs is
  // resolved or declined. Both default on. Slack counterparts default off
  // until the user connects Slack.
  feedbackSubmittedEnabled: boolean("feedback_submitted_enabled")
    .notNull()
    .default(true),
  feedbackUpdatedEnabled: boolean("feedback_updated_enabled")
    .notNull()
    .default(true),
  slackFeedbackSubmittedEnabled: boolean("slack_feedback_submitted_enabled")
    .notNull()
    .default(false),
  slackFeedbackUpdatedEnabled: boolean("slack_feedback_updated_enabled")
    .notNull()
    .default(false),
  // Files the user requested couldn't upload (the watcher gave up on them).
  // In-app defaults on. Slack defaults off like the other Slack toggles until
  // the user connects Slack; migration 0068 turned it on for users who had
  // already connected.
  uploadFailedEnabled: boolean("upload_failed_enabled").notNull().default(true),
  slackUploadFailedEnabled: boolean("slack_upload_failed_enabled")
    .notNull()
    .default(false),
  // An instrument the user subscribes to has been Offline for 30 minutes, or
  // is back Online after that. One pair covers both messages. In-app defaults
  // on. Slack defaults off until the user connects Slack; migration 0069
  // turned it on for users who had already connected.
  instrumentOfflineEnabled: boolean("instrument_offline_enabled")
    .notNull()
    .default(true),
  slackInstrumentOfflineEnabled: boolean("slack_instrument_offline_enabled")
    .notNull()
    .default(false),
  updatedAt: timestamp("updated_at", {
    withTimezone: true,
    mode: "date",
  })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

// Per-(user, instrument) opt-in: subscribers hear about the instrument's new
// runs (`run_created`) and its outages (`instrument_offline`,
// `instrument_back_online`). Absence of a row is treated as "unsubscribed"; the
// row is kept around even when disabled so toggling off doesn't lose the
// user's prior interest history.
export const instrumentNotificationSubscriptions = pgTable(
  "instrument_notification_subscriptions",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    instrumentId: text("instrument_id")
      .notNull()
      .references(() => instruments.id, { onDelete: "cascade" }),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (sub) => [
    primaryKey({ columns: [sub.userId, sub.instrumentId] }),
    // Settings page lists every subscription for the current user; this
    // index keeps that lookup index-only.
    index("idx_instrument_notification_subscriptions_user_id").on(sub.userId),
  ]
);

// The offline-alert job's memory of each instrument's current outage, since
// the badge itself is derived on every read and never stored. No row: the
// instrument isn't Offline, or the job hasn't seen it yet. A row without
// `alertedAt`: the job first saw it Offline at `offlineSince` and is waiting
// out 30 minutes. A row with `alertedAt`: subscribers were told, and the job
// tells them again when the badge is Online. `stepOfflineAlert` in
// `lib/instruments/offline-alerts.ts` holds the rules.
export const instrumentOfflineAlerts = pgTable("instrument_offline_alerts", {
  instrumentId: text("instrument_id")
    .primaryKey()
    .references(() => instruments.id, { onDelete: "cascade" }),
  offlineSince: timestamp("offline_since", {
    withTimezone: true,
    mode: "date",
  }).notNull(),
  alertedAt: timestamp("alerted_at", {
    withTimezone: true,
    mode: "date",
  }),
});

// Delivered in-app notifications, one row per (recipient, event). Read
// state lives on the row via `readAt` so unread counts are a single
// indexed query — the `idx_notifications_user_id_unread` partial index
// drops the `read_at is null` filter into the index itself for the hot
// bell-badge path.
export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Recipient. The actor (who caused the notification) is stored
    // separately as `actorUserId` and may be NULL for system-originated
    // events like `run_created`.
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    type: notificationTypeEnum("type").notNull(),
    // The run the notification refers to; cascade on delete so soft- or
    // hard-deleted runs don't leave orphan rows in the popover. (Runs are
    // soft-deleted in practice, but the FK protects against accidental
    // hard delete in tests / future cleanups.) NULL for anchor-less types:
    // `generic`, `feedback_submitted`, `feedback_updated`, and the two
    // instrument types. Set for `upload_failed`: the run whose files couldn't
    // upload.
    runId: uuid("run_id").references(() => instrumentRuns.id, {
      onDelete: "cascade",
    }),
    // The instrument for `instrument_offline` and `instrument_back_online`.
    // NULL for every other type, which reach their instrument through the run.
    instrumentId: text("instrument_id").references(() => instruments.id, {
      onDelete: "cascade",
    }),
    // Linear issue id for feedback notifications. Not a foreign key: the
    // issue lives in Linear, not in this database.
    feedbackId: uuid("feedback_id"),
    // NULL for `run_created` and `generic`. Set for both comment trigger
    // types.
    commentId: uuid("comment_id").references(() => runComments.id, {
      onDelete: "cascade",
    }),
    // Caller-supplied message text for `generic` and feedback rows, the
    // count and reason for `upload_failed`, and the sentence for the two
    // instrument types; NULL for every other type, whose copy is derived from
    // type + actor at render time.
    body: text("body"),
    // The user whose action produced the notification. `set null` so a
    // deleted user doesn't take the recipient's history with them.
    actorUserId: text("actor_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    // Set instead of `actorUserId` when a personal access token produced the
    // notification (for example a generic message dispatched by an
    // integration). At most one of the two is set.
    actorTokenId: uuid("actor_token_id").references(
      () => personalAccessTokens.id,
      { onDelete: "restrict" }
    ),
    readAt: timestamp("read_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
  },
  (notification) => [
    check(
      "notifications_one_actor",
      sql`num_nonnulls(${notification.actorUserId}, ${notification.actorTokenId}) <= 1`
    ),
    index("idx_notifications_user_id_created_at").on(
      notification.userId,
      notification.createdAt.desc()
    ),
    // Partial index that backs the unread-count query (`select count(*)
    // from notifications where user_id = ? and read_at is null`) used on
    // every bell render. Indexing only unread rows keeps the index small
    // even after long retention.
    index("idx_notifications_user_id_unread")
      .on(notification.userId, notification.createdAt.desc())
      .where(sql`${notification.readAt} is null`),
  ]
);

// One row per user that has completed the "Connect to Slack" OAuth flow.
// Stores the Slack member ID so the bot can DM the user — no per-user access
// token is held (the bot acts under a shared `SLACK_BOT_TOKEN`). `revokedAt`
// is set when Slack reports a terminal error (token_revoked / user_not_found)
// so the UI can prompt reconnect without a polling call to Slack.
export const slackConnections = pgTable("slack_connections", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  slackUserId: text("slack_user_id").notNull(),
  slackTeamId: text("slack_team_id").notNull(),
  slackTeamName: text("slack_team_name"),
  connectedAt: timestamp("connected_at", {
    withTimezone: true,
    mode: "date",
  })
    .notNull()
    .defaultNow(),
  // Set to the timestamp when a `chat.postMessage` call returned a terminal
  // error indicating the connection is dead. Cleared on reconnect.
  revokedAt: timestamp("revoked_at", {
    withTimezone: true,
    mode: "date",
  }),
});

// Many-to-many link between users and runs: a user "claims" a run they
// personally performed. Attribution is self-service — users create and remove
// only their own row. Composite PK enforces one row per (run, user).
export const runAttributions = pgTable(
  "run_attributions",
  {
    runId: uuid("run_id")
      .notNull()
      .references(() => instrumentRuns.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
  },
  (attribution) => [
    primaryKey({ columns: [attribution.runId, attribution.userId] }),
    index("idx_run_attributions_run_id").on(attribution.runId),
    index("idx_run_attributions_user_id").on(attribution.userId),
  ]
);

// Lab notebooks: one row per notebook page (Notion, Benchling, Google Docs,
// or any other http or https page). A notebook groups the runs linked to it,
// across instruments. Any signed-in person, or a token with
// `notebooks:write`, can create, edit, delete, or restore one. Deleting sets
// `deleted_at` and keeps the run links, so restoring brings them back.
// The URL rules and limits live in `lib/notebook-links/url.ts`.
export const notebooks = pgTable(
  "notebooks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // The link as people open it, query string and fragment kept.
    url: text("url").notNull(),
    // Two links with the same key point to the same page, so only one
    // notebook, deleted or not, can hold a page. Built by `notebookUrlKey`;
    // rows must be recomputed if those rules change.
    urlKey: text("url_key").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    // The person responsible for the notebook. Optional; anyone can change it.
    ownerId: text("owner_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
    // Who created the notebook: a person, or a personal access token. At
    // most one is set; both are NULL once the person is deleted.
    createdBy: text("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    createdByToken: uuid("created_by_token").references(
      () => personalAccessTokens.id,
      { onDelete: "restrict" }
    ),
    updatedAt: timestamp("updated_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    // Who last changed the notebook. Set to the creator when it is created.
    updatedBy: text("updated_by").references(() => users.id, {
      onDelete: "set null",
    }),
    updatedByToken: uuid("updated_by_token").references(
      () => personalAccessTokens.id,
      { onDelete: "restrict" }
    ),
    deletedAt: timestamp("deleted_at", {
      withTimezone: true,
      mode: "date",
    }),
    deletedBy: text("deleted_by").references(() => users.id, {
      onDelete: "set null",
    }),
    deletedByToken: uuid("deleted_by_token").references(
      () => personalAccessTokens.id,
      { onDelete: "restrict" }
    ),
  },
  (notebook) => [
    check(
      "notebooks_one_creator",
      sql`num_nonnulls(${notebook.createdBy}, ${notebook.createdByToken}) <= 1`
    ),
    check(
      "notebooks_one_updater",
      sql`num_nonnulls(${notebook.updatedBy}, ${notebook.updatedByToken}) <= 1`
    ),
    check(
      "notebooks_one_deleter",
      sql`num_nonnulls(${notebook.deletedBy}, ${notebook.deletedByToken}) <= 1`
    ),
    unique("uq_notebooks_url_key").on(notebook.urlKey),
    index("idx_notebooks_owner_id").on(notebook.ownerId),
    // Trigram GIN indexes backing `ilike '%…%'` in search and the
    // Notebooks list. Require `pg_trgm` (created in migration 0029).
    index("idx_notebooks_name_trgm").using(
      "gin",
      sql`${notebook.name} gin_trgm_ops`
    ),
    index("idx_notebooks_url_key_trgm").using(
      "gin",
      sql`${notebook.urlKey} gin_trgm_ops`
    ),
  ]
);

// Which runs belong to which notebooks. A run can be in several notebooks and
// a notebook can hold runs from any instrument. Removing a run from a
// notebook deletes its row outright; there is no history to keep it for.
export const runNotebookLinks = pgTable(
  "run_notebook_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    runId: uuid("run_id")
      .notNull()
      .references(() => instrumentRuns.id, { onDelete: "cascade" }),
    notebookId: uuid("notebook_id")
      .notNull()
      .references(() => notebooks.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
    // Who added the run to the notebook: a person, or a personal access
    // token. At most one is set; both are NULL once the person is deleted.
    createdBy: text("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    createdByToken: uuid("created_by_token").references(
      () => personalAccessTokens.id,
      { onDelete: "restrict" }
    ),
  },
  (link) => [
    check(
      "run_notebook_links_one_creator",
      sql`num_nonnulls(${link.createdBy}, ${link.createdByToken}) <= 1`
    ),
    // Also serves per-run lookups and the has-notebook filter, through its
    // leading `run_id` column.
    unique("uq_run_notebook_links_run_id_notebook_id").on(
      link.runId,
      link.notebookId
    ),
    index("idx_run_notebook_links_notebook_id").on(link.notebookId),
  ]
);

// The Linear connection for feedback, owned by the feedback package. `updated_by`
// is a plain user ID there, with no foreign key to `users`.
// biome-ignore lint/performance/noBarrelFile: drizzle-kit reads this single schema entrypoint, which also re-exports the Better Auth tables below.
export {
  linearIntegrationConfig,
  linearWebhookDeliveries,
} from "@arcadiascience/app-feedback-toolkit/drizzle";
// Better Auth JWT + OAuth provider tables — regenerate via
// `npm run db:generate-auth-schema` (see `auth-schema.ts` header).
export {
  jwks,
  oauthAccessTokens,
  oauthClientAssertions,
  oauthClientResources,
  oauthClients,
  oauthConsents,
  oauthRefreshTokens,
  oauthResources,
} from "./auth-schema";
