// The steps of a staging reseed. `run.ts` is the command that runs them.
//
// 1. In one transaction, the lab rows are deleted and the seed is written. If
//    anything fails, staging keeps the data it had.
// 2. After the commit, the example files are uploaded and processed. If that
//    fails or is cut off, staging has the new data with some files missing.
//
// Running it again is safe after either.

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "@/lib/db/schema";
import { seedStagingWorkspace } from "../seed-workspace";
import {
  createUploadToken,
  type ExampleFile,
  findExampleFiles,
  revokeUploadToken,
  uploadExamples,
  waitForExamples,
} from "./examples";
import {
  assertStagingDatabase,
  findStagingAdmins,
  type StagingTarget,
} from "./guard";
import { countLabRows, deleteLabRows, lockLabTables } from "./lab-rows";

type Db = NodePgDatabase<typeof schema>;

/** Prints what a reseed would delete, and changes nothing. */
export async function printCounts(db: Db, target: StagingTarget) {
  await assertStagingDatabase(db, target.origin);
  const admins = await findStagingAdmins(db);
  console.log("Rows a reseed would delete:");
  for (const { rows, table } of await countLabRows(db)) {
    console.log(`  ${table}: ${rows}`);
  }
  console.log(
    `Staging admins who would share the seeded runs: ${admins.length}`
  );
  console.log("Count only. Nothing was changed.");
}

/** Replaces the lab rows. Returns the example files to upload. */
export async function replaceLabRows(
  db: Db,
  target: StagingTarget
): Promise<ExampleFile[]> {
  await assertStagingDatabase(db, target.origin);
  return await db.transaction(async (tx) => {
    await lockLabTables(tx);
    const owners = await findStagingAdmins(tx);
    console.log("Deleting the lab rows…");
    for (const { rows, table } of await deleteLabRows(tx)) {
      console.log(`  ${table}: ${rows}`);
    }
    await seedStagingWorkspace(tx, {
      archivesBucket: target.archivesBucket,
      owners,
      rawBucket: target.rawBucket,
    });
    return await findExampleFiles(tx);
  });
}

/**
 * Uploads the example files and waits for the Lambda. `onToken` gets the upload
 * token before its first use, so the caller can hide it from the log.
 */
export async function processExamples(
  db: Db,
  target: StagingTarget,
  examples: ExampleFile[],
  onToken: (plaintext: string) => void
): Promise<void> {
  const token = await createUploadToken(db);
  try {
    onToken(token.plaintext);
    console.log(`Uploading ${examples.length} example files…`);
    await uploadExamples(examples, {
      apiUrl: target.apiUrl,
      rawBucket: target.rawBucket,
      token: token.plaintext,
    });
  } finally {
    await revokeUploadToken(db, token.id);
  }
  console.log("Waiting for the Lambda to process them…");
  await waitForExamples(db, examples);
}
