import { parse as parseCsvStream } from "csv-parse";
import { parse } from "csv-parse/sync";
import type { AnyColumn, SQL } from "drizzle-orm";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  ilike,
  inArray,
  isNull,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { cache } from "react";
import {
  formatAuntyExperimentType,
  formatAuntyHoldTemperature,
  formatAuntyRampRate,
  formatAuntyTemperatureRange,
  formatHinaSizes,
} from "@/components/runs/run-metadata-badges";
import { type Actor, resolveActor } from "@/lib/api/actor";
import { folderSql, isSidecarSql } from "@/lib/api/file-link-sql";
import { escapeLikePattern } from "@/lib/api/like-pattern";
import { runNotebookToWire } from "@/lib/api/notebook-wire";
import {
  getNotebooksByRunIds,
  hasNotebookCondition,
  inNotebookCondition,
} from "@/lib/api/notebooks";
import { getCommentCountsByRunIds } from "@/lib/api/run-comments";
import { db } from "@/lib/db";
import type { InstrumentType } from "@/lib/db/schema";
import {
  files,
  instrumentRuns,
  instruments,
  personalAccessTokens,
  runAttributions,
  users,
} from "@/lib/db/schema";
import { type AuntyPlateData, parseAuntyPlateJson } from "@/lib/runs/aunty";
import {
  decodeAuntyTemperatureFilter,
  encodeAuntyTemperatureFilter,
} from "@/lib/runs/aunty-temperature-filter";
import { type FileStatus, IN_S3_FILE_STATUSES } from "@/lib/runs/file-buckets";
import {
  fileInRunBucketSql,
  filePendingUploadSql,
} from "@/lib/runs/file-buckets.sql";
import type { FilesLifecycleFilter } from "@/lib/runs/file-lifecycle-filter";
import { folderOfPath, isSidecarFilename, pathOf } from "@/lib/runs/file-links";
import {
  isQpcrMeltingDerivativesFile,
  isQpcrMeltingPlateFile,
  parseQpcrMeltingPlateJson,
  type QpcrMeltingPlateData,
} from "@/lib/runs/qpcr-melting";
import {
  RUN_FILE_BUCKETS,
  type RunFileBucket,
  type RunStatus,
} from "@/lib/runs/run-status";
import { isStalledProcessing } from "@/lib/runs/stalled-processing";
import {
  inFlightProcessingSql,
  stalledProcessingSql,
} from "@/lib/runs/stalled-processing.sql";
import {
  groupUploadFailures,
  type UploadFailureGroup,
} from "@/lib/runs/upload-failure";
import { getS3ObjectStream } from "@/lib/s3";

// ---------------------------------------------------------------------------
// Run attributions: users who claimed they ran a given run. Wire shape is
// deliberately minimal to keep RSC -> client payloads small; `initials` is
// computed server-side so the client doesn't recompute per render.
// ---------------------------------------------------------------------------

export interface RunAttribution {
  avatarUrl: string | null;
  displayName: string;
  initials: string;
  userId: string;
}

function toInitials(displayName: string): string {
  const parts = displayName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    return "?";
  }
  if (parts.length === 1) {
    return parts[0].slice(0, 2).toUpperCase();
  }
  return (parts[0][0] + parts.at(-1)?.[0]).toUpperCase();
}

export async function getAttributionsByRunIds(
  runIds: string[]
): Promise<Map<string, RunAttribution[]>> {
  const byRun = new Map<string, RunAttribution[]>();
  if (runIds.length === 0) {
    return byRun;
  }

  const rows = await db
    .select({
      runId: runAttributions.runId,
      userId: users.id,
      name: users.name,
      email: users.email,
      image: users.image,
    })
    .from(runAttributions)
    .innerJoin(users, eq(users.id, runAttributions.userId))
    .where(inArray(runAttributions.runId, runIds))
    .orderBy(runAttributions.createdAt);

  for (const row of rows) {
    const displayName = row.name ?? row.email ?? "Unknown";
    const list = byRun.get(row.runId) ?? [];
    list.push({
      userId: row.userId,
      displayName,
      initials: toInitials(displayName),
      avatarUrl: row.image,
    });
    byRun.set(row.runId, list);
  }
  return byRun;
}

// ---------------------------------------------------------------------------
// Run lookup by natural key (instrumentId, runId) — shared across detail,
// patch, delete, and child-resource endpoints.
// ---------------------------------------------------------------------------

// Creating a run trims its run ID (`createRunBody` in
// `lib/api/openapi/schemas/runs.ts`), so the stored ID has no white space at
// either end. Every lookup trims the ID it is given in the same way. Without
// that, a caller that created the run ` RUN1 ` would get 404 for ` RUN1 `.
export function normalizeRunId(runId: string): string {
  return runId.trim();
}

// API URLs use human-readable natural keys (e.g., "spectramax-id3-plate-reader"
// + "2026-03-26_experiment") rather than the internal UUID surrogate PK. This
// function resolves that pair to a full run row with the instrument display name.
//
// Wrapped in `cache()` so the run detail page's `generateMetadata` and page
// component share a single DB hit per request (the page calls this once for
// the head and once for the body). Mirrors the same treatment applied to
// `getInstrumentById`.
//
// `runId` is the real run ID. Route handlers and the run page get it from
// `readRunIdParam`. Spaces at the start or end are ignored (see
// `normalizeRunId`), and an ID that is only spaces finds nothing.
export const lookupRunByNaturalKey = cache(async function loadRunByNaturalKey(
  instrumentId: string,
  runId: string
) {
  const wantedRunId = normalizeRunId(runId);
  if (wantedRunId === "") {
    return null;
  }

  const [row] = await db
    .select({
      id: instrumentRuns.id,
      instrumentId: instrumentRuns.instrumentId,
      runId: instrumentRuns.runId,
      source: instrumentRuns.source,
      watcherId: instrumentRuns.watcherId,
      metadata: instrumentRuns.metadata,
      createdAt: instrumentRuns.createdAt,
      acquiredAt: instrumentRuns.acquiredAt,
      updatedAt: instrumentRuns.updatedAt,
      deletedAt: instrumentRuns.deletedAt,
      deletedByUserId: instrumentRuns.deletedBy,
      deletedByTokenId: instrumentRuns.deletedByToken,
      instrumentDisplayName: instruments.displayName,
      instrumentType: instruments.instrumentType,
      // Deleter identity, resolved via the left joins below. All NULL when the
      // run is active or was deleted before `deleted_by` was captured.
      deletedByName: users.name,
      deletedByEmail: users.email,
      deletedByImage: users.image,
      deletedByTokenName: personalAccessTokens.name,
      deletedByTokenRevokedAt: personalAccessTokens.revokedAt,
    })
    .from(instrumentRuns)
    .innerJoin(instruments, eq(instrumentRuns.instrumentId, instruments.id))
    .leftJoin(users, eq(users.id, instrumentRuns.deletedBy))
    .leftJoin(
      personalAccessTokens,
      eq(personalAccessTokens.id, instrumentRuns.deletedByToken)
    )
    .where(
      and(
        eq(instrumentRuns.instrumentId, instrumentId),
        eq(instrumentRuns.runId, wantedRunId)
      )
    )
    .limit(1);

  if (!row) {
    return null;
  }

  const {
    deletedByUserId,
    deletedByTokenId,
    deletedByName,
    deletedByEmail,
    deletedByImage,
    deletedByTokenName,
    deletedByTokenRevokedAt,
    ...runRow
  } = row;

  // Collapse the user and token columns into one actor the header can render
  // directly. Null when the run is active or the deleter was never recorded.
  const deletedBy: Actor | null = resolveActor({
    userId: deletedByUserId,
    userName: deletedByName,
    userEmail: deletedByEmail,
    userImage: deletedByImage,
    tokenId: deletedByTokenId,
    tokenName: deletedByTokenName,
    tokenRevokedAt: deletedByTokenRevokedAt,
  });

  const byRun = await getAttributionsByRunIds([runRow.id]);
  return {
    ...runRow,
    deletedBy,
    attributions: byRun.get(runRow.id) ?? [],
  };
});

/**
 * Natural runId → internal UUID for one instrument. Missing IDs are omitted.
 * Each ID is trimmed with `normalizeRunId` before it is matched, so the map's
 * keys are the stored run IDs. Read the map with `normalizeRunId(id)`.
 */
export async function lookupRunUuidsByNaturalKeys(
  instrumentId: string,
  runIds: string[]
): Promise<Map<string, string>> {
  const unique = [...new Set(runIds.map(normalizeRunId))].filter(
    (runId) => runId !== ""
  );
  if (unique.length === 0) {
    return new Map();
  }
  const rows = await db
    .select({
      id: instrumentRuns.id,
      runId: instrumentRuns.runId,
    })
    .from(instrumentRuns)
    .where(
      and(
        eq(instrumentRuns.instrumentId, instrumentId),
        inArray(instrumentRuns.runId, unique)
      )
    );
  return new Map(rows.map((row) => [row.runId, row.id]));
}

// ---------------------------------------------------------------------------
// acquired_at parsing for create/update payloads.
//
// Watchers send `acquired_at` as ISO 8601 (UTC) at the run level; older
// watchers (and the lambda) only send per-file `file_created_at` on
// `detected_files[]`. Falling back to min(detected_files.file_created_at)
// gives those callers a usable run-level timestamp without requiring a
// client-side change.
// ---------------------------------------------------------------------------

