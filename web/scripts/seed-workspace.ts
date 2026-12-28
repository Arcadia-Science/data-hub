// The seeded workspace: Alice Zimmerman (admin) and teammates, the instrument
// catalog, watchers, runs, comments, attributions, archive jobs, and
// notifications. `seedWorkspace` is what local development
// (`seed-database.ts`) and the docs screenshots use, so both see the same data.
// `seedStagingWorkspace` writes the same lab for staging, where real people
// stand in for Alice and nothing they set up is replaced. Callers own the
// database safety check and the fixture-processing step, because both depend on
// how the caller reaches the app.

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { appOrigin } from "@/lib/app-origin";
import type * as schema from "@/lib/db/schema";
import {
  clearAll,
  resetInstruments,
  SEED_ADMIN_EMAIL,
  SEED_ADMIN_NAME,
  SEED_WATCHER_VERSION,
  type SeededInstrument,
  type SeededRun,
  type SeededTeammate,
  type SeedFileStorage,
  type SeedPerson,
  STAGING_INSTRUMENTS,
  seedArchiveJobs,
  seedDevUser,
  seedInstrumentSubscriptions,
  seedInstruments,
  seedMcpResource,
  seedNotebooks,
  seedNotifications,
  seedRunAttributions,
  seedRunComments,
  seedRuns,
  seedSlackChannelConfig,
  seedTeammates,
  seedTeammatesWithoutAccess,
  seedWatcherReleaseConfig,
  seedWatcherScenarios,
  seedWatchers,
} from "@/lib/db/seed";

type Db = NodePgDatabase<typeof schema>;

export interface SeededWorkspace {
  admin: { userId: string; email: string; token: string };
  runs: SeededRun[];
  teammates: SeededTeammate[];
}

export async function seedWorkspace(db: Db): Promise<SeededWorkspace> {
  console.log("Clearing existing rows…");
  await clearAll(db);

  console.log("Seeding watcher_release_config…");
  await seedWatcherReleaseConfig(db, {
    latestVersion: SEED_WATCHER_VERSION,
    minSupportedVersion: "0.1.0",
  });

  console.log("Seeding slack_channel_config…");
  await seedSlackChannelConfig(db);

  console.log("Seeding oauth_resource…");
  await seedMcpResource(db, appOrigin());

  console.log("Seeding admin user…");
  const { userId, email, token } = await seedDevUser(db, {
    email: SEED_ADMIN_EMAIL,
    name: SEED_ADMIN_NAME,
    isAdmin: true,
  });

  console.log("Seeding instruments…");
  const instruments = await seedInstruments(db);

  const { runs, teammates } = await seedLab(db, {
    addTeammates: seedTeammates,
    instruments,
    owners: [{ id: userId, name: SEED_ADMIN_NAME }],
    pendingWatcherToken: true,
  });

  console.log("Seeding instrument subscriptions for the admin…");
  await seedInstrumentSubscriptions(
    db,
    userId,
    instruments.filter((i) => i.status === "active").map((i) => i.id)
  );

  return { admin: { userId, email, token }, runs, teammates };
}

export interface StagingSeedOptions {
  archivesBucket: string;
  // The real admins, who share what belongs to Alice locally.
  owners: SeedPerson[];
  rawBucket: string;
}

/**
 * Writes the lab for staging. The caller clears the lab tables first
 * (`reseed-staging/lab-rows.ts`), in the same transaction. It adds no password,
 * token, alert subscription or setting. The example files with bytes are left
 * `detected`, for the caller to upload after the commit.
 */
export async function seedStagingWorkspace(
  db: Db,
  { archivesBucket, owners, rawBucket }: StagingSeedOptions
): Promise<void> {
  console.log("Resetting instruments…");
  await resetInstruments(db, STAGING_INSTRUMENTS);

  await seedLab(db, {
    addTeammates: seedTeammatesWithoutAccess,
    archivesBucket,
    fileStorage: { exampleFiles: "awaiting_upload", rawBucket },
    instruments: [...STAGING_INSTRUMENTS],
    owners,
    pendingWatcherToken: false,
  });
}

interface LabOptions {
  addTeammates: (db: Db) => Promise<SeededTeammate[]>;
  archivesBucket?: string;
  fileStorage?: SeedFileStorage;
  instruments: SeededInstrument[];
  // Who owns Alice's share of the runs, comments and notifications.
  owners: SeedPerson[];
  pendingWatcherToken: boolean;
}

// Everything that hangs off the instruments, which are already there.
async function seedLab(
  db: Db,
  options: LabOptions
): Promise<{ runs: SeededRun[]; teammates: SeededTeammate[] }> {
  const { instruments, owners } = options;
  const [firstOwner] = owners;
  if (!firstOwner) {
    throw new Error("The seed needs someone to own its runs");
  }

  console.log("Seeding watchers + heartbeats + events…");
  const watchers = await seedWatchers(db, instruments);

  console.log("Seeding runs + files…");
  const activeInstruments = instruments.filter((i) => i.status === "active");
  const runs: SeededRun[] = [];
  for (const instrument of activeInstruments) {
    runs.push(
      ...(await seedRuns(
        db,
        instrument.id,
        instrument.runPlan?.runs,
        instrument.runPlan,
        options.fileStorage
      ))
    );
  }

  console.log("Seeding teammate users…");
  const teammates = await options.addTeammates(db);

  console.log("Seeding watcher history, past watchers, config changes…");
  await seedWatcherScenarios(db, {
    adminId: firstOwner.id,
    instruments,
    pendingWatcherToken: options.pendingWatcherToken,
    runs,
    teammates,
    watchers,
  });

  console.log("Seeding run comments, attributions, and lab notebooks…");
  await seedRunComments(db, runs, { owners, teammates });
  // Runs and notebooks are handed out in the order of this list. The first eight
  // teammates get eight of every nine, and the owners take turns with the ninth.
  const attributionUserIds = owners.flatMap((owner) => [
    owner.id,
    ...teammates.slice(0, 8).map((t) => t.id),
  ]);
  await seedRunAttributions(db, runs, attributionUserIds);
  await seedNotebooks(db, runs, attributionUserIds);

  console.log("Seeding archive_jobs…");
  await seedArchiveJobs(db, runs, firstOwner.id, options.archivesBucket);

  console.log("Seeding notifications (run_created + comment rows)…");
  const notifResult = await seedNotifications(db, {
    recipients: owners,
    runs,
    teammates,
  });
  console.log(
    `  ${notifResult.total} notifications inserted (${notifResult.unread} unread).`
  );

  return { runs, teammates };
}
