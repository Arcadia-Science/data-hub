// Decides the stored name for a file a watcher reports into a run.
// A run holds one active row per filename, and one per path among the rows
// whose file is on the instrument PC. Watchers at 1.1.0 or newer store a later
// copy from another folder as `<stem>~<hash>.<ext>`. Older watchers still upload
// by the bare name, so callers keep the old insert.
//
// A dismissed row (`deleted_at` set) holds no path. A file reported at a
// dismissed row's path is stored as a new row when its size or creation time
// differs from that row's, and skipped when both match, because a watcher that
// forgot the file reports the same one again. A dismissed row holds its name
// only once it has an S3 key: a dismiss can lose a race with an upload, and
// the key is built from the name and is unique, so a new file takes another name.
//
// A row whose file is gone from the instrument PC (`local_state` is `deleted` or
// `not_found`) is still an active file in Data Hub, so it always holds its name.
// It holds its path only against the same file, which maps back to the row and is
// on the PC again (`local_state` null). A different one gets a new row, under a
// name tagged for that file, because one path can be reused many times. What
// counts as the same file depends on the state (`isSameAsFreed`):
// - `not_found`: the rule a dismissed row follows, where a size or creation time
//   that one side doesn't have is not a difference.
// - `deleted`: both sides must have both values, and they must match. The watcher
//   deleted that copy itself, so a file at the path later is almost always new.
//   Storing the old file twice costs an upload. Taking a new file for the old one
//   would leave it out of S3. This holds for a dismissed row as well.

import { createHash } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull, or, type SQL } from "drizzle-orm";
import {
  markFilesBackOnPc,
  onPcSql,
} from "@/lib/api/local-deletion/local-state";
import {
  GONE_LOCAL_STATES,
  isGoneFromPc,
  type LocalState,
} from "@/lib/api/local-deletion/transitions";
import { touchRuns } from "@/lib/api/touch-runs";
import type { DbExecutor } from "@/lib/db";
import { files } from "@/lib/db/schema";

const TAG_HEX_LENGTH = 8;
// The tag when the short one is already another file's name.
const LONG_TAG_HEX_LENGTH = 16;

export interface IncomingRunFile {
  fileCreatedAt: Date | null;
  filename: string;
  relativePath: string;
  sizeBytes: number | null;
  // The watcher said it will upload the file itself (auto mode, 1.4.5+).
  // Absent means no.
  willUpload?: boolean;
}

// An active row. The size and creation time matter only for one whose file is
// gone from the instrument PC, to tell whether a report is of the same file.
export interface StoredRunFile {
  fileCreatedAt?: Date | null;
  filename: string;
  id: number;
  localState?: LocalState | null;
  relativePath: string | null;
  sizeBytes?: number | null;
}

// What a dismissed row records about the file that was dismissed.
export interface DismissedRunFile {
  fileCreatedAt: Date | null;
  filename: string;
  id?: number;
  localState?: LocalState | null;
  relativePath: string | null;
  // Set when the file reached S3 before or after it was dismissed.
  s3Key: string | null;
  sizeBytes: number | null;
}

export interface ReportedFile {
  file_created_at?: string;
  filename: string;
  relative_path: string;
  size_bytes?: number;
  will_upload?: boolean;
}

// The auto-upload mark for a new row: set only when the watcher said it will
// upload the file. A watcher before 1.4.5 never says so, and a report-only
// file (reported but deliberately not uploaded) says false.
function autoUploadMark(willUpload: boolean, now: Date): Date | null {
  return willUpload ? now : null;
}

export type RunFileResolution =
  | { action: "existing"; fileId: number | null; filename: string }
  | { action: "insert"; filename: string }
  // The same file as a row whose file was gone from the instrument PC. The row
  // is used again, once `markFilesBackOnPc` says its file is back.
  | { action: "returned"; fileId: number; filename: string }
  // The same file as a dismissed row at this path. Nothing to store.
  // `returnedFileId` is that row, when its file was also gone from the PC and
  // is now back.
  | { action: "dismissed"; returnedFileId?: number }
  // Another row holds the name, and the watcher can't upload under a different
  // one (older than 1.1.0). Nothing to store.
  | { action: "name_taken" };