export function parseAcquiredAt(body: Record<string, unknown>): Date | null {
  if (typeof body.acquired_at === "string") {
    const explicit = new Date(body.acquired_at);
    if (!Number.isNaN(explicit.getTime())) {
      return explicit;
    }
  }

  const detected = Array.isArray(body.detected_files)
    ? body.detected_files
    : [];
  let floor: number | null = null;
  for (const f of detected) {
    if (
      f &&
      typeof f === "object" &&
      "file_created_at" in f &&
      typeof (f as { file_created_at: unknown }).file_created_at === "string"
    ) {
      const t = new Date(
        (f as { file_created_at: string }).file_created_at
      ).getTime();
      if (!Number.isNaN(t) && (floor === null || t < floor)) {
        floor = t;
      }
    }
  }
  return floor === null ? null : new Date(floor);
}

// Writes only when `incoming` is earlier than the stored time, or the stored
// time is null. Skipping the row otherwise keeps `$onUpdate` from moving
// `updated_at` on a repeat report of files the run already has.
export async function foldEarlierAcquiredAt(
  runId: string,
  incoming: Date
): Promise<void> {
  await db
    .update(instrumentRuns)
    .set({ acquiredAt: incoming })
    .where(
      and(
        eq(instrumentRuns.id, runId),
        or(
          isNull(instrumentRuns.acquiredAt),
          gt(instrumentRuns.acquiredAt, incoming)
        )
      )
    );
}

// ---------------------------------------------------------------------------
// Paginated run list with per-run file count aggregation.
// Used by both per-instrument and cross-instrument list endpoints.
// ---------------------------------------------------------------------------

import type { RunMetadataFilterArgs } from "@/lib/api/run-metadata-filters";

interface RunListFilters extends RunMetadataFilterArgs {
  dateFrom?: string;
  dateTo?: string;
  // True lists only runs in at least one lab notebook; false only runs in
  // none. Deleted notebooks don't count.
  hasNotebook?: boolean;
  includeDeleted: boolean;
  instrumentId?: string | string[];
  // Lists only runs in this lab notebook.
  notebookId?: string;
  order?: string;
  page: number;
  perPage: number;
  // Either a userId (match runs attributed to that user) or the reserved
  // sentinel "unattributed" (match runs with no attributions).
  ranBy?: string;
  search?: string;
  sort?: string;
  source?: string;
  // Derived run statuses to match (OR'd together). Undefined/empty = no filter.
  statuses?: RunStatus[];
}

const UNATTRIBUTED_SENTINEL = "unattributed";

const MAX_PER_PAGE = 100;

// `acquired_at` sorts on coalesce(acquired_at, created_at) so runs that
// pre-date the watcher backfill, or that came from the lambda (no
// acquired_at), still order alongside watcher-reported runs. The matching
// index is `idx_instrument_runs_active_acquired_at`.
const acquiredOrCreatedSql = sql`coalesce(${instrumentRuns.acquiredAt}, ${instrumentRuns.createdAt})`;

const ALLOWED_SORT_FIELDS: Record<string, SQL | AnyColumn> = {
  acquired_at: acquiredOrCreatedSql,
  created_at: instrumentRuns.createdAt,
  updated_at: instrumentRuns.updatedAt,
};

// Mirrors the aggregate LEFT JOIN's scope so the filter matches the shown icon.
const rawFileScopeSql = sql`${files.instrumentRunId} = ${instrumentRuns.id} and ${files.category} = 'raw' and ${files.deletedAt} is null`;

function existsRawFileInBucket(bucket: RunFileBucket, now: Date): SQL {
  return sql`exists (select 1 from ${files} where ${rawFileScopeSql} and ${fileInRunBucketSql(bucket, now)})`;
}

// Priority-exclusive (NOT) EXISTS predicate per derived status, mirroring
// `deriveRunStatus`: a run has a status when it has a file in that bucket and
// none in a bucket above it. Correlated subqueries (not a HAVING over the
// aggregate) keep the pagination COUNT off a `files` join and on the
// status/run indexes.
function runStatusCondition(status: RunStatus, now: Date): SQL {
  if (status === "empty") {
    return sql`not exists (select 1 from ${files} where ${rawFileScopeSql})`;
  }
  const higher = RUN_FILE_BUCKETS.slice(0, RUN_FILE_BUCKETS.indexOf(status));
  const parts = [
    ...higher.map((bucket) => sql`not ${existsRawFileInBucket(bucket, now)}`),
    existsRawFileInBucket(status, now),
  ];
  return sql`(${sql.join(parts, sql` and `)})`;
}

// Select columns that count runs in each status that needs someone to act
// (`NEEDS_ATTENTION_RUN_STATUSES`), for a query whose FROM includes
// `instrument_runs`. Uses the same predicates as the runs-list status filter,
// so the dashboard card's counts match the list its link opens.
export function runsNeedingAttentionColumns(now: Date) {
  const countWhere = (status: RunStatus) =>
    sql<number>`cast(count(*) filter (where ${runStatusCondition(status, now)}) as int)`;
  return {
    failed: countWhere("failed"),
    stalled: countWhere("stalled"),
    uploadFailed: countWhere("upload_failed"),
  };
}

// ---------------------------------------------------------------------------
// Adjacent-run navigation for the run detail header.
// ---------------------------------------------------------------------------

// Resolves the runs immediately newer (`previousRunId`) and older
// (`nextRunId`) than `current` within the same instrument, matching the runs
// table's default `coalesce(acquired_at, created_at) DESC` ordering. The `id`
// tiebreak matches `buildRunListQuery`. This navigation stays on acquisition
// order even when the table is sorted by last updated. Deleted runs are
// excluded to mirror the table's default. Wrapped in `cache()` like
// `lookupRunByNaturalKey` so a single request reuses the result.
export const getAdjacentRunIds = cache(
  async function loadAdjacentRunIds(current: {
    acquiredAt: Date | null;
    createdAt: Date;
    id: string;
    instrumentId: string;
  }): Promise<{ nextRunId: string | null; previousRunId: string | null }> {
    const cur = (current.acquiredAt ?? current.createdAt).toISOString();
    const inSameInstrument = and(
      eq(instrumentRuns.instrumentId, current.instrumentId),
      isNull(instrumentRuns.deletedAt)
    );

    const [previous, next] = await Promise.all([
      // Newer neighbor: smallest sort value strictly greater than current.
      db
        .select({ runId: instrumentRuns.runId })
        .from(instrumentRuns)
        .where(
          and(
            inSameInstrument,
            sql`(${acquiredOrCreatedSql} > ${cur}::timestamptz or (${acquiredOrCreatedSql} = ${cur}::timestamptz and ${instrumentRuns.id} > ${current.id}))`
          )
        )
        .orderBy(asc(acquiredOrCreatedSql), asc(instrumentRuns.id))
        .limit(1),
      // Older neighbor: greatest sort value strictly less than current.
      db
        .select({ runId: instrumentRuns.runId })
        .from(instrumentRuns)
        .where(
          and(
            inSameInstrument,
            sql`(${acquiredOrCreatedSql} < ${cur}::timestamptz or (${acquiredOrCreatedSql} = ${cur}::timestamptz and ${instrumentRuns.id} < ${current.id}))`
          )
        )
        .orderBy(desc(acquiredOrCreatedSql), desc(instrumentRuns.id))
        .limit(1),
    ]);

    return {
      previousRunId: previous[0]?.runId ?? null,
      nextRunId: next[0]?.runId ?? null,
    };
  }
);

