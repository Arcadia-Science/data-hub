import { and, eq, isNotNull, isNull } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { authorizeToken } from "@/lib/api/auth";
import { apiError, NOT_FOUND, VALIDATION_ERROR } from "@/lib/api/errors";
import { withApiRoute } from "@/lib/api/route-handler";
import { isValidUUID } from "@/lib/api/validators";
import { enforceWatcherBinding, findActiveWatcher } from "@/lib/api/watchers";
import { db } from "@/lib/db";
import { files, instrumentRuns } from "@/lib/db/schema";

export const GET = withApiRoute(
  async (
    request: NextRequest,
    { params }: { params: Promise<{ watcherId: string }> }
  ) => {
    // PAT-only: this is the watcher's poll, not a dashboard read. Sessions
    // previously skipped PAT↔watcher binding.
    const authResult = await authorizeToken(request, "watchers:read");
    if (authResult instanceof Response) {
      return authResult;
    }

    const { watcherId } = await params;
    if (!isValidUUID(watcherId)) {
      return apiError(400, VALIDATION_ERROR, "Invalid watcher ID format");
    }

    const watcher = await findActiveWatcher(watcherId);
    if (!watcher) {
      return apiError(404, NOT_FOUND, `Watcher '${watcherId}' not found`);
    }

    const bindingError = await enforceWatcherBinding(authResult, watcher);
    if (bindingError) {
      return bindingError;
    }

    // A file is "pending upload" when a user requested it via the web UI
    // (upload_requested_at is set) but it hasn't been uploaded yet
    // (uploaded_at is NULL). Scoped to the watcher's instrument so each
    // watcher only sees files relevant to its instrument. Files of a deleted
    // run are left out: the server refuses their uploads, so listing them would
    // only make the watcher fail on them. Deleting a run cancels its requests,
    // and this filter covers any that are still marked as requested.
    const rows = await db
      .select({
        id: files.id,
        instrument_id: instrumentRuns.instrumentId,
        run_id: instrumentRuns.runId,
        relative_path: files.relativePath,
        filename: files.filename,
        size_bytes: files.sizeBytes,
        // The watcher echoes this when it reports a failure, so the server can
        // tell a failure of this request from one of an earlier request.
        upload_requested_at: files.uploadRequestedAt,
      })
      .from(files)
      .innerJoin(instrumentRuns, eq(files.instrumentRunId, instrumentRuns.id))
      .where(
        and(
          eq(instrumentRuns.instrumentId, watcher.instrumentId),
          isNull(instrumentRuns.deletedAt),
          isNotNull(files.uploadRequestedAt),
          isNull(files.uploadedAt),
          isNull(files.deletedAt)
        )
      );

    return Response.json({ files: rows });
  }
);
