import type { NextRequest } from "next/server";
import { authorizeToken } from "@/lib/api/auth";
import {
  apiError,
  apiErrorFromResult,
  NOT_FOUND,
  VALIDATION_ERROR,
} from "@/lib/api/errors";
import {
  readJsonBody,
  watcherConfigRevisionResultBody,
} from "@/lib/api/openapi";
import { withApiRoute } from "@/lib/api/route-handler";
import { isValidUUID } from "@/lib/api/validators";
import { watcherClientFrom } from "@/lib/api/watcher-compat";
import {
  recordConfigRevisionResult,
  toRevisionWire,
} from "@/lib/api/watcher-config/revisions";
import {
  cancelUploadRequestsAfterFolderChange,
  enforceWatcherBinding,
  findActiveWatcher,
} from "@/lib/api/watchers";

const REVISION_PATTERN = /^[1-9]\d{0,9}$/;

// The watcher reports whether it applied or rejected a revision. PAT-only,
// and only the watcher's own token may report.
export const POST = withApiRoute(
  async (
    request: NextRequest,
    { params }: { params: Promise<{ watcherId: string; revision: string }> }
  ) => {
    const authResult = await authorizeToken(request, "watchers:report");
    if (authResult instanceof Response) {
      return authResult;
    }

    const { watcherId, revision: rawRevision } = await params;
    if (!isValidUUID(watcherId)) {
      return apiError(400, VALIDATION_ERROR, "Invalid watcher ID format");
    }
    const revision = Number(rawRevision);
    if (!(REVISION_PATTERN.test(rawRevision) && revision <= 2_147_483_647)) {
      return apiError(400, VALIDATION_ERROR, "Invalid revision number");
    }

    const watcher = await findActiveWatcher(watcherId);
    if (!watcher) {
      return apiError(404, NOT_FOUND, `Watcher '${watcherId}' not found`);
    }

    const bindingError = await enforceWatcherBinding(authResult, watcher);
    if (bindingError) {
      return bindingError;
    }

    const body = await readJsonBody(request, watcherConfigRevisionResultBody);
    if (body instanceof Response) {
      return body;
    }

    // Watcher 1.5.0 and later no longer push `config.yaml` after applying a
    // revision, so the folder-change work that `PUT /watchers/:id/config`
    // does for older watchers happens here, in the same transaction as the
    // result. Decided from this request's version header, because the stored
    // version only changes at the next heartbeat and a watcher that just
    // updated can report a result first. An older watcher, or a request
    // without the header, still gets it from its push, and must not get it
    // twice.
    const cancelsUploadsHere =
      watcherClientFrom(request).supports("settingsFromServer");
    const result = await recordConfigRevisionResult({
      watcherId,
      revision,
      status: body.status,
      reason: body.reason ?? null,
      onFolderChange: cancelsUploadsHere
        ? async (change, tx) => {
            await cancelUploadRequestsAfterFolderChange(
              {
                watcherId,
                instrumentId: watcher.instrumentId,
                previousWatchDir: change.previous,
                nextWatchDir: change.next,
              },
              tx
            );
          }
        : undefined,
    });
    if (!result.ok) {
      return apiErrorFromResult(result);
    }

    return Response.json(toRevisionWire(result.revision));
  }
);