export async function buildRunListQuery(filters: RunListFilters) {
  const perPage = Math.min(Math.max(filters.perPage, 1), MAX_PER_PAGE);
  // One clock reading for the whole query: the status filter and the
  // processing/stalled counts have to agree on where the cutoff falls, or a
  // file starting within microseconds of it lands in both buckets or neither.
  const now = new Date();
  const conditions: SQL[] = [];

  if (filters.instrumentId) {
    const ids = Array.isArray(filters.instrumentId)
      ? filters.instrumentId
      : [filters.instrumentId];
    if (ids.length === 1) {
      conditions.push(eq(instrumentRuns.instrumentId, ids[0]));
    } else if (ids.length > 1) {
      conditions.push(inArray(instrumentRuns.instrumentId, ids));
    }
  }

  if (!filters.includeDeleted) {
    conditions.push(isNull(instrumentRuns.deletedAt));
  }

  if (filters.source === "lambda" || filters.source === "watcher") {
    conditions.push(eq(instrumentRuns.source, filters.source));
  }

  // Date filters apply against coalesce(acquired_at, created_at) so a user
  // filtering "runs from yesterday" sees runs whose data was acquired
  // yesterday — even if the watcher only reported them to Data Hub today.
  // Lambda runs and pre-backfill runs (acquired_at IS NULL) fall through to
  // created_at via coalesce.
  //
  // NOTE: a raw SQL fragment as the LHS bypasses the column's PgColumn
  // mapper, so an interpolated JS Date reaches the driver with no Postgres
  // type to bind against. Bind ISO strings explicitly and cast to
  // timestamptz so the comparison stays correctly typed and on the index.
  if (filters.dateFrom) {
    const from = new Date(filters.dateFrom).toISOString();
    conditions.push(sql`${acquiredOrCreatedSql} >= ${from}::timestamptz`);
  }
  // dateTo is a date string (e.g. "2026-03-28") without a time component.
  // Advance by one day so the filter is inclusive of the entire selected day.
  if (filters.dateTo) {
    const end = new Date(filters.dateTo);
    end.setDate(end.getDate() + 1);
    conditions.push(
      sql`${acquiredOrCreatedSql} <= ${end.toISOString()}::timestamptz`
    );
  }

  if (filters.search) {
    // Escape LIKE wildcards so user input is treated as literal text.
    // TODO: add a pg_trgm GIN index on instrument_runs.run_id for performant ilike
    const escaped = filters.search
      .replace(/\\/g, "\\\\")
      .replace(/%/g, "\\%")
      .replace(/_/g, "\\_");
    conditions.push(ilike(instrumentRuns.runId, `%${escaped}%`));
  }

  // Plate-reader metadata column filters (leverages the GIN index).
  if (filters.wavelength) {
    conditions.push(
      sql`${instrumentRuns.metadata}->'wavelengths' @> ${JSON.stringify([filters.wavelength])}::jsonb`
    );
  }
  if (filters.measurementMode) {
    conditions.push(
      sql`${instrumentRuns.metadata}->>'measurement_mode' = ${filters.measurementMode}`
    );
  }
  if (filters.measurementType) {
    conditions.push(
      sql`${instrumentRuns.metadata}->>'measurement_type' = ${filters.measurementType}`
    );
  }

  // Gel-doc metadata column filters (leverages the GIN index).
  if (filters.captureType) {
    conditions.push(
      sql`${instrumentRuns.metadata}->>'capture_type' = ${filters.captureType}`
    );
  }
  if (filters.imagingMode) {
    conditions.push(
      sql`${instrumentRuns.metadata}->>'imaging_mode' = ${filters.imagingMode}`
    );
  }
  if (filters.gelWavelength) {
    conditions.push(
      sql`${instrumentRuns.metadata}->'wavelengths' @> ${JSON.stringify([filters.gelWavelength])}::jsonb`
    );
  }
  if (filters.gelColor) {
    conditions.push(
      sql`${instrumentRuns.metadata}->'colors' @> ${JSON.stringify([filters.gelColor])}::jsonb`
    );
  }

  // qPCR metadata column filters (leverages the GIN index).
  if (filters.dyeChannel) {
    conditions.push(
      sql`${instrumentRuns.metadata}->'dye_channels' @> ${JSON.stringify([filters.dyeChannel])}::jsonb`
    );
  }

  // Hina microscope metadata column filters (leverages the GIN index).
  if (filters.hinaChannel) {
    conditions.push(
      sql`${instrumentRuns.metadata}->'channels' @> ${JSON.stringify([{ name: filters.hinaChannel }])}::jsonb`
    );
  }
  if (filters.hinaDimension) {
    conditions.push(
      sql`${instrumentRuns.metadata}->'dimensions' @> ${JSON.stringify([filters.hinaDimension])}::jsonb`
    );
  }
  if (filters.hinaSize) {
    conditions.push(
      sql`${instrumentRuns.metadata}->'sizes' = ${filters.hinaSize}::jsonb`
    );
  }

  // Epson V700 Scanner metadata column filters. Both use the `->>` text
  // accessor for scalar equality, which is *not* covered by the default
  // jsonb_ops GIN index — these conditions piggyback on
  // `idx_instrument_runs_active(instrument_id, …)` and re-evaluate per row,
  // which is fine on instrument-scoped pages but worth a dedicated
  // expression index if it ever becomes a hot path.
  if (filters.dpi) {
    conditions.push(sql`${instrumentRuns.metadata}->>'dpi' = ${filters.dpi}`);
  }
  if (filters.colorMode) {
    conditions.push(
      sql`${instrumentRuns.metadata}->>'color_mode' = ${filters.colorMode}`
    );
  }

  // Aunty metadata column filters. Experiment type is stored as a JSON
  // string for a single-flavor workbook and as a JSON array when one
  // workbook mixes flavors — match either shape. Temperature is a
  // `start|end` pair for ramps, or a single hold °C for isothermal.
  if (filters.auntyExperimentType) {
    conditions.push(
      sql`(
        (
          jsonb_typeof(${instrumentRuns.metadata}->'experiment_type') = 'array'
          and ${instrumentRuns.metadata}->'experiment_type' @> ${JSON.stringify([filters.auntyExperimentType])}::jsonb
        )
        or ${instrumentRuns.metadata}->>'experiment_type' = ${filters.auntyExperimentType}
      )`
    );
  }
  if (filters.auntyAnalysisMode) {
    conditions.push(
      sql`${instrumentRuns.metadata}->>'analysis_mode' = ${filters.auntyAnalysisMode}`
    );
  }
  if (filters.auntyTemperature) {
    const decoded = decodeAuntyTemperatureFilter(filters.auntyTemperature);
    if (decoded?.kind === "range") {
      conditions.push(
        sql`${instrumentRuns.metadata}->>'start_temp_c' = ${decoded.start}`
      );
      conditions.push(
        sql`${instrumentRuns.metadata}->>'end_temp_c' = ${decoded.end}`
      );
    } else if (decoded?.kind === "hold") {
      conditions.push(
        sql`${instrumentRuns.metadata}->>'temperature_c' = ${decoded.value}`
      );
    } else {
      conditions.push(sql`false`);
    }
  }
  if (filters.auntyRampRate) {
    conditions.push(
      sql`${instrumentRuns.metadata}->>'rate_c_per_min' = ${filters.auntyRampRate}`
    );
  }

  // Attribution filter — correlated (NOT) EXISTS against run_attributions.
  if (filters.ranBy === UNATTRIBUTED_SENTINEL) {
    conditions.push(
      sql`not exists (select 1 from ${runAttributions} where ${runAttributions.runId} = ${instrumentRuns.id})`
    );
  } else if (filters.ranBy) {
    conditions.push(
      sql`exists (select 1 from ${runAttributions} where ${runAttributions.runId} = ${instrumentRuns.id} and ${runAttributions.userId} = ${filters.ranBy})`
    );
  }

  if (filters.hasNotebook !== undefined) {
    conditions.push(hasNotebookCondition(filters.hasNotebook));
  }
  if (filters.notebookId !== undefined) {
    conditions.push(inNotebookCondition(filters.notebookId));
  }

  if (filters.statuses && filters.statuses.length > 0) {
    const statusOr = or(
      ...filters.statuses.map((status) => runStatusCondition(status, now))
    );
    if (statusOr) {
      conditions.push(statusOr);
    }
  }

  const where = conditions.length > 0 ? and(...conditions) : undefined;

  // Single-query aggregation: counts per-run file stats using FILTER (WHERE ...)
  // to avoid N+1 queries. Only raw (instrument-produced) files are counted;
  // processed/derived files are excluded via the LEFT JOIN condition below.
  const fileCount = sql<number>`cast(count(${files.id}) filter (where ${files.deletedAt} is null) as int)`;

  // One counter per run-status bucket, built from `RUN_BUCKET_BY_FILE_STATUS`
  // so the counts always agree with `deriveRunStatus` and the status filter.
  // "Waiting to upload" holds files someone requested or that the watcher
  // said it will upload; "Not uploaded" holds files nothing will upload until
  // someone asks; "Upload failed" holds files the watcher gave up on.
  // "Uploaded" holds files in S3 waiting for their first processing, and
  // "Queued" holds reprocess requests waiting for a slot. "Processing" holds
  // only files still inside the stall window; past it they count as stalled,
  // so the run stops claiming work is under way.
  const countRawFilesInBucket = (bucket: RunFileBucket) =>
    sql<number>`cast(count(${files.id}) filter (where ${fileInRunBucketSql(bucket, now)} and ${files.deletedAt} is null) as int)`;

  const filesCompleted = countRawFilesInBucket("completed");
  const filesFailed = countRawFilesInBucket("failed");
  const filesUploadFailed = countRawFilesInBucket("upload_failed");
  const filesWaitingUpload = countRawFilesInBucket("waiting_upload");
  const filesNotUploaded = countRawFilesInBucket("not_uploaded");
  // Deprecated: the old "Pending upload" count, kept for API clients. It is
  // waiting plus not uploaded, and leaves out files whose upload failed.
  const filesPendingUpload = sql<number>`(${filesWaitingUpload}) + (${filesNotUploaded})`;
  const filesUploaded = countRawFilesInBucket("uploaded");
  const filesQueued = countRawFilesInBucket("queued");
  const filesProcessing = countRawFilesInBucket("processing");
  const filesStalled = countRawFilesInBucket("stalled");

  const totalSizeBytes = sql<number>`cast(coalesce(sum(${files.sizeBytes}) filter (where ${files.deletedAt} is null), 0) as bigint)`;

  const errorMessages = sql<
    string[]
  >`coalesce(array_agg(${files.errorMessage}) filter (where ${files.status} = 'failed' and ${files.errorMessage} is not null and ${files.deletedAt} is null), '{}')`.mapWith(
    {
      mapFromDriverValue: (value: unknown) => {
        if (Array.isArray(value)) {
          return value as string[];
        }
        if (typeof value === "string") {
          if (value === "{}") {
            return [];
          }
          return value
            .replace(/^\{|}$/g, "")
            .split(",")
            .map((s) => s.replace(/^"|"$/g, ""));
        }
        return [];
      },
    }
  );

  // Default sort is the run's actual acquisition time (with fallback to
  // created_at via coalesce inside acquiredOrCreatedSql), so backfilled and
  // freshly-detected runs interleave correctly chronologically.
  const sortCol =
    ALLOWED_SORT_FIELDS[filters.sort ?? "acquired_at"] ?? acquiredOrCreatedSql;
  const orderFn = filters.order === "asc" ? asc : desc;

  // Total count for pagination (runs only, no joins needed for the count).
  const [{ total }] = await db
    .select({ total: sql<number>`cast(count(*) as int)` })
    .from(instrumentRuns)
    .where(where);

  const totalPages = Math.ceil(total / perPage);
  const offset = (filters.page - 1) * perPage;

  const rows = await db
    .select({
      id: instrumentRuns.id,
      instrument_id: instrumentRuns.instrumentId,
      instrument_display_name: instruments.displayName,
      instrument_type: instruments.instrumentType,
      run_id: instrumentRuns.runId,
      source: instrumentRuns.source,
      metadata: instrumentRuns.metadata,
      created_at: instrumentRuns.createdAt,
      acquired_at: instrumentRuns.acquiredAt,
      updated_at: instrumentRuns.updatedAt,
      deleted_at: instrumentRuns.deletedAt,
      file_count: fileCount,
      files_completed: filesCompleted,
      files_failed: filesFailed,
      files_upload_failed: filesUploadFailed,
      files_waiting_upload: filesWaitingUpload,
      files_not_uploaded: filesNotUploaded,
      files_pending_upload: filesPendingUpload,
      files_uploaded: filesUploaded,
      files_queued: filesQueued,
      files_processing: filesProcessing,
      files_stalled: filesStalled,
      total_size_bytes: totalSizeBytes,
      error_messages: errorMessages,
    })
    .from(instrumentRuns)
    .innerJoin(instruments, eq(instrumentRuns.instrumentId, instruments.id))
    .leftJoin(
      files,
      and(
        eq(files.instrumentRunId, instrumentRuns.id),
        eq(files.category, "raw")
      )
    )
    .where(where)
    .groupBy(
      instrumentRuns.id,
      instruments.displayName,
      instruments.instrumentType
    )
    // `id` keeps a page stable when a bulk file change stamps many runs with
    // the same `updated_at`.
    .orderBy(orderFn(sortCol), orderFn(instrumentRuns.id))
    .limit(perPage)
    .offset(offset);

  // Attributions, comment counts, and notebooks stay off the files
  // left-join so extra rows cannot multiply the file aggregates above.
  const runIds = rows.map((r) => r.id);
  const [attributionsByRun, commentCountsByRun, notebooksByRun] =
    await Promise.all([
      getAttributionsByRunIds(runIds),
      getCommentCountsByRunIds(runIds),
      getNotebooksByRunIds(runIds),
    ]);
  const data = rows.map((row) => ({
    ...row,
    attributions: attributionsByRun.get(row.id) ?? [],
    comment_count: commentCountsByRun.get(row.id) ?? 0,
    lab_notebooks: (notebooksByRun.get(row.id) ?? []).map(runNotebookToWire),
  }));

  return {
    data,
    pagination: {
      page: filters.page,
      per_page: perPage,
      total,
      total_pages: totalPages,
    },
  };
}