interface NameClaim {
  fileId: number | null;
  filename: string;
  // False for a row whose file is gone from the PC: it holds the name only.
  holdsPath: boolean;
  relativePath: string;
}

function holdsPathOf(
  claim: NameClaim | undefined,
  incoming: IncomingRunFile
): boolean {
  return (
    claim?.holdsPath === true && claim.relativePath === incoming.relativePath
  );
}

export function folderOf(relativePath: string): string {
  const slash = relativePath.lastIndexOf("/");
  return slash === -1 ? "" : relativePath.slice(0, slash);
}

/**
 * Inserts `~<hash>` before the last extension. Dotfiles and names with no
 * extension get the suffix appended, so the extension the processors match
 * on stays put (`run.json` → `run~3f9a1c2b.json`).
 */
function withTag(filename: string, hashed: string, hexLength: number): string {
  const hash = createHash("sha256")
    .update(hashed)
    .digest("hex")
    .slice(0, hexLength);
  const dot = filename.lastIndexOf(".");
  if (dot <= 0) {
    return `${filename}~${hash}`;
  }
  return `${filename.slice(0, dot)}~${hash}${filename.slice(dot)}`;
}

/**
 * The name of a copy from another folder, tagged with a hash of its folder.
 *
 * `hexLength` widens the hash when the short form is already a different
 * file's name. Same folder always hashes the same, so a re-report finds
 * the row it created.
 */
export function taggedFilename(
  filename: string,
  relativePath: string,
  hexLength = TAG_HEX_LENGTH
): string {
  return withTag(filename, folderOf(relativePath), hexLength);
}

/**
 * The name of a different file at the path of one that is gone from the
 * instrument PC, tagged with a hash of its folder, creation time and size. The
 * folder alone would give every file that reuses the path the same tag.
 *
 * Two files at one path can still agree on all three, when a creation time or a
 * size is unknown (`isSameAsFreed`). `copy` counts those, so each gets a tag of
 * its own.
 */
export function reusedPathFilename(
  incoming: IncomingRunFile,
  hexLength = TAG_HEX_LENGTH,
  copy = 0
): string {
  const identity = [
    folderOf(incoming.relativePath),
    incoming.fileCreatedAt?.toISOString() ?? "",
    incoming.sizeBytes ?? "",
    ...(copy > 0 ? [copy] : []),
  ].join("\u0000");
  return withTag(incoming.filename, identity, hexLength);
}

/**
 * Whether `incoming` is the file a dismissed row stands for. They are the same
 * file unless the size or the creation time differs. A value that one side
 * doesn't have (a row from before the watcher reported creation times, or a
 * report without a size) can't show a difference, so only the values both sides
 * have are compared. Creation times compare as milliseconds, the way a stored
 * value comes back: the watcher reports microseconds, and `new Date` drops them
 * before the first insert as well as before this check.
 *
 * Callers pass a row at the same path. The path isn't compared here.
 */
export function isSameAsDismissed(
  incoming: Pick<IncomingRunFile, "fileCreatedAt" | "sizeBytes">,
  dismissed: Partial<Pick<DismissedRunFile, "fileCreatedAt" | "sizeBytes">>
): boolean {
  if (
    incoming.sizeBytes !== null &&
    incoming.sizeBytes !== undefined &&
    dismissed.sizeBytes !== null &&
    dismissed.sizeBytes !== undefined &&
    incoming.sizeBytes !== dismissed.sizeBytes
  ) {
    return false;
  }
  if (
    incoming.fileCreatedAt &&
    dismissed.fileCreatedAt &&
    incoming.fileCreatedAt.getTime() !== dismissed.fileCreatedAt.getTime()
  ) {
    return false;
  }
  return true;
}

/**
 * Whether `incoming` is the file of a row that no longer holds its path: a
 * dismissed row, or one whose file is gone from the instrument PC. The rule is
 * that of `isSameAsDismissed`, except for a row whose file the watcher deleted
 * (`local_state` is `deleted`), dismissed or not. That one needs the size and the
 * creation time on both sides, so a value nobody recorded can't pass a new file
 * off as the old one.
 *
 * Callers pass a row at the same path, or the row under the same name for a
 * watcher that doesn't send paths.
 */
