import type { NextRequest } from "next/server";
import { actorRefFromAuth } from "@/lib/api/actor";
import {
  authorize,
  requireAdminForSession,
  requireExplicitTokenScope,
} from "@/lib/api/auth";
import { apiError, NOT_FOUND } from "@/lib/api/errors";
import { saveRetentionPolicy } from "@/lib/api/local-deletion/policy";
import { putLocalRetentionBody, readJsonBody } from "@/lib/api/openapi";
import { withApiRoute } from "@/lib/api/route-handler";
import { refuseWatcherTokenAdmin } from "@/lib/api/watchers";

// Sets whether the instrument's watcher deletes uploaded files from its PC, and
// after how many days. Separate from `PATCH /instruments/:id`, which any token
// with `instruments:write` may call.
export const PUT = withApiRoute(
  async (
    request: NextRequest,
    { params }: { params: Promise<{ instrumentId: string }> }
  ) => {
    const authResult = await authorize(request, "watchers:admin");
    if (authResult instanceof Response) {
      return authResult;
    }
    // Browser sessions must belong to an admin. Tokens must list
    // `watchers:admin` themselves: the legacy `watchers:write` and `*` that old
    // watcher PCs carry imply it, but must not let them switch deletion on.
    // A token that ever registered a watcher is refused even with the scope.
    const adminGate =
      (await requireAdminForSession(authResult)) ??
      requireExplicitTokenScope(authResult, "watchers:admin") ??
      (await refuseWatcherTokenAdmin(
        authResult,
        "A watcher's token can't change local file retention"
      ));
    if (adminGate) {
      return adminGate;
    }

    const { instrumentId } = await params;
    const body = await readJsonBody(request, putLocalRetentionBody);
    if (body instanceof Response) {
      return body;
    }

    const saved = await saveRetentionPolicy({
      actor: actorRefFromAuth(authResult),
      days: body.days ?? null,
      instrumentId,
      mode: body.mode,
    });
    if (!saved) {
      return apiError(404, NOT_FOUND, `Instrument '${instrumentId}' not found`);
    }

    return Response.json({
      mode: saved.mode,
      days: saved.days,
      policy_version: saved.version,
      updated_at: saved.updatedAt,
    });
  }
);
