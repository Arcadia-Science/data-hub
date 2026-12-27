import { describe, expect, it } from "vitest";
import {
  type DismissedRunFile,
  decideStoredNames,
  type IncomingRunFile,
  isSameAsDismissed,
  isSameAsFreed,
  recordDetectedFiles,
  reusedPathFilename,
  type StoredRunFile,
  taggedFilename,
} from "@/lib/api/run-file-identity";
import type { DbExecutor } from "@/lib/db";

function incoming(
  relativePath: string,
  overrides: Partial<IncomingRunFile> = {}
): IncomingRunFile {
  const filename = relativePath.slice(relativePath.lastIndexOf("/") + 1);
  return {
    relativePath,
    filename,
    sizeBytes: 100,
    fileCreatedAt: new Date("2026-09-21T17:00:00.000Z"),
    ...overrides,
  };
}

function stored(
  id: number,
  relativePath: string,
  filename: string,
  overrides: Partial<StoredRunFile> = {}
): StoredRunFile {
  return {
    id,
    relativePath,
    filename,
    ...overrides,
  };
}

function dismissed(
  relativePath: string,
  overrides: Partial<DismissedRunFile> = {}
): DismissedRunFile {
  return {
    relativePath,
    filename: relativePath.slice(relativePath.lastIndexOf("/") + 1),
    s3Key: null,
    sizeBytes: 100,
    fileCreatedAt: new Date("2026-09-21T17:00:00.000Z"),
    ...overrides,
  };
}

describe("taggedFilename", () => {
  it("keeps the extension and depends only on the folder", () => {
    const folderA = "alice/day-1/capture-1/sample.tif";
    const folderB = "alice/day-2/capture-2/sample.tif";
    const taggedA = taggedFilename("sample.tif", folderA);
    expect(taggedA).toMatch(/^sample~[0-9a-f]{8}\.tif$/);
    expect(taggedFilename("sample.tif", folderA)).toBe(taggedA);
    expect(taggedFilename("sample.tif", folderB)).not.toBe(taggedA);
  });

  it("appends the suffix when there is no extension to preserve", () => {
    expect(taggedFilename("README", "notes/README")).toMatch(
      /^README~[0-9a-f]{8}$/
    );
    expect(taggedFilename(".gitignore", "pkg/.gitignore")).toMatch(
      /^\.gitignore~[0-9a-f]{8}$/
    );
  });

  it("renames a DishCam sidecar without hiding that it is run.json", () => {
    expect(taggedFilename("run.json", "alice/day-1/capture/run.json")).toMatch(
      /^run~[0-9a-f]{8}\.json$/
    );
  });
});

describe("decideStoredNames", () => {
  it("gives the first file the plain name and a later folder the hash", () => {
    const first = incoming("alice/day-1/capture-a/sample.tif");
    const second = incoming("alice/day-2/capture-b/sample.tif", {
      fileCreatedAt: new Date("2026-09-03T18:00:00.000Z"),
    });
    const [decision] = decideStoredNames(
      [second],
      [stored(1, first.relativePath, "sample.tif")]
    );
    expect(decision).toEqual({
      action: "insert",
      filename: taggedFilename("sample.tif", second.relativePath),
    });
  });

  it("renames only the later file when both arrive in one batch", () => {
    const first = incoming("alice/day-1/capture-a/sample.tif");
    const second = incoming("alice/day-2/capture-b/sample.tif", {
      sizeBytes: 200,
    });
    const [plain, tagged] = decideStoredNames([first, second], []);
    expect(plain).toEqual({ action: "insert", filename: "sample.tif" });
    expect(tagged).toEqual({
      action: "insert",
      filename: taggedFilename("sample.tif", second.relativePath),
    });
  });

  it("keeps both files when name, size, and creation time match", () => {
    const copy = incoming("backup/sample.tif");
    const [decision] = decideStoredNames(
      [copy],
      [stored(7, "alice/day-1/capture-a/sample.tif", "sample.tif")]
    );
    expect(decision).toEqual({
      action: "insert",
      filename: taggedFilename("sample.tif", copy.relativePath),
    });
  });

  it("returns the stored name on a re-report, including a tagged one", () => {
    const path = "alice/day-2/capture-b/sample.tif";
    const tagged = taggedFilename("sample.tif", path);
    const [decision] = decideStoredNames(
      [incoming(path, { fileCreatedAt: new Date("2026-09-03T18:00:00.000Z") })],
      [stored(4, path, tagged)]
    );
    expect(decision).toEqual({
      action: "existing",
      fileId: 4,
      filename: tagged,
    });
  });
});

