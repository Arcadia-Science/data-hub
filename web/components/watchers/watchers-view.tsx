"use client";

import { parseAsStringLiteral, useQueryState } from "nuqs";
import { SettingsCard } from "@/components/settings/settings-section";
import {
  SettingsTabsList,
  SettingsTabsTrigger,
  TabCount,
} from "@/components/settings/settings-tabs";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import {
  ActiveWatchersTable,
  DeregisteredWatchersTable,
  WatchersTableSkeleton,
} from "@/components/watchers/watchers-table";
import type {
  ActiveWatcherRow,
  DeregisteredWatcherRow,
} from "@/lib/watchers/roster";

// The loaded layout without its data: the tab bar (labels only, no counts) and
// the active table's columns, so the list doesn't shift when it arrives.
export function WatchersViewSkeleton() {
  return (
    <Tabs className="gap-4" value="active">
      <SettingsTabsList aria-hidden="true">
        <SettingsTabsTrigger disabled tabIndex={-1} value="active">
          Active
        </SettingsTabsTrigger>
        <SettingsTabsTrigger disabled tabIndex={-1} value="deregistered">
          Deregistered
        </SettingsTabsTrigger>
      </SettingsTabsList>
      <SettingsCard>
        <WatchersTableSkeleton />
      </SettingsCard>
    </Tabs>
  );
}

const TABS = ["active", "deregistered"] as const;
type Tab = (typeof TABS)[number];

const EMPTY: Record<Tab, { title: string; hint: string }> = {
  active: {
    title: "No active watchers",
    hint: "A watcher shows up here once it registers from an instrument PC.",
  },
  deregistered: {
    title: "No deregistered watchers",
    hint: "A watcher you deregister moves here, with who deregistered it.",
  },
};

// Both lists are read on the server and passed down, so switching tabs needs no
// refetch. The tab lives in the URL (`?tab=deregistered`), so a reload or a
// shared link opens on the same one, and Back returns to the last.
export function WatchersView({
  activeData,
  deregisteredData,
}: {
  activeData: ActiveWatcherRow[];
  deregisteredData: DeregisteredWatcherRow[];
}) {
  const [tab, setTab] = useQueryState(
    "tab",
    parseAsStringLiteral(TABS)
      .withDefault("active")
      .withOptions({ history: "push" })
  );

  const counts: Record<Tab, number> = {
    active: activeData.length,
    deregistered: deregisteredData.length,
  };

  return (
    <Tabs
      className="gap-4"
      onValueChange={(value) => setTab(value as Tab)}
      value={tab}
    >
      <SettingsTabsList aria-label="Watcher lists">
        <SettingsTabsTrigger value="active">
          Active <TabCount count={activeData.length} />
        </SettingsTabsTrigger>
        <SettingsTabsTrigger value="deregistered">
          Deregistered <TabCount count={deregisteredData.length} />
        </SettingsTabsTrigger>
      </SettingsTabsList>
      {TABS.map((value) => (
        <TabsContent key={value} value={value}>
          {counts[value] === 0 ? (
            <SettingsCard className="flex flex-col items-center gap-1 px-5 py-10 text-center">
              <p className="font-medium">{EMPTY[value].title}</p>
              <p className="text-pretty text-muted-foreground">
                {EMPTY[value].hint}
              </p>
            </SettingsCard>
          ) : (
            <SettingsCard>
              {value === "active" ? (
                <ActiveWatchersTable rows={activeData} />
              ) : (
                <DeregisteredWatchersTable rows={deregisteredData} />
              )}
            </SettingsCard>
          )}
        </TabsContent>
      ))}
    </Tabs>
  );
}