// ---------------------------------------------------------------------------
// Shared types for the run detail page
// ---------------------------------------------------------------------------

export type RunDetail = NonNullable<
  Awaited<ReturnType<typeof lookupRunByNaturalKey>>
>;

export type RunFile = typeof files.$inferSelect;

// The columns of a file that the run page sends to the browser. Never add
// `localFolder`: a folder on an instrument PC can hold a person's name.
const runFileRowColumns = {
  autoUploadExpectedAt: files.autoUploadExpectedAt,
  category: files.category,
  contentType: files.contentType,
  createdAt: files.createdAt,
  deletedAt: files.deletedAt,
  errorMessage: files.errorMessage,
  fileCreatedAt: files.fileCreatedAt,
  filename: files.filename,
  id: files.id,
  localKeptReason: files.localKeptReason,
  processedAt: files.processedAt,
  processingStartedAt: files.processingStartedAt,
  relativePath: files.relativePath,
  // The reprocess gate reads it: a file with no object can't be reprocessed.
  s3Key: files.s3Key,
  sizeBytes: files.sizeBytes,
  sourceFileId: files.sourceFileId,
  status: files.status,
  uploadedAt: files.uploadedAt,
};

// Run-page file row with stall decided on the server so the files table
// does not re-read the clock during hydration, and the deleter named so a
// deleted row can say who deleted it. `deleter` is null for a file that is not
// deleted and for one deleted before Data Hub recorded who did it.
export type RunFileRow = Pick<RunFile, keyof typeof runFileRowColumns> & {
  deleter: Actor | null;
  stalledProcessing: boolean;
};

// What the run's report needs of a file. The S3 location is for the server,
// which reads some of these files.
const runReportFileColumns = {
  category: files.category,
  contentType: files.contentType,
  deletedAt: files.deletedAt,
  filename: files.filename,
  id: files.id,
  s3Bucket: files.s3Bucket,
  s3Key: files.s3Key,
  sizeBytes: files.sizeBytes,
  status: files.status,
};

export type RunReportFile = Pick<RunFile, keyof typeof runReportFileColumns>;

// Server-truth row shape for the paginated runs list. Derived from
// buildRunListQuery's return type so any column added to the Drizzle
// select (counts, metadata, etc.) automatically flows through to every
// client-side table that renders these rows.
export type RunListRow = Awaited<
  ReturnType<typeof buildRunListQuery>
>["data"][number];

// ---------------------------------------------------------------------------
// Per-run file list — server-side filtering, sorting, and pagination for the
// run detail files table. The web UI is URL-driven (nuqs) and only ever
// fetches a single page, so runs with thousands of files never load the whole
// list into memory.
// ---------------------------------------------------------------------------

// Mirrors the client-side filter/sort unions the files table exposes.
// Category (raw/processed) and lifecycle status are independent multi-selects.
export type FilesCategoryFilter = "raw" | "processed";

export type { FilesLifecycleFilter } from "@/lib/runs/file-lifecycle-filter";

export type FilesSortField = "name" | "size" | "date" | "status";

export type FilesSortOrder = "asc" | "desc";

// Filter inputs shared by the paginated query and the archive-download
// "download what you filtered" resolution. Empty arrays mean "no filter".
export interface RunFilesFilter {
  categories?: FilesCategoryFilter[];
  // Deleted files are left out unless asked for. A status filter never
  // matches a deleted file, so it leaves them out either way.
  includeDeleted?: boolean;
  search?: string;
  statuses?: FilesLifecycleFilter[];
}

export type RunFilesListFilters = RunFilesFilter & {
  // The direction of `sort`. Defaults to ascending.
  order?: FilesSortOrder;
  page: number;
  perPage: number;
  sort?: FilesSortField;
};

// Ranks rows by the label the status column shows, alphabetically: Completed
// (1), Dismissed (2), Failed (3), Not uploaded (4), Processing (5), Queued (6),
// Stalled (7), Upload failed (8), Uploaded (9), Uploading (10), Waiting to
// upload (11).
// The labels live in `FILE_STATUS_CONFIG`; keep the two in step when either
// changes. Typed against every file status, so a new status fails the build
// until it has a rank.
const DISMISSED_SORT_RANK = 2;
const FILE_STATUS_SORT_RANK: {
  readonly [S in FileStatus]: S extends "processing"
    ? { inFlight: number; stalled: number }
    : S extends "detected"
      ? { autoUploadExpected: number; otherwise: number }
      : number;
} = {
  completed: 1,
  failed: 3,
  detected: { autoUploadExpected: 11, otherwise: 4 },
  processing: { inFlight: 5, stalled: 7 },
  queued: 6,
  upload_failed: 8,
  uploaded: 9,
  upload_requested: 10,
};

// Dismissed (soft-deleted) rows rank by their label too, so the deleted check
// has to come first. Built per call because the Processing / Stalled split
// reads the clock.
function statusSortRank(now: Date): SQL {
  const byStatus = (Object.keys(FILE_STATUS_SORT_RANK) as FileStatus[])
    .filter((status) => status !== "processing" && status !== "detected")
    .map(
      (status) =>
        sql`when ${files.status} = ${status} then ${sql.raw(String(FILE_STATUS_SORT_RANK[status as Exclude<FileStatus, "processing" | "detected">]))}`
    );
  const { processing, detected } = FILE_STATUS_SORT_RANK;
  return sql`case
    when ${files.deletedAt} is not null then ${sql.raw(String(DISMISSED_SORT_RANK))}
    ${sql.join(byStatus, sql` `)}
    when ${files.status} = 'detected' and ${files.autoUploadExpectedAt} is not null then ${sql.raw(String(detected.autoUploadExpected))}
    when ${files.status} = 'detected' then ${sql.raw(String(detected.otherwise))}
    when ${inFlightProcessingSql(now)} then ${sql.raw(String(processing.inFlight))}
    when ${stalledProcessingSql(now)} then ${sql.raw(String(processing.stalled))}
  end`;
}

// Build the WHERE conditions for a run's file list. Exported so the archive
// route can resolve the same filtered set the table is showing.
export function runFilesWhere(
  runInternalId: string,
  filters: RunFilesFilter,
  now: Date = new Date()
): SQL[] {
  const conditions: SQL[] = [eq(files.instrumentRunId, runInternalId)];

  if (!filters.includeDeleted) {
    conditions.push(isNull(files.deletedAt));
  }

  if (filters.search) {
    conditions.push(
      ilike(files.filename, `%${escapeLikePattern(filters.search)}%`)
    );
  }

  if (filters.categories && filters.categories.length > 0) {
    conditions.push(inArray(files.category, filters.categories));
  }

  // The status buckets describe files that are in play, and a deleted file
  // shows "Deleted" whatever its status was. So a deleted file never matches a
  // status, and "Completed" does not list a file that was completed before it
  // was deleted.
  if (filters.statuses && filters.statuses.length > 0) {
    const statusOr = or(
      ...filters.statuses.map((status) => fileStatusCondition(status, now))
    );
    if (statusOr) {
      conditions.push(isNull(files.deletedAt), statusOr);
    }
  }

  return conditions;
}

