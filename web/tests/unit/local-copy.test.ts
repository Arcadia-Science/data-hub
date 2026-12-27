import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeptOnPcNote } from "@/components/runs/file-status-indicator";
import { RunTimestamps } from "@/components/runs/run-timestamps";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  formatDateTime,
  formatDateTimeShort,
  getBrowserTimeZone,
} from "@/lib/date";
import {
  deriveLocalCopy,
  LOCAL_COPY_STATES,
  type LocalCopyInput,
  type LocalCopyState,
  localCopyText,
} from "@/lib/runs/local-copy";

const NOW = new Date("2026-03-10T12:00:00Z");
const LEFT_AT = new Date("2026-03-05T09:00:00Z");
const PAST = new Date("2026-03-09T12:00:00Z");
const AHEAD = new Date("2026-03-20T12:00:00Z");

const GONE = { filesDeleted: 3, leftAt: LEFT_AT };
const untouched = (counts: Partial<LocalCopyInput["untouched"]>) => ({
  untouched: { otherFolder: 0, runningFolder: 0, unknownFolder: 0, ...counts },
});
const FROM_RUNNING_FOLDER = untouched({ runningFolder: 5 });
const FROM_OTHER_FOLDER = untouched({ otherFolder: 5 });
// The mode `off` or `dry_run`, or `delete` with no watcher, an old one, or one
// outside production.
const NOT_DELETING = { watcherDeletes: false };

/** A run of an instrument that deletes, due since yesterday, with no files. */
function input(overrides: Partial<LocalCopyInput>): LocalCopyInput {
  return {
    dueAt: PAST,
    filesDeleted: 0,
    filesKept: 0,
    filesNotFound: 0,
    filesNotUploaded: 0,
    leftAt: null,
    now: NOW,
    ...untouched({}),
    watcherDeletes: true,
    ...overrides,
  };
}

