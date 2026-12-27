import { eq } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { authorizeToken } from "@/lib/api/auth";
import { apiError, UPGRADE_REQUIRED, VALIDATION_ERROR } from "@/lib/api/errors";
import { watchDirectoryFrom } from "@/lib/api/local-deletion/local-folder";
import { heartbeatBody, readJsonBody } from "@/lib/api/openapi";
import { withApiRoute } from "@/lib/api/route-handler";
import { isValidUUID } from "@/lib/api/validators";
import { isRestartStopReason } from "@/lib/api/watcher-status";
import { stampStopReasonOnRecentStop } from "@/lib/api/watcher-stop-reasons";
import { isBelowFloor } from "@/lib/api/watcher-versions";
import {
  callerMayActForWatcher,
  clearAutoUploadMarks,
  enforceWatcherBinding,
  findWatcherIncludingDeleted,
  revertUploadQueueIfWatcherOffline,
  watcherDeregisteredResponse,
  watcherNotFoundResponse,
} from "@/lib/api/watchers";
import { db } from "@/lib/db";
import {
  watcherHeartbeats,
  watcherReleaseConfig,
  watchers,
} from "@/lib/db/schema";

export const POST = withApiRoute(
  async (
    request: NextRequest,
    { params }: { params: Promise<{ watcherId: string }> }
  ) => {
    // PAT-only: sessions carry `*` and previously could stop any watcher
    // (heartbeat is never called from the dashboard).
    const authResult = await authorizeToken(request, "watchers:report");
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
      // A watcher stops for good on `WATCHER_DEREGISTERED`, so only a caller that
      // may act for this watcher gets it: a token that `enforceWatcherBinding`
      // would let through for an active watcher. The check is made without
      // claiming the row, because a deregistered watcher is never claimed. Any
      // other token gets the reply for a watcher that does not exist, so it can't
      // learn that a watcher it does not own was deregistered.
      return (await callerMayActForWatcher(authResult, watcher))
        ? watcherDeregisteredResponse(watcherId)
        : watcherNotFoundResponse(watcherId);
    }

    const bindingError = await enforceWatcherBinding(authResult, watcher);
    if (bindingError) {
      return bindingError;
    }

    const body = await readJsonBody(request, heartbeatBody);
    if (body instanceof Response) {
      return body;
    }
    const { status } = body;

    const timestamp = body.timestamp ? new Date(body.timestamp) : new Date();
    if (Number.isNaN(timestamp.getTime())) {
      return apiError(400, VALIDATION_ERROR, "Invalid timestamp");
    }

    // Enforce the configured min-supported-version floor before recording
    // anything. Below-floor watchers are sent away with a 426 so they
    // can't keep heartbeating (and silently look "alive") while skipping
    // a mandatory upgrade. We compare against `body.watcher_version`
    // rather than the stored `watchers.watcher_version` so the very first
    // heartbeat after a manual upgrade is judged on the new version, not
    // the stale stored one. The singleton constraint on
    // `watcher_release_config` keeps this a constant-cost select.
    const reportedVersion = body.watcher_version || null;
    const [releaseRow] = await db
      .select({
        minSupportedVersion: watcherReleaseConfig.minSupportedVersion,
        latestVersion: watcherReleaseConfig.latestVersion,
      })
      .from(watcherReleaseConfig);

    if (
      releaseRow &&
      isBelowFloor(reportedVersion, releaseRow.minSupportedVersion)
    ) {
      return apiError(
        426,
        UPGRADE_REQUIRED,
        `Watcher version ${reportedVersion} is below the minimum supported version ${releaseRow.minSupportedVersion}. Self-update before continuing.`,
        {
          current_version: reportedVersion,
          min_supported_version: releaseRow.minSupportedVersion,
          latest_version: releaseRow.latestVersion,
        }
      );
    }

    // A reason is kept for a `waiting` watcher (why it waits) and for a watcher
    // that stopped for a restart (see `RESTART_STOP_REASONS`), because a watcher
    // like that reads Unresponsive if it isn't back in time. Every other status
    // and every other reason is dropped.
    const reportedReason = body.status_reason?.trim() || null;
    const stoppedForRestart =
      status === "stopped" && isRestartStopReason(reportedReason);
    const statusReason =
      status === "waiting" || stoppedForRestart ? reportedReason : null;

    const runningWatchDirectory = watchDirectoryFrom(body.watch_directory);

    // Two parallel writes: (1) append to the heartbeat history log, and
    // (2) update the watcher's denormalized last_heartbeat_at + status so
    // staleness checks don't need to scan the heartbeats table.
    //
    // API field names differ from DB columns — the watcher CLI sends verbose
    // names (e.g. "files_uploaded_since_last_heartbeat") that map to shorter
    // column names (e.g. "files_uploaded_since_last").
    await Promise.all([
      db.insert(watcherHeartbeats).values({
        watcherId,
        timestamp,
        status,
        uploadMode: body.upload_mode ?? null,
        filesUploadedSinceLast: body.files_uploaded_since_last_heartbeat ?? 0,
        runsReportedSinceLast: body.runs_reported_since_last_heartbeat ?? 0,
        errorsSinceLast: body.errors_since_last_heartbeat ?? 0,
        uptimeSeconds: body.uptime_seconds ?? null,
      }),
      db
        .update(watchers)
        .set({
          lastHeartbeatAt: new Date(),
          status,
          statusReason,
          // Watchers older than 1.4.0 don't send this, so leave it alone.
          ...(body.config_revision === undefined
            ? {}
            : { appliedConfigRevision: body.config_revision }),
          // Older watchers (pre-version-reporting) won't include this field —
          // fall back to the existing value rather than nulling it out so the
          // dashboard keeps the last-known version visible.
          ...(reportedVersion ? { watcherVersion: reportedVersion } : {}),
          // A heartbeat without a folder leaves the last one it named.
          ...(runningWatchDirectory ? { runningWatchDirectory } : {}),
        })
        .where(eq(watchers.id, watcherId)),
    ]);

    // The stop's own event can't always say why (an update installed through the
    // Windows upgrade worker stops the service from outside, so its message is
    // plain "Service stopped"), so the reason goes onto that event, where
    // Activity and Health read it. Best-effort, like the revert below: the
    // heartbeat is already committed. If the event hasn't arrived yet, the events
    // route does the same from the watcher's row.
    if (stoppedForRestart && reportedReason) {
      try {
        await stampStopReasonOnRecentStop(watcherId, reportedReason, timestamp);
      } catch (err) {
        console.error(
          `[watcher-heartbeat] stop reason not recorded for watcher ${watcherId}: ${err}`
        );
      }
    }

    // A graceful `stopped` heartbeat (shutdown) means this watcher can't drain
    // its queue, so revert anything left in `upload_requested`. We deliberately
    // ignore `registered`: it's a transient startup state, and reverting there
    // would churn the queue on every restart (`registered` → `watching`) when the
    // watcher is about to come back and drain it. The cron sweep backstops a
    // watcher that registers and then dies. The helper re-checks online status.
    //
    // The exception is a watcher that stopped for a restart: Windows shutting
    // down or restarting (watcher 1.4.1 and later mark that heartbeat), or an
    // update (a later watcher marks that one). It is coming back, so the queue
    // stays for the watcher to drain after the restart, and the cron sweep
    // cancels it if no heartbeat follows within its grace window. Older watchers
    // never send a mark, and for them nothing changes.
    //
    // Best-effort: the heartbeat itself is already committed above, so a failure
    // here must not fail the response (the watcher would treat a 500 as a missed
    // heartbeat).
    if (status === "stopped" && !stoppedForRestart) {
      try {
        await revertUploadQueueIfWatcherOffline({
          instrumentId: watcher.instrumentId,
          watcherId,
          reason: "watcher_stopped",
        });
      } catch (err) {
        console.error(
          `[watcher-heartbeat] upload-queue revert failed for watcher ${watcherId}: ${err}`
        );
      }
    }

    // A watcher in manual mode uploads only what someone requests, so files it
    // said it would upload (while in auto mode) read "Not uploaded" again.
    // Best-effort, like the revert above.
    if (body.upload_mode === "manual") {
      try {
        await clearAutoUploadMarks(watcher.instrumentId);
      } catch (err) {
        console.error(
          `[watcher-heartbeat] auto-upload marks not cleared for watcher ${watcherId}: ${err}`
        );
      }
    }

    // A watcher that has seen a lower revision fetches the latest one. Older
    // watchers ignore the extra field.
    return Response.json({
      ok: true,
      config_revision: watcher.configRevision ?? null,
    });
  }
);
