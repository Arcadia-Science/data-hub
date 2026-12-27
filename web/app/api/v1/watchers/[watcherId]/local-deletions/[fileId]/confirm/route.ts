import type { NextRequest } from "next/server";
import { authorizeToken } from "@/lib/api/auth";
import {
  apiError,
  NOT_FOUND,
  SERVICE_UNAVAILABLE,
  VALIDATION_ERROR,
} from "@/lib/api/errors";
import {
  confirmLocalDeletion,
  recordDryRunReason,
} from "@/lib/api/local-deletion/confirm";
import { localFolderFrom } from "@/lib/api/local-deletion/local-folder";
import { localDeletionConfirmBody, readJsonBody } from "@/lib/api/openapi";
import { withApiRoute } from "@/lib/api/route-handler";
import { isValidUUID } from "@/lib/api/validators";
import { watcherClientFrom } from "@/lib/api/watcher-compat";
import { enforceWatcherBinding, findActiveWatcher } from "@/lib/api/watchers";

const FILE_ID_PATTERN = /^[1-9]\d{0,15}$/;
const S3_RETRY_AFTER_SECONDS = 60;

// ---------------------------------------------------------------------------
// POST /api/v1/watchers/:watcherId/local-deletions/:fileId/confirm
//
// The watcher has hashed one file from its list and asks whether to delete it
// from the instrument PC. `go: true` is the only permission to delete, for this
// file and now. `confirmLocalDeletion` has the checks.
//
// Answers 503 when S3 failed or didn't answer. Nothing is recorded then. The
// watcher treats any failed request as a no-go, and the file is listed again.
// ---------------------------------------------------------------------------

export const POST = withApiRoute(
  async (
    request: NextRequest,
    { params }: { params: Promise<{ watcherId: string; fileId: string }> }
  ) => {
    // PAT-only, like every route a watcher calls: a session carries every scope.
    const authResult = await authorizeToken(request, "watchers:report");
    if (authResult instanceof Response) {
      return authResult;
    }

    const { watcherId, fileId } = await params;
    if (!isValidUUID(watcherId)) {
      return apiError(400, VALIDATION_ERROR, "Invalid watcher ID format");
    }
    if (!FILE_ID_PATTERN.test(fileId)) {
      return apiError(400, VALIDATION_ERROR, "Invalid file ID");
    }

    const watcher = await findActiveWatcher(watcherId);
    if (!watcher) {
      return apiError(404, NOT_FOUND, `Watcher '${watcherId}' not found`);
    }

    const bindingError = await enforceWatcherBinding(authResult, watcher);
    if (bindingError) {
      return bindingError;
    }

    const body = await readJsonBody(request, localDeletionConfirmBody);
    if (body instanceof Response) {
      return body;
    }

    // A watcher without the feature is treated as if the mode were `off`.
    if (!watcherClientFrom(request).supports("localDeletion")) {
      return Response.json({
        go: false,
        dry_run: body.dry_run,
        reason: "policy_changed",
      });
    }

    await recordDryRunReason(watcher, body.dry_run_reason ?? null);
    const answer = await confirmLocalDeletion(watcher, Number(fileId), {
      crc64nvme: body.crc64nvme,
      dryRun: body.dry_run,
      folder: localFolderFrom(body.watch_directory),
      policyVersion: body.policy_version,
      sizeBytes: body.size_bytes,
    });
    if (!answer) {
      return apiError(
        503,
        SERVICE_UNAVAILABLE,
        "S3 didn't answer, so the file can't be confirmed now. Keep it and ask again later.",
        undefined,
        { "Retry-After": String(S3_RETRY_AFTER_SECONDS) }
      );
    }

    return Response.json({
      go: answer.go,
      dry_run: answer.dryRun,
      reason: answer.reason,
    });
  }
);
