// Reads and writes `files.local_state` in SQL. The allowed moves are in
// `transitions.ts`.

import { and, inArray, isNull, or, type SQL, sql } from "drizzle-orm";
import {
  type LocalState,
  type LocalStateEvent,
  localStatesMovableTo,
} from "@/lib/api/local-deletion/transitions";
import type { DbExecutor } from "@/lib/db";
import { hasPgErrorCode, UNIQUE_VIOLATION } from "@/lib/db/pg-error";
import { files } from "@/lib/db/schema";

/**
 * True for a file that isn't gone from the instrument PC, so it holds its path
 * if it isn't dismissed. Written the way the condition of
 * `uq_files_on_pc_instrument_run_id_relative_path` is, so Postgres can use that
 * index. The SQL form of `!isGoneFromPc`.
 */
export const onPcSql = sql`(${files.localState} is null or ${files.localState} not in ('deleted', 'not_found'))`;

/** True for a file whose state `event` may move to `to`. */
export function localStateMayMoveSql(
  event: LocalStateEvent,
  to: LocalState | null
): SQL | undefined {
  const from = localStatesMovableTo(event, to);
  const states = from.filter((state) => state !== null);
  return or(
    inArray(files.localState, states),
    from.includes(null) ? isNull(files.localState) : undefined
  );
}

// What a file's PC-copy columns hold once the file is on the PC again. The go
// belonged to the copy that is gone: kept, a late result for that copy could
// mark this one deleted. `local_folder` stays, because it says where the bytes
// in S3 were read from, and nothing was uploaded.
const BACK_ON_PC = {
  localState: null,
  localKeptReason: null,
  localRetryAfter: null,
  localConfirmedAt: null,
} as const;

/**
 * The same file was reported at the path of each of these files, which were
 * gone from the instrument PC: they are on it again. Returns the IDs that
 * changed. Doesn't move the run's "Last Updated", because nothing in Data Hub
 * changed.
 *
 * A file that isn't dismissed gets its path back, which another request can
 * have given to a different file in the meantime. The unique index then refuses
 * the update, and none of the files change, so the caller decides again. That
 * failure would also end a transaction around this call, so pass `db`.
 */
export async function markFilesBackOnPc(
  executor: DbExecutor,
  fileIds: readonly number[]
): Promise<Set<number>> {
  if (fileIds.length === 0) {
    return new Set();
  }
  try {
    const changed = await executor
      .update(files)
      .set({ ...BACK_ON_PC, localStateAt: new Date() })
      .where(
        and(
          inArray(files.id, [...fileIds]),
          localStateMayMoveSql("same_file_reported", null)
        )
      )
      .returning({ id: files.id });
    return new Set(changed.map((row) => row.id));
  } catch (error) {
    if (hasPgErrorCode(error, UNIQUE_VIOLATION)) {
      return new Set();
    }
    throw error;
  }
}
