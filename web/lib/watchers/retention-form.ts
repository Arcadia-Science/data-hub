// The rules and the words of the dialog that changes an instrument's local
// retention, apart from the dialog so they can be tested without a browser.
// Client-safe.

import type { z } from "zod";
import {
  apiErrorMessage,
  WATCHER_UPDATE_REQUIRED_REASON,
} from "@/lib/api/errors";
import {
  RETENTION_DAYS_RANGE,
  type RetentionMode,
} from "@/lib/api/local-deletion/policy-transitions";
import type { localRetentionPreview } from "@/lib/api/openapi/schemas/local-deletion";
import { formatBytes } from "@/lib/utils";
import { countOf } from "./local-retention";

/** The setting as it is saved. */
export interface SavedRetention {
  /** Null until someone turns retention on. */
  days: number | null;
  mode: RetentionMode;
}

/** What the dialog holds. The days are the text in the field. */
export interface RetentionForm {
  days: string;
  mode: RetentionMode;
}

/** The answer of `GET /instruments/:id/local-retention/preview`. */
export type RetentionPreview = z.infer<typeof localRetentionPreview>;

// What the days field starts from when nobody has set a number.
const DEFAULT_DAYS = 30;

export const DAYS_ERROR = `Enter a whole number from ${RETENTION_DAYS_RANGE.min} to ${RETENTION_DAYS_RANGE.max}.`;

/** What each mode does, under its name. */
export const RETENTION_MODE_DESCRIPTIONS: Record<RetentionMode, string> = {
  off: "Files stay on the instrument PC.",
  dry_run:
    "The watcher checks each file and counts what it would delete. Nothing is deleted.",
  delete:
    "The watcher permanently deletes each uploaded file once Data Hub has confirmed its own copy.",
};

/**
 * What the dialog opens with: the saved setting, or a dry run for an instrument
 * that has never had retention on. A watcher that can't delete keeps the saved
 * mode, because it can't be given a dry run either.
 */
export function initialRetentionForm(
  saved: SavedRetention,
  watcherCanDelete: boolean
): RetentionForm {
  const isFirstTime = saved.days === null && watcherCanDelete;
  return {
    days: String(saved.days ?? DEFAULT_DAYS),
    mode: isFirstTime ? "dry_run" : saved.mode,
  };
}

/** The number in the days field, or null when it isn't an allowed one. */
export function parseRetentionDays(raw: string): number | null {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) {
    return null;
  }
  const days = Number(text);
  return days >= RETENTION_DAYS_RANGE.min && days <= RETENTION_DAYS_RANGE.max
    ? days
    : null;
}

/**
 * Whether the form holds the setting the page loaded. The days don't matter in
 * Off.
 */
export function isSameRetention(
  form: RetentionForm,
  saved: SavedRetention
): boolean {
  return (
    form.mode === saved.mode &&
    (form.mode === "off" || parseRetentionDays(form.days) === saved.days)
  );
}

/**
 * What pressing the dialog's main button does: close it because Delete didn't
 * change, point at the days, ask for the second step that Delete needs, or
 * save.
 *
 * `saved` is what the page loaded, and someone else can have changed the setting
 * since. So Off and Dry run are saved even when they look unchanged: Delete may
 * be on by now. An unchanged Delete isn't, because that could turn it back on
 * without the second step.
 */
export function submitStep(
  form: RetentionForm,
  saved: SavedRetention,
  isConfirming: boolean
): "close" | "confirm" | "fix_days" | "save" {
  if (form.mode === "delete" && isSameRetention(form, saved)) {
    return "close";
  }
  if (form.mode !== "off" && parseRetentionDays(form.days) === null) {
    return "fix_days";
  }
  return form.mode === "delete" && !isConfirming ? "confirm" : "save";
}

export interface SaveFailure {
  /**
   * The watcher can't do the mode that was chosen. The dialog doesn't offer such
   * a mode, so the page it opened on is out of date.
   */
  isPageStale: boolean;
  message: string;
}

/** Why the setting wasn't saved, from the body of the refusal. */
export function readSaveFailure(body: unknown): SaveFailure {
  const { reason } =
    (body as { error?: { details?: { reason?: unknown } } } | null)?.error
      ?.details ?? {};
  return {
    isPageStale: reason === WATCHER_UPDATE_REQUIRED_REASON,
    message: apiErrorMessage(body, "Couldn't save. Try again."),
  };
}

/**
 * The preview in words: what is due right away, and which files of the same
 * quiet runs would stay, with the reason.
 */
export function describePreview(preview: RetentionPreview): {
  due: string;
  staying: string[];
} {
  const staying: string[] = [];
  if (preview.files_not_uploaded > 0) {
    staying.push(
      `${countOf(preview.files_not_uploaded, "file")} would stay because ${preview.files_not_uploaded === 1 ? "it isn't" : "they aren't"} uploaded.`
    );
  }
  // With no folder to compare with, every file counts as coming from another
  // one, which would say nothing.
  if (preview.watch_directory === null) {
    return {
      due: "The watcher hasn't reported its watch folder yet, so nothing is due.",
      staying,
    };
  }
  if (preview.files_folder_unknown > 0) {
    staying.push(
      `${countOf(preview.files_folder_unknown, "file")} would be skipped because Data Hub doesn't know which folder ${preview.files_folder_unknown === 1 ? "it" : "they"} came from.`
    );
  }
  if (preview.files_folder_changed > 0) {
    staying.push(
      `${countOf(preview.files_folder_changed, "file")} would be skipped because the watch folder has changed since the upload.`
    );
  }
  return {
    due:
      preview.files_due === 0
        ? "Nothing is due right away."
        : `${countOf(preview.runs_due, "run")} ${preview.runs_due === 1 ? "is" : "are"} due right away: ${countOf(preview.files_due, "file")}, ${formatBytes(preview.bytes_due)}.`,
    staying,
  };
}
