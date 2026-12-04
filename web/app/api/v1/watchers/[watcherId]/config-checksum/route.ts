import type { NextRequest } from "next/server";
import { authorizeToken } from "@/lib/api/auth";
import { apiError, NOT_FOUND, VALIDATION_ERROR } from "@/lib/api/errors";
import { withApiRoute } from "@/lib/api/route-handler";
import { isValidUUID } from "@/lib/api/validators";
import { enforceWatcherBinding, findActiveWatcher } from "@/lib/api/watchers";

export const GET = withApiRoute(
  async (
    request: NextRequest,
    { params }: { params: Promise<{ watcherId: string }> }
  ) => {
    // PAT-only: watcher config-drift poll. Sessions previously skipped
    // PAT↔watcher binding.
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

    if (!watcher.configChecksum) {
      return apiError(
        404,
        NOT_FOUND,
        "No config has been pushed for this watcher"
      );
    }

    return Response.json({ config_checksum: watcher.configChecksum });
  }
);
