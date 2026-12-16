import { eq } from "drizzle-orm";
import type { Metadata } from "next/types";
import { cache, Suspense } from "react";
import { SignInRequired } from "@/components/auth/sign-in-required";
import { AdminsOnly } from "@/components/settings/admins-only";
import { SettingsPageContent } from "@/components/settings/settings-page-content";
import { SettingsPageHeader } from "@/components/settings/settings-page-header";
import { SettingsSection } from "@/components/settings/settings-section";
import { WatcherUpdates } from "@/components/watcher-release/watcher-updates";
import { WatcherUpdatesSkeleton } from "@/components/watcher-release/watcher-updates-skeleton";
import { RolloutPill } from "@/components/watchers/rollout-pill";
import {
  WatchersView,
  WatchersViewSkeleton,
} from "@/components/watchers/watchers-view";
import { getLatestWatcherVersion } from "@/lib/api/watcher-release";
import { getWatcherRoster } from "@/lib/api/watcher-roster";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { users, watcherReleaseConfig } from "@/lib/db/schema";
import { fetchWatcherVersions } from "@/lib/pypi";
import { rolloutPill, splitWatcherRoster } from "@/lib/watchers/roster";

const description =
  "The program on each instrument PC that uploads files, and the version they all run.";

export const metadata: Metadata = {
  title: "Watchers",
  description,
  openGraph: { title: "Watchers", description },
  twitter: { title: "Watchers", description },
};

export default async function WatchersSettingsPage() {
  const session = await auth();
  if (!session?.user) {
    return <SignInRequired>Sign in to manage watcher settings.</SignInRequired>;
  }

  // Page-level admin gate. Non-admins reach this URL via a stale link,
  // bookmark, or by typing it in — render an explicit explanation rather
  // than redirecting silently so the missing-permission failure mode is
  // visible. The settings sidebar already hides this entry for non-admins.
  if (!session.user.isAdmin) {
    return <AdminsOnly>change watcher settings</AdminsOnly>;
  }

  return (
    <SettingsPageContent>
      <SettingsPageHeader title="Watchers">
        <Suspense fallback={null}>
          <RolloutBadge />
        </Suspense>
      </SettingsPageHeader>

      <SettingsSection title="Updates">
        <Suspense fallback={<WatcherUpdatesSkeleton />}>
          <UpdatesCard />
        </Suspense>
      </SettingsSection>

      <SettingsSection title="All watchers">
        <Suspense fallback={<WatchersViewSkeleton />}>
          <AllWatchers />
        </Suspense>
      </SettingsSection>
    </SettingsPageContent>
  );
}

async function UpdatesCard() {
  // Reading directly via Drizzle (rather than round-tripping through the
  // API) avoids an extra hop on the initial render. The singleton
  // constraint means at most one row, so the left join on `user` for the
  // "last changed by" line is a constant-cost query regardless of fleet
  // size. There's no row until an admin first saves.
  //
  // PyPI versions are fetched in parallel with the DB read so the
  // settings page doesn't waterfall (`async-parallel`).
  const [[row], pypi] = await Promise.all([
    db
      .select({
        latestVersion: watcherReleaseConfig.latestVersion,
        minSupportedVersion: watcherReleaseConfig.minSupportedVersion,
        mandatory: watcherReleaseConfig.mandatory,
        updatedAt: watcherReleaseConfig.updatedAt,
        updatedByName: users.name,
        updatedByEmail: users.email,
      })
      .from(watcherReleaseConfig)
      .leftJoin(users, eq(users.id, watcherReleaseConfig.updatedBy)),
    fetchWatcherVersions(),
  ]);

  return (
    <WatcherUpdates
      availableVersions={pypi.versions}
      lastChanged={
        row
          ? {
              at: row.updatedAt.toISOString(),
              by: row.updatedByName ?? row.updatedByEmail,
            }
          : null
      }
      pypiReachable={pypi.ok}
      release={{
        latestVersion: row?.latestVersion ?? null,
        minSupportedVersion: row?.minSupportedVersion ?? null,
        mandatory: row?.mandatory ?? false,
      }}
    />
  );
}

// One read for every watcher, with the computers they share and who
// deregistered each, and the release's latest version. The header's badge
// and the list share it within a request.
const loadWatchers = cache(async () => {
  const [roster, latestVersion] = await Promise.all([
    getWatcherRoster(),
    getLatestWatcherVersion(),
  ]);
  return { ...splitWatcherRoster(roster), latestVersion };
});

/** How many active watchers run the latest version, beside the title. */
async function RolloutBadge() {
  const { active, latestVersion } = await loadWatchers();
  const pill = rolloutPill({
    activeVersions: active.map((watcher) => watcher.watcherVersion),
    latestVersion,
  });
  return pill ? <RolloutPill pill={pill} /> : null;
}

async function AllWatchers() {
  const { active, deregistered } = await loadWatchers();
  return <WatchersView activeData={active} deregisteredData={deregistered} />;
}
