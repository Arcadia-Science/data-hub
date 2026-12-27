// Server-stored watcher config revisions. An admin's change becomes a
// `pending` revision; the watcher sees the new number in its heartbeat reply,
// fetches the revision, and reports `applied` or `rejected`. Watcher 1.5.0 and
// later send edits made on the instrument PC as `pending` `pc` revisions
// (`POST …/config-revisions/from-pc`), applied the same way. Older watchers
// push `config.yaml` through `PUT /watchers/:id/config`, recorded as `pc`
// revisions by `recordWatcherConfigPush`. Every status change is checked
// against the table in `revision-transitions.ts`.

import {
  and,
  desc,
  eq,
  getTableName,
  inArray,
  isNull,
  ne,
  sql,
} from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  type Actor,
  type ActorRef,
  actorColumns,
  resolveActor,
} from "@/lib/api/actor";
import { CONFLICT, NOT_FOUND, VALIDATION_ERROR } from "@/lib/api/errors";
import { WATCHER_FEATURES } from "@/lib/api/watcher-compat";
import { isAtLeast } from "@/lib/api/watcher-versions";
import { type DbExecutor, db } from "@/lib/db";
import {
  files,
  instrumentRuns,
  personalAccessTokens,
  users,
  watcherConfigRevisions,
  watcherEvents,
  watchers,
} from "@/lib/db/schema";
import {
  extractWatchDirectory,
  parseSettingsFromYaml,
  type RunningRevisionSettings,
  readSettingsFromYaml,
} from "./from-yaml";
import { type PreviewFile, previewSettings } from "./preview";
import {
  assertRevisionTransition,
  isRevisionTransitionAllowed,
  NEW_REVISION_SOURCE,
  type NewRevisionEvent,
  type RevisionEvent,
  type RevisionSource,
  type RevisionStatus,
  revisionStatusesMovableTo,
} from "./revision-transitions";
import {
  canonicalSettings,
  sameWatchPath,
  settingsEqual,
  settingsFromStored,
  type WatcherConfigSettings,
} from "./settings";

export type ConfigRevisionSource = RevisionSource;
export type ConfigRevisionStatus = RevisionStatus;

export interface ConfigRevision {
  createdAt: Date;
  /** For display (`<ActorLabel>`). */
  createdBy: Actor | null;
  /** The raw user row behind `createdBy`, for the wire `created_by` field. */
  createdByUser: { id: string; name: string; email: string } | null;
  resolvedAt: Date | null;
  revision: number;
  settings: WatcherConfigSettings;
  source: ConfigRevisionSource;
  status: ConfigRevisionStatus;
  statusReason: string | null;
}

/** The snake_case Revision object from the wire contract. */
export interface ConfigRevisionWire {
  created_at: string;
  created_by: { id: string; name: string; email: string } | null;
  created_by_token: { id: string; name: string } | null;
  resolved_at: string | null;
  revision: number;
  settings: WatcherConfigSettings;
  source: ConfigRevisionSource;
  status: ConfigRevisionStatus;
  status_reason: string | null;
}

export function toRevisionWire(rev: ConfigRevision): ConfigRevisionWire {
  const actor = rev.createdBy;
  return {
    revision: rev.revision,
    source: rev.source,
    status: rev.status,
    status_reason: rev.statusReason,
    settings: rev.settings,
    created_at: rev.createdAt.toISOString(),
    resolved_at: rev.resolvedAt ? rev.resolvedAt.toISOString() : null,
    created_by: rev.createdByUser,
    created_by_token:
      actor?.kind === "token"
        ? { id: actor.token.id, name: actor.token.name }
        : null,
  };
}

// The version that understands config revisions. Edits for older watchers
// are refused because they'd never be picked up.
export const REMOTE_CONFIG_MIN_VERSION = WATCHER_FEATURES.remoteConfig;

export function watcherSupportsRemoteConfig(
  watcherVersion: string | null
): boolean {
  return isAtLeast(watcherVersion, REMOTE_CONFIG_MIN_VERSION);
}

/**
 * Whether the watcher keeps its settings only in config revisions (1.5.0 and
 * later). Such a watcher no longer pushes `config.yaml`, so the copy Data Hub
 * stored is whatever an older version last pushed. Read from the stored
 * `watchers.watcher_version`, which changes at the first heartbeat after an
 * upgrade.
 */
export function watcherKeepsSettingsOnServer(
  watcherVersion: string | null
): boolean {
  return isAtLeast(watcherVersion, WATCHER_FEATURES.settingsFromServer);
}

/**
 * Whether the watcher runs its newest applied revision, and not the
 * `config.yaml` it last pushed (see `runningConfigFields`). True from 1.5.0,
 * except for a watcher that runs settings Data Hub refused: it reports no
 * revision, and the file it pushed when it moved its settings to Data Hub is
 * what it runs.
 */
