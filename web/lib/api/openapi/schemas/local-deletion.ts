import { z } from "zod";
import {
  FILE_LOCAL_COPY,
  RUN_LOCAL_COPY,
} from "@/lib/api/local-deletion/descriptions";
import { NO_GO_REASONS } from "@/lib/api/local-deletion/no-go-reasons";
import {
  RETENTION_DAYS_RANGE,
  RETENTION_MODES,
} from "@/lib/api/local-deletion/policy-transitions";
import { KEPT_REASONS_BY_EVENT } from "@/lib/api/local-deletion/transitions";
import {
  fileLocalKeptReasonSchema,
  fileLocalStateSchema,
  isoDateTime,
  localCopyStateSchema,
} from "./common";

// Deleting uploaded files from the instrument PC: the three requests of the
// watcher (`/watchers/{watcherId}/local-deletions/…`), the instrument's
// retention setting, and what runs and files say about their copy on the PC.

// The most results one request can report.
export const MAX_LOCAL_DELETION_RESULTS_PER_REQUEST = 100;

const WATCH_DIRECTORY =
  "The watch folder the watcher runs, the same string that its heartbeat and its upload requests send.";
const RETENTION_MODE =
  "`off`: files stay on the instrument PC. `dry_run`: every check runs, the results are counted, and nothing is deleted. `delete`: the watcher deletes each file that Data Hub confirms is in S3.";

const watchDirectory = z.string().openapi({ description: WATCH_DIRECTORY });
const policyVersion = z.number().int().nonnegative().openapi({
  description:
    "The version of the retention setting, from the list the file came from. It goes up with every change of the setting.",
});
const retentionMode = z.enum(RETENTION_MODES);
const retentionDays = z
  .number()
  .int()
  .min(RETENTION_DAYS_RANGE.min)
  .max(RETENTION_DAYS_RANGE.max);

export const localDeletionListBody = z.object({
  watch_directory: watchDirectory,
});

export const localDeletionListResponse = z.object({
  mode: retentionMode.openapi({ description: RETENTION_MODE }),
  policy_version: z.number().int(),
  files: z
    .array(z.object({ file_id: z.number().int(), relative_path: z.string() }))
    .openapi({
      description:
        "Up to 20 files to check, from the oldest runs first. Empty when the mode is `off`.",
    }),
});

export const localDeletionConfirmBody = z.object({
  watch_directory: watchDirectory,
  policy_version: policyVersion,
  size_bytes: z.number().int().nonnegative().openapi({
    description: "The size of the file on the PC.",
  }),
  crc64nvme: z.string().min(1).max(64).openapi({
    description:
      "The base64 CRC64NVME of the whole file, computed from the file on the PC just now.",
  }),
  dry_run: z.boolean().openapi({
    description: "True when the watcher will not delete the file even on a go.",
  }),
  dry_run_reason: z.enum(["environment"]).nullable().optional().openapi({
    description:
      "`environment` when the mode is `delete` and the watcher only does a dry run because it isn't connected to production.",
  }),
});

export const localDeletionConfirmResponse = z.object({
  go: z.boolean().openapi({
    description:
      "True only when the watcher may delete this file, now. Never true in a dry run.",
  }),
  dry_run: z.boolean(),
  reason: z.enum(NO_GO_REASONS).nullable().openapi({
    description:
      "Why not, when `go` is false. `dry_run`: every check passed, and this is a dry run. `changed`: the size or checksum differs from the object in S3. `s3_unverified`: S3 couldn't confirm the object. `waiting_upload`: another file record for the same path hasn't uploaded yet. `folder_mismatch`: the file wasn't uploaded from this folder. `policy_changed`: the setting changed, or the file is no longer due.",
  }),
});

const resultFields = {
  file_id: z.number().int().positive(),
  dry_run: z.boolean().openapi({
    description:
      "True for what a dry run found: `not_found` and `kept` then say what would have happened.",
  }),
  watch_directory: watchDirectory,
  policy_version: policyVersion,
};

const localDeletionResult = z.discriminatedUnion("outcome", [
  z.object({ ...resultFields, outcome: z.literal("deleted") }),
  z.object({ ...resultFields, outcome: z.literal("not_found") }),
  z.object({
    ...resultFields,
    outcome: z.literal("kept"),
    reason: z.enum(KEPT_REASONS_BY_EVENT.watcher_kept).openapi({
      description:
        "Why the file was left alone. `locked`: another program had it open, and it is listed again after a day. `read_only`: it is marked read-only. `unsafe_path`: its path leaves the watch folder or goes through a link. Files kept for the last two are listed again after the retention setting changes.",
    }),
  }),
]);