export function isSameAsFreed(
  incoming: Pick<IncomingRunFile, "fileCreatedAt" | "sizeBytes">,
  row: Partial<
    Pick<DismissedRunFile, "fileCreatedAt" | "localState" | "sizeBytes">
  >
): boolean {
  if (row.localState === "deleted") {
    const values = [
      incoming.sizeBytes,
      incoming.fileCreatedAt,
      row.sizeBytes,
      row.fileCreatedAt,
    ];
    if (values.some((value) => value === null || value === undefined)) {
      return false;
    }
  }
  return isSameAsDismissed(incoming, row);
}

// Rows by path, the newest of each path first.
function groupByPath<T extends { id?: number; relativePath: string | null }>(
  rows: T[]
): Map<string, T[]> {
  const byPath = new Map<string, T[]>();
  for (const row of [...rows].sort((a, b) => (b.id ?? 0) - (a.id ?? 0))) {
    if (row.relativePath === null || row.relativePath === undefined) {
      continue;
    }
    const atPath = byPath.get(row.relativePath);
    if (atPath) {
      atPath.push(row);
    } else {
      byPath.set(row.relativePath, [row]);
    }
  }
  return byPath;
}

// The rows that no longer hold their path, by path: active rows whose file is
// gone from the instrument PC, and dismissed rows.
interface FreedPaths {
  dismissed: Map<string, DismissedRunFile[]>;
  gone: Map<string, StoredRunFile[]>;
}

function freedPaths(
  existing: StoredRunFile[],
  dismissed: DismissedRunFile[]
): FreedPaths {
  return {
    dismissed: groupByPath(dismissed),
    gone: groupByPath(existing.filter((row) => isGoneFromPc(row.localState))),
  };
}

// The decision for a file that is the same as a row at its path that no longer
// holds the path, or null when it is a different file. An active row is looked
// at before a dismissed one, and newer rows before older ones.
function matchFreedPath(
  file: IncomingRunFile,
  freed: FreedPaths
): RunFileResolution | null {
  const gone = freed.gone
    .get(file.relativePath)
    ?.find((row) => isSameAsFreed(file, row));
  if (gone) {
    return { action: "returned", fileId: gone.id, filename: gone.filename };
  }
  const dismissed = freed.dismissed
    .get(file.relativePath)
    ?.find((row) => isSameAsFreed(file, row));
  if (!dismissed) {
    return null;
  }
  return dismissed.id !== undefined && isGoneFromPc(dismissed.localState)
    ? { action: "dismissed", returnedFileId: dismissed.id }
    : { action: "dismissed" };
}

// Whether a file at this path was ever gone from the instrument PC, dismissed
// or not. The path can then be reused any number of times.
function isReusedPath(relativePath: string, freed: FreedPaths): boolean {
  return (
    freed.gone.has(relativePath) ||
    (freed.dismissed
      .get(relativePath)
      ?.some((row) => isGoneFromPc(row.localState)) ??
      false)
  );
}

// The names a dismissed row still holds because it has an S3 key. The key is
// `<instrument>/<run>/<stored name>` and unique, so a second row under one of
// these names would collide on it the moment its file is stored.
function namesHeldByDismissed(dismissed: DismissedRunFile[]): Set<string> {
  return new Set(
    dismissed
      .filter((row) => row.s3Key !== null && row.s3Key !== undefined)
      .map((row) => row.filename)
  );
}

