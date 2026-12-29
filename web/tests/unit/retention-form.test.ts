import { describe, expect, it } from "vitest";
import {
  describePreview,
  initialRetentionForm,
  isSameRetention,
  parseRetentionDays,
  type RetentionPreview,
  readSaveFailure,
  submitStep,
} from "@/lib/watchers/retention-form";

// The rules and the words behind the dialog that changes local retention.

const NEVER_ON = { days: null, mode: "off" } as const;

describe("what the dialog opens with", () => {
  it("is a dry run the first time retention is turned on", () => {
    expect(initialRetentionForm(NEVER_ON, true)).toEqual({
      days: "30",
      mode: "dry_run",
    });
  });

  it.each(["off", "dry_run", "delete"] as const)(
    "is the saved setting after that: %s",
    (mode) => {
      expect(initialRetentionForm({ days: 14, mode }, true)).toEqual({
        days: "14",
        mode,
      });
    }
  );

  it("is never a dry run that an old watcher can't be given", () => {
    expect(initialRetentionForm(NEVER_ON, false).mode).toBe("off");
  });
});

describe("the days", () => {
  it.each([
    ["1", 1],
    ["365", 365],
    [" 30 ", 30],
    ["007", 7],
  ])("accept %j", (raw, days) => {
    expect(parseRetentionDays(raw)).toBe(days);
  });

  it.each(["", " ", "0", "366", "-1", "1.5", "1e2", "thirty"])(
    "refuse %j",
    (raw) => {
      expect(parseRetentionDays(raw)).toBeNull();
    }
  );
});

describe("whether there is anything to save", () => {
  const saved = { days: 30, mode: "dry_run" } as const;

  it("looks at the mode and the days", () => {
    expect(isSameRetention({ days: "30", mode: "dry_run" }, saved)).toBe(true);
    expect(isSameRetention({ days: "31", mode: "dry_run" }, saved)).toBe(false);
    expect(isSameRetention({ days: "30", mode: "delete" }, saved)).toBe(false);
    expect(isSameRetention({ days: "", mode: "dry_run" }, saved)).toBe(false);
  });

  it("ignores the days in Off", () => {
    expect(isSameRetention({ days: "30", mode: "off" }, NEVER_ON)).toBe(true);
  });
});

describe("the dialog's main button", () => {
  const saved = { days: 30, mode: "dry_run" } as const;

  it.each([
    ["delete", "30"],
    ["delete", "1"],
  ] as const)("asks a second time before it saves %s", (mode, days) => {
    expect(submitStep({ days, mode }, saved, false)).toBe("confirm");
    expect(submitStep({ days, mode }, saved, true)).toBe("save");
  });

  it("asks again when only the days of Delete change", () => {
    const deleting = { days: 90, mode: "delete" } as const;
    expect(submitStep({ days: "5", mode: "delete" }, deleting, false)).toBe(
      "confirm"
    );
  });

  it("saves Off and a dry run right away", () => {
    expect(submitStep({ days: "30", mode: "off" }, saved, false)).toBe("save");
    expect(submitStep({ days: "7", mode: "dry_run" }, saved, false)).toBe(
      "save"
    );
  });

  it("never saves days that aren't allowed", () => {
    for (const mode of ["dry_run", "delete"] as const) {
      expect(submitStep({ days: "0", mode }, saved, false)).toBe("fix_days");
      expect(submitStep({ days: "0", mode }, saved, true)).toBe("fix_days");
    }
    // Off doesn't use them.
    expect(submitStep({ days: "0", mode: "off" }, saved, false)).toBe("save");
  });

  it("saves Off and a dry run that look unchanged, because the page can be out of date", () => {
    expect(submitStep({ days: "30", mode: "dry_run" }, saved, false)).toBe(
      "save"
    );
    expect(submitStep({ days: "30", mode: "off" }, NEVER_ON, false)).toBe(
      "save"
    );
  });

  it("closes the dialog when Delete didn't change", () => {
    const deleting = { days: 30, mode: "delete" } as const;
    expect(submitStep({ days: "30", mode: "delete" }, deleting, false)).toBe(
      "close"
    );
  });
});

describe("a setting that wasn't saved", () => {
  it("gives the server's reason", () => {
    expect(
      readSaveFailure({ error: { code: "FORBIDDEN", message: "Admins only" } })
    ).toEqual({ isPageStale: false, message: "Admins only" });
  });

  it("tells a watcher that can't do the mode from other refusals", () => {
    const message =
      "Dry run and Delete need watcher 1.6.0 or later. This instrument's watcher is on 1.5.0.";
    expect(
      readSaveFailure({
        error: {
          code: "CONFLICT",
          details: { reason: "watcher_update_required" },
          message,
        },
      })
    ).toEqual({ isPageStale: true, message });
  });

  it.each([null, "Bad gateway", {}])("has words for a reply of %j", (body) => {
    expect(readSaveFailure(body)).toEqual({
      isPageStale: false,
      message: "Couldn't save. Try again.",
    });
  });
});

describe("the preview in words", () => {
  const preview = (values: Partial<RetentionPreview>): RetentionPreview => ({
    bytes_due: 0,
    days: 30,
    files_due: 0,
    files_folder_changed: 0,
    files_folder_unknown: 0,
    files_not_uploaded: 0,
    runs_due: 0,
    watch_directory: "D:\\Lab Data",
    ...values,
  });

  it("says how many runs and how much space are due", () => {
    expect(
      describePreview(
        preview({
          bytes_due: 3 * 1024 ** 3,
          files_due: 1240,
          files_folder_changed: 2,
          files_folder_unknown: 40,
          files_not_uploaded: 15,
          runs_due: 12,
        })
      )
    ).toEqual({
      due: "12 runs are due right away: 1,240 files, 3.00 GB.",
      staying: [
        "15 files would stay because they aren't uploaded.",
        "40 files would be skipped because Data Hub doesn't know which folder they came from.",
        "2 files would be skipped because the watch folder has changed since the upload.",
      ],
    });
  });

  it("reads right for one of each", () => {
    expect(
      describePreview(
        preview({
          bytes_due: 2048,
          files_due: 1,
          files_folder_changed: 1,
          files_folder_unknown: 1,
          files_not_uploaded: 1,
          runs_due: 1,
        })
      )
    ).toEqual({
      due: "1 run is due right away: 1 file, 2.0 KB.",
      staying: [
        "1 file would stay because it isn't uploaded.",
        "1 file would be skipped because Data Hub doesn't know which folder it came from.",
        "1 file would be skipped because the watch folder has changed since the upload.",
      ],
    });
  });

  it("says when nothing is due", () => {
    expect(describePreview(preview({}))).toEqual({
      due: "Nothing is due right away.",
      staying: [],
    });
  });

  it("says so when the watcher hasn't reported a folder, and compares no folders", () => {
    expect(
      describePreview(
        preview({
          files_folder_changed: 900,
          files_folder_unknown: 3,
          files_not_uploaded: 2,
          watch_directory: null,
        })
      )
    ).toEqual({
      due: "The watcher hasn't reported its watch folder yet, so nothing is due.",
      staying: ["2 files would stay because they aren't uploaded."],
    });
  });
});
