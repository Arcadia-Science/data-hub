-- Drizzle runs every pending migration in one transaction, so locks taken here
-- are held until the end. Failing fast beats stalling the app behind a lock.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TYPE "public"."local_retention_mode" AS ENUM('off', 'dry_run', 'delete');--> statement-breakpoint
CREATE TYPE "public"."watcher_dry_run_reason" AS ENUM('environment');--> statement-breakpoint
ALTER TYPE "public"."watcher_event_type" ADD VALUE 'local_files_deleted';--> statement-breakpoint
ALTER TYPE "public"."watcher_event_type" ADD VALUE 'local_files_kept';--> statement-breakpoint
ALTER TYPE "public"."watcher_event_type" ADD VALUE 'local_retention_changed';--> statement-breakpoint
-- Indexes for the list a watcher asks for every minute and for the check before
-- each deletion. Both are partial. The first covers files with a known folder,
-- and no file has one until a watcher names it, so it starts out almost empty.
-- The second covers files that aren't uploaded yet. Each build reads the files
-- table once, and writes to the table wait until the transaction ends.
CREATE INDEX "idx_files_local_copies" ON "files" USING btree ("instrument_run_id","local_folder",coalesce("local_checked_version", 0)) WHERE "files"."local_folder" is not null and ("files"."local_state" is null or "files"."local_retry_after" is not null);--> statement-breakpoint
CREATE INDEX "idx_files_waiting_upload_path" ON "files" USING btree (lower("relative_path")) WHERE "files"."status" in ('detected', 'upload_requested', 'upload_failed') and "files"."deleted_at" is null;--> statement-breakpoint
-- Names a running total among a watcher's events, so each has one row. Every
-- existing event is NULL here, so the index starts out empty. Its build reads
-- the table once, and the lock that adding the column takes makes reads and
-- writes of watcher_events wait for it.
ALTER TABLE "watcher_events" ADD COLUMN "total_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_watcher_events_watcher_id_total_key" ON "watcher_events" USING btree ("watcher_id","total_key") WHERE "watcher_events"."total_key" is not null;--> statement-breakpoint
-- Which runs a dry run has counted. New columns with no default are a catalog
-- change.
ALTER TABLE "instrument_runs" ADD COLUMN "local_would_delete_version" integer;--> statement-breakpoint
ALTER TABLE "instrument_runs" ADD COLUMN "local_would_keep_version" integer;--> statement-breakpoint
-- An instrument's retention setting, off for every instrument. A constant
-- default is a catalog change, so the table is not rewritten, and the table is
-- small enough to check the constraints at once.
ALTER TABLE "instruments" ADD COLUMN "local_retention_mode" "local_retention_mode" DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE "instruments" ADD COLUMN "local_retention_days" smallint;--> statement-breakpoint
ALTER TABLE "instruments" ADD COLUMN "local_retention_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "instruments" ADD COLUMN "local_retention_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "instruments" ADD COLUMN "local_retention_updated_by" text;--> statement-breakpoint
ALTER TABLE "instruments" ADD COLUMN "local_retention_updated_by_token" uuid;--> statement-breakpoint
ALTER TABLE "instruments" ADD COLUMN "local_folder_backfilled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "instruments" ADD CONSTRAINT "instruments_one_local_retention_updater" CHECK (num_nonnulls("instruments"."local_retention_updated_by", "instruments"."local_retention_updated_by_token") <= 1);--> statement-breakpoint
ALTER TABLE "instruments" ADD CONSTRAINT "instruments_local_retention_days_in_range" CHECK ("instruments"."local_retention_days" is null or "instruments"."local_retention_days" between 1 and 365);--> statement-breakpoint
ALTER TABLE "instruments" ADD CONSTRAINT "instruments_local_retention_on_has_days" CHECK ("instruments"."local_retention_mode" = 'off' or "instruments"."local_retention_days" is not null);--> statement-breakpoint
ALTER TABLE "watchers" ADD COLUMN "local_dry_run_reason" "watcher_dry_run_reason";--> statement-breakpoint
-- Last, because these are the only statements that lock the "user" and
-- "personal_access_tokens" tables.
ALTER TABLE "instruments" ADD CONSTRAINT "instruments_local_retention_updated_by_user_id_fk" FOREIGN KEY ("local_retention_updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instruments" ADD CONSTRAINT "instruments_local_retention_updated_by_token_personal_access_tokens_id_fk" FOREIGN KEY ("local_retention_updated_by_token") REFERENCES "public"."personal_access_tokens"("id") ON DELETE restrict ON UPDATE no action;