const CASES: [
  label: string,
  overrides: Partial<LocalCopyInput>,
  state: LocalCopyState,
  date: Date | null,
][] = [
  // deleted
  ["every file is gone", GONE, "deleted", LEFT_AT],
  [
    "every file is gone, and none was deleted by the watcher",
    { filesNotFound: 3, leftAt: LEFT_AT },
    "deleted",
    LEFT_AT,
  ],
  [
    "every file is gone, and retention is off now",
    { ...GONE, ...NOT_DELETING, dueAt: null },
    "deleted",
    LEFT_AT,
  ],
  // partly_deleted
  [
    "some are gone and one was kept",
    { ...GONE, filesKept: 1 },
    "partly_deleted",
    LEFT_AT,
  ],
  [
    "some are gone and one isn't uploaded",
    { ...GONE, filesNotUploaded: 1 },
    "partly_deleted",
    LEFT_AT,
  ],
  [
    "some are gone and one was kept, and retention is off now",
    { ...GONE, ...NOT_DELETING, filesKept: 1 },
    "partly_deleted",
    LEFT_AT,
  ],
  // Some are gone, and others can still follow or are left for another reason.
  [
    "some are gone and the watcher isn't done yet",
    { ...GONE, ...FROM_RUNNING_FOLDER, filesKept: 1 },
    "overdue",
    PAST,
  ],
  [
    "some are gone and a new file restarted the clock",
    { ...GONE, ...untouched({ runningFolder: 1 }), dueAt: AHEAD },
    "due",
    AHEAD,
  ],
  [
    "some are gone and the others came from another folder",
    { ...GONE, ...FROM_OTHER_FOLDER },
    "folder_changed",
    null,
  ],
  // Some are gone, and the watcher has no plans for the others.
  [
    "some are gone, others are unchecked, and retention is off now",
    { ...GONE, ...FROM_RUNNING_FOLDER, ...NOT_DELETING },
    "partly_deleted",
    LEFT_AT,
  ],
  [
    "some are gone, and nobody knows which folder the others came from",
    { ...GONE, ...untouched({ unknownFolder: 5 }) },
    "partly_deleted",
    LEFT_AT,
  ],
  [
    "some weren't found, others are unchecked, and retention is off now",
    {
      ...FROM_OTHER_FOLDER,
      ...NOT_DELETING,
      filesNotFound: 3,
      leftAt: LEFT_AT,
    },
    "partly_deleted",
    LEFT_AT,
  ],
  // folder_changed
  [
    "the files came from another folder",
    FROM_OTHER_FOLDER,
    "folder_changed",
    null,
  ],
  [
    "the files came from another folder and aren't due yet",
    { ...FROM_OTHER_FOLDER, dueAt: AHEAD },
    "folder_changed",
    null,
  ],
  [
    "one came from another folder and the rest were kept",
    { ...untouched({ otherFolder: 1 }), filesKept: 4 },
    "folder_changed",
    null,
  ],
  [
    "only some came from another folder",
    untouched({ otherFolder: 4, runningFolder: 1 }),
    "overdue",
    PAST,
  ],
  [
    "they came from another folder and the watcher doesn't delete",
    { ...FROM_OTHER_FOLDER, ...NOT_DELETING },
    "none",
    null,
  ],
  // kept
  ["every file was kept", { filesKept: 2 }, "kept", null],
  [
    "every file was kept, and the run isn't due any more",
    { dueAt: AHEAD, filesKept: 2 },
    "kept",
    null,
  ],
  [
    "every file was kept, and retention is off now",
    { ...NOT_DELETING, dueAt: null, filesKept: 2 },
    "kept",
    null,
  ],
  [
    "one was kept and the others are unchecked, and retention is off now",
    { ...FROM_RUNNING_FOLDER, ...NOT_DELETING, filesKept: 1 },
    "none",
    null,
  ],
  [
    "one was kept and one isn't uploaded",
    { filesKept: 1, filesNotUploaded: 1 },
    "none",
    null,
  ],
  [
    "one was kept and one waits for the watcher",
    { ...untouched({ runningFolder: 1 }), filesKept: 1 },
    "overdue",
    PAST,
  ],
  // overdue and due
  ["the date has passed", FROM_RUNNING_FOLDER, "overdue", PAST],
  [
    "the date is this moment",
    { ...FROM_RUNNING_FOLDER, dueAt: NOW },
    "overdue",
    NOW,
  ],
  [
    "the date is a moment ahead",
    { ...FROM_RUNNING_FOLDER, dueAt: new Date(NOW.getTime() + 1) },
    "due",
    new Date(NOW.getTime() + 1),
  ],
  ["the date is ahead", { ...FROM_RUNNING_FOLDER, dueAt: AHEAD }, "due", AHEAD],
  [
    "the date has passed and the watcher doesn't delete",
    { ...FROM_RUNNING_FOLDER, ...NOT_DELETING },
    "none",
    null,
  ],
  [
    "the date is ahead and the watcher doesn't delete",
    { ...FROM_RUNNING_FOLDER, ...NOT_DELETING, dueAt: AHEAD },
    "none",
    null,
  ],
  // none
  ["the run has no files from the PC", {}, "none", null],
  ["no file is uploaded", { filesNotUploaded: 3 }, "none", null],
  [
    "nobody knows which folder the files came from",
    untouched({ unknownFolder: 5 }),
    "none",
    null,
  ],
];

describe("deriveLocalCopy", () => {
  it.each(CASES)("when %s", (_label, overrides, state, date) => {
    expect(deriveLocalCopy(input(overrides))).toMatchObject({ date, state });
  });

  it("is tested for every state", () => {
    expect(new Set(CASES.map(([, , state]) => state))).toEqual(
      new Set(LOCAL_COPY_STATES)
    );
  });

  it("passes the counts on, whatever the state", () => {
    const counts = {
      filesDeleted: 4,
      filesKept: 2,
      filesNotFound: 1,
      filesNotUploaded: 3,
    };
    expect(
      deriveLocalCopy(
        input({
          ...counts,
          ...NOT_DELETING,
          ...untouched({ otherFolder: 1, runningFolder: 2, unknownFolder: 4 }),
          leftAt: LEFT_AT,
        })
      )
    ).toEqual({
      ...counts,
      date: LEFT_AT,
      filesUnchecked: 7,
      state: "partly_deleted",
    });
  });
});