// The UI's status options are the run-status buckets, not the DB enum: "Waiting
// to upload" covers requested files and files the watcher will upload,
// `detected` splits into Waiting and Not uploaded on the auto-upload mark, and
// `processing` splits into Processing and Stalled on the stall cutoff. Reading
// the same table as the run status means the options never return the same
// file.
function fileStatusCondition(status: FilesLifecycleFilter, now: Date): SQL {
  return fileInRunBucketSql(status, now);
}

// Orders by the chosen column and nothing else, so a header sort reads the same
// as the column it sorts. Date sorts on coalesce(file_created_at, created_at) to
// match the displayed "Created" column; size coalesces NULL to 0 like the old
// numeric comparator. Rows that tie on the column come back in file id order,
// whichever way the column runs, so a page boundary never repeats or skips a
// file between requests.
function runFilesOrderBy(
  sort: FilesSortField,
  order: FilesSortOrder,
  now: Date
): SQL[] {
  const direction = order === "desc" ? sql`desc` : sql`asc`;
  const tiebreaker = sql`${files.id} asc`;
  switch (sort) {
    case "size":
      return [sql`coalesce(${files.sizeBytes}, 0) ${direction}`, tiebreaker];
    case "date":
      return [
        sql`coalesce(${files.fileCreatedAt}, ${files.createdAt}) ${direction}`,
        tiebreaker,
      ];
    case "status":
      return [sql`${statusSortRank(now)} ${direction}`, tiebreaker];
    default:
      return [sql`${files.filename} ${direction}`, tiebreaker];
  }
}

export interface RunFilesPage {
  data: RunFileRow[];
  // Deleted files that match the current search and filters, shown or not.
  // This is the count beside "Show deleted files". A status filter matches no
  // deleted file, so it is 0 then.
  deletedCount: number;
  // Files in the current filter that have S3 keys and can be zipped by the
  // archive route (matches `loadDownloadableFiles` after id resolution).
  downloadableCount: number;
  pagination: {
    page: number;
    per_page: number;
    total: number;
    total_pages: number;
  };
  // The files the file window can reach through the linked files of the page's
  // files, when they are not on the page: deleted or not, whatever the filters.
  // See `loadRelatedFiles`.
  related: RunFileRow[];
}

// A file row with the names of whoever deleted it, as the files table needs it.
// A deleter that is a user comes from `users`, and a token from
// `personal_access_tokens`, the way a run's deleter is read in
// `lookupRunByNaturalKey`.
function selectRunFileRows() {
  return db
    .select({
      file: runFileRowColumns,
      deletedByUserId: files.deletedBy,
      deletedByTokenId: files.deletedByToken,
      deletedByName: users.name,
      deletedByEmail: users.email,
      deletedByImage: users.image,
      deletedByTokenName: personalAccessTokens.name,
      deletedByTokenRevokedAt: personalAccessTokens.revokedAt,
    })
    .from(files)
    .leftJoin(users, eq(users.id, files.deletedBy))
    .leftJoin(
      personalAccessTokens,
      eq(personalAccessTokens.id, files.deletedByToken)
    );
}

function toRunFileRow(
  row: Awaited<ReturnType<typeof selectRunFileRows>>[number],
  now: Date
): RunFileRow {
  const { file } = row;
  return {
    ...file,
    stalledProcessing: isStalledProcessing(file, now),
    deleter: resolveActor({
      userId: row.deletedByUserId,
      userName: row.deletedByName,
      userEmail: row.deletedByEmail,
      userImage: row.deletedByImage,
      tokenId: row.deletedByTokenId,
      tokenName: row.deletedByTokenName,
      tokenRevokedAt: row.deletedByTokenRevokedAt,
    }),
  };
}

// The most files each of the two lookups in `loadRelatedFiles` returns. Files
// already on the page don't count toward it. A raw file has a handful of
// outputs, so the cap only guards a run that has far more. The window then
// lists the ones it has.
const RELATED_FILES_LIMIT = 200;

// The files of a run that the file window can reach from a page of files
// through its Linked files, and that are not on the page. A raw file links to
// the processed files made from it and to the sidecars in its folder. A
// processed file links to the raw file it was made from, and that file links on
// to its other outputs. So this loads the raw files the page's processed files
// came from, and then the outputs and sidecars of every raw file in play.
// Deleted files are included: the window lists them as deleted.
async function loadRelatedFiles(
  runInternalId: string,
  page: readonly RunFileRow[],
  now: Date
): Promise<RunFileRow[]> {
  const onPage = new Set(page.map((file) => file.id));
  const sourceIds = [
    ...new Set(
      page.flatMap((file) =>
        file.category === "processed" &&
        file.sourceFileId !== null &&
        !onPage.has(file.sourceFileId)
          ? [file.sourceFileId]
          : []
      )
    ),
  ];
  const sources =
    sourceIds.length === 0
      ? []
      : (
          await selectRunFileRows().where(
            and(
              eq(files.instrumentRunId, runInternalId),
              inArray(files.id, sourceIds)
            )
          )
        ).map((row) => toRunFileRow(row, now));

  const raws = [...page, ...sources].filter(
    (file) => file.category === "raw" && !isSidecarFilename(file.filename)
  );
  if (raws.length === 0) {
    return sources;
  }
  const folders = [...new Set(raws.map((file) => folderOfPath(pathOf(file))))];
  const offPage = notInArray(files.id, [...onPage]);
  const [outputs, sidecars] = await Promise.all([
    selectRunFileRows()
      .where(
        and(
          eq(files.instrumentRunId, runInternalId),
          eq(files.category, "processed"),
          inArray(
            files.sourceFileId,
            raws.map((file) => file.id)
          ),
          offPage
        )
      )
      .orderBy(asc(files.id))
      .limit(RELATED_FILES_LIMIT),
    selectRunFileRows()
      .where(
        and(
          eq(files.instrumentRunId, runInternalId),
          eq(files.category, "raw"),
          isSidecarSql,
          inArray(folderSql, folders),
          offPage
        )
      )
      .orderBy(asc(files.id))
      .limit(RELATED_FILES_LIMIT),
  ]);

  const related = new Map<number, RunFileRow>();
  for (const file of [
    ...sources,
    ...[...outputs, ...sidecars].map((row) => toRunFileRow(row, now)),
  ]) {
    if (!onPage.has(file.id)) {
      related.set(file.id, file);
    }
  }
  return [...related.values()];
}

export async function buildRunFilesQuery(
  runInternalId: string,
  filters: RunFilesListFilters
): Promise<RunFilesPage> {
  const safePerPage = Math.min(Math.max(filters.perPage, 1), MAX_PER_PAGE);
  const safePage = Math.max(filters.page, 1);
  const offset = (safePage - 1) * safePerPage;
  // Shared by the filter, the sort, and the per-row `stalledProcessing` stamp
  // below so a row cannot be selected as in-flight and then labelled stalled.
  const now = new Date();

  const where = and(...runFilesWhere(runInternalId, filters, now));
  // The counts read deleted rows too, so one query gives the total, the number
  // of deleted files behind the filter, and the downloadable files.
  const countWhere = and(
    ...runFilesWhere(runInternalId, { ...filters, includeDeleted: true }, now)
  );

  const [{ total, deletedCount, downloadableCount }] = await db
    .select({
      total: filters.includeDeleted
        ? sql<number>`cast(count(*) as int)`
        : sql<number>`cast(count(*) filter (where ${files.deletedAt} is null) as int)`,
      deletedCount: sql<number>`cast(count(*) filter (where ${files.deletedAt} is not null) as int)`,
      downloadableCount: sql<number>`cast(count(*) filter (where ${files.s3Bucket} is not null and ${files.s3Key} is not null and ${files.deletedAt} is null) as int)`,
    })
    .from(files)
    .where(countWhere);

  const rows = await selectRunFileRows()
    .where(where)
    .orderBy(
      ...runFilesOrderBy(filters.sort ?? "name", filters.order ?? "asc", now)
    )
    .limit(safePerPage)
    .offset(offset);
  const data = rows.map((row) => toRunFileRow(row, now));

  return {
    data,
    deletedCount,
    downloadableCount,
    pagination: {
      page: safePage,
      per_page: safePerPage,
      total,
      total_pages: Math.ceil(total / safePerPage),
    },
    related: await loadRelatedFiles(runInternalId, data, now),
  };
}

// Aggregate per-run file counts in a single query. Replaces the client-side
// summary counting that used to scan the full file list, and feeds the table
// footer, the in-flight auto-refresh signal, the per-variant counts, and the
// run detail page's `generateMetadata`.
export interface RunFileStats {
  active: number;
  // Files the watcher deleted from the instrument PC. Leaves out the ones it
  // looked for and didn't find.
  deletedFromPc: number;
  // Files awaiting an upload request (status = detected).
  detected: number;
  failed: number;
  // Files the watcher left on the instrument PC when they were due.
  keptOnPc: number;
  // Files still on the instrument PC that are waiting for an upload or a
  // request: detected or upload_requested. Leaves out upload_failed files,
  // which may no longer be on the PC.
  pending: number;
  processedActive: number;
  // Every `processing` row, split below into the two the UI cares about:
  // `processingInFlight` drives the auto-refresh (so a stalled file does not
  // poll forever) and `stalled` drives the Stalled filter.
  processing: number;
  processingInFlight: number;
  // Files waiting for a free processing slot after a reprocess request. They
  // start on their own, so they keep the auto-refresh going.
  queued: number;
  rawActive: number;
  // Sum of raw-file `size_bytes` only — mirrors the runs-table Size column.
  rawTotalSizeBytes: number;
  stalled: number;
  // Every file that has reached S3 and is not processing: uploaded, queued,
  // completed, and failed.
  uploaded: number;
  // Files the watcher gave up on (status = upload_failed).
  uploadFailed: number;
  // The same files grouped by reason and folder, for the run page's banner.
  // Empty when `uploadFailed` is 0.
  uploadFailureGroups: UploadFailureGroup[];
  // Files actively uploading to S3 (status = upload_requested). Tracked
  // separately from `pending` so the table only auto-refreshes while work is
  // genuinely in flight (not while files merely await a manual upload).
  uploadRequested: number;
}