describe("isSameAsDismissed", () => {
  const file = { sizeBytes: 100, fileCreatedAt: new Date("2026-09-21T17:00Z") };

  it("is the same file when the size and creation time both match", () => {
    expect(isSameAsDismissed(file, { ...file })).toBe(true);
  });

  it("is a different file when the size differs", () => {
    expect(isSameAsDismissed(file, { ...file, sizeBytes: 101 })).toBe(false);
  });

  it("is a different file when the creation time differs", () => {
    expect(
      isSameAsDismissed(file, {
        ...file,
        fileCreatedAt: new Date("2026-09-21T17:00:01Z"),
      })
    ).toBe(false);
  });

  it("compares creation times as the stored value comes back", () => {
    // The watcher reports microseconds. `new Date` keeps the first three
    // digits, so the stored value and the new report agree.
    const storedAt = new Date("2026-09-21T17:00:00.123456+00:00");
    const reported = new Date("2026-09-21T17:00:00.123999+00:00");
    expect(storedAt.getTime()).toBe(reported.getTime());
    expect(
      isSameAsDismissed(
        { sizeBytes: 5, fileCreatedAt: reported },
        { sizeBytes: 5, fileCreatedAt: storedAt }
      )
    ).toBe(true);
    expect(
      isSameAsDismissed(
        { sizeBytes: 5, fileCreatedAt: new Date("2026-09-21T17:00:00.124Z") },
        { sizeBytes: 5, fileCreatedAt: storedAt }
      )
    ).toBe(false);
  });

  it("compares only the values both sides have", () => {
    const noTime = { ...file, fileCreatedAt: null };
    // A row from before creation times were stored: the size decides.
    expect(isSameAsDismissed(file, noTime)).toBe(true);
    expect(isSameAsDismissed(file, { ...noTime, sizeBytes: 7 })).toBe(false);
    // A report without a size: the creation time decides.
    const noSize = { ...file, sizeBytes: null };
    expect(isSameAsDismissed(noSize, { ...file })).toBe(true);
    expect(
      isSameAsDismissed(noSize, {
        ...file,
        fileCreatedAt: new Date("2026-09-22T17:00Z"),
      })
    ).toBe(false);
    // Nothing to compare: stays dismissed, as it did before.
    expect(
      isSameAsDismissed(
        { sizeBytes: null, fileCreatedAt: null },
        { sizeBytes: null, fileCreatedAt: null }
      )
    ).toBe(true);
    expect(
      isSameAsDismissed({ sizeBytes: null, fileCreatedAt: null }, { ...file })
    ).toBe(true);
  });
});

describe("isSameAsFreed", () => {
  const file = { sizeBytes: 0, fileCreatedAt: new Date("2026-09-21T17:00Z") };
  const later = new Date("2026-09-22T17:00Z");

  it("needs both values on both sides, and equal, for a deleted row", () => {
    const row = { ...file, localState: "deleted" } as const;
    // A size of zero is a known size.
    expect(isSameAsFreed(file, row)).toBe(true);
    expect(isSameAsFreed(file, { ...row, sizeBytes: 1 })).toBe(false);
    expect(isSameAsFreed(file, { ...row, fileCreatedAt: later })).toBe(false);
    for (const unknown of [{ sizeBytes: null }, { fileCreatedAt: null }]) {
      expect(isSameAsFreed(file, { ...row, ...unknown })).toBe(false);
      expect(isSameAsFreed({ ...file, ...unknown }, row)).toBe(false);
      expect(
        isSameAsFreed({ ...file, ...unknown }, { ...row, ...unknown })
      ).toBe(false);
    }
    expect(isSameAsFreed(file, { localState: "deleted" })).toBe(false);
  });

  it.each(["not_found", "kept", null, undefined] as const)(
    "compares only the values both sides have when the state is %s",
    (localState) => {
      const row = { ...file, localState };
      expect(isSameAsFreed(file, row)).toBe(true);
      expect(isSameAsFreed(file, { ...row, sizeBytes: null })).toBe(true);
      expect(isSameAsFreed(file, { ...row, fileCreatedAt: null })).toBe(true);
      expect(isSameAsFreed(file, { localState })).toBe(true);
      expect(isSameAsFreed(file, { ...row, sizeBytes: 1 })).toBe(false);
      expect(isSameAsFreed(file, { ...row, fileCreatedAt: later })).toBe(false);
    }
  );
});