function chooseFilename(
  incoming: IncomingRunFile,
  byName: Map<string, NameClaim>,
  heldNames: Set<string>,
  reusedPath: boolean
): string {
  const plain = byName.get(incoming.filename);
  if (holdsPathOf(plain, incoming)) {
    return incoming.filename;
  }
  if (!(plain || heldNames.has(incoming.filename))) {
    return incoming.filename;
  }
  const tag = (hexLength: number) =>
    reusedPath
      ? reusedPathFilename(incoming, hexLength)
      : taggedFilename(incoming.filename, incoming.relativePath, hexLength);
  const tagged = tag(TAG_HEX_LENGTH);
  const taggedOwner = byName.get(tagged);
  if (holdsPathOf(taggedOwner, incoming)) {
    return tagged;
  }
  if (!(taggedOwner || heldNames.has(tagged))) {
    return tagged;
  }
  // Eight hex digits collided with another file. A longer slice of the same
  // hash still identifies this one on the next report.
  let name = tag(LONG_TAG_HEX_LENGTH);
  // At a reused path the long tag can be taken too, by an earlier file there
  // whose size or creation time is as unknown as this one's. Taking its name
  // would lose this file, or overwrite the object of a dismissed one. Every row
  // at the path is loaded, so the names they hold are all known here.
  for (
    let copy = 1;
    reusedPath && (byName.has(name) || heldNames.has(name));
    copy += 1
  ) {
    name = reusedPathFilename(incoming, LONG_TAG_HEX_LENGTH, copy);
  }
  return name;
}

/**
 * Pure decision for one report batch. `existing` is the active rows that
 * already use one of these paths or names, with the ones whose file is gone
 * from the instrument PC: a file at the path of such a row maps back to it when
 * it is the same file (see `isSameAsFreed`). `dismissed` is the dismissed
 * rows at these paths, and those with an S3 key that use one of these names: a
 * file that no active row has is skipped when it is the same as a dismissed row
 * at its path. Results line up with `incoming`.
 * A name claimed by an earlier item in the batch counts, so two copies
 * reported together don't both try to take the plain name. A skipped file
 * claims nothing. A dismissed row claims its name only when it has an S3 key,
 * so a new file may take the name of a dismissed file that never reached S3.
 */
export function decideStoredNames(
  incoming: IncomingRunFile[],
  existing: StoredRunFile[],
  dismissed: DismissedRunFile[] = []
): RunFileResolution[] {
  const byPath = new Map<string, NameClaim>();
  const byName = new Map<string, NameClaim>();
  const freed = freedPaths(existing, dismissed);
  const heldNames = namesHeldByDismissed(dismissed);

  for (const row of existing) {
    const claim: NameClaim = {
      fileId: row.id,
      holdsPath: !isGoneFromPc(row.localState),
      relativePath: row.relativePath ?? row.filename,
      filename: row.filename,
    };
    if (row.relativePath && claim.holdsPath) {
      byPath.set(row.relativePath, claim);
    }
    if (!byName.has(row.filename)) {
      byName.set(row.filename, claim);
    }
  }

  return incoming.map((file) => {
    const knownPath = byPath.get(file.relativePath);
    if (knownPath) {
      return {
        action: "existing" as const,
        fileId: knownPath.fileId,
        filename: knownPath.filename,
      };
    }

    const filename = chooseFilename(
      file,
      byName,
      heldNames,
      isReusedPath(file.relativePath, freed)
    );
    const owner = byName.get(filename);
    if (owner && holdsPathOf(owner, file)) {
      byPath.set(file.relativePath, owner);
      return {
        action: "existing" as const,
        fileId: owner.fileId,
        filename: owner.filename,
      };
    }

    const match = matchFreedPath(file, freed);
    if (match) {
      if (match.action === "returned") {
        // The row holds its path again for the rest of the batch.
        byPath.set(file.relativePath, {
          fileId: match.fileId,
          holdsPath: true,
          relativePath: file.relativePath,
          filename: match.filename,
        });
      }
      return match;
    }

    const claim: NameClaim = {
      fileId: null,
      holdsPath: true,
      relativePath: file.relativePath,
      filename,
    };
    byName.set(filename, claim);
    byPath.set(file.relativePath, claim);
    return { action: "insert" as const, filename };
  });
}

function toIncoming(file: ReportedFile): IncomingRunFile {
  return {
    relativePath: file.relative_path,
    filename: file.filename,
    sizeBytes: file.size_bytes ?? null,
    fileCreatedAt: file.file_created_at ? new Date(file.file_created_at) : null,
    willUpload: file.will_upload === true,
  };
}

