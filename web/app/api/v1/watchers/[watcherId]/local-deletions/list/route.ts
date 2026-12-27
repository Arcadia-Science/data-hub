import type { NextRequest } from "next/server";
import { authorizeToken } from "@/lib/api/auth";
import { apiError, NOT_FOUND, VALIDATION_ERROR } from "@/lib/api/errors";
import {
  backfillLocalFolder,
  listFilesToCheck,
} from "@/lib/api/local-deletion/listing";
import { localFolderFrom } from "@/lib/api/local-deletion/local-folder";
import { readRetentionPolicy } from "@/lib/api/local-deletion/policy";
import { effectiveRetentionMode } from "@/lib/api/local-deletion/policy-transitions";
import { localDeletionListBody, readJsonBody } from "@/lib/api/openapi";
import { withApiRoute } from "@/lib/api/route-handler";
import { isValidUUID } from "@/lib/api/validators";
import { watcherClientFrom } from "@/lib/api/watcher-compat";
import { enforceWatcherBinding, findActiveWatcher } from "@/lib/api/watchers";
import { db } from "@/lib/db";

// ---------------------------------------------------------------------------
// POST /api/v1/watchers/:watcherId/local-deletions/list
//
// The watcher asks which uploaded files to check for deletion from the
// instrument PC (watcher 1.6.0 and later, every minute). The answer has the
// instrument's retention mode and up to 20 files. A POST because the watch
// folder, which can hold a person's name, goes in the body.
//
// The first requests for an instrument also give its older files that folder,
// whatever the mode (see `backfillLocalFolder`).
// ---------------------------------------------------------------------------

export const POST = withApiRoute(
  async (
    request: NextRequest,
    { params }: { params: Promise<{ watcherId: string }> }
  ) => {
    // PAT-only, like every route a watcher calls: a session carries every scope.
    const authResult = await authorizeToken(request, "watchers:report");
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

    const body = await readJsonBody(request, localDeletionListBody);
    if (body instanceof Response) {
      return body;
    }

    const { instrumentId } = watcher;
    const isSupported = watcherClientFrom(request).supports("localDeletion");
    const folder = localFolderFrom(body.watch_directory);
    if (isSupported && folder !== null) {
      await backfillLocalFolder(instrumentId, folder);
    }

    const policy = await readRetentionPolicy(db, instrumentId);
    const mode = effectiveRetentionMode(policy.mode, isSupported);
    const files =
      folder === null
        ? []
        : await listFilesToCheck({
            folder,
            instrumentId,
            now: new Date(),
            policy: { ...policy, mode },
          });

    return Response.json({
      mode,
      policy_version: policy.version,
      files: files.map((file) => ({
        file_id: file.id,
        relative_path: file.relativePath,
      })),
    });
  }
);
