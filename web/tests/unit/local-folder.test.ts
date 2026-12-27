import { describe, expect, it } from "vitest";
import {
  localFolderFrom,
  watchDirectoryFrom,
} from "@/lib/api/local-deletion/local-folder";
import { WATCH_DIRECTORY_MAX_LENGTH } from "@/lib/api/watcher-config/settings";

const NOT_A_FOLDER: [string, unknown][] = [
  ["missing", undefined],
  ["null", null],
  ["empty", ""],
  ["blank", "  \t"],
  ["a number", 42],
  ["a boolean", true],
  ["an object", { path: "D:\\Data" }],
  ["a list", ["D:\\Data"]],
  ["with a null character", "D:\\Data\u0000"],
  ["too long", `/${"a".repeat(WATCH_DIRECTORY_MAX_LENGTH)}`],
];

describe("watchDirectoryFrom", () => {
  it("returns the folder as the watcher gave it", () => {
    expect(watchDirectoryFrom("D:\\Data\\")).toBe("D:\\Data\\");
    expect(watchDirectoryFrom("exports")).toBe("exports");
  });

  it.each(NOT_A_FOLDER)("reads a value that is %s as unknown", (_, value) => {
    expect(watchDirectoryFrom(value)).toBeNull();
  });
});

describe("localFolderFrom", () => {
  it.each([
    ["D:\\Data", "d:\\data"],
    ["d:/data/", "d:\\data"],
    ["D:\\", "d:\\"],
    ["\\\\Server\\Share\\Scans\\", "\\\\server\\share\\scans"],
    ["/data/Scans/", "/data/Scans"],
    ["/", "/"],
  ])("stores %s in the form that compares equal", (given, stored) => {
    expect(localFolderFrom(given)).toBe(stored);
  });

  it.each([
    ...NOT_A_FOLDER,
    ["a relative path", "exports/today"],
    ["a drive with no root", "D:"],
  ])("reads a value that is %s as unknown", (_, value) => {
    expect(localFolderFrom(value)).toBeNull();
  });
});