describe("decideStoredNames with dismissed files", () => {
  const path = "alice/day-1/capture-a/sample.tif";

  it("inserts a different file at a dismissed path under the plain name", () => {
    const [decision] = decideStoredNames(
      [incoming(path, { sizeBytes: 250 })],
      [],
      [dismissed(path)]
    );
    expect(decision).toEqual({ action: "insert", filename: "sample.tif" });
  });

  it("inserts a file with a newer creation time at a dismissed path", () => {
    const [decision] = decideStoredNames(
      [incoming(path, { fileCreatedAt: new Date("2026-09-22T09:00:00.000Z") })],
      [],
      [dismissed(path)]
    );
    expect(decision).toEqual({ action: "insert", filename: "sample.tif" });
  });

  it("skips the same file reported again", () => {
    const [decision] = decideStoredNames(
      [incoming(path)],
      [],
      [dismissed(path)]
    );
    expect(decision).toEqual({ action: "dismissed" });
  });

  it("skips a file that matches any of several dismissed rows at the path", () => {
    const rows = [
      dismissed(path, { sizeBytes: 10 }),
      dismissed(path, { sizeBytes: 20 }),
      dismissed(path, { sizeBytes: 30 }),
    ];
    expect(
      decideStoredNames([incoming(path, { sizeBytes: 20 })], [], rows)
    ).toEqual([{ action: "dismissed" }]);
    expect(
      decideStoredNames([incoming(path, { sizeBytes: 40 })], [], rows)
    ).toEqual([{ action: "insert", filename: "sample.tif" }]);
  });

  it("ignores a dismissed row at another path", () => {
    const [decision] = decideStoredNames(
      [incoming(path)],
      [],
      [dismissed("alice/day-2/capture-b/sample.tif")]
    );
    expect(decision).toEqual({ action: "insert", filename: "sample.tif" });
  });

  it("maps to the active row at a path before it looks at dismissed ones", () => {
    const [decision] = decideStoredNames(
      [incoming(path, { sizeBytes: 250 })],
      [stored(9, path, "sample.tif")],
      [dismissed(path, { sizeBytes: 250 })]
    );
    expect(decision).toEqual({
      action: "existing",
      fileId: 9,
      filename: "sample.tif",
    });
  });

  it("tags a new file at a dismissed path when another folder has the plain name", () => {
    const other = "alice/day-2/capture-b/sample.tif";
    const [decision] = decideStoredNames(
      [incoming(path, { sizeBytes: 250 })],
      [stored(3, other, "sample.tif")],
      [dismissed(path)]
    );
    expect(decision).toEqual({
      action: "insert",
      filename: taggedFilename("sample.tif", path),
    });
  });

  it("lets a skipped file leave the plain name to the next file in the batch", () => {
    const later = "alice/day-2/capture-b/sample.tif";
    const decisions = decideStoredNames(
      [incoming(path), incoming(later, { sizeBytes: 11 })],
      [],
      [dismissed(path)]
    );
    expect(decisions).toEqual([
      { action: "dismissed" },
      { action: "insert", filename: "sample.tif" },
    ]);
  });

  it("gives a new file and a different file at a dismissed path their own names", () => {
    const later = "alice/day-2/capture-b/sample.tif";
    const decisions = decideStoredNames(
      [incoming(path, { sizeBytes: 250 }), incoming(later, { sizeBytes: 11 })],
      [],
      [dismissed(path)]
    );
    expect(decisions).toEqual([
      { action: "insert", filename: "sample.tif" },
      { action: "insert", filename: taggedFilename("sample.tif", later) },
    ]);
  });

  describe("when a dismissed file reached S3", () => {
    const heldKey = "inst/RUN001/sample.tif";

    it("gives a different file at the path another name than the dismissed file's", () => {
      const [decision] = decideStoredNames(
        [incoming(path, { sizeBytes: 250 })],
        [],
        [dismissed(path, { s3Key: heldKey })]
      );
      expect(decision).toEqual({
        action: "insert",
        filename: taggedFilename("sample.tif", path),
      });
    });

    it("still skips the dismissed file itself", () => {
      const [decision] = decideStoredNames(
        [incoming(path)],
        [],
        [dismissed(path, { s3Key: heldKey })]
      );
      expect(decision).toEqual({ action: "dismissed" });
    });

    it("keeps the name from a file at another path", () => {
      const later = "alice/day-2/capture-b/sample.tif";
      const [decision] = decideStoredNames(
        [incoming(later, { sizeBytes: 250 })],
        [],
        [dismissed(path, { s3Key: heldKey })]
      );
      expect(decision).toEqual({
        action: "insert",
        filename: taggedFilename("sample.tif", later),
      });
    });

    it("widens the tag when the dismissed file also held the short tagged name", () => {
      const tagged = taggedFilename("sample.tif", path);
      const [decision] = decideStoredNames(
        [incoming(path, { sizeBytes: 250 })],
        [],
        [
          dismissed(path, { s3Key: heldKey }),
          dismissed(path, { filename: tagged, s3Key: `inst/RUN001/${tagged}` }),
        ]
      );
      expect(decision).toEqual({
        action: "insert",
        filename: taggedFilename("sample.tif", path, 16),
      });
    });

    it("keeps a dismissed row without an S3 key from holding its name", () => {
      const [decision] = decideStoredNames(
        [incoming(path, { sizeBytes: 250 })],
        [],
        [dismissed(path)]
      );
      expect(decision).toEqual({ action: "insert", filename: "sample.tif" });
    });

    it("maps a re-report to the active row that took the other name", () => {
      const tagged = taggedFilename("sample.tif", path);
      const [decision] = decideStoredNames(
        [incoming(path, { sizeBytes: 250 })],
        [stored(12, path, tagged)],
        [dismissed(path, { s3Key: heldKey })]
      );
      expect(decision).toEqual({
        action: "existing",
        fileId: 12,
        filename: tagged,
      });
    });
  });
});