// The active rows that hold one of the given paths, and those that hold one of
// the given names. A row whose file is gone from the instrument PC holds only
// its name, so it comes back only for that.
async function loadMatchingFiles(
  executor: DbExecutor,
  instrumentRunId: string,
  paths: string[],
  names: string[]
): Promise<StoredRunFile[]> {
  const matchers: (SQL | undefined)[] = [];
  if (paths.length > 0) {
    matchers.push(and(inArray(files.relativePath, paths), onPcSql));
  }
  if (names.length > 0) {
    matchers.push(inArray(files.filename, names));
  }
  if (matchers.length === 0) {
    return [];
  }
  return await executor
    .select({
      id: files.id,
      relativePath: files.relativePath,
      filename: files.filename,
      sizeBytes: files.sizeBytes,
      fileCreatedAt: files.fileCreatedAt,
      localState: files.localState,
    })
    .from(files)
    .where(
      and(
        eq(files.instrumentRunId, instrumentRunId),
        isNull(files.deletedAt),
        or(...matchers)
      )
    );
}

interface FreedFiles {
  // Dismissed rows at the given paths, plus those with an S3 key under the
  // given names.
  dismissed: DismissedRunFile[];
  // Active rows at the given paths, or under the given names, whose file is
  // gone from the instrument PC.
  gone: StoredRunFile[];
}

// The rows that no longer hold their path, for a whole batch in one query.
async function loadFreedFiles(
  executor: DbExecutor,
  instrumentRunId: string,
  paths: string[],
  names: string[]
): Promise<FreedFiles> {
  if (paths.length === 0 && names.length === 0) {
    return { dismissed: [], gone: [] };
  }
  const isDismissed = isNotNull(files.deletedAt);
  const isGone = and(
    isNull(files.deletedAt),
    inArray(files.localState, [...GONE_LOCAL_STATES])
  );
  const rows = await executor
    .select({
      id: files.id,
      filename: files.filename,
      relativePath: files.relativePath,
      s3Key: files.s3Key,
      sizeBytes: files.sizeBytes,
      fileCreatedAt: files.fileCreatedAt,
      localState: files.localState,
      deletedAt: files.deletedAt,
    })
    .from(files)
    .where(
      and(
        eq(files.instrumentRunId, instrumentRunId),
        // Each list appears once. Every path and name is a query parameter, and
        // Postgres takes at most 65,535, which a report of thousands of files
        // would pass if the lists were repeated.
        or(
          paths.length > 0
            ? and(inArray(files.relativePath, paths), or(isDismissed, isGone))
            : undefined,
          names.length > 0
            ? and(
                inArray(files.filename, names),
                or(and(isDismissed, isNotNull(files.s3Key)), isGone)
              )
            : undefined
        )
      )
    );
  return {
    dismissed: rows.filter((row) => row.deletedAt !== null),
    gone: rows.filter((row) => row.deletedAt === null),
  };
}

export async function resolveRunFiles(
  executor: DbExecutor,
  instrumentRunId: string,
  incoming: IncomingRunFile[]
): Promise<RunFileResolution[]> {
  if (incoming.length === 0) {
    return [];
  }
  const paths = [...new Set(incoming.map((file) => file.relativePath))];
  const names = [...new Set(incoming.map((file) => file.filename))];
  const matching = await loadMatchingFiles(
    executor,
    instrumentRunId,
    paths,
    names
  );
  let decisions = decideStoredNames(incoming, matching);

  // A file whose path no row holds may be one that was dismissed or that was
  // gone from the instrument PC, and the name it would get may belong to such
  // a row. Only then look at those rows, so a re-report of known files costs
  // nothing. The names are the ones the file can be given: plain, tagged for
  // its folder or for itself, and the longer form of both tags. A counted tag
  // (`reusedPathFilename`) isn't here, because only a row at the same path can
  // hold it, and those come back for their path.
  const newFiles = incoming.filter(
    (_, index) => decisions[index]?.action !== "existing"
  );
  const { dismissed, gone } = await loadFreedFiles(
    executor,
    instrumentRunId,
    [...new Set(newFiles.map((file) => file.relativePath))],
    [
      ...new Set(
        newFiles.flatMap((file) => [
          file.filename,
          taggedFilename(file.filename, file.relativePath),
          taggedFilename(file.filename, file.relativePath, LONG_TAG_HEX_LENGTH),
          reusedPathFilename(file),
          reusedPathFilename(file, LONG_TAG_HEX_LENGTH),
        ])
      ),
    ]
  );
  // A gone row can have come back for its name above.
  const matchingIds = new Set(matching.map((row) => row.id));
  const existing = [
    ...matching,
    ...gone.filter((row) => !matchingIds.has(row.id)),
  ];
  if (dismissed.length > 0 || gone.length > 0) {
    decisions = decideStoredNames(incoming, existing, dismissed);
  }

  // The short hash isn't one of the names we queried. Load any row that
  // already uses a chosen name so a re-report maps back to it instead of
  // trying to insert a second row.
  const knownNames = new Set(existing.map((row) => row.filename));
  const extraNames = [
    ...new Set(
      decisions
        .filter((decision) => decision.action === "insert")
        .map((decision) => decision.filename)
        .filter((name) => !knownNames.has(name))
    ),
  ];
  if (extraNames.length === 0) {
    return decisions;
  }
  const extra = await loadMatchingFiles(
    executor,
    instrumentRunId,
    [],
    extraNames
  );
  if (extra.length === 0) {
    return decisions;
  }
  decisions = decideStoredNames(incoming, [...existing, ...extra], dismissed);
  return decisions;
}

