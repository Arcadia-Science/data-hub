import { describe, expect, it } from "vitest";
import { SCOPE_PRESETS } from "@/lib/api/scope-catalog";
import { isWatcherToken } from "@/lib/api/watcher-binding";
import { tokenExpiry } from "@/lib/token-expiry";

function presetScopes(id: string): string[] {
  const preset = SCOPE_PRESETS.find((candidate) => candidate.id === id);
  if (!preset) {
    throw new Error(`Missing scope preset ${id}`);
  }
  return [...preset.scopes];
}

describe("isWatcherToken", () => {
  it("lists a token that registered a watcher under Instrument watchers", () => {
    expect(
      isWatcherToken({ registeredWatcher: true, scopes: ["runs:read"] })
    ).toBe(true);
  });

  it("lists a token with exactly the Watcher scopes there too", () => {
    const scopes = presetScopes("watcher").reverse();
    expect(isWatcherToken({ registeredWatcher: false, scopes })).toBe(true);
  });

  it("keeps a token with more or fewer scopes under Apps and scripts", () => {
    const watcher = presetScopes("watcher");
    expect(
      isWatcherToken({
        registeredWatcher: false,
        scopes: [...watcher, "runs:read"],
      })
    ).toBe(false);
    expect(
      isWatcherToken({ registeredWatcher: false, scopes: watcher.slice(1) })
    ).toBe(false);
    expect(
      isWatcherToken({
        registeredWatcher: false,
        scopes: presetScopes("read-only"),
      })
    ).toBe(false);
  });
});

describe("tokenExpiry", () => {
  const now = new Date("2026-12-15T12:00:00Z");
  const inDays = (days: number) =>
    new Date(now.getTime() + days * 24 * 60 * 60 * 1000);

  it("reads a token with no expiry date as never", () => {
    expect(tokenExpiry(null, now)).toBe("never");
  });

  it("warns within 30 days and not after", () => {
    expect(tokenExpiry(inDays(1), now)).toBe("soon");
    expect(tokenExpiry(inDays(30), now)).toBe("soon");
    expect(tokenExpiry(inDays(31), now)).toBe("later");
  });

  it("marks a token past its date as expired", () => {
    expect(tokenExpiry(now, now)).toBe("expired");
    expect(tokenExpiry(inDays(-3), now)).toBe("expired");
  });
});
