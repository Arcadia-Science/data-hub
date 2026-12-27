-- Drizzle runs every pending migration in one transaction, so locks taken here
-- are held until the end. Failing fast beats stalling the app behind a lock.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TYPE "public"."file_local_kept_reason" AS ENUM('changed', 'locked', 'read_only', 'unsafe_path', 's3_unverified');--> statement-breakpoint
CREATE TYPE "public"."file_local_state" AS ENUM('deleted', 'not_found', 'kept');--> statement-breakpoint
-- What happened to the copy of a file on the instrument PC. A new column with
-- no default is a catalog change, so the table is not rewritten.
ALTER TABLE "files" ADD COLUMN "local_folder" text;--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "local_state" "file_local_state";--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "local_kept_reason" "file_local_kept_reason";--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "local_state_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "local_retry_after" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "local_confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "local_checked_version" integer;--> statement-breakpoint
-- The new columns are all NULL, so there is nothing to check yet. Adding these
-- constraints NOT VALID skips a scan of the large files table while the lock
-- is held. New rows are still checked. A later, separate deploy validates them.
ALTER TABLE "files" ADD CONSTRAINT "files_local_kept_reason_matches_state" CHECK (("files"."local_state" is not distinct from 'kept') = ("files"."local_kept_reason" is not null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_local_state_has_time" CHECK ("files"."local_state" is null or "files"."local_state_at" is not null) NOT VALID;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_local_retry_is_for_kept" CHECK ("files"."local_retry_after" is null or "files"."local_state" is not distinct from 'kept') NOT VALID;--> statement-breakpoint
-- A file that is gone from the instrument PC no longer holds its path. The
-- unique index on a file's path within a run leaves it out, as it leaves out a
-- dismissed file, so a different file found at that path can be stored. The
-- new index covers the same rows as the old one today, because every
-- local_state is NULL, so existing data always fits it.
-- The new index is built before the old one is dropped, so the paths are never
-- without one. Its condition reads a column added above, so it can't be built
-- before the lock that adding the column takes: reads and writes of files wait
-- for the build, which reads the table once.
CREATE UNIQUE INDEX "uq_files_on_pc_instrument_run_id_relative_path" ON "files" USING btree ("instrument_run_id","relative_path") WHERE "files"."relative_path" is not null and "files"."deleted_at" is null and ("files"."local_state" is null or "files"."local_state" not in ('deleted', 'not_found'));--> statement-breakpoint
DROP INDEX "uq_files_active_instrument_run_id_relative_path";--> statement-breakpoint
-- Last, because this is the only statement that locks the watchers table.
ALTER TABLE "watchers" ADD COLUMN "running_watch_directory" text;
