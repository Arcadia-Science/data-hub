// What the card on the watcher's Settings tab shows: the retention setting, who
// changed it last, and what the watcher has done since. The totals add up the
// events in `outcome-events.ts` for the current version of the setting, over
// every watcher the instrument has had, so they start again with each change.

import {
  and,
  count,
  desc,
  eq,
  inArray,
  isNull,
  type SQL,
  sql,
} from "drizzle-orm";
import { type Actor, resolveActor } from "@/lib/api/actor";
import type { SavedRetentionPolicy } from "@/lib/api/local-deletion/policy";
import type { RetentionEvent } from "@/lib/api/local-deletion/policy-transitions";
import type { LocalKeptReason } from "@/lib/api/local-deletion/transitions";
import { db } from "@/lib/db";
import {
  files,
  instrumentRuns,
  instruments,
  personalAccessTokens,
  users,
  watcherEvents,
  watchers,
} from "@/lib/db/schema";
import type { NotDeletedReason } from "@/lib/watchers/local-retention";

export interface RetentionTotals {
  /** The size of the deleted files, or of the ones a dry run would delete. */
  bytes: number;
  deleted: number;
  /** Why the others weren't deleted. `not_found` is one of the reasons. */
  notDeleted: Record<NotDeletedReason, number>;
}

export interface RetentionOverview {
  /** Null when nobody has changed the setting, or that person is gone. */
  changedBy: Actor | null;
  /** The files that are on the PC because they were kept, by reason. */
  keptNow: Partial<Record<LocalKeptReason, number>>;
  policy: SavedRetentionPolicy;
  /** The setting is what it is because a new watcher lowered it to a dry run. */
  steppedDown: boolean;
  /**
   * What was counted since the setting last changed. A watcher outside
   * production does dry runs in the mode `delete` too, so both can hold counts.
   */
  totals: { dryRun: RetentionTotals; real: RetentionTotals };
  /** Why the instrument's watcher only does dry runs, or null. */
  watcherDryRunReason: (typeof watchers.$inferSelect)["localDryRunReason"];
}

function sumWhere(value: SQL, condition?: SQL): SQL<number> {
  const total = sql`sum((${value})::bigint)`;
  return sql<number>`coalesce(${condition ? sql`${total} filter (where ${condition})` : total}, 0)`.mapWith(
    Number
  );
}

const reasonCount = (reason: NotDeletedReason) =>
  sumWhere(sql`${watcherEvents.details}->'reasons'->>${reason}`);

const totalsColumns = {
  isDryRun: sql<boolean>`coalesce(${watcherEvents.details}->>'dry_run' = 'true', false)`,
  bytes: sumWhere(
    sql`${watcherEvents.details}->>'size_bytes'`,
    sql`${watcherEvents.eventType} = 'local_files_deleted'`
  ),
  deleted: sumWhere(
    sql`${watcherEvents.details}->>'file_count'`,
    sql`${watcherEvents.eventType} = 'local_files_deleted'`
  ),
  notDeleted: {
    changed: reasonCount("changed"),
    locked: reasonCount("locked"),
    not_found: reasonCount("not_found"),
    read_only: reasonCount("read_only"),
    s3_no_checksum: reasonCount("s3_no_checksum"),
    s3_unverified: reasonCount("s3_unverified"),
    unsafe_path: reasonCount("unsafe_path"),
  } satisfies Record<NotDeletedReason, SQL<number>>,
};

const NOTHING_COUNTED: RetentionTotals = {
  bytes: 0,
  deleted: 0,
  notDeleted: {
    changed: 0,
    locked: 0,
    not_found: 0,
    read_only: 0,
    s3_no_checksum: 0,
    s3_unverified: 0,
    unsafe_path: 0,
  },
};

type EventType = (typeof watcherEvents.$inferSelect)["eventType"];

// The instrument's events of these types that belong to one version of the
// setting. Compared as text: a watcher fills the details of its own events as it
// likes, and casting one of those could fail the query.
function eventsOfVersion(
  instrumentId: string,
  version: number,
  eventTypes: EventType[]
) {
  return and(
    eq(watchers.instrumentId, instrumentId),
    inArray(watcherEvents.eventType, eventTypes),
    sql`${watcherEvents.details}->>'policy_version' = ${String(version)}`
  );
}