// The `uploaded` stat: files in S3 that aren't processing.
const UPLOADED_NOT_PROCESSING_STATUSES = IN_S3_FILE_STATUSES.filter(
  (status) => status !== "processing"
);

export async function getRunFileStats(
  runInternalId: string
): Promise<RunFileStats> {
  const activeNotDeleted = sql`${files.deletedAt} is null`;
  const rawActiveNotDeleted = sql`${files.category} = 'raw' and ${activeNotDeleted}`;
  // One reading so `processingInFlight` + `stalled` always sum to `processing`.
  const now = new Date();
  const [row] = await db
    .select({
      active: sql<number>`cast(count(*) filter (where ${activeNotDeleted}) as int)`,
      rawActive: sql<number>`cast(count(*) filter (where ${rawActiveNotDeleted}) as int)`,
      // bigint can arrive as a string from node-pg; Number() at the boundary.
      rawTotalSizeBytes: sql<
        number | string
      >`cast(coalesce(sum(${files.sizeBytes}) filter (where ${rawActiveNotDeleted}), 0) as bigint)`,
      processedActive: sql<number>`cast(count(*) filter (where ${files.category} = 'processed' and ${activeNotDeleted}) as int)`,
      detected: sql<number>`cast(count(*) filter (where ${files.status} = 'detected' and ${activeNotDeleted}) as int)`,
      failed: sql<number>`cast(count(*) filter (where ${files.status} = 'failed' and ${activeNotDeleted}) as int)`,
      deletedFromPc: sql<number>`cast(count(*) filter (where ${files.localState} = 'deleted' and ${activeNotDeleted}) as int)`,
      keptOnPc: sql<number>`cast(count(*) filter (where ${files.localState} = 'kept' and ${activeNotDeleted}) as int)`,
      pending: sql<number>`cast(count(*) filter (where ${filePendingUploadSql(now)} and ${activeNotDeleted}) as int)`,
      uploadFailed: sql<number>`cast(count(*) filter (where ${fileInRunBucketSql("upload_failed", now)} and ${activeNotDeleted}) as int)`,
      uploaded: sql<number>`cast(count(*) filter (where ${inArray(files.status, UPLOADED_NOT_PROCESSING_STATUSES)} and ${activeNotDeleted}) as int)`,
      queued: sql<number>`cast(count(*) filter (where ${files.status} = 'queued' and ${activeNotDeleted}) as int)`,
      processing: sql<number>`cast(count(*) filter (where ${files.status} = 'processing' and ${activeNotDeleted}) as int)`,
      processingInFlight: sql<number>`cast(count(*) filter (where ${inFlightProcessingSql(now)} and ${activeNotDeleted}) as int)`,
      stalled: sql<number>`cast(count(*) filter (where ${stalledProcessingSql(now)} and ${activeNotDeleted}) as int)`,
      uploadRequested: sql<number>`cast(count(*) filter (where ${files.status} = 'upload_requested' and ${activeNotDeleted}) as int)`,
    })
    .from(files)
    .where(eq(files.instrumentRunId, runInternalId));

  // The run page's banner groups the files the watcher gave up on. Most runs
  // have none, so the read happens only when the count says there are some.
  const uploadFailureGroups =
    row.uploadFailed > 0
      ? groupUploadFailures(
          await db
            .select({
              errorMessage: files.errorMessage,
              id: files.id,
              relativePath: files.relativePath,
              uploadFailedAt: files.uploadFailedAt,
              uploadFailureReason: files.uploadFailureReason,
            })
            .from(files)
            .where(
              and(
                eq(files.instrumentRunId, runInternalId),
                eq(files.status, "upload_failed"),
                isNull(files.deletedAt)
              )
            )
        )
      : [];

  return {
    ...row,
    rawTotalSizeBytes: Number(row.rawTotalSizeBytes),
    uploadFailureGroups,
  };
}

// Report-relevant files for a run: processed artifacts, any PDFs, and any
// CSVs. The report sections render these inline (processed images, CSV
// tables, PDF previews); `getProcessedCsvData` parses the processed CSVs; and
// the InstantRaman variant treats every active CSV (raw or processed) as a
// spectrum. CSVs/PDFs are matched by content type or extension so raw uploads
// are included. Scoped to report-relevant outputs (typically few) rather than
// the thousands of raw files that motivated server-side pagination.
export async function getRunReportFiles(
  runInternalId: string
): Promise<RunReportFile[]> {
  return await db
    .select(runReportFileColumns)
    .from(files)
    .where(
      and(
        eq(files.instrumentRunId, runInternalId),
        isNull(files.deletedAt),
        sql`(
          ${files.category} = 'processed'
          or ${files.contentType} in ('application/pdf', 'text/csv')
          or lower(${files.filename}) like '%.pdf'
          or lower(${files.filename}) like '%.csv'
        )`
      )
    )
    .orderBy(files.createdAt);
}

// An MCP run report is a digest, not a file listing — cap the payload.
const REPORT_IMAGE_LIMIT = 100;

// Images for the MCP run report — raw captures included, processed first so
// they survive the cap. The web viewer uses `getReportItemsPage` instead.
export async function getRunImageFiles(
  runInternalId: string
): Promise<RunFile[]> {
  return await db
    .select()
    .from(files)
    .where(
      and(
        eq(files.instrumentRunId, runInternalId),
        isNull(files.deletedAt),
        // Only images already in S3 have bytes to render; skip ones still
        // pending upload so the report never links a broken image.
        sql`${files.s3Bucket} is not null and ${files.s3Key} is not null`,
        sql`(
          ${files.contentType} in ('image/png', 'image/jpeg', 'image/gif', 'image/webp')
          or lower(${files.filename}) like '%.png'
          or lower(${files.filename}) like '%.jpg'
          or lower(${files.filename}) like '%.jpeg'
          or lower(${files.filename}) like '%.gif'
          or lower(${files.filename}) like '%.webp'
        )`
      )
    )
    .orderBy(sql`(${files.category} = 'processed') desc`, files.filename)
    .limit(REPORT_IMAGE_LIMIT);
}

// Resolve the file IDs matching the current table filters, used by the
// archive route so "Download all" honors active filters across every page.
export async function getFilteredFileIds(
  runInternalId: string,
  filters: RunFilesFilter
): Promise<number[]> {
  const rows = await db
    .select({ id: files.id })
    .from(files)
    .where(and(...runFilesWhere(runInternalId, filters)));
  return rows.map((r) => r.id);
}

// ---------------------------------------------------------------------------
// Per-run file list, paginated. Used by the MCP `list_run_files` tool so that
// runs with thousands of files don't dump every row into a single response.
// Mirrors the page/per_page/total/total_pages shape returned by
// `buildRunListQuery`. Not wrapped in `cache()` — callers pass distinct
// (page, perPage) keys.
// ---------------------------------------------------------------------------

export async function getRunFilesPage(
  runInternalId: string,
  {
    includeDeleted = false,
    page,
    perPage,
    statuses,
  }: {
    // Deleted files are left out unless asked for.
    includeDeleted?: boolean;
    page: number;
    perPage: number;
    statuses?: RunFile["status"][];
  }
): Promise<{
  data: RunFile[];
  pagination: {
    page: number;
    per_page: number;
    total: number;
    total_pages: number;
  };
}> {
  const safePerPage = Math.min(Math.max(perPage, 1), MAX_PER_PAGE);
  const safePage = Math.max(page, 1);
  const offset = (safePage - 1) * safePerPage;

  const where = and(
    eq(files.instrumentRunId, runInternalId),
    includeDeleted ? undefined : isNull(files.deletedAt),
    statuses && statuses.length > 0
      ? inArray(files.status, statuses)
      : undefined
  );

  const [{ total }] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(files)
    .where(where);

  const data = await db
    .select()
    .from(files)
    .where(where)
    .orderBy(files.createdAt)
    .limit(safePerPage)
    .offset(offset);

  return {
    data,
    pagination: {
      page: safePage,
      per_page: safePerPage,
      total,
      total_pages: Math.ceil(total / safePerPage),
    },
  };
}

// ---------------------------------------------------------------------------
// Per-run processed CSV data — fetches CSV files from S3 and parses them.
// ---------------------------------------------------------------------------

export type RawWellRow = Record<string, string>;

