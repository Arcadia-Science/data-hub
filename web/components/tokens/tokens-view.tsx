"use client";

import { parseAsStringLiteral, useQueryState } from "nuqs";
import { SettingsCard } from "@/components/settings/settings-section";
import {
  SettingsTabsList,
  SettingsTabsTrigger,
  TabCount,
} from "@/components/settings/settings-tabs";
import { type TokenRow, TokensTable } from "@/components/tokens/tokens-table";
import { Tabs, TabsContent } from "@/components/ui/tabs";

const TABS = ["apps", "watchers"] as const;
type Tab = (typeof TABS)[number];

const EMPTY: Record<Tab, { title: string; adminHint: string }> = {
  apps: {
    title: "No tokens for apps and scripts",
    adminHint: "Create a token to call the Data Hub API from a script or app.",
  },
  watchers: {
    title: "No tokens for instrument watchers",
    adminHint:
      "Create a token with the Watcher scopes, then use it to set up a watcher.",
  },
};

/**
 * The access tokens, split into two tabs: tokens for apps and scripts, and
 * tokens for instrument watchers. The tab lives in the URL
 * (`?tab=watchers`), so a reload or a shared link opens on the same one.
 */
export function TokensView({
  appTokens,
  isAdmin,
  watcherTokens,
}: {
  appTokens: TokenRow[];
  isAdmin: boolean;
  watcherTokens: TokenRow[];
}) {
  const [tab, setTab] = useQueryState(
    "tab",
    parseAsStringLiteral(TABS)
      .withDefault("apps")
      .withOptions({ history: "push" })
  );

  const tokensByTab: Record<Tab, TokenRow[]> = {
    apps: appTokens,
    watchers: watcherTokens,
  };

  return (
    <Tabs
      className="gap-4"
      onValueChange={(value) => setTab(value as Tab)}
      value={tab}
    >
      <SettingsTabsList aria-label="Token type">
        <SettingsTabsTrigger value="apps">
          Apps and scripts <TabCount count={appTokens.length} />
        </SettingsTabsTrigger>
        <SettingsTabsTrigger value="watchers">
          Instrument watchers <TabCount count={watcherTokens.length} />
        </SettingsTabsTrigger>
      </SettingsTabsList>
      {TABS.map((value) => (
        <TabsContent key={value} value={value}>
          {tokensByTab[value].length === 0 ? (
            <SettingsCard className="flex flex-col items-center gap-1 px-5 py-10 text-center">
              <p className="font-medium">{EMPTY[value].title}</p>
              <p className="text-pretty text-muted-foreground">
                {isAdmin
                  ? EMPTY[value].adminHint
                  : "Ask an admin to create a token for you."}
              </p>
            </SettingsCard>
          ) : (
            <SettingsCard>
              <TokensTable isAdmin={isAdmin} tokens={tokensByTab[value]} />
            </SettingsCard>
          )}
        </TabsContent>
      ))}
    </Tabs>
  );
}
