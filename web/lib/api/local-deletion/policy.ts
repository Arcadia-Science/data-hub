// An instrument's retention setting: whether the watcher deletes uploaded files
// from the instrument PC, and after how many days. It lives on the instrument
// and is read at every list and every confirm, so switching it off takes effect
// before the next file. Every change is checked against the table in
// `policy-transitions.ts` and raises the version, which a watcher sends back
// with each confirm and result.

import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { type ActorRef, actorColumns } from "@/lib/api/actor";
import {
  assertRetentionTransition,
  type RetentionEvent,
  type RetentionMode,
  retentionModesMovableTo,
} from "@/lib/api/local-deletion/policy-transitions";
import { type DbExecutor, db } from "@/lib/db";
import { instruments, users, watcherEvents, watchers } from "@/lib/db/schema";
import { describeRetention } from "@/lib/watchers/local-retention";

export interface RetentionPolicy {
  /** Null only while the mode is `off`. */
  days: number | null;
  mode: RetentionMode;
  version: number;
}

export interface SavedRetentionPolicy extends RetentionPolicy {
  /** Null when nobody has changed the setting. */
  updatedAt: Date | null;
}

const policyColumns = {
  days: instruments.localRetentionDays,
  mode: instruments.localRetentionMode,
  version: instruments.localRetentionVersion,
};

/**
 * The policy of an instrument that exists. With `lock`, which needs a
 * transaction, the setting can't change until the transaction ends.
 */
export async function readRetentionPolicy(
  executor: DbExecutor,
  instrumentId: string,
  { lock = false }: { lock?: boolean } = {}
): Promise<RetentionPolicy> {
  const query = executor
    .select(policyColumns)
    .from(instruments)
    .where(eq(instruments.id, instrumentId));
  const [policy] = await (lock ? query.for("share") : query);
  if (!policy) {
    throw new Error(`Instrument '${instrumentId}' has no row`);
  }
  return policy;
}

// The change as its event tells it. `changed_by` names the person or token, so
// the event still reads after either is gone.
async function insertRetentionEvent(
  tx: DbExecutor,
  change: {
    actor: ActorRef;
    event: RetentionEvent;
    from: Pick<RetentionPolicy, "days" | "mode">;
    to: RetentionPolicy;
    watcherId: string;
  }
): Promise<void> {
  const { actor, from, to } = change;
  let name = actor.kind === "token" ? actor.tokenName : null;
  if (actor.kind === "user") {
    const [user] = await tx
      .select({ email: users.email, name: users.name })
      .from(users)
      .where(eq(users.id, actor.userId));
    name = user ? user.name || user.email : null;
  }
  const move = `from ${describeRetention(from.mode, from.days)} to ${describeRetention(to.mode, to.days)}`;
  await tx.insert(watcherEvents).values({
    watcherId: change.watcherId,
    eventType: "local_retention_changed",
    message:
      change.event === "new_registration"
        ? `Local file retention went ${move} because a new watcher registered`
        : `${name ?? "Someone"} changed local file retention ${move}`,
    details: {
      kind: "local_retention_changed",
      reason: change.event,
      from: { mode: from.mode, days: from.days },
      to: { mode: to.mode, days: to.days },
      policy_version: to.version,
      changed_by: {
        type: actor.kind,
        id: actor.kind === "user" ? actor.userId : actor.tokenId,
        name,
      },
    },
    timestamp: new Date(),
  });
}

function changedBy(actor: ActorRef) {
  const { userId, tokenId } = actorColumns(actor);
  return {
    localRetentionUpdatedAt: new Date(),
    localRetentionUpdatedBy: userId,
    localRetentionUpdatedByToken: tokenId,
  };
}

/**
 * Saves an admin's change of the setting, and records it as an event of the
 * instrument's watcher. With no active watcher there is nothing to hang an
 * event on, so the change is only in the instrument's columns. Saving the mode
 * and days it already has changes nothing, so the version and the counts of the
 * current policy stay. Turning it off without naming the days keeps the last
 * ones. Returns null when the instrument doesn't exist.
 */
export async function saveRetentionPolicy(opts: {
  actor: ActorRef;
  days: number | null;
  instrumentId: string;
  mode: RetentionMode;
}): Promise<SavedRetentionPolicy | null> {
  return await db.transaction(async (tx) => {
    const [current] = await tx
      .select({
        ...policyColumns,
        updatedAt: instruments.localRetentionUpdatedAt,
      })
      .from(instruments)
      .where(eq(instruments.id, opts.instrumentId))
      .for("no key update");
    if (!current) {
      return null;
    }
    const days = opts.days ?? current.days;
    if (opts.mode === current.mode && days === current.days) {
      return current;
    }

    assertRetentionTransition(current.mode, "admin_change", opts.mode);
    const [saved] = await tx
      .update(instruments)
      .set({
        localRetentionMode: opts.mode,
        localRetentionDays: days,
        localRetentionVersion: current.version + 1,
        ...changedBy(opts.actor),
      })
      .where(eq(instruments.id, opts.instrumentId))
      .returning({
        ...policyColumns,
        updatedAt: instruments.localRetentionUpdatedAt,
      });

    const [watcher] = await tx
      .select({ id: watchers.id })
      .from(watchers)
      .where(
        and(
          eq(watchers.instrumentId, opts.instrumentId),
          isNull(watchers.deletedAt)
        )
      );
    if (watcher) {
      await insertRetentionEvent(tx, {
        actor: opts.actor,
        event: "admin_change",
        from: current,
        to: saved,
        watcherId: watcher.id,
      });
    }
    return saved;
  });
}

/**
 * Moves an instrument in `delete` to `dry_run` because a watcher registered for
 * it, and records why on the new watcher. The days stay. An instrument in
 * another mode is left alone. Call it in the transaction that stores the
 * watcher, so a new watcher never sees `delete`.
 */
export async function stepDownForNewWatcher(
  tx: DbExecutor,
  opts: { actor: ActorRef; instrumentId: string; watcherId: string }
): Promise<void> {
  // Waits for a change that is being saved. The update alone would look for
  // `delete` in the setting as it was before that change, and leave the new
  // watcher with the `delete` it brings.
  await readRetentionPolicy(tx, opts.instrumentId, { lock: true });
  const [lowered] = await tx
    .update(instruments)
    .set({
      localRetentionMode: "dry_run",
      localRetentionVersion: sql`${instruments.localRetentionVersion} + 1`,
      ...changedBy(opts.actor),
    })
    .where(
      and(
        eq(instruments.id, opts.instrumentId),
        inArray(
          instruments.localRetentionMode,
          retentionModesMovableTo("new_registration", "dry_run")
        )
      )
    )
    .returning(policyColumns);
  if (!lowered) {
    return;
  }
  await insertRetentionEvent(tx, {
    actor: opts.actor,
    event: "new_registration",
    from: { mode: "delete", days: lowered.days },
    to: lowered,
    watcherId: opts.watcherId,
  });
}
