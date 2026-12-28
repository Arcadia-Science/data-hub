// The checks that a reseed really points at staging. They are separate from
// `assert-local-db.ts`, which only ever allows the local database.
//
// The proof is in the database itself. Better Auth stores each deployment's own
// MCP address in `oauth_resource` when the app starts, so staging's database has
// staging's address and production's doesn't. Finding another address there says
// nothing: a preview deployment that uses staging's database stores whatever
// `appOrigin` gives it, which can be production's.

import { and, asc, eq, notLike } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "@/lib/db/schema";
import { oauthResources, users } from "@/lib/db/schema";
import { MADE_UP_EMAIL_DOMAIN, type SeedPerson } from "@/lib/db/seed";
import { ReseedError } from "./errors";

type Db = NodePgDatabase<typeof schema>;

const PRODUCTION_HOST = "datahub.arcadiascience.com";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);

export interface StagingTarget {
  // The app's API, as the Lambda and the watchers use it: `<origin>/api/v1`.
  apiUrl: string;
  archivesBucket: string;
  databaseUrl: string;
  // The app's own address, with no path.
  origin: string;
  rawBucket: string;
}

/** Reads the target from the command line and the environment. */
export function readTarget(
  target: string | undefined,
  env: Readonly<Record<string, string | undefined>>
): StagingTarget {
  if (target !== "staging") {
    throw new ReseedError(
      "This replaces every run on staging. Pass --target staging to say that you mean it."
    );
  }
  const required = (name: string): string => {
    const value = env[name];
    if (!value) {
      throw new ReseedError(`${name} is not set.`);
    }
    return value;
  };
  const archivesBucket = required("S3_ARCHIVES_BUCKET");
  const databaseUrl = required("DATABASE_URL");
  const rawBucket = required("S3_RAW_DATA_BUCKET");

  const url = URL.parse(required("DATA_HUB_API_URL"));
  if (!url) {
    throw new ReseedError("DATA_HUB_API_URL is not a web address.");
  }
  if (url.hostname === PRODUCTION_HOST) {
    throw new ReseedError("DATA_HUB_API_URL is production's address.");
  }
  if (url.protocol !== "https:" && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new ReseedError("DATA_HUB_API_URL must start with https.");
  }
  return {
    apiUrl: `${url.origin}/api/v1`,
    archivesBucket,
    databaseUrl,
    origin: url.origin,
    rawBucket,
  };
}

/** Refuses a database that doesn't hold the target's own MCP address. */
export async function assertStagingDatabase(
  db: Db,
  origin: string
): Promise<void> {
  const [own] = await db
    .select({ id: oauthResources.id })
    .from(oauthResources)
    .where(eq(oauthResources.identifier, `${origin}/mcp/v1`))
    .limit(1);
  if (!own) {
    throw new ReseedError(
      "This database doesn't hold staging's MCP address, so it isn't staging's."
    );
  }
}

/**
 * The real people who are admins on staging, longest-standing first. The seed
 * needs at least one, because they own what belongs to Alice locally.
 */
export async function findStagingAdmins(db: Db): Promise<SeedPerson[]> {
  const admins = await db
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(
      and(
        eq(users.isAdmin, true),
        notLike(users.email, `%${MADE_UP_EMAIL_DOMAIN}`)
      )
    )
    .orderBy(asc(users.createdAt), asc(users.id));
  if (admins.length === 0) {
    throw new ReseedError(
      "Staging has no admin to own the seeded runs. Sign in to staging as an admin once, then run this again."
    );
  }
  return admins;
}
