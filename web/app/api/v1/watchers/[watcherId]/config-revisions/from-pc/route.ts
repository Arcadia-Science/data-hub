import type { NextRequest } from "next/server";
import { actorRefFromAuth } from "@/lib/api/actor";
import { authorizeToken } from "@/lib/api/auth";
import {
  apiError,
  apiErrorFromResult,
  NOT_FOUND,
  VALIDATION_ERROR,
} from "@/lib/api/errors";
import { createPcConfigRevisionBody, readJsonBody } from "@/lib/api/openapi";
import { withApiRoute } from "@/lib/api/route-handler";
import { isValidUUID } from "@/lib/api/validators";
import { createPcConfigRevision } from "@/lib/api/watcher-config/revisions";
import {
  enforceWatcherBinding,
  findActiveWatcher,
  getWatcherById,
} from "@/lib/api/watchers";

// Watcher 1.5.0 and later send settings changed on the instrument PC (`init`
// and `config edit`) here. The change is stored as a pending `pc` revision,
// and the running watcher applies it the way it applies a change saved in
// Data Hub. PAT-only, and only the watcher's own token may send it. The admin
// route, `POST …/config-revisions`, keeps refusing watcher tokens.
export const POST = withApiRoute(
  async (
    request: NextRequest,
    { params }: { params: Promise<{ watcherId: string }> }
  ) => {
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

    // A watcher with no live token, for example after its token was revoked, is
    // claimed by the first token that calls one of the routes meant for the
    // watcher itself. This is one of them, so a claim here also allows a
    // settings change. Refusing it only here wouldn't help, because the same
    // token can claim the watcher with one heartbeat first, and it would break
    // `config edit` on a PC that got a new token.
    const bindingError = await enforceWatcherBinding(authResult, watcher);
    if (bindingError) {
      return bindingError;
    }

    const body = await readJsonBody(request, createPcConfigRevisionBody);
    if (body instanceof Response) {
      return body;
    }

    const result = await createPcConfigRevision({
      watcherId,
      baseRevision: body.base_revision,
      settings: body.settings,
      actor: actorRefFromAuth(authResult),
    });
    if (!result.ok) {
      return apiErrorFromResult(result);
    }

    // The CLI waits for the watcher to apply the change only when the watcher
    // is running, so it needs the same status the watcher list shows.
    const detail = await getWatcherById(watcherId);
    return Response.json(
      {
        revision: result.revision.revision,
        status: result.revision.status,
        watcher_status: detail?.effectiveStatus ?? "stopped",
      },
      { status: 201 }
    );
  }
);
