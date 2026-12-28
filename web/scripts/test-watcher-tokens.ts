// The two tokens of the test watchers (`packages/test-watchers`), which run real
// watchers against a local database.
//
// A reseed replaces every token, and the watchers keep running through it. So
// their tokens are worked out from `AUTH_SECRET`, which both sides read from
// `web/.env`, and not made up each time. `token` in
// `packages/test-watchers/src/test_watchers/local.py` does the same.
//
// `seed-database.ts` is the only caller, and it refuses every database but the
// local one.

import { createHmac } from "node:crypto";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { SCOPE_PRESETS } from "@/lib/api/scope-catalog";
import type * as schema from "@/lib/db/schema";
import { personalAccessTokens } from "@/lib/db/schema";
import { getTokenPrefix, hashToken } from "@/lib/tokens";

const TOKENS = {
  // For the watchers: what a token on a lab PC may do.
  watcher: {
    name: "Test watchers",
    scopes:
      SCOPE_PRESETS.find((preset) => preset.id === "watcher")?.scopes ?? [],
  },
  // For the `test-watchers` command, which also removes watchers and changes
  // their settings. Data Hub refuses that to a token that registered a watcher.
  command: {
    name: "Test watchers command",
    scopes: ["instruments:read", "watchers:read", "watchers:admin"],
  },
};

export function testWatcherToken(
  authSecret: string,
  role: keyof typeof TOKENS
): string {
  const digest = createHmac("sha256", authSecret)
    .update(`test-watchers:${role}`)
    .digest("hex");
  return `dhub_${digest}`;
}

/**
 * Adds both tokens. Call it after the seed's rows: the watchers can't do anything
 * until their token is back, so they can't change rows that are still written.
 */
export async function seedTestWatcherTokens(
  db: NodePgDatabase<typeof schema>,
  adminId: string
): Promise<void> {
  const authSecret = process.env.AUTH_SECRET || process.env.BETTER_AUTH_SECRET;
  if (!authSecret) {
    console.log("AUTH_SECRET is not set, so test watchers can't sign in.");
    return;
  }
  await db.insert(personalAccessTokens).values(
    (["watcher", "command"] as const).map((role) => {
      const token = testWatcherToken(authSecret, role);
      return {
        createdBy: adminId,
        name: TOKENS[role].name,
        scopes: [...TOKENS[role].scopes],
        tokenHash: hashToken(token),
        tokenPrefix: getTokenPrefix(token),
      };
    })
  );
}