// A stand-in for the database that hands out one prepared answer per select
// and counts the writes, to show which queries a report makes.
function fakeExecutor(answers: unknown[][]) {
  const calls = { selects: 0, inserted: 0 };
  const executor = {
    select: () => ({
      from: () => ({
        where: () => {
          const index = calls.selects;
          calls.selects += 1;
          return Promise.resolve(answers[index] ?? []);
        },
      }),
    }),
    insert: () => ({
      values: (rows: unknown[]) => ({
        onConflictDoNothing: () => ({
          returning: () => {
            calls.inserted += rows.length;
            return Promise.resolve(rows.map((_, id) => ({ id })));
          },
        }),
      }),
    }),
    update: () => ({ set: () => ({ where: () => Promise.resolve() }) }),
  };
  return { calls, executor: executor as unknown as DbExecutor };
}

describe("recordDetectedFiles for a watcher older than 1.1.0", () => {
  const reportedFile = {
    relative_path: "sample.tif",
    filename: "sample.tif",
    size_bytes: 100,
    file_created_at: "2026-09-21T17:00:00.000Z",
  };

  it("looks at the run's active files only when it re-reports files the run has", async () => {
    const { calls, executor } = fakeExecutor([
      [{ id: 1, relativePath: "sample.tif", filename: "sample.tif" }],
    ]);
    await recordDetectedFiles(executor, "run", [reportedFile], false);
    expect(calls).toEqual({ selects: 1, inserted: 0 });
  });

  it("also looks at dismissed files when a file has no row yet", async () => {
    const { calls, executor } = fakeExecutor([[], []]);
    await recordDetectedFiles(executor, "run", [reportedFile], false);
    expect(calls).toEqual({ selects: 2, inserted: 1 });
  });

  it("stores nothing for the file a dismissed row at its path stands for", async () => {
    const { calls, executor } = fakeExecutor([
      [],
      [dismissed("sample.tif", { filename: "sample.tif" })],
    ]);
    await recordDetectedFiles(executor, "run", [reportedFile], false);
    expect(calls).toEqual({ selects: 2, inserted: 0 });
  });

  it("stores a different file at the dismissed path", async () => {
    const { calls, executor } = fakeExecutor([
      [],
      [dismissed("sample.tif", { sizeBytes: 5 })],
    ]);
    await recordDetectedFiles(executor, "run", [reportedFile], false);
    expect(calls).toEqual({ selects: 2, inserted: 1 });
  });
});

