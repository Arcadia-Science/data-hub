import { eq } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { authorizeToken } from "@/lib/api/auth";
import { apiError, NOT_FOUND, VALIDATION_ERROR } from "@/lib/api/errors";
import { patchArchiveJobBody, readJsonBody } from "@/lib/api/openapi";
import { withApiRoute } from "@/lib/api/route-handler";
import { isValidUUID } from "@/lib/api/validators";
import { enforceWatcherTokenArchiveJob } from "@/lib/api/watchers";
import { db } from "@/lib/db";
import { archiveJobs } from "@/lib/db/schema";

interface RouteContext {
  params: Promise<{ id: string }>;
}

// ---------------------------------------------------------------------------
// PATCH /api/v1/archive-jobs/:id
//
// Lambda callback used to flip an async build to its terminal state.
// PAT-only: the Lambda calls this with its `DATA_HUB_API_KEY` PAT.
// Browser sessions carry `*` and must not flip job status or rewrite
// `archive_bucket` / `archive_key`.
//
// A token that registered a watcher may update only its own instrument's
// jobs.
//
// Note: any other PAT with `archive-jobs:write` can still update a job
// (including writing arbitrary `archive_bucket`/`archive_key`). The UI
// does not trust this row's `status` for download readiness — it polls
// `/download-archive`, which short-circuits on an S3 HEAD against the
// canonical archive key. We can tighten by validating those fields
// against the canonical shape if abuse becomes a real concern.
// ---------------------------------------------------------------------------

const TERMINAL_STATUSES = new Set(["ready", "failed"]);

export const PATCH = withApiRoute(
  async (request: NextRequest, { params }: RouteContext) => {
    const authResult = await authorizeToken(request, "archive-jobs:write");
    if (authResult instanceof Response) {
      return authResult;
    }

    const { id } = await params;
    if (!isValidUUID(id)) {
      return apiError(400, VALIDATION_ERROR, "Invalid job ID format");
    }

    const denied = await enforceWatcherTokenArchiveJob(authResult, id);
    if (denied) {
      return denied;
    }

    const body = await readJsonBody(request, patchArchiveJobBody);
    if (body instanceof Response) {
      return body;
    }
    const status = body.status;

    if (status === "ready" && !(body.archive_bucket && body.archive_key)) {
      return apiError(
        400,
        VALIDATION_ERROR,
        "archive_bucket and archive_key are required when status is 'ready'"
      );
    }

    const update: Partial<typeof archiveJobs.$inferInsert> = { status };
    if (body.archive_bucket !== undefined) {
      update.archiveBucket = body.archive_bucket;
    }
    if (body.archive_key !== undefined) {
      update.archiveKey = body.archive_key;
    }
    if (body.size_bytes !== undefined) {
      update.sizeBytes = body.size_bytes;
    }
    if (body.error_message !== undefined) {
      update.errorMessage = body.error_message;
    }
    if (TERMINAL_STATUSES.has(status)) {
      update.completedAt = new Date();
    }

    const [updated] = await db
      .update(archiveJobs)
      .set(update)
      .where(eq(archiveJobs.id, id))
      .returning();

    if (!updated) {
      return apiError(404, NOT_FOUND, `Archive job '${id}' not found`);
    }

    return Response.json({
      id: updated.id,
      status: updated.status,
      archive_bucket: updated.archiveBucket,
      archive_key: updated.archiveKey,
      size_bytes: updated.sizeBytes,
      error_message: updated.errorMessage,
      completed_at: updated.completedAt,
    });
  }
);
