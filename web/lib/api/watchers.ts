import {
  and,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { cache } from "react";
import {
  type Actor,
  type ActorRef,
  actorColumns,
  resolveActor,
} from "@/lib/api/actor";
import type { AuthResult } from "@/lib/api/auth";
import {
  apiError,
  FORBIDDEN,
  NOT_FOUND,
  WATCHER_DEREGISTERED,
} from "@/lib/api/errors";
import { getInstrumentConnectionState } from "@/lib/api/instrument-watchers";
import { touchRuns } from "@/lib/api/touch-runs";
import { UPLOAD_REQUEST_CANCELLED_RESET } from "@/lib/api/upload-state";
import {
  decideWatcherBinding,
  isBoundToOtherToken,
  type RegisteredWatcher,
  tokenMayActOnInstrument,
  tokenMayAdminister,
} from "@/lib/api/watcher-binding";
import {
  type ConfigRevisionStatus,
  currentRevisionStatusSql,
  pcEditAwaitingRestartSql,
} from "@/lib/api/watcher-config/revisions";
import { sameWatchPath } from "@/lib/api/watcher-config/settings";
import {
  computeEffectiveStatus,
  type EffectiveStatus,
  FIRST_CHECK_IN_GRACE_MS,
  RESTART_STOP_REASONS,
  STALE_THRESHOLD_MS,
  UPLOAD_REQUEST_REVERT_GRACE_MS,
} from "@/lib/api/watcher-status";
import { type DbExecutor, db } from "@/lib/db";
import {
  archiveJobs,
  files,
  instrumentRuns,
  instruments,
  personalAccessTokens,
  users,
  watcherEvents,
  watcherEventTypeEnum,
  watcherHeartbeats,
  watchers,
} from "@/lib/db/schema";

export async function findActiveWatcher(watcherId: string) {
  const [watcher] = await db
    .select()
    .from(watchers)
    .where(and(eq(watchers.id, watcherId), isNull(watchers.deletedAt)))
    .limit(1);

  return watcher ?? null;
}

/**
 * The watcher's row, deregistered or not. Only for the routes that tell a
 * deregistered watcher from one that never existed (see
 * `watcherDeregisteredResponse`); every other route uses `findActiveWatcher`.
 */
export async function findWatcherIncludingDeleted(watcherId: string) {
  const [watcher] = await db
    .select()
    .from(watchers)
    .where(eq(watchers.id, watcherId))
    .limit(1);

  return watcher ?? null;
}

/** The 404 for a watcher ID that has no row at all. */
export function watcherNotFoundResponse(watcherId: string): Response {
  return apiError(404, NOT_FOUND, `Watcher '${watcherId}' not found`);
}

/**
 * The 404 for a watcher whose row exists but was deregistered. The watcher
 * CLI stops on its `WATCHER_DEREGISTERED` code (and on nothing else), so it is
 * only for callers that may know the watcher is gone: see
 * `callerMayActForWatcher` and the comments in the routes that use it.
 */
export function watcherDeregisteredResponse(watcherId: string): Response {
  return apiError(
    404,
    WATCHER_DEREGISTERED,
    `Watcher '${watcherId}' was deregistered`
  );
}

/**
 * Whether `enforceWatcherBinding` would let this caller act for the watcher,
 * decided without changing anything: a token that is the watcher's registered
 * token, or one that could claim the binding (none, or a binding to a token
 * that was revoked). Sessions never may. It is how a route decides whether to
 * tell the caller that a deregistered watcher is deregistered, since a
 * deregistered row must not be claimed, and anyone else gets the same reply as
 * for a watcher that does not exist.
 *
 * The rule that a binding to a revoked token counts as no binding is also in
 * `enforceWatcherBinding`, as the `inArray` subquery of its claim. Change them
 * together.
 */
export async function callerMayActForWatcher(
  authResult: AuthResult,
  watcher: { registeredByToken: string | null }
): Promise<boolean> {
  const bound = watcher.registeredByToken;
  const verdict = decideWatcherBinding(authResult, bound);
  if (verdict === "allow" || verdict === "tofu") {
    return true;
  }
  if (bound === null || !isBoundToOtherToken(authResult, bound)) {
    return false;
  }
  const [boundToken] = await db
    .select({ revokedAt: personalAccessTokens.revokedAt })
    .from(personalAccessTokens)
    .where(eq(personalAccessTokens.id, bound))
    .limit(1);
  return Boolean(boundToken?.revokedAt);
}

/**
 * Returns null when the caller may act on this watcher, or a Response the
 * handler should return. Sessions are denied — watcher agent routes are
 * PAT-only via `authorizeToken`. Token callers must match the watcher's
 * registered PAT. A null binding, or a binding to a revoked token, is claimed
 * trust-on-first-use (atomic), then enforced thereafter.
 */
export async function enforceWatcherBinding(
  authResult: AuthResult,
  watcher: { id: string; registeredByToken: string | null }
): Promise<Response | null> {
  const verdict = decideWatcherBinding(authResult, watcher.registeredByToken);

  if (verdict === "allow") {
    return null;
  }

  // Revoking a token clears its bindings, but a request that authenticated
  // just before the revoke can still bind afterwards. So a binding to a
  // revoked token counts as no binding. Only a token bound elsewhere gets
  // this second look, which keeps the common allow path free of extra queries.
  const claimable =
    verdict === "tofu" ||
    isBoundToOtherToken(authResult, watcher.registeredByToken);
  const { tokenId } = authResult;
  if (!(claimable && tokenId)) {
    return apiError(403, FORBIDDEN, "Token is not authorized for this watcher");
  }

  // TOFU: first token to check in claims the row. The `where` clause makes
  // concurrent claims atomic: the loser re-reads and is denied. Its "bound to a
  // revoked token" subquery is the rule that `callerMayActForWatcher` repeats
  // in a read-only form. Change them together.
  const claimed = await db
    .update(watchers)
    .set({ registeredByToken: tokenId })
    .where(
      and(
        eq(watchers.id, watcher.id),
        or(
          isNull(watchers.registeredByToken),
          inArray(
            watchers.registeredByToken,
            db
              .select({ id: personalAccessTokens.id })
              .from(personalAccessTokens)
              .where(isNotNull(personalAccessTokens.revokedAt))
          )
        )
      )
    )
    .returning({ id: watchers.id });

  if (claimed.length > 0) {
    return null;
  }

  const [current] = await db
    .select({ registeredByToken: watchers.registeredByToken })
    .from(watchers)
    .where(eq(watchers.id, watcher.id))
    .limit(1);

  if (current?.registeredByToken === tokenId) {
    return null;
  }

  return apiError(403, FORBIDDEN, "Token is not authorized for this watcher");
}

// Every watcher this token registered, deregistered ones included.
function watchersRegisteredBy(tokenId: string): Promise<RegisteredWatcher[]> {
  return db
    .select({
      deletedAt: watchers.deletedAt,
      instrumentId: watchers.instrumentId,
    })
    .from(watchers)
    .where(eq(watchers.registeredByToken, tokenId));
}

const NOT_THIS_INSTRUMENT = "Token is not authorized for this instrument";
// Also used by `PATCH /files/:id`, which already has the file's run in hand.
export const NOT_THIS_FILE =
  "Token is not authorized for this file's instrument";

/**
 * Returns null when this caller may write to every instrument in
 * `instrumentIds`, or a 403 the handler should return. A watcher's token may
 * write only to its own instrument. Sessions and every other token, such as
 * the Lambda's, are not limited. See `tokenMayActOnInstrument` for the rule.
 */
export async function enforceWatcherTokenInstrument(
  authResult: AuthResult,
  instrumentIds: string | readonly string[],
  message = NOT_THIS_INSTRUMENT
): Promise<Response | null> {
  if (authResult.authMethod !== "token") {
    return null;
  }
  const registered = await watchersRegisteredBy(authResult.tokenId);
  const ids =
    typeof instrumentIds === "string" ? [instrumentIds] : instrumentIds;
  if (ids.every((id) => tokenMayActOnInstrument(registered, id))) {
    return null;
  }
  return apiError(403, FORBIDDEN, message);
}

// Shared by the checks that must look up which instrument a file or job
// belongs to. The lookup runs only for a token that registered a watcher, and
// a row it can't find passes, so the handler returns its own 404.
async function enforceWatcherTokenLookup(
  authResult: AuthResult,
  findInstrumentId: () => Promise<string | null>,
  message: string
): Promise<Response | null> {
  if (authResult.authMethod !== "token") {
    return null;
  }
  const registered = await watchersRegisteredBy(authResult.tokenId);
  if (registered.length === 0) {
    return null;
  }
  const instrumentId = await findInstrumentId();
  if (
    instrumentId === null ||
    tokenMayActOnInstrument(registered, instrumentId)
  ) {
    return null;
  }
  return apiError(403, FORBIDDEN, message);
}

/**
 * `enforceWatcherTokenInstrument` for a route with a file ID in its path. It
 * finds the file's instrument through its run, soft-deleted rows included, so
 * a refused token learns nothing more about another instrument's file.
 */
export function enforceWatcherTokenFile(
  authResult: AuthResult,
  fileId: number
): Promise<Response | null> {
  return enforceWatcherTokenLookup(
    authResult,
    async () => {
      const [row] = await db
        .select({ instrumentId: instrumentRuns.instrumentId })
        .from(files)
        .innerJoin(instrumentRuns, eq(instrumentRuns.id, files.instrumentRunId))
        .where(eq(files.id, fileId))
        .limit(1);
      return row?.instrumentId ?? null;
    },
    NOT_THIS_FILE
  );
}

/**
 * `enforceWatcherTokenInstrument` for `PATCH /archive-jobs/:id`. It finds the
 * job's instrument through the job's run.
 */
export function enforceWatcherTokenArchiveJob(
  authResult: AuthResult,
  jobId: string
): Promise<Response | null> {
  return enforceWatcherTokenLookup(
    authResult,
    async () => {
      const [row] = await db
        .select({ instrumentId: instrumentRuns.instrumentId })
        .from(archiveJobs)
        .innerJoin(
          instrumentRuns,
          eq(instrumentRuns.id, archiveJobs.instrumentRunId)
        )
        .where(eq(archiveJobs.id, jobId))
        .limit(1);
      return row?.instrumentId ?? null;
    },
    NOT_THIS_INSTRUMENT
  );
}

/**
 * Returns a 403 with `message` when a token that ever registered a watcher
 * calls an admin route: changing an instrument, removing or reconfiguring a
 * watcher, or creating, editing, deleting, or restoring a lab notebook.
 * Returns null otherwise. Sessions are not limited here. See
 * `tokenMayAdminister` for the rule.
 */
export async function refuseWatcherTokenAdmin(
  authResult: AuthResult,
  message: string
): Promise<Response | null> {
  if (authResult.authMethod !== "token") {
    return null;
  }
  const registered = await watchersRegisteredBy(authResult.tokenId);
  if (tokenMayAdminister(registered)) {
    return null;
  }
  return apiError(403, FORBIDDEN, message);
}

/**
 * Clears the auto-upload mark on an instrument's files while its watcher runs
 * in manual mode. A manual watcher uploads only what someone requests, so a
 * `detected` file it once said it would upload reads "Not uploaded" again.
 * Called on every manual-mode heartbeat, so a switch made from Data Hub or on
 * the PC is caught within a minute. The partial index on marked rows keeps it
 * cheap when nothing is marked. Returns how many files lost the mark.
 */
export async function clearAutoUploadMarks(
  instrumentId: string,
  executor: DbExecutor = db
): Promise<number> {
  const cleared = await executor
    .update(files)
    .set({ autoUploadExpectedAt: null })
    .where(
      and(
        isNotNull(files.autoUploadExpectedAt),
        // A deleted file is out of the queue, and clearing its mark would
        // move its run's "Last Updated" for a change nobody made.
        isNull(files.deletedAt),
        inArray(
          files.instrumentRunId,
          db
            .select({ id: instrumentRuns.id })
            .from(instrumentRuns)
            .where(eq(instrumentRuns.instrumentId, instrumentId))
        )
      )
    )
    .returning({ instrumentRunId: files.instrumentRunId });
  if (cleared.length > 0) {
    await touchRuns(
      cleared.map((row) => row.instrumentRunId),
      executor
    );
  }
  return cleared.length;
}

/**
 * Reverts an instrument's pending upload requests back to `detected`,
 * clearing `upload_requested_at` so they drop out of the upload queue.
 *
 * Called when a watcher's `watch_directory` changes: every queued file's
 * `relative_path` was anchored to the old root, so none resolve under the
 * new one and the watcher would otherwise re-error on each heartbeat poll.
 * It is also called when a run is deleted, with `runUuid` set to that run's
 * internal ID so that only the run's own requests are reverted.
 *
 * `fileIds` narrows it to those files. Deleting files uses that, so a file
 * that is deleted while it waits for an upload doesn't stay `upload_requested`
 * for the day it is restored. Nothing is recorded for the watcher: it already
 * leaves a deleted file out of its queue, and the files are reverted quietly.
 *
 * It also clears the auto-upload mark on the same files: the watcher that said
 * it would upload them can no longer be counted on, so they read "Not
 * uploaded" rather than "Waiting to upload". If that watcher uploads them
 * anyway, they simply move on to `uploaded`.
 *
 * Returns the reverted request ids (for event reporting). Files that only lost
 * their mark aren't counted: no request was cancelled.
 */
export async function revertPendingUploadRequests(
  instrumentId: string,
  executor: DbExecutor = db,
  runUuid?: string,
  fileIds?: readonly number[]
): Promise<number[]> {
  if (fileIds?.length === 0) {
    return [];
  }
  const scope = and(
    inArray(
      files.instrumentRunId,
      db
        .select({ id: instrumentRuns.id })
        .from(instrumentRuns)
        .where(eq(instrumentRuns.instrumentId, instrumentId))
    ),
    runUuid === undefined ? undefined : eq(files.instrumentRunId, runUuid),
    fileIds === undefined ? undefined : inArray(files.id, [...fileIds]),
    isNull(files.uploadedAt),
    isNull(files.deletedAt)
  );
  const reverted = await executor
    .update(files)
    .set({ ...UPLOAD_REQUEST_CANCELLED_RESET, status: "detected" })
    .where(and(scope, eq(files.status, "upload_requested")))
    .returning({ id: files.id, instrumentRunId: files.instrumentRunId });
  const unmarked = await executor
    .update(files)
    .set({ autoUploadExpectedAt: null })
    .where(
      and(
        scope,
        eq(files.status, "detected"),
        isNotNull(files.autoUploadExpectedAt)
      )
    )
    .returning({ instrumentRunId: files.instrumentRunId });
  await touchRuns(
    [...reverted, ...unmarked].map((row) => row.instrumentRunId),
    executor
  );
  return reverted.map((row) => row.id);
}

/**
 * After a watcher's watch folder moved, puts the instrument's requested
 * uploads back to `detected` and records a `config_synced` event that says how
 * many were cancelled. Each request carries a path under the old folder that
 * no longer resolves, so the watcher would otherwise fail on each one. Does
 * nothing when either folder is unknown or when they are the same folder typed
 * differently (`D:\Exports` and `d:/exports/`). Returns the number cancelled.
 *
 * Watchers before 1.5.0 trigger this by pushing `config.yaml`
 * (`PUT /watchers/:id/config`); later ones by reporting an applied revision,
 * which passes its transaction as `executor`.
 */
export async function cancelUploadRequestsAfterFolderChange(
  opts: {
    watcherId: string;
    instrumentId: string;
    previousWatchDir: string | null;
    nextWatchDir: string | null;
  },
  executor: DbExecutor = db
): Promise<number> {
  const { previousWatchDir, nextWatchDir } = opts;
  if (
    !(previousWatchDir && nextWatchDir) ||
    sameWatchPath(previousWatchDir, nextWatchDir)
  ) {
    return 0;
  }
  const revertedIds = await revertPendingUploadRequests(
    opts.instrumentId,
    executor
  );
  if (revertedIds.length > 0) {
    await executor.insert(watcherEvents).values({
      watcherId: opts.watcherId,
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
  return revertedIds.length;
}

/**
 * Cancels a run's requested uploads because the run was deleted. The files go
 * back to `detected` so they leave the upload queue, and the instrument's
 * active watcher gets an `upload_requests_cancelled` event. A deleted run
 * refuses uploads, so without this the watcher would keep retrying files that
 * the server turns away. Records no event when nothing was queued or when the
 * instrument has no active watcher. Returns the number of files reverted.
 *
 * Call it in the same transaction as the delete, and before the run row is
 * updated. It locks the files first and then the run, which is the order of
 * the other paths that revert requests. Updating the run first can deadlock
 * with one of them.
 */
export async function cancelRunUploadRequests(
  run: { id: string; instrumentId: string; runId: string },
  executor: DbExecutor = db
): Promise<number> {
  const revertedIds = await revertPendingUploadRequests(
    run.instrumentId,
    executor,
    run.id
  );
  if (revertedIds.length === 0) {
    return 0;
  }

  const [watcher] = await executor
    .select({ id: watchers.id })
    .from(watchers)
    .where(
      and(
        eq(watchers.instrumentId, run.instrumentId),
        isNull(watchers.deletedAt)
      )
    )
    .limit(1);
  if (!watcher) {
    return revertedIds.length;
  }

  const revertedCount = revertedIds.length;
  await executor.insert(watcherEvents).values({
    watcherId: watcher.id,
    eventType: "upload_requests_cancelled",
    message: `Cancelled ${revertedCount} requested ${revertedCount === 1 ? "upload" : "uploads"} because run ${run.runId} was deleted`,
    details: {
      kind: "upload_requests_cancelled",
      reason: "run_deleted",
      run_id: run.runId,
      cancelled_count: revertedCount,
    },
    timestamp: new Date(),
  });

  return revertedCount;
}

type UploadRevertReason =
  | "watcher_stopped"
  | "watcher_deregistered"
  | "watcher_offline_sweep"
  | "instrument_retired";

/**
 * Reverts an instrument's pending upload requests to `detected` when no watcher
 * is online to drain them, recording a `watcherEvents` row. Returns the count
 * reverted. The online check is defensive given the one-active-watcher index,
 * but lets the sweep attribute an event to a soft-deleted watcher without
 * touching a live one.
 */
export async function revertUploadQueueIfWatcherOffline(
  opts: {
    instrumentId: string;
    watcherId: string;
    reason: UploadRevertReason;
  },
  executor: DbExecutor = db
): Promise<number> {
  // Only an online watcher drains the queue, so any other state reverts. The
  // callers decide when to ask: the heartbeat route skips a stop for a restart,
  // and the sweep waits out `UPLOAD_REQUEST_REVERT_GRACE_MS`. That keeps an
  // upload request accepted while the watcher restarts queued for it until
  // then.
  const connectionState = await getInstrumentConnectionState(
    opts.instrumentId,
    executor
  );
  if (connectionState === "online") {
    return 0;
  }

  const revertedIds = await revertPendingUploadRequests(
    opts.instrumentId,
    executor
  );
  if (revertedIds.length === 0) {
    return 0;
  }

  // Reuse existing enum values to avoid a migration: intentional teardowns map
  // to `watcher_stopped`, the unattended sweep to `error`. `kind`/`reason` in
  // details let callers treat them uniformly (mirrors the config-route revert).
  const eventType: "watcher_stopped" | "error" =
    opts.reason === "watcher_offline_sweep" ? "error" : "watcher_stopped";

  await executor.insert(watcherEvents).values({
    watcherId: opts.watcherId,
    eventType,
    message: `Reverted ${revertedIds.length} pending upload request(s) — no online watcher to upload them`,
    details: {
      kind: "upload_requests_cancelled",
      reason: opts.reason,
      cancelled_count: revertedIds.length,
    },
    timestamp: new Date(),
  });

  return revertedIds.length;
}

/**
 * Soft-deletes a resolved watcher and reverts its instrument's upload queue.
 * Shared by the watcher DELETE route and instrument retirement so both
 * teardown paths behave identically. Returns the `deleted_at` timestamp.
 */
export async function deregisterWatcherRow(
  watcher: { id: string; instrumentId: string },
  reason: UploadRevertReason,
  // The acting person or token, recorded on the row for the "Deregistered by"
  // display. Null only when no caller identity is available.
  actor: ActorRef | null,
  executor: DbExecutor = db
): Promise<Date> {
  const now = new Date();
  const { userId, tokenId } = actorColumns(actor);
  await executor
    .update(watchers)
    .set({
      deletedAt: now,
      deregisteredBy: userId,
      deregisteredByToken: tokenId,
    })
    .where(eq(watchers.id, watcher.id));

  // Must run after the soft-delete so the helper's online check excludes this
  // watcher; otherwise a deregistered instrument's queue would sit undrained.
  await revertUploadQueueIfWatcherOffline(
    {
      instrumentId: watcher.instrumentId,
      watcherId: watcher.id,
      reason,
    },
    executor
  );

  return now;
}

/**
 * Deregisters every active watcher attached to an instrument (on retire).
 * Accepts an `executor` so the caller can run it inside the same transaction
 * as the status flip, keeping retirement atomic.
 */
export async function deregisterInstrumentWatchers(
  instrumentId: string,
  actor: ActorRef | null,
  executor: DbExecutor = db
): Promise<number> {
  const active = await executor
    .select({ id: watchers.id, instrumentId: watchers.instrumentId })
    .from(watchers)
    .where(
      and(eq(watchers.instrumentId, instrumentId), isNull(watchers.deletedAt))
    );

  for (const watcher of active) {
    // biome-ignore lint/performance/noAwaitInLoops: the executor can be a transaction, which runs one query at a time
    await deregisterWatcherRow(watcher, "instrument_retired", actor, executor);
  }

  return active.length;
}

/**
 * The SQL condition that selects the watchers whose `computeEffectiveStatus`
 * is `status`, for list filters. It uses the same thresholds as that function,
 * and each watcher row satisfies the condition of exactly one status.
 * `now` is the moment the thresholds count back from. It reads the watcher's
 * instrument, so the query must join `instruments` on the watcher's
 * `instrument_id`.
 */
export function effectiveStatusCondition(
  status: EffectiveStatus,
  now: Date = new Date()
): SQL {
  const heartbeat = watchers.lastHeartbeatAt;
  const staleBefore = new Date(now.getTime() - STALE_THRESHOLD_MS);
  const restartStaleBefore = new Date(
    now.getTime() - UPLOAD_REQUEST_REVERT_GRACE_MS
  );
  const firstCheckInDueBefore = new Date(
    now.getTime() - FIRST_CHECK_IN_GRACE_MS
  );
  const restartReasons = sql.join(
    RESTART_STOP_REASONS.map((reason) => sql`${reason}`),
    sql`, `
  );

  // A deregistered watcher is `stopped` and nothing else, so every other
  // status needs `deleted_at is null`.
  const active = sql`${watchers.deletedAt} is null`;
  // A `registered` watcher's first check-in is due from the latest of these.
  // `greatest` skips NULLs, and `created_at` is never NULL.
  const checkInDueFrom = sql`greatest(${watchers.createdAt}, ${instruments.confirmedAt}, ${heartbeat})`;
  const instrumentPending = sql`${instruments.status} = 'pending'`;

  switch (status) {
    case "registered":
      return sql`(${active} and ${watchers.status} = 'registered' and (${instrumentPending} or ${checkInDueFrom} >= ${firstCheckInDueBefore}))`;
    case "watching":
      return sql`(${active} and ${watchers.status} = 'watching' and ${heartbeat} >= ${staleBefore})`;
    case "waiting":
      return sql`(${active} and ${watchers.status} = 'waiting' and ${heartbeat} >= ${staleBefore})`;
    case "stopped":
      // `status_reason` is checked for NULL first, because `NULL not in (...)`
      // is NULL, not true, and a plain stop has no reason.
      return sql`(${watchers.deletedAt} is not null or (${watchers.status} = 'stopped' and (${watchers.statusReason} is null or ${watchers.statusReason} not in (${restartReasons}) or ${heartbeat} >= ${restartStaleBefore})))`;
    case "stale":
      return sql`(${active} and ((${watchers.status} in ('watching', 'waiting') and (${heartbeat} is null or ${heartbeat} < ${staleBefore})) or (${watchers.status} = 'stopped' and ${watchers.statusReason} in (${restartReasons}) and (${heartbeat} is null or ${heartbeat} < ${restartStaleBefore})) or (${watchers.status} = 'registered' and ${instruments.status} is distinct from 'pending' and ${checkInDueFrom} < ${firstCheckInDueBefore})))`;
    default:
      return status satisfies never;
  }
}

// ---------------------------------------------------------------------------
// List page
// ---------------------------------------------------------------------------

export interface WatcherListItem {
  appliedConfigRevision: number | null;
  configRevision: number | null;
  /** Status of the current config revision, for the list badges. */
  configRevisionStatus: ConfigRevisionStatus | null;
  createdAt: Date;
  deletedAt: Date | null;
  effectiveStatus: EffectiveStatus;
  hostname: string | null;
  id: string;
  instrumentDisplayName: string | null;
  instrumentId: string;
  lastHeartbeatAt: Date | null;
  /**
   * True when the newest change is a PC edit the running watcher hasn't
   * loaded: it takes effect when the watcher restarts (see
   * `pickRestartPending` in `watcher-config/revisions.ts`).
   */
  pcEditAwaitingRestart: boolean;
  /**
   * Why the watcher is waiting, or why it stopped for a restart (one of
   * `RESTART_STOP_REASONS`); null otherwise.
   */
  statusReason: string | null;
  watcherVersion: string | null;
}

/**
 * The columns of a list row. `toWatcherListItem` maps a row selected with them.
 * Every list of watchers (the MCP tools and Settings › Watchers) builds its
 * rows from these two, so they can't drift apart.
 */
export const watcherListColumns = {
  id: watchers.id,
  instrumentId: watchers.instrumentId,
  instrumentDisplayName: instruments.displayName,
  hostname: watchers.hostname,
  watcherVersion: watchers.watcherVersion,
  status: watchers.status,
  statusReason: watchers.statusReason,
  configRevision: watchers.configRevision,
  appliedConfigRevision: watchers.appliedConfigRevision,
  configRevisionStatus: currentRevisionStatusSql,
  pcEditAwaitingRestart: pcEditAwaitingRestartSql,
  lastHeartbeatAt: watchers.lastHeartbeatAt,
  createdAt: watchers.createdAt,
  deletedAt: watchers.deletedAt,
  // For `computeEffectiveStatus` only.
  instrumentStatus: instruments.status,
  instrumentConfirmedAt: instruments.confirmedAt,
};

const selectWatcherListRows = () =>
  db
    .select(watcherListColumns)
    .from(watchers)
    .leftJoin(instruments, eq(instruments.id, watchers.instrumentId));

/** A row selected with `watcherListColumns`. */
export type WatcherListRow = Awaited<
  ReturnType<typeof selectWatcherListRows>
>[number];

/** Maps a row selected with `watcherListColumns` to a list item. */
export function toWatcherListItem(row: WatcherListRow): WatcherListItem {
  return {
    id: row.id,
    instrumentId: row.instrumentId,
    instrumentDisplayName: row.instrumentDisplayName,
    hostname: row.hostname,
    watcherVersion: row.watcherVersion,
    effectiveStatus: computeEffectiveStatus(row),
    statusReason: row.statusReason,
    configRevision: row.configRevision,
    appliedConfigRevision: row.appliedConfigRevision,
    configRevisionStatus: row.configRevisionStatus,
    pcEditAwaitingRestart: row.pcEditAwaitingRestart,
    lastHeartbeatAt: row.lastHeartbeatAt,
    createdAt: row.createdAt,
    deletedAt: row.deletedAt,
  };
}

// Fetches all watchers (optionally including soft-deleted ones) with their
// parent instrument's display name. The total count is small enough that we
// fetch everything and partition active vs deregistered in JS on the server.
export async function getWatcherList(opts: {
  includeDeleted: boolean;
}): Promise<WatcherListItem[]> {
  const conditions = opts.includeDeleted ? [] : [isNull(watchers.deletedAt)];

  const rows = await selectWatcherListRows()
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(watchers.createdAt));

  return rows.map(toWatcherListItem);
}

// ---------------------------------------------------------------------------
// Detail page
// ---------------------------------------------------------------------------

export type WatcherDetail = WatcherListItem & {
  osInfo: string | null;
  configYaml: string | null;
  configChecksum: string | null;
  updatedAt: Date;
  /** Who deregistered the watcher; null when live or unknown. */
  deregisteredBy: Actor | null;
};

// React.cache() deduplicates calls within a single request — used by both
// generateMetadata (for the page title) and the page body (for rendering).
export const getWatcherById = cache(async function loadWatcherById(
  watcherId: string
): Promise<WatcherDetail | null> {
  const [row] = await db
    .select({
      id: watchers.id,
      instrumentId: watchers.instrumentId,
      instrumentDisplayName: instruments.displayName,
      hostname: watchers.hostname,
      osInfo: watchers.osInfo,
      watcherVersion: watchers.watcherVersion,
      status: watchers.status,
      statusReason: watchers.statusReason,
      configRevision: watchers.configRevision,
      appliedConfigRevision: watchers.appliedConfigRevision,
      configRevisionStatus: currentRevisionStatusSql,
      pcEditAwaitingRestart: pcEditAwaitingRestartSql,
      lastHeartbeatAt: watchers.lastHeartbeatAt,
      configYaml: watchers.configYaml,
      configChecksum: watchers.configChecksum,
      createdAt: watchers.createdAt,
      updatedAt: watchers.updatedAt,
      deletedAt: watchers.deletedAt,
      instrumentStatus: instruments.status,
      instrumentConfirmedAt: instruments.confirmedAt,
      deregisteredByUserId: watchers.deregisteredBy,
      deregisteredByTokenId: watchers.deregisteredByToken,
      deregisteredByName: users.name,
      deregisteredByEmail: users.email,
      deregisteredByImage: users.image,
      deregisteredByTokenName: personalAccessTokens.name,
      deregisteredByTokenRevokedAt: personalAccessTokens.revokedAt,
    })
    .from(watchers)
    .leftJoin(instruments, eq(instruments.id, watchers.instrumentId))
    // Resolve the actor who deregistered the watcher for display; all NULL
    // when live or deregistered before `deregistered_by` existed.
    .leftJoin(users, eq(users.id, watchers.deregisteredBy))
    .leftJoin(
      personalAccessTokens,
      eq(personalAccessTokens.id, watchers.deregisteredByToken)
    )
    // No deletedAt filter — the detail page renders deregistered watchers too,
    // with muted styling and historical data still visible.
    .where(eq(watchers.id, watcherId))
    .limit(1);

  if (!row) {
    return null;
  }

  return {
    id: row.id,
    instrumentId: row.instrumentId,
    instrumentDisplayName: row.instrumentDisplayName,
    hostname: row.hostname,
    osInfo: row.osInfo,
    watcherVersion: row.watcherVersion,
    effectiveStatus: computeEffectiveStatus(row),
    statusReason: row.statusReason,
    configRevision: row.configRevision,
    appliedConfigRevision: row.appliedConfigRevision,
    configRevisionStatus: row.configRevisionStatus,
    pcEditAwaitingRestart: row.pcEditAwaitingRestart,
    lastHeartbeatAt: row.lastHeartbeatAt,
    configYaml: row.configYaml,
    configChecksum: row.configChecksum,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
    deregisteredBy: resolveActor({
      userId: row.deregisteredByUserId,
      userName: row.deregisteredByName,
      userEmail: row.deregisteredByEmail,
      userImage: row.deregisteredByImage,
      tokenId: row.deregisteredByTokenId,
      tokenName: row.deregisteredByTokenName,
      tokenRevokedAt: row.deregisteredByTokenRevokedAt,
    }),
  };
});

// ---------------------------------------------------------------------------
// Heartbeats
// ---------------------------------------------------------------------------

export interface WatcherHeartbeatRow {
  errorsSinceLast: number | null;
  filesUploadedSinceLast: number | null;
  id: number;
  runsReportedSinceLast: number | null;
  status: string;
  timestamp: Date;
  uploadMode: string | null;
  uptimeSeconds: number | null;
}

// Default time window for heartbeat/event queries when no explicit range is
// given. Kept in the data layer (not the page component) to avoid calling
// Date.now() during server component render, which the React purity lint
// rule forbids.
const DEFAULT_LOOKBACK_MS = 24 * 60 * 60 * 1000;

export const WATCHER_PAGE_SIZE = 20;

export interface PaginatedResult<T> {
  rows: T[];
  total: number;
}

export async function getWatcherHeartbeats(
  watcherId: string,
  opts: { since?: Date; page?: number; pageSize?: number } = {}
): Promise<PaginatedResult<WatcherHeartbeatRow>> {
  const pageSize = opts.pageSize ?? WATCHER_PAGE_SIZE;
  const page = Math.max(1, opts.page ?? 1);
  const offset = (page - 1) * pageSize;
  const since = opts.since ?? new Date(Date.now() - DEFAULT_LOOKBACK_MS);
  const conditions = [
    eq(watcherHeartbeats.watcherId, watcherId),
    gte(watcherHeartbeats.timestamp, since),
  ];

  const [rows, [{ value: total }]] = await Promise.all([
    db
      .select({
        id: watcherHeartbeats.id,
        timestamp: watcherHeartbeats.timestamp,
        status: watcherHeartbeats.status,
        uploadMode: watcherHeartbeats.uploadMode,
        filesUploadedSinceLast: watcherHeartbeats.filesUploadedSinceLast,
        runsReportedSinceLast: watcherHeartbeats.runsReportedSinceLast,
        errorsSinceLast: watcherHeartbeats.errorsSinceLast,
        uptimeSeconds: watcherHeartbeats.uptimeSeconds,
      })
      .from(watcherHeartbeats)
      .where(and(...conditions))
      .orderBy(desc(watcherHeartbeats.timestamp))
      .limit(pageSize)
      .offset(offset),
    db
      .select({ value: count() })
      .from(watcherHeartbeats)
      .where(and(...conditions)),
  ]);

  return { rows, total };
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export interface WatcherEventRow {
  details: unknown;
  eventType: string;
  id: number;
  message: string;
  timestamp: Date;
}

export async function getWatcherEvents(
  watcherId: string,
  opts: {
    since?: Date;
    /** Exclusive: events at this moment or later are left out. */
    until?: Date;
    eventTypes?: string[];
    /**
     * Leave out the `upload_failed` events of a file the watcher will try again
     * (`details.will_retry`), which wait for the file and have not failed.
     */
    excludeRetries?: boolean;
    page?: number;
    pageSize?: number;
  } = {}
): Promise<PaginatedResult<WatcherEventRow>> {
  const pageSize = opts.pageSize ?? WATCHER_PAGE_SIZE;
  const page = Math.max(1, opts.page ?? 1);
  const offset = (page - 1) * pageSize;
  const since = opts.since ?? new Date(Date.now() - DEFAULT_LOOKBACK_MS);
  const conditions = [
    eq(watcherEvents.watcherId, watcherId),
    gte(watcherEvents.timestamp, since),
  ];
  if (opts.until) {
    conditions.push(lt(watcherEvents.timestamp, opts.until));
  }
  // URL params arrive as plain strings — validate against the Drizzle enum
  // values so the inArray query is type-safe and ignores bogus filter values.
  if (opts.eventTypes && opts.eventTypes.length > 0) {
    const validTypes = watcherEventTypeEnum.enumValues;
    const filtered = opts.eventTypes.filter(
      (t): t is (typeof validTypes)[number] =>
        (validTypes as readonly string[]).includes(t)
    );
    if (filtered.length > 0) {
      conditions.push(inArray(watcherEvents.eventType, filtered));
    }
  }

  if (opts.excludeRetries) {
    conditions.push(
      sql`not (${watcherEvents.eventType} = 'upload_failed' and coalesce(${watcherEvents.details}->>'will_retry', '') = 'true')`
    );
  }

  const [rows, [{ value: total }]] = await Promise.all([
    db
      .select({
        id: watcherEvents.id,
        eventType: watcherEvents.eventType,
        message: watcherEvents.message,
        details: watcherEvents.details,
        timestamp: watcherEvents.timestamp,
      })
      .from(watcherEvents)
      .where(and(...conditions))
      .orderBy(desc(watcherEvents.timestamp))
      .limit(pageSize)
      .offset(offset),
    db
      .select({ value: count() })
      .from(watcherEvents)
      .where(and(...conditions)),
  ]);

  return { rows, total };
}