/**
 * `resolveRunFiles` for files of a watcher older than 1.1.0, which can only
 * upload under the name it reports. Pass files that no row on the instrument
 * PC has. A file is inserted under its own name, unless it is the same as a
 * dismissed row at its path or one whose file was gone from the PC, or such a
 * row holds its name: a dismissed row with an S3 key, or any gone row. Results
 * line up with `incoming`.
 */
export async function resolveWithoutRenaming(
  executor: DbExecutor,
  instrumentRunId: string,
  incoming: IncomingRunFile[]
): Promise<RunFileResolution[]> {
  const { dismissed, gone } = await loadFreedFiles(
    executor,
    instrumentRunId,
    incoming.map((file) => file.relativePath),
    incoming.map((file) => file.filename)
  );
  const freed = freedPaths(gone, dismissed);
  const heldNames = namesHeldByDismissed(dismissed);
  for (const row of gone) {
    heldNames.add(row.filename);
  }
  return incoming.map((file) => {
    const match = matchFreedPath(file, freed);
    if (match) {
      return match;
    }
    return heldNames.has(file.filename)
      ? { action: "name_taken" }
      : { action: "insert", filename: file.filename };
  });
}

/**
 * The row whose file a decision found on the instrument PC again, or null when
 * it found none. Pass it to `markFilesBackOnPc`.
 */
export function returnedFileId(
  decision: RunFileResolution | undefined
): number | null {
  if (decision?.action === "returned") {
    return decision.fileId;
  }
  return decision?.action === "dismissed"
    ? (decision.returnedFileId ?? null)
    : null;
}

function returnedFileIds(decisions: RunFileResolution[]): number[] {
  return decisions
    .map(returnedFileId)
    .filter((id): id is number => id !== null);
}

async function insertResolved(
  executor: DbExecutor,
  instrumentRunId: string,
  incoming: IncomingRunFile[],
  decisions: RunFileResolution[]
): Promise<Set<string>> {
  const now = new Date();
  const values = incoming.flatMap((file, index) => {
    const decision = decisions[index];
    if (decision?.action !== "insert") {
      return [];
    }
    return [
      {
        instrumentRunId,
        relativePath: file.relativePath,
        filename: decision.filename,
        sizeBytes: file.sizeBytes,
        status: "detected" as const,
        detectedAt: now,
        fileCreatedAt: file.fileCreatedAt,
        autoUploadExpectedAt: autoUploadMark(file.willUpload === true, now),
      },
    ];
  });
  if (values.length === 0) {
    return new Set();
  }
  // `onConflictDoNothing` has no target, so a row another request stored
  // between the read and this insert is skipped rather than raising.
  // Returning the paths tells the caller which ones still need a decision.
  const inserted = await executor
    .insert(files)
    .values(values)
    .onConflictDoNothing()
    .returning({ relativePath: files.relativePath });
  return new Set(
    inserted.flatMap((row) => (row.relativePath ? [row.relativePath] : []))
  );
}