async function streamToBuffer(
  stream: import("node:stream").Readable
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export async function getProcessedCsvData(
  runFiles: RunReportFile[]
): Promise<RawWellRow[]> {
  const csvFiles = runFiles.filter(
    (f) =>
      f.category === "processed" &&
      f.deletedAt === null &&
      f.filename.endsWith(".csv") &&
      f.s3Bucket &&
      f.s3Key
  );

  if (csvFiles.length === 0) {
    return [];
  }

  const results = await Promise.all(
    csvFiles.map(async (file) => {
      const { s3Bucket, s3Key } = file;
      if (!(s3Bucket && s3Key)) {
        return [];
      }
      try {
        const stream = await getS3ObjectStream(s3Bucket, s3Key);
        const buf = await streamToBuffer(stream);
        return parse(buf, {
          columns: true,
          skip_empty_lines: true,
          trim: true,
        }) as RawWellRow[];
      } catch (err) {
        console.error(`Failed to fetch processed CSV ${file.s3Key}:`, err);
        return [];
      }
    })
  );

  return results.flat();
}

export async function getAuntyPlateData(
  runFiles: RunReportFile[]
): Promise<AuntyPlateData | null> {
  const plateFile = runFiles.find(
    (f) =>
      f.category === "processed" &&
      f.deletedAt === null &&
      f.filename.endsWith("_aunty_plate.json") &&
      f.s3Bucket &&
      f.s3Key
  );
  if (!(plateFile?.s3Bucket && plateFile.s3Key)) {
    return null;
  }

  const curvesFile = runFiles.find(
    (f) =>
      f.category === "processed" &&
      f.deletedAt === null &&
      f.filename.endsWith("_aunty_curves.csv")
  );

  try {
    const stream = await getS3ObjectStream(plateFile.s3Bucket, plateFile.s3Key);
    const buf = await streamToBuffer(stream);
    const plate = parseAuntyPlateJson(JSON.parse(buf.toString("utf8")));
    return { plate, curvesFileId: curvesFile?.id ?? null };
  } catch (err) {
    console.error(`Failed to fetch Aunty plate JSON ${plateFile.s3Key}:`, err);
    return null;
  }
}

export async function getQpcrMeltingPlateData(
  runFiles: RunReportFile[]
): Promise<QpcrMeltingPlateData | null> {
  const plateFile = runFiles.find(
    (f) =>
      f.category === "processed" &&
      f.deletedAt === null &&
      isQpcrMeltingPlateFile(f.filename) &&
      f.s3Bucket &&
      f.s3Key
  );
  if (!(plateFile?.s3Bucket && plateFile.s3Key)) {
    return null;
  }

  const derivativesFile = runFiles.find(
    (f) =>
      f.category === "processed" &&
      f.deletedAt === null &&
      isQpcrMeltingDerivativesFile(f.filename)
  );

  try {
    const stream = await getS3ObjectStream(plateFile.s3Bucket, plateFile.s3Key);
    const buf = await streamToBuffer(stream);
    const plate = parseQpcrMeltingPlateJson(JSON.parse(buf.toString("utf8")));
    return { plate, derivativesCsvFileId: derivativesFile?.id ?? null };
  } catch (err) {
    console.error(
      `Failed to fetch qPCR melting plate JSON ${plateFile.s3Key}:`,
      err
    );
    return null;
  }
}

export interface ProcessedCsvSummary {
  columns: string[];
  rowCount: number;
  sampleRows: RawWellRow[];
  // True when `scanLimit` was hit and reading stopped early, so `rowCount` is
  // a floor rather than the exact total.
  truncated: boolean;
}

// Streaming counterpart to `getProcessedCsvData` for report/summary callers.
// Streams each CSV row-by-row and retains only up to `sampleLimit` rows, so
// peak memory stays bounded by the sample rather than the full plate grid(s).
// Reading also stops once `scanLimit` rows have been seen, bounding wall-clock
// cost (and download bytes) so a pathological multi-CSV run can't blow the
// MCP route's request budget just to compute a total.
export async function getProcessedCsvSummary(
  runFiles: RunReportFile[],
  sampleLimit: number,
  scanLimit: number
): Promise<ProcessedCsvSummary> {
  const csvFiles = runFiles.filter(
    (f) =>
      f.category === "processed" &&
      f.deletedAt === null &&
      f.filename.endsWith(".csv") &&
      f.s3Bucket &&
      f.s3Key
  );

  const sampleRows: RawWellRow[] = [];
  let rowCount = 0;
  let truncated = false;

  for (const file of csvFiles) {
    if (truncated) {
      break;
    }
    const { s3Bucket, s3Key } = file;
    if (!(s3Bucket && s3Key)) {
      continue;
    }
    let stream: import("node:stream").Readable | undefined;
    try {
      // biome-ignore lint/performance/noAwaitInLoops: reads one file at a time so it can stop once the sample is full
      stream = await getS3ObjectStream(s3Bucket, s3Key);
      const parser = stream.pipe(
        parseCsvStream({ columns: true, skip_empty_lines: true, trim: true })
      );
      for await (const record of parser) {
        rowCount += 1;
        if (sampleRows.length < sampleLimit) {
          sampleRows.push(record as RawWellRow);
        }
        if (rowCount >= scanLimit) {
          truncated = true;
          break;
        }
      }
    } catch (err) {
      // Mirror `getProcessedCsvData`: a bad CSV is skipped, not fatal. Rows
      // read before a mid-stream error still count toward the summary.
      console.error(`Failed to fetch processed CSV ${s3Key}:`, err);
    } finally {
      // Breaking the for-await destroys the parser but not the piped source,
      // so destroy it explicitly to stop downloading the rest of the object.
      stream?.destroy();
    }
  }

  const columns =
    sampleRows.length > 0 ? Object.keys(sampleRows[0]).sort() : [];

  return { columns, rowCount, sampleRows, truncated };
}

// ---------------------------------------------------------------------------
// Distinct metadata values for plate-reader column filters.
// ---------------------------------------------------------------------------

export interface PlateReaderFilterOptions {
  measurementModes: string[];
  measurementTypes: string[];
  wavelengths: string[];
}

const ALLOWED_METADATA_KEYS = new Set([
  "measurement_mode",
  "measurement_type",
  "capture_type",
  "imaging_mode",
  "dpi",
  "color_mode",
  "analysis_mode",
  "rate_c_per_min",
  "temperature_c",
]);

async function distinctMetadataValues(
  instrumentId: string,
  key: string
): Promise<string[]> {
  if (!ALLOWED_METADATA_KEYS.has(key)) {
    throw new Error(`Invalid metadata key: ${key}`);
  }
  // sql.raw is safe here because key is validated against the allowlist above.
  const jsonKey = sql.raw(`'${key}'`);
  const expr = sql<string>`${instrumentRuns.metadata}->>${jsonKey}`;

  const rows = await db
    .selectDistinct({ value: expr })
    .from(instrumentRuns)
    .where(
      and(
        eq(instrumentRuns.instrumentId, instrumentId),
        isNull(instrumentRuns.deletedAt),
        sql`${expr} is not null`
      )
    )
    .orderBy(expr);

  return rows.map((r) => r.value).filter(Boolean);
}

export async function getPlateReaderFilterOptions(
  instrumentId: string
): Promise<PlateReaderFilterOptions> {
  const [wavelengths, measurementModes, measurementTypes] = await Promise.all([
    distinctMetadataArrayValues(instrumentId, "wavelengths"),
    distinctMetadataValues(instrumentId, "measurement_mode"),
    distinctMetadataValues(instrumentId, "measurement_type"),
  ]);
  return { wavelengths, measurementModes, measurementTypes };
}

// ---------------------------------------------------------------------------
// Distinct metadata values for gel-doc column filters.
// ---------------------------------------------------------------------------

export interface GelDocFilterOptions {
  captureTypes: string[];
  colors: string[];
  imagingModes: string[];
  wavelengths: string[];
}

const ALLOWED_METADATA_ARRAY_KEYS = new Set([
  "wavelengths",
  "colors",
  "dye_channels",
  "dimensions",
]);

async function distinctMetadataArrayValues(
  instrumentId: string,
  key: string
): Promise<string[]> {
  if (!ALLOWED_METADATA_ARRAY_KEYS.has(key)) {
    throw new Error(`Invalid metadata array key: ${key}`);
  }
  const jsonKey = sql.raw(`'${key}'`);
  const result = await db.execute<{ value: string }>(
    sql`select distinct val as value
        from ${instrumentRuns},
             lateral jsonb_array_elements_text(${instrumentRuns.metadata}->${jsonKey}) as val
        where ${instrumentRuns.instrumentId} = ${instrumentId}
          and ${instrumentRuns.deletedAt} is null
          and jsonb_typeof(${instrumentRuns.metadata}->${jsonKey}) = 'array'
        order by val`
  );
  return Array.from(result.rows, (r) => r.value).filter(Boolean);
}

export async function getGelDocFilterOptions(
  instrumentId: string
): Promise<GelDocFilterOptions> {
  const [captureTypes, imagingModes, wavelengths, colors] = await Promise.all([
    distinctMetadataValues(instrumentId, "capture_type"),
    distinctMetadataValues(instrumentId, "imaging_mode"),
    distinctMetadataArrayValues(instrumentId, "wavelengths"),
    distinctMetadataArrayValues(instrumentId, "colors"),
  ]);
  return { captureTypes, imagingModes, wavelengths, colors };
}

// ---------------------------------------------------------------------------
// Distinct metadata values for qPCR column filters.
// ---------------------------------------------------------------------------

export interface QpcrFilterOptions {
  dyeChannels: string[];
}

export async function getQpcrFilterOptions(
  instrumentId: string
): Promise<QpcrFilterOptions> {
  const dyeChannels = await distinctMetadataArrayValues(
    instrumentId,
    "dye_channels"
  );
  return { dyeChannels };
}

// ---------------------------------------------------------------------------
// Distinct metadata values for Hina microscope column filters.
// ---------------------------------------------------------------------------

// Sizes are stored as a JSONB object keyed by dimension (e.g.
// `{"C":4,"X":256,"Y":256}`). We return the raw jsonb object for equality
// filtering together with a pre-formatted label so the client doesn't need to
// reimplement the formatting rules.
export interface HinaSizeOption {
  label: string;
  value: string;
}

export interface HinaFilterOptions {
  channels: string[];
  dimensions: string[];
  sizes: HinaSizeOption[];
}

async function distinctHinaChannelNames(
  instrumentId: string
): Promise<string[]> {
  const result = await db.execute<{ value: string }>(
    sql`select distinct elem->>'name' as value
        from ${instrumentRuns},
             lateral jsonb_array_elements(${instrumentRuns.metadata}->'channels') as elem
        where ${instrumentRuns.instrumentId} = ${instrumentId}
          and ${instrumentRuns.deletedAt} is null
          and jsonb_typeof(${instrumentRuns.metadata}->'channels') = 'array'
          and elem->>'name' is not null
        order by value`
  );
  return Array.from(result.rows, (r) => r.value).filter(Boolean);
}

async function distinctHinaSizeObjects(
  instrumentId: string
): Promise<Record<string, unknown>[]> {
  const result = await db.execute<{ value: Record<string, unknown> }>(
    sql`select distinct ${instrumentRuns.metadata}->'sizes' as value
        from ${instrumentRuns}
        where ${instrumentRuns.instrumentId} = ${instrumentId}
          and ${instrumentRuns.deletedAt} is null
          and jsonb_typeof(${instrumentRuns.metadata}->'sizes') = 'object'`
  );
  return Array.from(result.rows, (r) => r.value).filter(
    (v): v is Record<string, unknown> => v !== null && typeof v === "object"
  );
}

export async function getHinaFilterOptions(
  instrumentId: string
): Promise<HinaFilterOptions> {
  const [channels, dimensions, sizeObjects] = await Promise.all([
    distinctHinaChannelNames(instrumentId),
    distinctMetadataArrayValues(instrumentId, "dimensions"),
    distinctHinaSizeObjects(instrumentId),
  ]);

  const sizes = sizeObjects
    .map((obj) => ({
      value: JSON.stringify(obj),
      label: formatHinaSizes(obj),
    }))
    .filter((s) => s.label.length > 0)
    .sort((a, b) => a.label.localeCompare(b.label));

  return { channels, dimensions, sizes };
}

// ---------------------------------------------------------------------------
// Distinct metadata values for Epson V700 Scanner column filters.
// ---------------------------------------------------------------------------

export interface EpsonScannerFilterOptions {
  colorModes: string[];
  dpis: string[];
}

export async function getEpsonScannerFilterOptions(
  instrumentId: string
): Promise<EpsonScannerFilterOptions> {
  const [dpis, colorModes] = await Promise.all([
    distinctMetadataValues(instrumentId, "dpi"),
    distinctMetadataValues(instrumentId, "color_mode"),
  ]);
  return { dpis, colorModes };
}

// ---------------------------------------------------------------------------
// Distinct metadata values for Aunty column filters.
// ---------------------------------------------------------------------------

export interface AuntyLabeledOption {
  label: string;
  value: string;
}

export interface AuntyFilterOptions {
  analysisModes: string[];
  experimentTypes: AuntyLabeledOption[];
  rampRates: AuntyLabeledOption[];
  temperatures: AuntyLabeledOption[];
}

async function distinctAuntyExperimentTypes(
  instrumentId: string
): Promise<string[]> {
  const result = await db.execute<{ value: string }>(
    sql`select distinct value from (
          select ${instrumentRuns.metadata}->>'experiment_type' as value
            from ${instrumentRuns}
           where ${instrumentRuns.instrumentId} = ${instrumentId}
             and ${instrumentRuns.deletedAt} is null
             and jsonb_typeof(${instrumentRuns.metadata}->'experiment_type') = 'string'
          union
          select val as value
            from ${instrumentRuns},
                 lateral jsonb_array_elements_text(
                   ${instrumentRuns.metadata}->'experiment_type'
                 ) as val
           where ${instrumentRuns.instrumentId} = ${instrumentId}
             and ${instrumentRuns.deletedAt} is null
             and jsonb_typeof(${instrumentRuns.metadata}->'experiment_type') = 'array'
        ) as experiment_types
        where value is not null and value <> ''
        order by value`
  );
  return Array.from(result.rows, (r) => r.value).filter(Boolean);
}

async function distinctAuntyTemperaturePairs(
  instrumentId: string
): Promise<{ end: string; start: string }[]> {
  const result = await db.execute<{ end_temp: string; start_temp: string }>(
    sql`select distinct
          ${instrumentRuns.metadata}->>'start_temp_c' as start_temp,
          ${instrumentRuns.metadata}->>'end_temp_c' as end_temp
        from ${instrumentRuns}
        where ${instrumentRuns.instrumentId} = ${instrumentId}
          and ${instrumentRuns.deletedAt} is null
          and ${instrumentRuns.metadata}->>'start_temp_c' is not null
          and ${instrumentRuns.metadata}->>'end_temp_c' is not null`
  );
  return Array.from(result.rows, (r) => ({
    start: r.start_temp,
    end: r.end_temp,
  })).filter((r) => r.start && r.end);
}

function compareNumericStrings(a: string, b: string): number {
  return Number(a) - Number(b);
}

export async function getAuntyFilterOptions(
  instrumentId: string
): Promise<AuntyFilterOptions> {
  const [
    experimentTypeValues,
    analysisModes,
    temperaturePairs,
    holdTemperatures,
    rampRateValues,
  ] = await Promise.all([
    distinctAuntyExperimentTypes(instrumentId),
    distinctMetadataValues(instrumentId, "analysis_mode"),
    distinctAuntyTemperaturePairs(instrumentId),
    distinctMetadataValues(instrumentId, "temperature_c"),
    distinctMetadataValues(instrumentId, "rate_c_per_min"),
  ]);

  const experimentTypes = experimentTypeValues
    .map((value) => ({
      value,
      label: formatAuntyExperimentType(value),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));

  const rangeOptions = [...temperaturePairs]
    .sort((a, b) => {
      const byStart = compareNumericStrings(a.start, b.start);
      if (byStart !== 0) {
        return byStart;
      }
      return compareNumericStrings(a.end, b.end);
    })
    .map((pair) => ({
      value: encodeAuntyTemperatureFilter(pair.start, pair.end),
      label: formatAuntyTemperatureRange(pair.start, pair.end),
    }));
  const holdOptions = [...holdTemperatures]
    .sort(compareNumericStrings)
    .map((value) => ({
      value,
      label: formatAuntyHoldTemperature(value),
    }));
  const temperatures = [...rangeOptions, ...holdOptions];

  const rampRates = [...rampRateValues]
    .sort(compareNumericStrings)
    .map((value) => ({
      value,
      label: formatAuntyRampRate(value),
    }));

  return { analysisModes, experimentTypes, rampRates, temperatures };
}

// ---------------------------------------------------------------------------
// Dispatcher: fetch whichever per-instrument filter options apply to this
// instrument type. The discriminated return shape lets the caller narrow to
// the correct variant component without non-null assertions, and TS
// exhaustiveness-checks the switch so a newly added `InstrumentType` won't
// compile until it's handled here.
// ---------------------------------------------------------------------------

export type InstrumentFilterOptionsByType =
  | { kind: "plate_reader"; options: PlateReaderFilterOptions }
  | { kind: "gel_doc"; options: GelDocFilterOptions }
  | { kind: "qpcr"; options: QpcrFilterOptions }
  | { kind: "hina_microscope"; options: HinaFilterOptions }
  | { kind: "epson_v700_scanner"; options: EpsonScannerFilterOptions }
  | { kind: "aunty"; options: AuntyFilterOptions }
  | { kind: "default" };

export async function getInstrumentFilterOptions(
  instrumentType: InstrumentType,
  instrumentId: string
): Promise<InstrumentFilterOptionsByType> {
  switch (instrumentType) {
    case "plate_reader":
      return {
        kind: "plate_reader",
        options: await getPlateReaderFilterOptions(instrumentId),
      };
    case "gel_doc":
      return {
        kind: "gel_doc",
        options: await getGelDocFilterOptions(instrumentId),
      };
    case "qpcr":
      return {
        kind: "qpcr",
        options: await getQpcrFilterOptions(instrumentId),
      };
    case "hina_microscope":
      return {
        kind: "hina_microscope",
        options: await getHinaFilterOptions(instrumentId),
      };
    case "epson_v700_scanner":
      return {
        kind: "epson_v700_scanner",
        options: await getEpsonScannerFilterOptions(instrumentId),
      };
    case "aunty":
      return {
        kind: "aunty",
        options: await getAuntyFilterOptions(instrumentId),
      };
    case "generic":
    case "tape_station":
    case "instant_raman":
    case "dishcam":
      return { kind: "default" };
    default:
      return { kind: "default" };
  }
}

// ---------------------------------------------------------------------------
// Distinct users who have attributed any (non-deleted) run for this
// instrument — used to populate the "Ran By" column filter dropdown.
// ---------------------------------------------------------------------------

export interface RanByFilterOption {
  displayName: string;
  userId: string;
}

export async function getRanByFilterOptions(
  instrumentId?: string
): Promise<RanByFilterOption[]> {
  const rows = await db
    .selectDistinct({
      userId: users.id,
      name: users.name,
      email: users.email,
    })
    .from(runAttributions)
    .innerJoin(users, eq(users.id, runAttributions.userId))
    .innerJoin(instrumentRuns, eq(instrumentRuns.id, runAttributions.runId))
    .where(
      and(
        // Fleet-wide (dashboard) when no instrument is given; otherwise scope
        // to the one instrument's attributors.
        instrumentId
          ? eq(instrumentRuns.instrumentId, instrumentId)
          : undefined,
        isNull(instrumentRuns.deletedAt)
      )
    )
    .orderBy(users.name);

  return rows.map((r) => ({
    userId: r.userId,
    displayName: r.name ?? r.email ?? "Unknown",
  }));
}
