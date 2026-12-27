// The words for an instrument's local retention: what the modes are called, and
// why a file that was due wasn't deleted from the instrument PC. Shared by the
// server, which writes them into watcher events, and the web app. Client-safe:
// the schema import is type-only.

import type { files, instruments } from "@/lib/db/schema";
import { pluralize } from "./phrases";

type RetentionMode = (typeof instruments.$inferSelect)["localRetentionMode"];

export const RETENTION_MODE_LABELS: Record<RetentionMode, string> = {
  off: "Off",
  dry_run: "Dry run",
  delete: "Delete",
};

/** "Off", "Dry run after 30 days", "Delete after 1 day". */
export function describeRetention(
  mode: RetentionMode,
  days: number | null
): string {
  return mode === "off" || days === null
    ? RETENTION_MODE_LABELS[mode]
    : `${RETENTION_MODE_LABELS[mode]} after ${pluralize(days, "day")}`;
}

/**
 * Why a file that was due wasn't deleted from the PC, as the counts tell it. A
 * file counted as `s3_no_checksum` has the reason `s3_unverified` itself: S3
 * shows its object, without a checksum to compare the file with.
 */
export type NotDeletedReason =
  | NonNullable<(typeof files.$inferSelect)["localKeptReason"]>
  | "not_found"
  | "s3_no_checksum";

// Each reads after "Didn't delete 3 files of run X from the instrument PC: ",
// after "Kept on the PC: ", and after a number.
export const NOT_DELETED_SUMMARY: Record<NotDeletedReason, string> = {
  changed: "changed since the upload",
  locked: "open in another program",
  read_only: "marked read-only",
  unsafe_path: "path outside the watch folder or through a link",
  s3_unverified: "not confirmed by Data Hub",
  s3_no_checksum: "without a checksum in Data Hub to compare with",
  not_found: "not found on the PC",
};

/** "1 file", "1,240 files": these totals can be large. */
export function countOf(count: number, one: string): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : `${one}s`}`;
}

/**
 * The reasons of a group of files as one phrase: the reason alone when they
 * share it, otherwise each with its count, the most common first.
 */
export function summarizeNotDeleted(
  reasons: Partial<Record<NotDeletedReason, number>>
): string {
  const entries = (Object.keys(NOT_DELETED_SUMMARY) as NotDeletedReason[])
    .map((reason) => ({ count: reasons[reason] ?? 0, reason }))
    .filter(({ count }) => count > 0)
    .sort((a, b) => b.count - a.count);
  const [only] = entries;
  return entries.length === 1 && only
    ? NOT_DELETED_SUMMARY[only.reason]
    : entries
        .map(
          ({ count, reason }) =>
            `${count.toLocaleString("en-US")} ${NOT_DELETED_SUMMARY[reason]}`
        )
        .join(", ");
}