export function watcherRunsAppliedRevision(watcher: {
  appliedConfigRevision: number | null;
  configYaml: string | null;
  watcherVersion: string | null;
}): boolean {
  if (!watcherKeepsSettingsOnServer(watcher.watcherVersion)) {
    return false;
  }
  const refused =
    watcher.appliedConfigRevision === null &&
    watcher.configYaml !== null &&
    !readSettingsFromYaml(watcher.configYaml).ok;
  return !refused;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export const CONFIG_REVISIONS_DEFAULT_LIMIT = 50;
export const CONFIG_REVISIONS_MAX_LIMIT = 200;

async function selectRevisions(
  watcherId: string,
  opts: {
    revision?: number;
    limit: number;
    statuses?: readonly ConfigRevisionStatus[];
    excludeSuperseded?: boolean;
  },
  executor: DbExecutor = db
): Promise<ConfigRevision[]> {
  const conditions = [eq(watcherConfigRevisions.watcherId, watcherId)];
  if (opts.revision !== undefined) {
    conditions.push(eq(watcherConfigRevisions.revision, opts.revision));
  }
  if (opts.statuses !== undefined) {
    conditions.push(inArray(watcherConfigRevisions.status, [...opts.statuses]));
  }
  if (opts.excludeSuperseded) {
    conditions.push(ne(watcherConfigRevisions.status, "superseded"));
  }
  const rows = await executor
    .select({
      revision: watcherConfigRevisions.revision,
      source: watcherConfigRevisions.source,
      status: watcherConfigRevisions.status,
      statusReason: watcherConfigRevisions.statusReason,
      settings: watcherConfigRevisions.settings,
      createdAt: watcherConfigRevisions.createdAt,
      resolvedAt: watcherConfigRevisions.resolvedAt,
      userId: watcherConfigRevisions.createdBy,
      userName: users.name,
      userEmail: users.email,
      userImage: users.image,
      tokenId: watcherConfigRevisions.createdByToken,
      tokenName: personalAccessTokens.name,
      tokenRevokedAt: personalAccessTokens.revokedAt,
    })
    .from(watcherConfigRevisions)
    .leftJoin(users, eq(users.id, watcherConfigRevisions.createdBy))
    .leftJoin(
      personalAccessTokens,
      eq(personalAccessTokens.id, watcherConfigRevisions.createdByToken)
    )
    .where(and(...conditions))
    .orderBy(desc(watcherConfigRevisions.revision))
    .limit(opts.limit);

  return rows.map((row) => ({
    revision: row.revision,
    source: row.source,
    status: row.status,
    statusReason: row.statusReason,
    settings: settingsFromStored(row.settings),
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
    createdBy: resolveActor(row),
    createdByUser: row.userId
      ? {
          id: row.userId,
          name: row.userName ?? row.userEmail ?? "",
          email: row.userEmail ?? "",
        }
      : null,
  }));
}

/** Newest first. */
export async function listConfigRevisions(
  watcherId: string,
  limit = CONFIG_REVISIONS_DEFAULT_LIMIT
): Promise<ConfigRevision[]> {
  return await selectRevisions(watcherId, { limit });
}

/** The highest-numbered revision, whatever its status. */
export async function getLatestConfigRevision(
  watcherId: string,
  executor: DbExecutor = db
): Promise<ConfigRevision | null> {
  const [latest] = await selectRevisions(watcherId, { limit: 1 }, executor);
  return latest ?? null;
}

/** The newest pending revision, if any. At most one is pending at a time. */
export async function getPendingConfigRevision(
  watcherId: string,
  executor: DbExecutor = db
): Promise<ConfigRevision | null> {
  const [pending] = await selectRevisions(
    watcherId,
    { limit: 1, statuses: ["pending"] },
    executor
  );
  return pending ?? null;
}

// A rejected revision was never run (the watcher kept its settings), and a
// superseded one was replaced by a newer change, so neither describes what
// the watcher runs or is about to run.
const INTENDED_STATUSES = ["pending", "applied"] as const;

/**
 * The revision whose settings the watcher runs or is about to run: the
 * newest `pending` or `applied` one. Pushes and saves are compared with it,
 * and a partial MCP update merges over it, so a rejected change is never
 * mistaken for the watcher's settings.
 */
export async function getIntendedConfigRevision(
  watcherId: string,
  executor: DbExecutor = db
): Promise<ConfigRevision | null> {
  const [intended] = await selectRevisions(
    watcherId,
    { limit: 1, statuses: INTENDED_STATUSES },
    executor
  );
  return intended ?? null;
}

/** Same rule as `getIntendedConfigRevision`, over a newest-first list. */
export function pickIntendedRevision(
  revisions: readonly ConfigRevision[]
): ConfigRevision | null {
  return (
    revisions.find((rev) =>
      (INTENDED_STATUSES as readonly string[]).includes(rev.status)
    ) ?? null
  );
}

/**
 * The settings a save is compared with: a save with equal settings is
 * refused as "No changes". That's what the watcher runs or is about to run
 * (`intended`), else its pushed YAML. After a rejection there is none,
 * because any save then means something: trying the change again once its
 * cause is fixed, or going back to the settings the watcher kept.
 */
export function noChangesBaseline(
  current: ConfigRevision | null,
  intended: ConfigRevision | null,
  reportedSettings: WatcherConfigSettings | null
): WatcherConfigSettings | null {
  if (current?.status === "rejected") {
    return null;
  }
  return intended?.settings ?? reportedSettings;
}

async function getNewestAppliedRevision(
  watcherId: string,
  executor: DbExecutor
): Promise<ConfigRevision | null> {
  const [applied] = await selectRevisions(
    watcherId,
    { limit: 1, statuses: ["applied"] },
    executor
  );
  return applied ?? null;
}

/**
 * What `GET /watchers/:id/config-revisions/latest` returns: the newest
 * pending revision, else the highest one. When a pending change wins an offline
 * conflict, the edited file is stored as a higher `superseded` revision above
 * it, and the watcher must still get the pending change.
 */
export async function getRevisionForWatcher(
  watcherId: string
): Promise<ConfigRevision | null> {
  return (
    (await getPendingConfigRevision(watcherId)) ??
    (await getLatestConfigRevision(watcherId))
  );
}

/**
 * The revision that describes the watcher's intended settings: the newest
 * one that wasn't superseded (a pending change, or the last applied or
 * rejected one). Superseded revisions are history only. Falls back to the
 * highest revision.
 */
export async function getCurrentConfigRevision(
  watcherId: string,
  executor: DbExecutor = db
): Promise<ConfigRevision | null> {
  const [current] = await selectRevisions(
    watcherId,
    { limit: 1, excludeSuperseded: true },
    executor
  );
  return current ?? (await getLatestConfigRevision(watcherId, executor));
}

/** Same rule as `getCurrentConfigRevision`, over a newest-first list. */
export function pickCurrentRevision(
  revisions: readonly ConfigRevision[]
): ConfigRevision | null {
  return (
    revisions.find((rev) => rev.status !== "superseded") ?? revisions[0] ?? null
  );
}

export async function getConfigRevision(
  watcherId: string,
  revision: number,
  executor: DbExecutor = db
): Promise<ConfigRevision | null> {
  const [row] = await selectRevisions(
    watcherId,
    { revision, limit: 1 },
    executor
  );
  return row ?? null;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

interface Failure {
  code: string;
  details?: Record<string, unknown>;
  message: string;
  ok: false;
  status: number;
}

export type CreateRevisionResult =
  | { ok: true; revision: ConfigRevision }
  | Failure;

// Locks the watcher row so concurrent writers number revisions one at a
// time. Every revision write goes through here inside a transaction.
async function lockWatcher(tx: DbExecutor, watcherId: string) {
  const [row] = await tx
    .select({
      id: watchers.id,
      watcherVersion: watchers.watcherVersion,
      configYaml: watchers.configYaml,
      appliedConfigRevision: watchers.appliedConfigRevision,
    })
    .from(watchers)
    .where(and(eq(watchers.id, watcherId), isNull(watchers.deletedAt)))
    .limit(1)
    .for("update");
  return row ?? null;
}

// Creates a revision. The event decides its source, and the table in
// `revision-transitions.ts` decides which statuses it may start in.
async function insertRevision(
  tx: DbExecutor,
  values: {
    watcherId: string;
    revision: number;
    event: NewRevisionEvent;
    status: ConfigRevisionStatus;
    statusReason?: string | null;
    settings: WatcherConfigSettings;
    actor: ActorRef | null;
  }
) {
  assertRevisionTransition(null, values.event, values.status);
  const { userId, tokenId } = actorColumns(values.actor);
  const resolved = values.status !== "pending";
  await tx.insert(watcherConfigRevisions).values({
    watcherId: values.watcherId,
    revision: values.revision,
    source: NEW_REVISION_SOURCE[values.event],
    status: values.status,
    statusReason: values.statusReason ?? null,
    settings: canonicalSettings(values.settings),
    createdBy: userId,
    createdByToken: tokenId,
    resolvedAt: resolved ? new Date() : null,
  });
}

// Marks every revision still waiting for the watcher as superseded, because a
// newer one replaces it. At most one is pending at a time.
async function supersedePendingRevisions(
  tx: DbExecutor,
  watcherId: string,
  event: Extract<RevisionEvent, "newer_revision" | "legacy_push">,
  reason: string
) {
  await tx
    .update(watcherConfigRevisions)
    .set({ status: "superseded", statusReason: reason, resolvedAt: new Date() })
    .where(
      and(
        eq(watcherConfigRevisions.watcherId, watcherId),
        inArray(
          watcherConfigRevisions.status,
          revisionStatusesMovableTo(event, "superseded")
        )
      )
    );
}

// The event the watcher's log shows when it applied a revision, whether the
// watcher reported it or its config push proved it.
async function insertAppliedEvent(
  tx: DbExecutor,
  watcherId: string,
  revision: number,
  timestamp: Date
) {
  await tx.insert(watcherEvents).values({
    watcherId,
    eventType: "config_synced",
    message: `Applied config revision ${revision}`,
    details: { kind: "config_revision_applied", revision },
    timestamp,
  });
}

// Moves one revision from `from` to `to`. The update matches `from` too, so a
// revision another request already moved is left alone.
async function moveRevision(
  tx: DbExecutor,
  watcherId: string,
  revision: number,
  move: {
    from: ConfigRevisionStatus;
    event: RevisionEvent;
    to: Exclude<ConfigRevisionStatus, "pending">;
    reason: string | null;
  }
) {
  assertRevisionTransition(move.from, move.event, move.to);
  await tx
    .update(watcherConfigRevisions)
    .set({ status: move.to, statusReason: move.reason, resolvedAt: new Date() })
    .where(
      and(
        eq(watcherConfigRevisions.watcherId, watcherId),
        eq(watcherConfigRevisions.revision, revision),
        eq(watcherConfigRevisions.status, move.from)
      )
    );
}

/**
 * Stores a change as a new pending revision, from an admin (`web_save`) or
 * from the instrument PC (`pc_save`). `baseRevision` must be the latest
 * revision number, or null when there is none, so two people editing at once
 * can't overwrite each other unseen. An admin's change equal to the current
 * settings is refused (see `noChangesBaseline`), and so is a change from the PC
 * equal to the one still waiting. Any older pending revision is superseded, so
 * only the newest change reaches the watcher.
 */
async function createPendingConfigRevision(opts: {
  watcherId: string;
  baseRevision: number | null;
  settings: WatcherConfigSettings;
  actor: ActorRef;
  event: Extract<NewRevisionEvent, "web_save" | "pc_save">;
}): Promise<CreateRevisionResult> {
  return await db.transaction(async (tx) => {
    const watcher = await lockWatcher(tx, opts.watcherId);
    if (!watcher) {
      return {
        ok: false,
        status: 404,
        code: NOT_FOUND,
        message: `Watcher '${opts.watcherId}' not found`,
      } satisfies Failure;
    }

    // A change from the PC comes from the watcher itself, which may not have
    // sent a heartbeat since it was installed or updated, so the stored
    // version doesn't say whether it can apply the change.
    const fromPc = opts.event === "pc_save";
    if (!(fromPc || watcherSupportsRemoteConfig(watcher.watcherVersion))) {
      return {
        ok: false,
        status: 409,
        code: CONFLICT,
        message: `Update the watcher to ${REMOTE_CONFIG_MIN_VERSION} to edit its config from Data Hub.`,
        details: {
          reason: "watcher_update_required",
          min_version: REMOTE_CONFIG_MIN_VERSION,
          watcher_version: watcher.watcherVersion,
        },
      } satisfies Failure;
    }

    const latest = await getLatestConfigRevision(opts.watcherId, tx);
    const latestNumber = latest?.revision ?? null;
    if (opts.baseRevision !== latestNumber) {
      return {
        ok: false,
        status: 409,
        code: CONFLICT,
        message: fromPc
          ? "Someone changed the settings after this edit started. Start again from the latest settings."
          : "The config was changed by someone else. Reload to see the latest version.",
        details: { reason: "stale_revision", latest_revision: latestNumber },
      } satisfies Failure;
    }

    const current = latest
      ? await getCurrentConfigRevision(opts.watcherId, tx)
      : null;
    const intended = latest
      ? await getIntendedConfigRevision(opts.watcherId, tx)
      : null;
    // A change from the PC is compared only with one that is still waiting. The
    // watcher can run settings Data Hub refused or never got, and then going
    // back to the newest applied revision is a real change. With no revision
    // yet, it sends the settings Data Hub should record, even if they match
    // what an older version once pushed.
    const waiting = intended?.status === "pending" ? intended.settings : null;
    const baseline = fromPc
      ? waiting
      : noChangesBaseline(
          current,
          intended,
          parseSettingsFromYaml(watcher.configYaml)
        );
    if (baseline && settingsEqual(baseline, opts.settings)) {
      return {
        ok: false,
        status: 400,
        code: VALIDATION_ERROR,
        message: "No changes",
      } satisfies Failure;
    }

    const next = (latestNumber ?? 0) + 1;

    await supersedePendingRevisions(
      tx,
      opts.watcherId,
      "newer_revision",
      `Replaced by revision ${next} before the watcher applied it`
    );
    await insertRevision(tx, {
      watcherId: opts.watcherId,
      revision: next,
      event: opts.event,
      status: "pending",
      settings: opts.settings,
      actor: opts.actor,
    });
    await tx
      .update(watchers)
      .set({ configRevision: next })
      .where(eq(watchers.id, opts.watcherId));

    const created = await getConfigRevision(opts.watcherId, next, tx);
    // biome-ignore lint/style/noNonNullAssertion: inserted in this transaction
    return { ok: true, revision: created! };
  });
}

/** Stores an admin's change as a new pending `web` revision. */
export async function createWebConfigRevision(opts: {
  watcherId: string;
  baseRevision: number | null;
  settings: WatcherConfigSettings;
  actor: ActorRef;
}): Promise<CreateRevisionResult> {
  return await createPendingConfigRevision({ ...opts, event: "web_save" });
}

/**
 * Stores a change made on the instrument PC as a new pending `pc` revision.
 * `actor` is the watcher's own token. The watcher applies it like a change
 * from Data Hub.
 */
export async function createPcConfigRevision(opts: {
  watcherId: string;
  baseRevision: number | null;
  settings: WatcherConfigSettings;
  actor: ActorRef;
}): Promise<CreateRevisionResult> {
  return await createPendingConfigRevision({ ...opts, event: "pc_save" });
}

/**
 * Records the revision side of a watcher's config push
 * (`PUT /watchers/:id/config`). Returns the highest revision number after
 * the push, or null when there are none and the YAML couldn't be parsed.
 */
export async function recordWatcherConfigPush(opts: {
  watcherId: string;
  configYaml: string;
  basedOnRevision: number | null;
  modifiedAt: Date | null;
  tokenActor: ActorRef;
}): Promise<number | null> {
  return await db.transaction(async (tx) => {
    const watcher = await lockWatcher(tx, opts.watcherId);
    if (!watcher) {
      return null;
    }
    const latest = await getLatestConfigRevision(opts.watcherId, tx);
    const pushed = parseSettingsFromYaml(opts.configYaml);
    if (!pushed) {
      return latest?.revision ?? null;
    }

    const basedOn = opts.basedOnRevision ?? 0;
    // `latest` numbers the next revision. `intended` is what the watcher runs
    // or is about to run: a pending change, else the last applied one.
    // Superseded and rejected revisions are history only (the watcher never
    // ran them), so a push is never compared with them.
    const intended = latest
      ? await getIntendedConfigRevision(opts.watcherId, tx)
      : null;
    let next = (latest?.revision ?? 0) + 1;
    let applied: number | null = null;

    // A PC edit that the watcher runs replaces any change still waiting.
    const insertAppliedPcRevision = async () => {
      await supersedePendingRevisions(
        tx,
        opts.watcherId,
        "legacy_push",
        `Replaced by a newer edit on the instrument PC (revision ${next})`
      );
      await insertRevision(tx, {
        watcherId: opts.watcherId,
        revision: next,
        event: "legacy_push",
        status: "applied",
        settings: pushed,
        actor: opts.tokenActor,
      });
      applied = next;
    };

    if (!(latest && intended)) {
      await insertAppliedPcRevision();
    } else if (settingsEqual(pushed, intended.settings)) {
      // The watcher already runs this revision. If its result call was
      // lost, the push is the proof that it applied it.
      if (intended.status === "pending" && basedOn >= intended.revision) {
        await moveRevision(tx, opts.watcherId, intended.revision, {
          from: "pending",
          event: "legacy_push",
          to: "applied",
          reason: null,
        });
        await insertAppliedEvent(
          tx,
          opts.watcherId,
          intended.revision,
          new Date()
        );
        applied = intended.revision;
      }
      next = latest.revision;
    } else if (intended.status === "pending" && intended.revision > basedOn) {
      // The PC file changed while a change the watcher hasn't run waited: one
      // saved in Data Hub, or one sent from the PC with `config edit`. If the
      // settings Data Hub edits are still the ones the watcher last applied,
      // only other fields (such as `initial_scan`) or nothing at all changed,
      // so there is no conflict: the pending change stays and the watcher
      // applies it next. Otherwise it's an offline conflict, and the newer
      // edit wins while the other stays in history.
      const lastApplied = await getNewestAppliedRevision(opts.watcherId, tx);
      const pcIsNewer =
        opts.modifiedAt !== null &&
        opts.modifiedAt.getTime() > intended.createdAt.getTime();
      if (lastApplied && settingsEqual(pushed, lastApplied.settings)) {
        next = latest.revision;
      } else if (pcIsNewer) {
        await insertAppliedPcRevision();
      } else if (
        await hasRecordedPcEdit(tx, opts.watcherId, intended.revision, pushed)
      ) {
        // The same offline edit was pushed before (the watcher restarted
        // before applying the pending change). It's already in the history.
        next = latest.revision;
      } else {
        // The pending change is newer and stays pending. Keep the edited file
        // as history. `GET …/config-revisions/latest` serves the pending
        // revision ahead of this higher superseded one.
        const winner =
          intended.source === "pc"
            ? "change made on the PC with config edit"
            : "change from Data Hub";
        await insertRevision(tx, {
          watcherId: opts.watcherId,
          revision: next,
          event: "legacy_push",
          status: "superseded",
          statusReason: `Edited on the instrument PC while offline. The newer ${winner} (revision ${intended.revision}) wins.`,
          settings: pushed,
          actor: opts.tokenActor,
        });
      }
    } else {
      // The edit is based on the pending revision or a later one, so the
      // watcher applied that revision before it, even if its result call never
      // arrived.
      if (intended.status === "pending") {
        await moveRevision(tx, opts.watcherId, intended.revision, {
          from: "pending",
          event: "legacy_push",
          to: "applied",
          reason: null,
        });
        await insertAppliedEvent(
          tx,
          opts.watcherId,
          intended.revision,
          new Date()
        );
      }
      await insertAppliedPcRevision();
    }

    await tx
      .update(watchers)
      .set({
        configRevision: next,
        ...(applied === null
          ? {}
          : {
              appliedConfigRevision: sql`greatest(coalesce(${watchers.appliedConfigRevision}, 0), ${applied})`,
            }),
      })
      .where(eq(watchers.id, opts.watcherId));

    return next;
  });
}

// A watcher can push the same offline edit more than once (for example when
// it restarts before applying the pending change). Record it only once:
// look for an equal superseded PC revision above the pending one.
async function hasRecordedPcEdit(
  tx: DbExecutor,
  watcherId: string,
  aboveRevision: number,
  settings: WatcherConfigSettings
): Promise<boolean> {
  const rows = await tx
    .select({ settings: watcherConfigRevisions.settings })
    .from(watcherConfigRevisions)
    .where(
      and(
        eq(watcherConfigRevisions.watcherId, watcherId),
        eq(watcherConfigRevisions.source, "pc"),
        eq(watcherConfigRevisions.status, "superseded"),
        sql`${watcherConfigRevisions.revision} > ${aboveRevision}`
      )
    );
  return rows.some((row) =>
    settingsEqual(settingsFromStored(row.settings), settings)
  );
}

/** A move of the watch folder, from the one the watcher ran to the new one. */
export interface WatchFolderChange {
  next: string;
  previous: string;
}

export type RevisionResultOutcome =
  | { ok: true; revision: ConfigRevision }
  | Failure;

/**
 * Records the watcher's verdict on a revision. Only a `pending` revision
 * moves; repeating the result it already has changes nothing, and any other
 * move is refused with 409 (see `revision-transitions.ts`).
 */
export async function recordConfigRevisionResult(opts: {
  watcherId: string;
  revision: number;
  status: "applied" | "rejected";
  reason: string | null;
  /**
   * Called in the same transaction when this report moves the revision to
   * `applied` and its folder isn't the one the watcher ran until now. That
   * folder is the newest applied revision's, else the one in the
   * `config.yaml` the watcher pushed. The same folder typed differently
   * isn't a change. If the call throws, nothing is recorded, so the
   * watcher's retry runs it again.
   */
  onFolderChange?: (change: WatchFolderChange, tx: DbExecutor) => Promise<void>;
}): Promise<RevisionResultOutcome> {
  return await db.transaction(async (tx) => {
    const watcher = await lockWatcher(tx, opts.watcherId);
    const current = await getConfigRevision(opts.watcherId, opts.revision, tx);
    if (!(watcher && current)) {
      return {
        ok: false,
        status: 404,
        code: NOT_FOUND,
        message: `Config revision ${opts.revision} not found`,
      } satisfies Failure;
    }
    const event: RevisionEvent =
      opts.status === "applied" ? "watcher_applied" : "watcher_rejected";
    if (!isRevisionTransitionAllowed(current.status, event, opts.status)) {
      return {
        ok: false,
        status: 409,
        code: CONFLICT,
        message: `Config revision ${opts.revision} is already ${current.status}`,
        details: { status: current.status },
      } satisfies Failure;
    }
    if (current.status === opts.status) {
      // A retried report. Nothing changes.
      return { ok: true, revision: current };
    }

    // Read before the move, so it's the folder the watcher ran until now.
    const previousFolder =
      opts.status === "applied" && opts.onFolderChange
        ? ((await getNewestAppliedRevision(opts.watcherId, tx))?.settings
            .watch_directory ?? extractWatchDirectory(watcher.configYaml))
        : null;

    const reason = opts.reason?.trim() ? opts.reason.trim() : null;
    const now = new Date();
    await moveRevision(tx, opts.watcherId, opts.revision, {
      from: current.status,
      event,
      to: opts.status,
      reason: opts.status === "rejected" ? reason : null,
    });

    if (opts.status === "applied") {
      await tx
        .update(watchers)
        .set({
          appliedConfigRevision: sql`greatest(coalesce(${watchers.appliedConfigRevision}, 0), ${opts.revision})`,
        })
        .where(eq(watchers.id, opts.watcherId));
      await insertAppliedEvent(tx, opts.watcherId, opts.revision, now);
    } else {
      await tx.insert(watcherEvents).values({
        watcherId: opts.watcherId,
        eventType: "error",
        message: reason
          ? `Rejected config revision ${opts.revision}: ${reason}`
          : `Rejected config revision ${opts.revision}`,
        details: {
          kind: "config_revision_rejected",
          revision: opts.revision,
          reason,
        },
        timestamp: now,
      });
    }

    const nextFolder = current.settings.watch_directory;
    if (
      opts.onFolderChange &&
      previousFolder &&
      !sameWatchPath(previousFolder, nextFolder)
    ) {
      await opts.onFolderChange(
        { previous: previousFolder, next: nextFolder },
        tx
      );
    }

    const updated = await getConfigRevision(opts.watcherId, opts.revision, tx);
    // biome-ignore lint/style/noNonNullAssertion: read in this transaction
    return { ok: true, revision: updated! };
  });
}

// ---------------------------------------------------------------------------
// Preview and UI state
// ---------------------------------------------------------------------------

export const PREVIEW_SAMPLE_SIZE = 200;

/**
 * Paths of the instrument's newest raw files, newest first, one per path.
 * Reprocessed or re-uploaded files repeat a path, so this reads extra rows and
 * keeps the newest of each. A file's path is its relative path, or its name
 * when the watcher didn't send one.
 */
export async function latestRawFilePaths(
  instrumentId: string,
  limit: number,
  executor: DbExecutor = db
): Promise<string[]> {
  const rows = await executor
    .select({ relativePath: files.relativePath, filename: files.filename })
    .from(files)
    .innerJoin(instrumentRuns, eq(instrumentRuns.id, files.instrumentRunId))
    .where(
      and(
        eq(instrumentRuns.instrumentId, instrumentId),
        // Deleting a run marks the run, not its files.
        isNull(instrumentRuns.deletedAt),
        eq(files.category, "raw"),
        isNull(files.deletedAt)
      )
    )
    .orderBy(desc(files.createdAt), desc(files.id))
    .limit(limit * 2);

  return [
    ...new Set(rows.map((row) => row.relativePath ?? row.filename)),
  ].slice(0, limit);
}

/** Runs `settings` against the instrument's latest raw file paths. */
export async function previewConfigForInstrument(
  instrumentId: string,
  settings: WatcherConfigSettings
): Promise<{ sample_size: number; files: PreviewFile[] }> {
  const paths = await latestRawFilePaths(instrumentId, PREVIEW_SAMPLE_SIZE);
  return {
    sample_size: paths.length,
    files: previewSettings(settings, paths),
  };
}

// SQL for list reads: each is a correlated subquery on the `watchers` table,
// so it works in any select that has `watchers` in its FROM clause.
//
// The `watchers` columns are written out with their table name. Drizzle leaves
// the table name off every column in a select that reads one table, and a bare
// `id` inside these subqueries would be the revision's own.
const watchersColumn = (column: AnyPgColumn) =>
  sql`${sql.identifier(getTableName(watchers))}.${sql.identifier(column.name)}`;

// Status of the watcher's current config revision: the newest one that
// wasn't superseded. A pending change can sit below a higher superseded PC
// edit (when the pending change wins an offline conflict), so this skips
// superseded rows rather than reading the highest revision.
export const currentRevisionStatusSql = sql<ConfigRevisionStatus | null>`(
  select ${watcherConfigRevisions.status}
  from ${watcherConfigRevisions}
  where ${watcherConfigRevisions.watcherId} = ${watchersColumn(watchers.id)}
    and ${watcherConfigRevisions.status} <> 'superseded'
  order by ${watcherConfigRevisions.revision} desc
  limit 1
)`;

// Same rule as `pickRestartPending`: the newest pending or applied revision
// is an applied PC edit newer than the revision the watcher reports running.
// False when the watcher hasn't reported one.
export const pcEditAwaitingRestartSql = sql<boolean>`coalesce((
  select ${watcherConfigRevisions.status} = 'applied'
    and ${watcherConfigRevisions.source} = 'pc'
    and ${watcherConfigRevisions.revision} > ${watchersColumn(watchers.appliedConfigRevision)}
  from ${watcherConfigRevisions}
  where ${watcherConfigRevisions.watcherId} = ${watchersColumn(watchers.id)}
    and ${watcherConfigRevisions.status} in ('pending', 'applied')
  order by ${watcherConfigRevisions.revision} desc
  limit 1
), false)`;

// The stored settings of the watcher's newest applied revision and of its
// pending one, as one object. `runningConfigFields` picks what the watcher
// runs from them and the pushed `config.yaml`.
const newestSettingsWithStatus = (status: "applied" | "pending") => sql`(
  select ${watcherConfigRevisions.settings}
  from ${watcherConfigRevisions}
  where ${watcherConfigRevisions.watcherId} = ${watchersColumn(watchers.id)}
    and ${watcherConfigRevisions.status} = ${sql.raw(`'${status}'`)}
  order by ${watcherConfigRevisions.revision} desc
  limit 1
)`;
export const runningRevisionSettingsSql = sql<RunningRevisionSettings>`jsonb_build_object(
  'applied', ${newestSettingsWithStatus("applied")},
  'pending', ${newestSettingsWithStatus("pending")}
)`;

/** `runningRevisionSettingsSql` for one watcher, deregistered or not. */
export async function getRunningRevisionSettings(
  watcherId: string,
  executor: DbExecutor = db
): Promise<RunningRevisionSettings> {
  const [row] = await executor
    .select({ settings: runningRevisionSettingsSql })
    .from(watchers)
    .where(eq(watchers.id, watcherId))
    .limit(1);
  return row?.settings ?? { applied: null, pending: null };
}

export interface WatcherConfigState {
  /** The revision the watcher reports running, from its heartbeat. */
  appliedConfigRevision: number | null;
  /** The settings the form starts from: `latest`, else the pushed YAML. */
  baseSettings: WatcherConfigSettings | null;
  /** The highest revision number, sent as `base_revision` on save. */
  configRevision: number | null;
  editable: boolean;
  /**
   * The current revision: a pending change, else the last applied or
   * rejected one. A rejected one keeps its settings in the form so the admin
   * can fix them and save again.
   */
  latest: ConfigRevision | null;
  /**
   * Why Data Hub can't read the watcher's pushed YAML, or null when it can
   * (or nothing was pushed). While it's set, pushes record no revisions.
   */
  reportedProblem: string | null;
  /** What the watcher last reported in its pushed YAML. */
  reportedSettings: WatcherConfigSettings | null;
  /** A PC edit the running watcher hasn't loaded yet (see `pickRestartPending`). */
  restartPending: ConfigRevision | null;
  /**
   * What the watcher is running: the revision it reports applying, else its
   * pushed YAML. `revision` is null when it comes from the YAML.
   */
  running: { revision: number | null; settings: WatcherConfigSettings } | null;
  /**
   * What a save is compared with (see `noChangesBaseline`). The server
   * refuses a save with these settings as "No changes", so the form and
   * Restore do too. Null after a rejection, when any save is allowed.
   */
  savedSettings: WatcherConfigSettings | null;
  /**
   * True for watcher 1.5.0 and later, which keep their settings only in
   * revisions and no longer push `config.yaml` (see
   * `watcherKeepsSettingsOnServer`). The Settings tab then hides the raw YAML.
   */
  settingsOnServer: boolean;
  watcherVersion: string | null;
}

/**
 * A PC edit the running watcher hasn't loaded. Someone edited `config.yaml`
 * on the PC (for example with `config edit`) while the watcher ran, and the
 * CLI pushed it, so it's the newest applied revision. But the watcher reads
 * the file only at startup, so it keeps reporting an older revision until
 * it restarts. Null while a newer change is pending (applying that replaces
 * the edit) or when the watcher hasn't reported a revision. Only watchers
 * before 1.5.0 get here: later ones send PC edits as pending revisions and
 * apply them while running.
 */
export function pickRestartPending(
  intended: ConfigRevision | null,
  appliedConfigRevision: number | null
): ConfigRevision | null {
  if (
    intended?.status !== "applied" ||
    intended.source !== "pc" ||
    appliedConfigRevision === null
  ) {
    return null;
  }
  return intended.revision > appliedConfigRevision ? intended : null;
}

/**
 * What the edit form needs, for the Configuration tab and the dialog.
 * `latest` is the current revision (see `getCurrentConfigRevision`), which
 * the callout describes and the form starts from. Pass `history` (newest
 * first, as `listConfigRevisions` returns it) when the caller already
 * loaded it.
 */
export async function getWatcherConfigState(
  watcher: {
    id: string;
    configYaml: string | null;
    watcherVersion: string | null;
    configRevision: number | null;
    appliedConfigRevision: number | null;
  },
  history?: readonly ConfigRevision[]
): Promise<WatcherConfigState> {
  const revisions = history ?? (await listConfigRevisions(watcher.id));
  const latest = pickCurrentRevision(revisions);
  const intended = pickIntendedRevision(revisions);
  const applied = watcher.appliedConfigRevision;
  const runningRevision =
    applied === null
      ? null
      : (revisions.find((rev) => rev.revision === applied) ??
        (await getConfigRevision(watcher.id, applied)));
  const reported = watcher.configYaml
    ? readSettingsFromYaml(watcher.configYaml)
    : null;
  const reportedSettings = reported?.ok ? reported.settings : null;
  let running: WatcherConfigState["running"] = null;
  if (runningRevision) {
    running = {
      revision: runningRevision.revision,
      settings: runningRevision.settings,
    };
  } else if (reportedSettings) {
    running = { revision: null, settings: reportedSettings };
  }
  return {
    watcherVersion: watcher.watcherVersion,
    editable: watcherSupportsRemoteConfig(watcher.watcherVersion),
    settingsOnServer: watcherKeepsSettingsOnServer(watcher.watcherVersion),
    configRevision: watcher.configRevision,
    appliedConfigRevision: applied,
    latest,
    reportedSettings,
    reportedProblem: reported && !reported.ok ? reported.reason : null,
    running,
    restartPending: pickRestartPending(intended, applied),
    baseSettings: latest?.settings ?? reportedSettings,
    savedSettings: noChangesBaseline(latest, intended, reportedSettings),
  };
}