describe("the run page's line", () => {
  // The line names the year of a date that isn't in the current one, so the
  // test and the render have to agree on what that is.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const LINES: [
    label: string,
    overrides: Partial<LocalCopyInput>,
    line: string | null,
  ][] = [
    ["due", { ...FROM_RUNNING_FOLDER, dueAt: AHEAD }, "Leaves the PC <date>"],
    ["overdue", FROM_RUNNING_FOLDER, "Due to leave the PC <date>"],
    ["deleted", GONE, "Deleted from the PC <date>"],
    [
      "partly deleted, with one file left",
      { ...GONE, filesKept: 1 },
      "Deleted from the PC <date>, except 1 file",
    ],
    [
      "partly deleted, with kept files and ones that aren't uploaded",
      { ...GONE, filesKept: 1200, filesNotUploaded: 40 },
      "Deleted from the PC <date>, except 1,240 files",
    ],
    [
      "partly deleted, with unchecked files the watcher won't delete",
      { ...GONE, ...FROM_RUNNING_FOLDER, ...NOT_DELETING, filesKept: 1 },
      "Deleted from the PC <date>, except 6 files",
    ],
    [
      "gone without the watcher deleting any",
      { filesNotFound: 3, leftAt: LEFT_AT },
      "Not found on the PC <date>",
    ],
    [
      "partly gone without the watcher deleting any",
      { filesKept: 2, filesNotFound: 3, leftAt: LEFT_AT },
      "Not found on the PC <date>, except 2 files",
    ],
    [
      "gone, with one file the watcher deleted",
      { filesDeleted: 1, filesNotFound: 3, leftAt: LEFT_AT },
      "Deleted from the PC <date>",
    ],
    ["kept, one file", { filesKept: 1 }, "Kept on the PC: 1 file"],
    ["kept, several files", { filesKept: 2 }, "Kept on the PC: 2 files"],
    [
      "kept, after retention was turned off",
      { ...NOT_DELETING, dueAt: null, filesKept: 2 },
      "Kept on the PC: 2 files",
    ],
    [
      "from another folder",
      FROM_OTHER_FOLDER,
      "Kept on the PC: watch folder changed",
    ],
    ["nothing to report", NOT_DELETING, null],
  ];

  it.each(LINES)("%s", (_label, overrides, line) => {
    const copy = deriveLocalCopy(input(overrides));
    expect(localCopyText(copy, () => "<date>")).toBe(line);
  });

  function timestamps(overrides: Partial<LocalCopyInput>): string {
    return renderToStaticMarkup(
      createElement(RunTimestamps, {
        localCopy: deriveLocalCopy(input(overrides)),
        run: { acquiredAt: PAST, createdAt: PAST, updatedAt: PAST },
      })
    );
  }

  it("is one more item after the timestamps, in their style and date format", () => {
    const items = timestamps(GONE).match(/<span[^>]*>/g) ?? [];
    expect(items).toHaveLength(4);
    expect(new Set(items).size).toBe(1);
    const at = new Date();
    expect(timestamps({ ...GONE, leftAt: at })).toContain(
      `>Deleted from the PC ${formatDateTimeShort(at, getBrowserTimeZone())}<`
    );
  });

  it("names the year when that isn't this one", () => {
    const nextYear = new Date(Date.now() + 366 * 24 * 60 * 60 * 1000);
    const html = timestamps({
      ...FROM_RUNNING_FOLDER,
      dueAt: nextYear,
      now: new Date(),
    });
    expect(html).toContain(
      `>Leaves the PC ${formatDateTime(nextYear, getBrowserTimeZone())}<`
    );
    // The other items keep their format, whatever their year.
    expect(html).toContain(
      `Reported ${formatDateTimeShort(PAST, getBrowserTimeZone())}<`
    );
  });

  it("is left out for a run with nothing to report", () => {
    expect(timestamps(NOT_DELETING).match(/<span/g)).toHaveLength(3);
  });
});

describe("the note under a file's status", () => {
  const note = (
    localKeptReason: Parameters<
      typeof KeptOnPcNote
    >[0]["file"]["localKeptReason"]
  ) =>
    renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(KeptOnPcNote, { file: { localKeptReason } })
      )
    );

  it("says why a kept file is still on the PC", () => {
    expect(note("locked")).toContain(
      "Kept on the PC: open in another program<"
    );
    expect(note("s3_unverified")).toContain(
      "Kept on the PC: not confirmed by Data Hub<"
    );
  });

  it("is one line, cut off, that the keyboard reaches for the rest", () => {
    expect(note("unsafe_path")).toMatch(
      /^<button [^>]*class="[^"]*\btruncate\b[^"]*"[^>]*>Kept on the PC: [^<]*<\/button>$/
    );
  });

  it("is left out for every other file", () => {
    expect(note(null)).toBe("");
  });
});