/** The counts of one version of an instrument's setting. */
export async function readRetentionTotals(
  instrumentId: string,
  version: number
): Promise<RetentionOverview["totals"]> {
  const rows = await db
    .select(totalsColumns)
    .from(watcherEvents)
    .innerJoin(watchers, eq(watchers.id, watcherEvents.watcherId))
    .where(
      eventsOfVersion(instrumentId, version, [
        "local_files_deleted",
        "local_files_kept",
      ])
    )
    .groupBy(sql`1`);
  const of = (dryRun: boolean): RetentionTotals => {
    const row = rows.find(({ isDryRun }) => isDryRun === dryRun);
    return row
      ? { bytes: row.bytes, deleted: row.deleted, notDeleted: row.notDeleted }
      : NOTHING_COUNTED;
  };
  return { dryRun: of(true), real: of(false) };
}

// Kept files whatever the setting was when they were kept: they are on the PC
// now. A file is never kept without adding to an event that names its run, so
// only those runs are read. No index finds kept files, and an instrument can have
// hundreds of thousands of files. The events of dry runs name no run.
async function readKeptNow(
  instrumentId: string
): Promise<RetentionOverview["keptNow"]> {
  const runsWithKeptFiles = db
    .select({ runId: sql<string>`${watcherEvents.details}->>'run_id'` })
    .from(watcherEvents)
    .innerJoin(watchers, eq(watchers.id, watcherEvents.watcherId))
    .where(
      and(
        eq(watchers.instrumentId, instrumentId),
        eq(watcherEvents.eventType, "local_files_kept")
      )
    );
  const rows = await db
    .select({ fileCount: count(), reason: files.localKeptReason })
    .from(files)
    .innerJoin(instrumentRuns, eq(instrumentRuns.id, files.instrumentRunId))
    .where(
      and(
        eq(instrumentRuns.instrumentId, instrumentId),
        inArray(instrumentRuns.runId, runsWithKeptFiles),
        eq(files.localState, "kept")
      )
    )
    .groupBy(files.localKeptReason);
  return Object.fromEntries(
    rows.flatMap(({ fileCount, reason }) =>
      reason === null ? [] : [[reason, fileCount]]
    )
  );
}

// Whether the current version of the setting comes from a new watcher. A change
// made while no watcher was attached has no event, so the newest event can be
// about an earlier version.
async function readSteppedDown(
  instrumentId: string,
  version: number
): Promise<boolean> {
  const [change] = await db
    .select({ reason: sql<string | null>`${watcherEvents.details}->>'reason'` })
    .from(watcherEvents)
    .innerJoin(watchers, eq(watchers.id, watcherEvents.watcherId))
    .where(eventsOfVersion(instrumentId, version, ["local_retention_changed"]))
    .orderBy(desc(watcherEvents.id))
    .limit(1);
  return change?.reason === ("new_registration" satisfies RetentionEvent);
}

/** The overview of one instrument, or null when no instrument has that ID. */
export async function getRetentionOverview(
  instrumentId: string
): Promise<RetentionOverview | null> {
  const [row] = await db
    .select({
      policy: {
        days: instruments.localRetentionDays,
        mode: instruments.localRetentionMode,
        updatedAt: instruments.localRetentionUpdatedAt,
        version: instruments.localRetentionVersion,
      },
      userId: instruments.localRetentionUpdatedBy,
      userName: users.name,
      userEmail: users.email,
      userImage: users.image,
      tokenId: instruments.localRetentionUpdatedByToken,
      tokenName: personalAccessTokens.name,
      tokenRevokedAt: personalAccessTokens.revokedAt,
      watcherDryRunReason: watchers.localDryRunReason,
    })
    .from(instruments)
    .leftJoin(users, eq(users.id, instruments.localRetentionUpdatedBy))
    .leftJoin(
      personalAccessTokens,
      eq(personalAccessTokens.id, instruments.localRetentionUpdatedByToken)
    )
    .leftJoin(
      watchers,
      and(eq(watchers.instrumentId, instruments.id), isNull(watchers.deletedAt))
    )
    .where(eq(instruments.id, instrumentId));
  if (!row) {
    return null;
  }

  const { policy, watcherDryRunReason, ...actor } = row;
  const [totals, keptNow, steppedDown] = await Promise.all([
    readRetentionTotals(instrumentId, policy.version),
    readKeptNow(instrumentId),
    readSteppedDown(instrumentId, policy.version),
  ]);
  return {
    changedBy: resolveActor(actor),
    keptNow,
    policy,
    steppedDown,
    totals,
    watcherDryRunReason,
  };
}
