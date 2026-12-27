// Replaces staging's runs, watchers and instruments with the data that local
// development has. The `Reseed staging` workflow runs it. See
// docs/developer/ci-and-deployment.md.
//
// Its log is public. Print counts, table names and what the seed made up, and
// pass every error through `describeError`.
//
// Usage:
//   npm run db:reseed-staging -- --target staging --count-only
//   npm run db:reseed-staging -- --target staging

import { parseArgs } from "node:util";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
// biome-ignore lint/performance/noNamespaceImport: drizzle scripts need the full schema module for Db typing
import * as schema from "@/lib/db/schema";
import { describeError, ReseedError } from "./errors";
import { readTarget } from "./guard";
import { printCounts, processExamples, replaceLabRows } from "./reseed";

function readArgs() {
  try {
    return parseArgs({
      options: {
        "count-only": { default: false, type: "boolean" },
        target: { type: "string" },
      },
    }).values;
  } catch (cause) {
    throw new ReseedError(
      "Usage: npm run db:reseed-staging -- --target staging [--count-only]",
      { cause }
    );
  }
}

// Mirrors lib/db/index.ts: hosted Postgres needs TLS, and a local one doesn't
// speak it.
function requiresSsl(databaseUrl: string): boolean {
  try {
    const { hostname } = new URL(databaseUrl);
    return hostname !== "localhost" && hostname !== "127.0.0.1";
  } catch (cause) {
    throw new ReseedError("DATABASE_URL is not a database address.", { cause });
  }
}

// GitHub Actions replaces the value with *** in everything logged after this.
function hideFromLog(value: string): void {
  if (process.env.GITHUB_ACTIONS) {
    console.log(`::add-mask::${value}`);
  }
}

async function main(): Promise<void> {
  const args = readArgs();
  const target = readTarget(args.target, process.env);
  const pool = new Pool({
    connectionString: target.databaseUrl,
    ssl: requiresSsl(target.databaseUrl)
      ? { rejectUnauthorized: false }
      : false,
  });
  // A connection that drops while it isn't running a query emits an error that
  // Node would print in full. The next query on it fails and is reported.
  pool.on("error", () => undefined);
  pool.on("connect", (client) => {
    client.on("error", () => undefined);
  });
  const db = drizzle(pool, { schema });

  try {
    if (args["count-only"]) {
      await printCounts(db, target);
      return;
    }
    let examples: Awaited<ReturnType<typeof replaceLabRows>>;
    try {
      examples = await replaceLabRows(db, target);
    } catch (error) {
      if (error instanceof ReseedError) {
        // One of the checks refused, before any change.
        throw error;
      }
      throw new ReseedError(
        `Could not replace the lab rows: ${describeError(error)}\nIt was all one transaction, so staging still has the data it had. Running this again is safe.`,
        { cause: error }
      );
    }
    console.log("The lab rows are replaced.");
    try {
      await processExamples(db, target, examples, hideFromLog);
    } catch (error) {
      throw new ReseedError(
        `The new rows are saved, but the example files are not all there: ${describeError(error)}\nRunning this again is safe.`,
        { cause: error }
      );
    }
    console.log("Done.");
  } finally {
    await pool.end();
  }
}

try {
  await main();
} catch (error) {
  console.error(`Reseed failed. ${describeError(error)}`);
  process.exitCode = 1;
}
