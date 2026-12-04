import { eq } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { actorRefFromAuth } from "@/lib/api/actor";
import { authorize, requireAdminForSession } from "@/lib/api/auth";
import {
  apiError,
  CONFLICT,
  NOT_FOUND,
  VALIDATION_ERROR,
} from "@/lib/api/errors";
import { withApiRoute } from "@/lib/api/route-handler";
import { isValidUUID } from "@/lib/api/validators";
import { computeEffectiveStatus } from "@/lib/api/watcher-status";
import {
  deregisterWatcherRow,
  findWatcherIncludingDeleted,
  refuseWatcherTokenAdmin,
  watcherDeregisteredResponse,
  watcherNotFoundResponse,
} from "@/lib/api/watchers";
import { db } from "@/lib/db";
import { instruments, watchers } from "@/lib/db/schema";

export const GET = withApiRoute(
  async (
    request: NextRequest,
    { params }: { params: Promise<{ watcherId: string }> }
  ) => {
    const authResult = await authorize(request, "watchers:read");
    if (authResult instanceof Response) {
      return authResult;
    }

    const { watcherId } = await params;
    if (!isValidUUID(watcherId)) {
      return apiError(400, VALIDATION_ERROR, "Invalid watcher ID format");
    }

    const watcher = await findWatcherIncludingDeleted(watcherId);
    if (!watcher) {
      return watcherNotFoundResponse(watcherId);
    }
    if (watcher.deletedAt) {
      // This route has no binding check: any caller with `watchers:read` reads any
      // active watcher, and already sees a deregistered one, with its
      // `deleted_at`, in `GET /watchers?include_deleted=true`. So telling that
      // caller the watcher was deregistered shows it nothing new.
      return watcherDeregisteredResponse(watcherId);
    }

    const [instrument] = await db
      .select({
        displayName: instruments.displayName,
        status: instruments.status,
        confirmedAt: instruments.confirmedAt,
      })
      .from(instruments)
      .where(eq(instruments.id, watcher.instrumentId))
      .limit(1);

    return Response.json({
      id: watcher.id,
      instrument_id: watcher.instrumentId,
      instrument_display_name: instrument?.displayName ?? null,
      hostname: watcher.hostname,
      os_info: watcher.osInfo,
      config_checksum: watcher.configChecksum,
      config_yaml: watcher.configYaml,
      config_revision: watcher.configRevision,
      applied_config_revision: watcher.appliedConfigRevision,
      status: computeEffectiveStatus({
        ...watcher,
        instrumentStatus: instrument?.status ?? null,
        instrumentConfirmedAt: instrument?.confirmedAt ?? null,
      }),
      status_reason: watcher.statusReason,
      last_heartbeat_at: watcher.lastHeartbeatAt,
      created_at: watcher.createdAt,
      updated_at: watcher.updatedAt,
    });
  }
);

export const DELETE = withApiRoute(
  async (
    request: NextRequest,
    { params }: { params: Promise<{ watcherId: string }> }
  ) => {
    const authResult = await authorize(request, "watchers:admin");
    if (authResult instanceof Response) {
      return authResult;
    }

    // Browser callers (the Deregister dialog in Settings › Watchers) must
    // additionally be admins. A token that ever registered a watcher is
    // refused: the watcher never deregisters one, and a lab PC's token could
    // otherwise free another instrument and register itself there. Other PATs
    // pass on the `watchers:admin` scope.
    const adminGate =
      (await requireAdminForSession(authResult)) ??
      (await refuseWatcherTokenAdmin(
        authResult,
        "A watcher's token can't remove or reconfigure watchers"
      ));
    if (adminGate) {
      return adminGate;
    }

    const { watcherId } = await params;
    if (!isValidUUID(watcherId)) {
      return apiError(400, VALIDATION_ERROR, "Invalid watcher ID format");
    }

    // Intentionally does NOT use findActiveWatcher() here — we need to
    // distinguish "not found" (404) from "already soft-deleted" (409).
    const [watcher] = await db
      .select({
        id: watchers.id,
        instrumentId: watchers.instrumentId,
        deletedAt: watchers.deletedAt,
      })
      .from(watchers)
      .where(eq(watchers.id, watcherId))
      .limit(1);

    if (!watcher) {
      return apiError(404, NOT_FOUND, `Watcher '${watcherId}' not found`);
    }

    if (watcher.deletedAt) {
      return apiError(409, CONFLICT, "Watcher is already deleted");
    }

    const now = await deregisterWatcherRow(
      { id: watcher.id, instrumentId: watcher.instrumentId },
      "watcher_deregistered",
      actorRefFromAuth(authResult)
    );

    return Response.json({ id: watcherId, deleted_at: now });
  }
);
