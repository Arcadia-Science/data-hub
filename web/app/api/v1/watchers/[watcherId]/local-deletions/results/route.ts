import type { NextRequest } from "next/server";
import { authorizeToken } from "@/lib/api/auth";
import { apiError, NOT_FOUND, VALIDATION_ERROR } from "@/lib/api/errors";
import { localFolderFrom } from "@/lib/api/local-deletion/local-folder";
import {
  type LocalDeletionResult,
  recordLocalDeletionResults,
} from "@/lib/api/local-deletion/results";
import { localDeletionResultsBody, readJsonBody } from "@/lib/api/openapi";
import { withApiRoute } from "@/lib/api/route-handler";
import { isValidUUID } from "@/lib/api/validators";
import { watcherClientFrom } from "@/lib/api/watcher-compat";
import { enforceWatcherBinding, findActiveWatcher } from "@/lib/api/watchers";

// ---------------------------------------------------------------------------
// POST /api/v1/watchers/:watcherId/local-deletions/results
//
// The watcher reports what it did with files from its list: deleted, not found,
// or kept with a reason. In a dry run it reports what it would not have found or
// deleted. The answer names every file Data Hub has dealt with, recorded or
// dropped, and the watcher sends the others again. See
// `recordLocalDeletionResults` for the rules.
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

    const body = await readJsonBody(request, localDeletionResultsBody);
    if (body instanceof Response) {
      return body;
    }

    // Nothing was listed for a watcher without the feature, so there is nothing
    // to record. Its results stay unacknowledged and aren't lost.
    if (!watcherClientFrom(request).supports("localDeletion")) {
      return Response.json({ acknowledged: [] });
    }

    const results = body.results.map((item): LocalDeletionResult => {
      const common = {
        dryRun: item.dry_run,
        fileId: item.file_id,
        folder: localFolderFrom(item.watch_directory),
        policyVersion: item.policy_version,
      };
      return item.outcome === "kept"
        ? { ...common, outcome: item.outcome, reason: item.reason }
        : { ...common, outcome: item.outcome };
    });
    return Response.json({
      acknowledged: await recordLocalDeletionResults(watcher, results),
    });
  }
);
