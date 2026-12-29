// The watcher events that say what happened to files that were due to be
// deleted from the instrument PC: `local_files_deleted`, `local_files_kept` and
// two kinds of `error`. They are running totals. A first dry run can go through
// hundreds of thousands of files, and one event for each would bury everything
// else in the watcher's log. So for one version of the policy a watcher has at
// most:
//
//   Dry run:   one `local_files_deleted` and one `local_files_kept`
//   Delete:    one of each per run
//   Errors:    one of each kind per run
//
// A total is one row, named by `total_key`. When its count goes up, its details,
// message and `timestamp` change, so it moves to the top of the event log. Its
// ID and `created_at` stay.
//
// Callers count a file only when its own row really changed, so adding up
// `details.file_count` over a policy version's events counts each change once.

import { and, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { DbExecutor } from "@/lib/db";
import { instrumentRuns, watcherEvents } from "@/lib/db/schema";
import { describeEvent } from "@/lib/watchers/event-messages";
import type { NotDeletedReason } from "@/lib/watchers/local-retention";

// How many paths an error event names.
const MAX_EXAMPLES = 3;

interface CountedFile {
  /** The run's internal ID. `runId` is the one people see. */
  instrumentRunId: string;
  policyVersion: number;
  runId: string;
}

/** What became of one file, or in a dry run what would have. */
export interface LocalFileOutcome extends CountedFile {
  dryRun: boolean;
  outcome: "deleted" | NotDeletedReason;
  sizeBytes: number | null;
}

/** Something about one file that an admin should look at. */
export interface LocalFileError extends CountedFile {
  kind: "local_file_not_confirmed" | "local_deletion_without_go";
  relativePath: string | null;
}

/** The part of an event's `details` that grows. */
interface Counts {
  examples?: string[];
  file_count: number;
  reasons?: Partial<Record<NotDeletedReason, number>>;
  run_count?: number;
  size_bytes?: number;
}

const NOTHING: Counts = { file_count: 0 };

interface Total {
  /** The part of the details that says what is counted. */
  about: Record<string, unknown>;
  counts: Counts;
  eventType: "error" | "local_files_deleted" | "local_files_kept";
  key: string;
  policyVersion: number;
  /** For a dry run, the runs its files are in. It counts them too. */
  runs: ReadonlySet<string>;
}

function outcomeTotal(file: LocalFileOutcome): Total {
  const { dryRun, instrumentRunId, outcome, policyVersion } = file;
  const isDeleted = outcome === "deleted";
  const eventType = isDeleted ? "local_files_deleted" : "local_files_kept";
  const mode = dryRun ? "dry_run" : "delete";
  const key = `${mode}:${eventType}:${policyVersion}`;
  return {
    about: {
      kind: eventType,
      mode,
      dry_run: dryRun,
      policy_version: policyVersion,
      ...(dryRun ? {} : { run_id: file.runId }),
    },
    counts: {
      file_count: 1,
      size_bytes: file.sizeBytes ?? 0,
      ...(isDeleted ? {} : { reasons: { [outcome]: 1 } }),
    },
    eventType,
    key: dryRun ? key : `${key}:${instrumentRunId}`,
    policyVersion,
    runs: new Set(dryRun ? [instrumentRunId] : []),
  };
}

function errorTotal(file: LocalFileError): Total {
  const { instrumentRunId, kind, policyVersion, relativePath, runId } = file;
  return {
    about: { kind, policy_version: policyVersion, run_id: runId },
    counts: {
      examples: relativePath === null ? [] : [relativePath],
      file_count: 1,
    },
    eventType: "error",
    key: `${kind}:${policyVersion}:${instrumentRunId}`,
    policyVersion,
    runs: new Set(),
  };
}

function addNumbers(a?: number, b?: number): number | undefined {
  return a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
}

function addReasons(
  a: Counts["reasons"],
  b: Counts["reasons"]
): Counts["reasons"] {
  if (!(a && b)) {
    return a ?? b;
  }
  const sum = { ...a };
  for (const reason of Object.keys(b) as NotDeletedReason[]) {
    sum[reason] = addNumbers(a[reason], b[reason]);
  }
  return sum;
}

// A count that neither side has stays out of the event's details.
function addCounts(a: Counts, b: Counts): Counts {
  return {
    examples:
      a.examples || b.examples
        ? [...new Set([...(a.examples ?? []), ...(b.examples ?? [])])].slice(
            0,
            MAX_EXAMPLES
          )
        : undefined,
    file_count: a.file_count + b.file_count,
    reasons: addReasons(a.reasons, b.reasons),
    run_count: addNumbers(a.run_count, b.run_count),
    size_bytes: addNumbers(a.size_bytes, b.size_bytes),
  };
}

function mergeTotals(totals: readonly Total[]): Total[] {
  const byKey = new Map<string, Total>();
  for (const total of totals) {
    const same = byKey.get(total.key);
    byKey.set(
      total.key,
      same
        ? {
            ...same,
            counts: addCounts(same.counts, total.counts),
            runs: new Set([...same.runs, ...total.runs]),
          }
        : total
    );
  }
  return [...byKey.values()];
}

// How many of a dry run's runs its total hasn't counted yet. Marks them, so the
// next request finds them counted.
async function countNewRuns(
  tx: DbExecutor,
  { eventType, policyVersion, runs }: Total
): Promise<number> {
  const isDeleted = eventType === "local_files_deleted";
  const countedVersion = isDeleted
    ? instrumentRuns.localWouldDeleteVersion
    : instrumentRuns.localWouldKeepVersion;
  const newRuns = await tx
    .update(instrumentRuns)
    .set({
      ...(isDeleted
        ? { localWouldDeleteVersion: policyVersion }
        : { localWouldKeepVersion: policyVersion }),
      // Nothing about the run itself changed.
      updatedAt: sql`${instrumentRuns.updatedAt}`,
    })
    .where(
      and(
        inArray(instrumentRuns.id, [...runs]),
        or(isNull(countedVersion), lt(countedVersion, policyVersion))
      )
    )
    .returning({ id: instrumentRuns.id });
  return newRuns.length;
}

function messageOf(total: Total, details: Counts & { dry_run?: boolean }) {
  const { text } = describeEvent({
    details,
    eventType: total.eventType,
    message: "",
  });
  // The event log says "Dry run" in the label beside the text.
  return details.dry_run ? `Dry run: ${text}` : text;
}

const totalKeyConflict = {
  target: [watcherEvents.watcherId, watcherEvents.totalKey],
  targetWhere: isNotNull(watcherEvents.totalKey),
};

/**
 * Adds files to the watcher's running totals. Call it once in a transaction,
 * after the files' own rows are written.
 *
 * Two requests can add to the same total at the same moment. The first
 * statement creates the totals that don't exist and locks the ones that do,
 * always in the order of their keys, so the later request waits there and then
 * reads what the earlier one stored.
 */
export async function countLocalFiles(
  tx: DbExecutor,
  watcherId: string,
  files: {
    errors?: readonly LocalFileError[];
    outcomes?: readonly LocalFileOutcome[];
  },
  now: Date
): Promise<void> {
  const totals = mergeTotals([
    ...(files.outcomes ?? []).map(outcomeTotal),
    ...(files.errors ?? []).map(errorTotal),
  ]).sort((a, b) => (a.key < b.key ? -1 : 1));
  if (totals.length === 0) {
    return;
  }

  const rowOf = (total: Total) => ({
    watcherId,
    eventType: total.eventType,
    totalKey: total.key,
    timestamp: now,
  });
  const locked = await tx
    .insert(watcherEvents)
    .values(
      totals.map((total) => ({
        ...rowOf(total),
        details: NOTHING,
        message: "",
      }))
    )
    .onConflictDoUpdate({
      ...totalKeyConflict,
      // Changes nothing. It is what locks the row and returns it.
      set: { timestamp: sql`${watcherEvents.timestamp}` },
    })
    .returning({
      details: watcherEvents.details,
      totalKey: watcherEvents.totalKey,
    });
  const countsByKey = new Map(
    locked.map((row) => [row.totalKey, row.details as Counts])
  );

  const updated: (typeof watcherEvents.$inferInsert)[] = [];
  for (const total of totals) {
    const before = countsByKey.get(total.key) ?? NOTHING;
    const added =
      total.runs.size > 0
        ? // biome-ignore lint/performance/noAwaitInLoops: a transaction runs one query at a time, and only a dry run's two totals count runs
          { ...total.counts, run_count: await countNewRuns(tx, total) }
        : total.counts;
    const details = { ...total.about, ...addCounts(before, added) };
    updated.push({
      ...rowOf(total),
      details,
      message: messageOf(total, details),
    });
  }
  await tx
    .insert(watcherEvents)
    .values(updated)
    .onConflictDoUpdate({
      ...totalKeyConflict,
      set: {
        details: sql`excluded.details`,
        message: sql`excluded.message`,
        timestamp: sql`greatest(${watcherEvents.timestamp}, excluded.timestamp)`,
      },
    });
}
