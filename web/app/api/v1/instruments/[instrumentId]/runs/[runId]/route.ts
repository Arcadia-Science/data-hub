import { and, eq, isNull } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { surfaceEvent, trackEvent } from "@/lib/analytics/track";
import { actorRefFromAuth, actorToken, actorUser } from "@/lib/api/actor";
import { authorize, authorizeToken } from "@/lib/api/auth";
import {
  apiError,
  apiErrorFromResult,
  NOT_FOUND,
  runDeletedError,
} from "@/lib/api/errors";
import { loadTokenRefs, tokenRefFor } from "@/lib/api/file-deleters";
import {
  foldEarlierAcquiredAt,
  lookupRunByNaturalKey,
  parseAcquiredAt,
} from "@/lib/api/instrument-runs";
import { getRunLocalCopy } from "@/lib/api/local-deletion/run-copy";
import {
  fileLocalCopyToRest,
  localCopyToRest,
} from "@/lib/api/local-deletion/wire";
import { runNotebookToWire } from "@/lib/api/notebook-wire";
import { listNotebooksForRun } from "@/lib/api/notebooks";
import { patchRunBody, readJsonBody } from "@/lib/api/openapi";
import { withApiRoute } from "@/lib/api/route-handler";
import { recordDetectedFiles } from "@/lib/api/run-file-identity";
import { readRunIdParam } from "@/lib/api/run-id-param";
import { softDeleteRun } from "@/lib/api/run-lifecycle";
import { watcherClientFrom } from "@/lib/api/watcher-compat";
import { enforceWatcherTokenInstrument } from "@/lib/api/watchers";
import { db } from "@/lib/db";
import { files, instrumentRuns } from "@/lib/db/schema";
import { getPresignedDownloadUrl } from "@/lib/s3";

interface RouteContext {
  params: Promise<{ instrumentId: string; runId: string }>;
}

// ---------------------------------------------------------------------------
// GET /api/v1/instruments/:instrumentId/runs/:runId
//
// Full run detail — files (with pre-signed download URLs) and run-level
// metadata. Deleted files are left out unless `?include_deleted=true`, and each
// file reports `deleted_at` and who deleted it, the way the run does. The run and
// each file also say what became of the copy on the instrument PC.
// ---------------------------------------------------------------------------

export const GET = withApiRoute(
  async (request: NextRequest, { params }: RouteContext) => {
    const authResult = await authorize(request, "runs:read");
    if (authResult instanceof Response) {
      return authResult;
    }

    const { instrumentId, runId: runIdParam } = await params;
    const runId = readRunIdParam(request.headers, runIdParam);
    const run = await lookupRunByNaturalKey(instrumentId, runId);

    if (!run) {
      return apiError(
        404,
        NOT_FOUND,
        `Run '${runId}' not found for instrument '${instrumentId}'`
      );
    }

    const includeDeleted =
      request.nextUrl.searchParams.get("include_deleted") === "true";
    const [fileRows, runNotebooks, localCopy] = await Promise.all([
      db
        .select()
        .from(files)
        .where(
          and(
            eq(files.instrumentRunId, run.id),
            includeDeleted ? undefined : isNull(files.deletedAt)
          )
        )
        .orderBy(files.createdAt, files.id),
      listNotebooksForRun(run.id),
      getRunLocalCopy(run),
    ]);
    const deleterTokens = await loadTokenRefs(
      fileRows.map((f) => f.deletedByToken)
    );

    // Generate short-lived pre-signed URLs only for files that have been
    // uploaded to S3 (s3Key is non-null). Detected/queued files get null.
    const filesWithUrls = await Promise.all(
      fileRows.map(async (f) => ({
        id: f.id,
        filename: f.filename,
        relative_path: f.relativePath,
        s3_key: f.s3Key,
        content_type: f.contentType,
        size_bytes: f.sizeBytes,
        category: f.category,
        status: f.status,
        metadata: f.metadata,
        error_message: f.errorMessage,
        upload_failure_reason: f.uploadFailureReason,
        upload_failed_at: f.uploadFailedAt,
        detected_at: f.detectedAt,
        upload_requested_at: f.uploadRequestedAt,
        uploaded_at: f.uploadedAt,
        processed_at: f.processedAt,
        processing_started_at: f.processingStartedAt,
        download_url:
          f.s3Bucket && f.s3Key
            ? await getPresignedDownloadUrl(f.s3Bucket, f.s3Key)
            : null,
        created_at: f.createdAt,
        file_created_at: f.fileCreatedAt,
        deleted_at: f.deletedAt,
        deleted_by: f.deletedBy,
        deleted_by_token: tokenRefFor(deleterTokens, f.deletedByToken),
        ...fileLocalCopyToRest(f),
      }))
    );

    return Response.json({
      id: run.id,
      instrument_id: run.instrumentId,
      instrument_display_name: run.instrumentDisplayName,
      run_id: run.runId,
      source: run.source,
      watcher_id: run.watcherId,
      created_at: run.createdAt,
      acquired_at: run.acquiredAt,
      updated_at: run.updatedAt,
      deleted_at: run.deletedAt,
      deleted_by: actorUser(run.deletedBy)?.userId ?? null,
      deleted_by_token: actorToken(run.deletedBy),
      metadata: run.metadata,
      attributions: run.attributions,
      lab_notebooks: runNotebooks.map(runNotebookToWire),
      local_copy: localCopyToRest(localCopy),
      files: filesWithUrls,
    });
  }
);