export const localDeletionResultsBody = z.object({
  results: z
    .array(localDeletionResult)
    .max(MAX_LOCAL_DELETION_RESULTS_PER_REQUEST),
});

export const localDeletionResultsResponse = z.object({
  acknowledged: z.array(z.number().int()).openapi({
    description:
      "The files Data Hub has dealt with, whether it recorded the result or dropped it as stale, repeated or unknown. Don't send these again.",
  }),
});

export const putLocalRetentionBody = z
  .object({
    mode: retentionMode.openapi({ description: RETENTION_MODE }),
    days: retentionDays.nullable().optional().openapi({
      description:
        "How many days a run must be quiet before its files are due. Required unless the mode is `off`, which keeps the last number when this is left out.",
    }),
  })
  .refine(
    (body) =>
      body.mode === "off" || (body.days !== null && body.days !== undefined),
    { message: "required unless the mode is off", path: ["days"] }
  );

export const localRetention = z
  .object({
    mode: retentionMode.openapi({ description: RETENTION_MODE }),
    days: z.number().int().nullable(),
    policy_version: z.number().int(),
    updated_at: isoDateTime.nullable(),
  })
  .openapi("LocalRetention");

export const localRetentionPreviewQuery = z.object({
  days: z.coerce
    .number()
    .int()
    .min(RETENTION_DAYS_RANGE.min)
    .max(RETENTION_DAYS_RANGE.max),
});

export const localRetentionPreview = z
  .object({
    days: z.number().int(),
    watch_directory: z.string().nullable().openapi({
      description:
        "The folder the instrument's watcher last reported. Null when it has no active watcher, or one that hasn't said. Nothing is due then.",
    }),
    runs_due: z.number().int(),
    files_due: z.number().int().openapi({
      description:
        "Files that would be checked right away, and deleted if S3 has the same bytes. Files that were kept before count too, because each change of the setting gives them another try.",
    }),
    bytes_due: z.number().int(),
    files_not_uploaded: z.number().int().openapi({
      description:
        "Files of quiet runs that would stay because they aren't uploaded. Files whose upload failed because they weren't on the PC don't count.",
    }),
    files_folder_unknown: z.number().int().openapi({
      description:
        "Uploaded files of quiet runs that would be skipped because Data Hub doesn't know which folder they came from.",
    }),
    files_folder_changed: z.number().int().openapi({
      description:
        "Uploaded files of quiet runs that would be skipped because they came from another folder than the one the watcher runs now.",
    }),
  })
  .openapi("LocalRetentionPreview");

/** What a file says about its copy on the instrument PC. */
export const fileLocalCopyFields = {
  local_state: fileLocalStateSchema.nullable().openapi({
    description: FILE_LOCAL_COPY.state,
  }),
  local_kept_reason: fileLocalKeptReasonSchema.nullable().openapi({
    description: FILE_LOCAL_COPY.keptReason,
  }),
  local_state_at: isoDateTime.nullable().openapi({
    description: FILE_LOCAL_COPY.stateAt,
  }),
};

// One flat object for every state, so a new state never adds a union member.
export const runLocalCopy = z
  .object({
    state: localCopyStateSchema.describe(RUN_LOCAL_COPY.state),
    date: isoDateTime.nullable().openapi({ description: RUN_LOCAL_COPY.date }),
    files_deleted: z.number().int().openapi({
      description: RUN_LOCAL_COPY.filesDeleted,
    }),
    files_not_found: z.number().int().openapi({
      description: RUN_LOCAL_COPY.filesNotFound,
    }),
    files_kept: z.number().int().openapi({
      description: RUN_LOCAL_COPY.filesKept,
    }),
    files_not_uploaded: z.number().int().openapi({
      description: RUN_LOCAL_COPY.filesNotUploaded,
    }),
    files_unchecked: z.number().int().openapi({
      description: RUN_LOCAL_COPY.filesUnchecked,
    }),
  })
  .openapi("RunLocalCopy", { description: RUN_LOCAL_COPY.copy });