describe("reusedPathFilename", () => {
  const path = "alice/day-1/capture-a/sample.tif";

  it("depends on the folder, the creation time and the size", () => {
    const name = reusedPathFilename(incoming(path));
    expect(name).toMatch(/^sample~[0-9a-f]{8}\.tif$/);
    expect(reusedPathFilename(incoming(path))).toBe(name);
    const others = [
      reusedPathFilename(incoming("bob/sample.tif")),
      reusedPathFilename(incoming(path, { sizeBytes: 101 })),
      reusedPathFilename(incoming(path, { sizeBytes: null })),
      reusedPathFilename(
        incoming(path, { fileCreatedAt: new Date("2026-09-22T09:00:00.000Z") })
      ),
      reusedPathFilename(incoming(path, { fileCreatedAt: null })),
      taggedFilename("sample.tif", path),
    ];
    expect(new Set([name, ...others]).size).toBe(others.length + 1);
  });

  it("keeps a run.json recognizable, with the short and the long tag", () => {
    const sidecar = incoming("capture/run.json");
    expect(reusedPathFilename(sidecar)).toMatch(/^run~[0-9a-f]{8}\.json$/);
    expect(reusedPathFilename(sidecar, 16)).toMatch(/^run~[0-9a-f]{16}\.json$/);
  });
});