/**
 * Stores watcher-reported files for a run.
 *
 * `renameDuplicates` is true only for watchers that can upload the renamed
 * file. For older watchers the insert is unchanged: a second file with a
 * name already in the run is skipped, and the filename unique index backs that
 * up. Both kinds leave out a file that a dismissed row at its path stands for,
 * and use the row of a file that was gone from the instrument PC when the same
 * file is reported at its path again. Older watchers can't take another name, so
 * they also leave out a file whose name a row like that still holds.
 *
 * Pass `db`, not a transaction (see `markFilesBackOnPc`).
 */
export async function recordDetectedFiles(
  executor: DbExecutor,
  instrumentRunId: string,
  reported: ReportedFile[],
  renameDuplicates: boolean
): Promise<void> {
  if (reported.length === 0) {
    return;
  }
  // A re-report of files the run already holds is a no-op insert. Only a
  // row that was actually stored should move "Last Updated".
  let insertedAny = false;
  if (renameDuplicates) {
    const incoming = reported.map(toIncoming);
    const decisions = await resolveRunFiles(
      executor,
      instrumentRunId,
      incoming
    );
    const insertedPaths = await insertResolved(
      executor,
      instrumentRunId,
      incoming,
      decisions
    );
    insertedAny = insertedPaths.size > 0;
    const backOnPc = await markFilesBackOnPc(
      executor,
      returnedFileIds(decisions)
    );
    const missing = incoming.filter((file, index) => {
      const returned = returnedFileId(decisions[index]);
      return returned === null
        ? decisions[index]?.action === "insert" &&
            !insertedPaths.has(file.relativePath)
        : !backOnPc.has(returned);
    });
    if (missing.length > 0) {
      // One retry. The first write lost a race; deciding again sees the
      // winner and either reuses it or picks another name.
      const retryDecisions = await resolveRunFiles(
        executor,
        instrumentRunId,
        missing
      );
      const retried = await insertResolved(
        executor,
        instrumentRunId,
        missing,
        retryDecisions
      );
      insertedAny = insertedAny || retried.size > 0;
      await markFilesBackOnPc(executor, returnedFileIds(retryDecisions));
    }
  } else {
    // Only a file no row on the instrument PC has gets a row. The dismissed and
    // gone rows matter only then, so a re-report of known files looks at nothing
    // more.
    const matching = await loadMatchingFiles(
      executor,
      instrumentRunId,
      reported.map((file) => file.relative_path),
      reported.map((file) => file.filename)
    );
    const known = matching.filter((row) => !isGoneFromPc(row.localState));
    const knownPaths = new Set(known.map((row) => row.relativePath));
    const knownNames = new Set(known.map((row) => row.filename));
    const unknown = reported.filter(
      (file) =>
        !(knownPaths.has(file.relative_path) || knownNames.has(file.filename))
    );
    // The path index no longer holds the path of a dismissed file or of one
    // gone from the PC, so leave out the files such a row stands for, as the
    // resolver does.
    const decisions = await resolveWithoutRenaming(
      executor,
      instrumentRunId,
      unknown.map(toIncoming)
    );
    await markFilesBackOnPc(executor, returnedFileIds(decisions));
    const fresh = unknown.filter(
      (_, index) => decisions[index]?.action === "insert"
    );
    if (fresh.length === 0) {
      return;
    }
    const now = new Date();
    const inserted = await executor
      .insert(files)
      .values(
        fresh.map((file) => ({
          instrumentRunId,
          relativePath: file.relative_path,
          filename: file.filename,
          sizeBytes: file.size_bytes ?? null,
          status: "detected" as const,
          detectedAt: now,
          fileCreatedAt: file.file_created_at
            ? new Date(file.file_created_at)
            : null,
          autoUploadExpectedAt: autoUploadMark(file.will_upload === true, now),
        }))
      )
      .onConflictDoNothing()
      .returning({ id: files.id });
    insertedAny = inserted.length > 0;
  }
  if (insertedAny) {
    await touchRuns([instrumentRunId], executor);
  }
}