// ---------------------------------------------------------------------------
// PATCH /api/v1/instruments/:instrumentId/runs/:runId
//
// Supports two payload shapes:
//   - { metadata: {...} } — full replacement of run-level metadata
//   - { detected_files: [...] } — upsert new detected files (watcher path)
// Rejects updates to soft-deleted runs with 409.
//
// PAT-only: session `*` would let any member overwrite Lambda metadata or
// inject detected files. GET/DELETE stay session-reachable for the UI.
// A token that registered a watcher may PATCH or DELETE only its own
// instrument's runs.
// ---------------------------------------------------------------------------

export const PATCH = withApiRoute(
  async (request: NextRequest, { params }: RouteContext) => {
    const authResult = await authorizeToken(request, "runs:update");
    if (authResult instanceof Response) {
      return authResult;
    }

    const { instrumentId, runId: runIdParam } = await params;
    const denied = await enforceWatcherTokenInstrument(
      authResult,
      instrumentId
    );
    if (denied) {
      return denied;
    }
    const runId = readRunIdParam(request.headers, runIdParam);
    const run = await lookupRunByNaturalKey(instrumentId, runId);

    if (!run) {
      return apiError(
        404,
        NOT_FOUND,
        `Run '${runId}' not found for instrument '${instrumentId}'`
      );
    }

    if (run.deletedAt) {
      return runDeletedError(
        "This run was deleted on Data Hub. Restore it to make changes."
      );
    }

    const body = await readJsonBody(request, patchRunBody);
    if (body instanceof Response) {
      return body;
    }

    // Metadata is a full replacement (not a deep merge). The Lambda writes the
    // complete metadata object after processing. Patch-by-key would require a
    // read-then-merge cycle that adds complexity with no benefit at current scale.
    if (body.metadata !== undefined) {
      await db
        .update(instrumentRuns)
        .set({ metadata: body.metadata })
        .where(eq(instrumentRuns.id, run.id));
    }

    const incomingAcquiredAt = parseAcquiredAt(body);
    if (incomingAcquiredAt) {
      await foldEarlierAcquiredAt(run.id, incomingAcquiredAt);
    }

    // 1.1.0 watchers get a second row when the same name arrives from
    // another folder. Older watchers skip a name the run already has.
    await recordDetectedFiles(
      db,
      run.id,
      body.detected_files ?? [],
      watcherClientFrom(request).supports("renameDuplicateFilenames")
    );

    // Re-fetch the updated run to return current state.
    const updated = await lookupRunByNaturalKey(instrumentId, runId);

    return Response.json({
      id: updated?.id,
      instrument_id: updated?.instrumentId,
      instrument_display_name: updated?.instrumentDisplayName,
      run_id: updated?.runId,
      source: updated?.source,
      watcher_id: updated?.watcherId,
      metadata: updated?.metadata,
      created_at: updated?.createdAt,
      acquired_at: updated?.acquiredAt,
      updated_at: updated?.updatedAt,
      deleted_at: updated?.deletedAt,
    });
  }
);

// ---------------------------------------------------------------------------
// DELETE /api/v1/instruments/:instrumentId/runs/:runId
//
// Soft-delete only — sets deleted_at. Does NOT cascade to files or remove
// S3 objects. Data Hub has no hard-delete path: a soft-deleted run remains
// fully restorable indefinitely via POST .../restore.
// ---------------------------------------------------------------------------

export const DELETE = withApiRoute(
  async (request: NextRequest, { params }: RouteContext) => {
    const authResult = await authorize(request, "runs:delete");
    if (authResult instanceof Response) {
      return authResult;
    }

    const { instrumentId, runId: runIdParam } = await params;
    const denied = await enforceWatcherTokenInstrument(
      authResult,
      instrumentId
    );
    if (denied) {
      return denied;
    }
    const runId = readRunIdParam(request.headers, runIdParam);
    const result = await softDeleteRun({
      instrumentId,
      runId,
      actor: actorRefFromAuth(authResult),
    });

    if (!result.ok) {
      return apiErrorFromResult(result);
    }

    trackEvent("run_deleted", {
      ...surfaceEvent(authResult),
    });

    return Response.json({
      instrument_id: result.instrumentId,
      run_id: result.runId,
      deleted_at: result.deletedAt,
      deleted_by: result.deletedBy ?? null,
      deleted_by_token: result.deletedByToken ?? null,
      already_applied: result.alreadyApplied,
    });
  }
);