describe("decideStoredNames with files that are gone from the instrument PC", () => {
  const path = "alice/day-1/capture-a/sample.tif";

  // An active row whose file is gone from the PC. It is in S3 under its name.
  function gone(
    id: number,
    overrides: Partial<StoredRunFile> = {}
  ): StoredRunFile {
    return stored(id, path, "sample.tif", {
      sizeBytes: 100,
      fileCreatedAt: new Date("2026-09-21T17:00:00.000Z"),
      localState: "deleted",
      ...overrides,
    });
  }

  it.each(["deleted", "not_found"] as const)(
    "maps the same file back to a %s row",
    (localState) => {
      expect(
        decideStoredNames([incoming(path)], [gone(5, { localState })])
      ).toEqual([{ action: "returned", fileId: 5, filename: "sample.tif" }]);
    }
  );

  it("gives a different file a name tagged for that file", () => {
    const file = incoming(path, { sizeBytes: 250 });
    expect(decideStoredNames([file], [gone(5)])).toEqual([
      { action: "insert", filename: reusedPathFilename(file) },
    ]);
  });

  it("keeps a row whose file was kept, or never checked, on its path", () => {
    for (const localState of ["kept", null, undefined] as const) {
      expect(
        decideStoredNames(
          [incoming(path, { sizeBytes: 250 })],
          [gone(5, { localState })]
        )
      ).toEqual([{ action: "existing", fileId: 5, filename: "sample.tif" }]);
    }
  });

  it("uses the row on the PC at the path before a gone one", () => {
    expect(
      decideStoredNames(
        [incoming(path)],
        [gone(5), stored(9, path, "sample~0a1b2c3d.tif")]
      )
    ).toEqual([
      { action: "existing", fileId: 9, filename: "sample~0a1b2c3d.tif" },
    ]);
  });

  it("checks several gone rows newest first", () => {
    // Two rows have no size or creation time, so the report matches both.
    const unknown = {
      localState: "not_found",
      sizeBytes: null,
      fileCreatedAt: null,
    } as const;
    const rows = [
      gone(5, unknown),
      gone(8, { ...unknown, filename: "sample~0a1b2c3d.tif" }),
      gone(7, { filename: "sample~1a1b2c3d.tif", sizeBytes: 3 }),
    ];
    for (const order of [rows, [...rows].reverse()]) {
      expect(decideStoredNames([incoming(path)], order)).toEqual([
        { action: "returned", fileId: 8, filename: "sample~0a1b2c3d.tif" },
      ]);
    }
  });

  it("widens the tag when a gone row already has the short one", () => {
    const file = incoming(path, { sizeBytes: 250 });
    expect(
      decideStoredNames(
        [file],
        [gone(5), gone(6, { filename: reusedPathFilename(file), sizeBytes: 3 })]
      )
    ).toEqual([{ action: "insert", filename: reusedPathFilename(file, 16) }]);
  });

  it("keeps the name from a file in another folder", () => {
    const other = "alice/day-2/capture-b/sample.tif";
    expect(decideStoredNames([incoming(other)], [gone(5)])).toEqual([
      { action: "insert", filename: taggedFilename("sample.tif", other) },
    ]);
  });

  it("gives a returned row its path for the rest of the batch", () => {
    expect(
      decideStoredNames(
        [incoming(path), incoming(path, { sizeBytes: 250 })],
        [gone(5)]
      )
    ).toEqual([
      { action: "returned", fileId: 5, filename: "sample.tif" },
      { action: "existing", fileId: 5, filename: "sample.tif" },
    ]);
  });

  it("skips the file of a row that is dismissed and gone, and names the row", () => {
    const row = dismissed(path, {
      id: 4,
      localState: "deleted",
      s3Key: "inst/RUN001/sample.tif",
    });
    expect(decideStoredNames([incoming(path)], [], [row])).toEqual([
      { action: "dismissed", returnedFileId: 4 },
    ]);
    // Its name stays taken, and a different file gets a tag of its own.
    const file = incoming(path, { sizeBytes: 250 });
    expect(decideStoredNames([file], [], [row])).toEqual([
      { action: "insert", filename: reusedPathFilename(file) },
    ]);
  });

  it("stores a new file when a deleted row has no creation time", () => {
    const file = incoming(path);
    const unknown = { fileCreatedAt: null };
    expect(decideStoredNames([file], [gone(5, unknown)])).toEqual([
      { action: "insert", filename: reusedPathFilename(file) },
    ]);
    // Nobody saw the file of a `not_found` row leave, so it is taken for it.
    expect(
      decideStoredNames(
        [file],
        [gone(5, { ...unknown, localState: "not_found" })]
      )
    ).toEqual([{ action: "returned", fileId: 5, filename: "sample.tif" }]);
  });

  it("follows the same rule for a row that is dismissed as well", () => {
    const file = incoming(path);
    const row = { id: 4, fileCreatedAt: null, s3Key: "inst/RUN001/sample.tif" };
    expect(
      decideStoredNames(
        [file],
        [],
        [dismissed(path, { ...row, localState: "deleted" })]
      )
    ).toEqual([{ action: "insert", filename: reusedPathFilename(file) }]);
    expect(
      decideStoredNames(
        [file],
        [],
        [dismissed(path, { ...row, localState: "not_found" })]
      )
    ).toEqual([{ action: "dismissed", returnedFileId: 4 }]);
    expect(decideStoredNames([file], [], [dismissed(path, row)])).toEqual([
      { action: "dismissed" },
    ]);
  });

  it.each(["active", "dismissed"] as const)(
    "never runs out of names at a path of deleted %s rows without a creation time",
    (kind) => {
      const file = incoming(path, { fileCreatedAt: null });
      const names: string[] = [];
      for (let id = 1; id <= 6; id += 1) {
        const rows = names.map((filename, index) => ({
          id: index + 1,
          relativePath: path,
          filename,
          s3Key: `inst/RUN001/${filename}`,
          sizeBytes: 100,
          fileCreatedAt: null,
          localState: "deleted" as const,
        }));
        const [decision] =
          kind === "active"
            ? decideStoredNames([file], rows)
            : decideStoredNames([file], [], rows);
        expect(decision.action).toBe("insert");
        names.push("filename" in decision ? decision.filename : "");
      }
      expect(new Set(names).size).toBe(6);
      expect(names[5]).toMatch(/^sample~[0-9a-f]{16}\.tif$/);
    }
  );
});
