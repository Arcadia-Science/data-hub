import { eq } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { actorRefFromAuth } from "@/lib/api/actor";
import { authorizeToken } from "@/lib/api/auth";
import { apiError, NOT_FOUND, VALIDATION_ERROR } from "@/lib/api/errors";
import { readJsonBody, watcherConfigBody } from "@/lib/api/openapi";
import { withApiRoute } from "@/lib/api/route-handler";
import { isValidUUID } from "@/lib/api/validators";
import { extractWatchDirectory } from "@/lib/api/watcher-config/from-yaml";
import { recordWatcherConfigPush } from "@/lib/api/watcher-config/revisions";
import { sameWatchPath } from "@/lib/api/watcher-config/settings";
import {
  enforceWatcherBinding,
  findActiveWatcher,
  revertPendingUploadRequests,
} from "@/lib/api/watchers";
import { db } from "@/lib/db";
import { watcherEvents, watchers } from "@/lib/db/schema";

export const PUT = withApiRoute(
  async (
    request: NextRequest,
    { params }: { params: Promise<{ watcherId: string }> }
  ) => {
    // PAT-only: sessions carry `*` and would let any member overwrite
    // stored watcher config (dashboard never PUTs this).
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

    const body = await readJsonBody(request, watcherConfigBody);
    if (body instanceof Response) {
      return body;
    }

    const previousWatchDir = extractWatchDirectory(watcher.configYaml);
    const nextWatchDir = extractWatchDirectory(body.config_yaml);

    await db
      .update(watchers)
      .set({
        configChecksum: body.config_checksum,
        configYaml: body.config_yaml,
      })
      .where(eq(watchers.id, watcherId));

    // A watch_directory change orphans every pending request: each carries a
    // relative_path under the old root that no longer resolves. Revert them to
    // `detected` to drain the queue instead of erroring each poll.
    // Gated on a known previous dir so first-push / unrelated edits don't
    // revert spuriously. Compared normalized, so retyping `D:\Exports` as
    // `d:/exports/` doesn't count as a move.
    if (
      previousWatchDir &&
      nextWatchDir &&
      !sameWatchPath(previousWatchDir, nextWatchDir)
    ) {
      const revertedIds = await revertPendingUploadRequests(
        watcher.instrumentId
      );
      if (revertedIds.length > 0) {
        await db.insert(watcherEvents).values({
          watcherId,
          eventType: "config_synced",
          message: `Cancelled ${revertedIds.length} pending upload request(s) after watch directory changed`,
          details: {
            kind: "upload_requests_cancelled",
            cancelled_count: revertedIds.length,
            previous_watch_directory: previousWatchDir,
            watch_directory: nextWatchDir,
          },
          timestamp: new Date(),
        });
      }
    }

    // Record the pushed settings in the revision history. An edit made on the
    // PC becomes a `pc` revision; a push that matches a pending change proves
    // the watcher applied it.
    const configRevision = await recordWatcherConfigPush({
      watcherId,
      configYaml: body.config_yaml,
      basedOnRevision: body.based_on_revision ?? null,
      modifiedAt: body.modified_at ? new Date(body.modified_at) : null,
      tokenActor: actorRefFromAuth(authResult),
    });

    return Response.json({
      config_checksum: body.config_checksum,
      config_revision: configRevision,
    });
  }
);
