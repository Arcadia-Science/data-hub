import { describe, expect, it } from "vitest";
import { testWatcherToken } from "@/scripts/test-watcher-tokens";

// packages/test-watchers/tests/test_command.py expects the same two tokens, so a
// change to only one side fails.
describe("testWatcherToken", () => {
  it.each([
    [
      "watcher",
      "dhub_a75725b90dbb56274abf4d69d58fd7dc17bb328cadd60bd21ffd202cb6e6fad3",
    ],
    [
      "command",
      "dhub_fa26af219564af569bc3c02818d2247b8f111f8ea215071bedca8fdd540fe742",
    ],
  ] as const)("works out the %s token from the secret", (role, token) => {
    expect(testWatcherToken("a-secret-for-this-test", role)).toBe(token);
  });
});
