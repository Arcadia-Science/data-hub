"use client";

import { IntegrationStatusBadge } from "@/components/integrations/integration-status-badge";
import { FinishedSetup } from "@/components/integrations/linear/finished-setup";
import { LinearLinkButton } from "@/components/integrations/linear/in-linear";
import {
  LinearSettingsProvider,
  useLinearSettings,
} from "@/components/integrations/linear/linear-settings-context";
import {
  BlockedSetup,
  SetupSteps,
} from "@/components/integrations/linear/setup-steps";
import { TestReportDialog } from "@/components/integrations/linear/test-report";
import { SettingsPageHeader } from "@/components/settings/settings-page-header";
import type { LinearSettingsData } from "@/lib/integrations/linear-setup";

/**
 * Settings → Integrations → Linear: the four setup steps until Linear is set
 * up, and the saved values after that. The page is a server component that
 * loads the settings and passes them in.
 */
export function LinearSettings({ settings }: { settings: LinearSettingsData }) {
  return (
    <LinearSettingsProvider settings={settings}>
      <LinearSettingsPage />
    </LinearSettingsProvider>
  );
}

function LinearSettingsPage() {
  const { settings, view } = useLinearSettings();
  return (
    <>
      <LinearSettingsHeader
        badge={<IntegrationStatusBadge status={settings.status} />}
      >
        {view === "finished" ? (
          <>
            <TestReportDialog />
            {settings.viewUrl ? (
              <LinearLinkButton href={settings.viewUrl}>
                View in Linear
              </LinearLinkButton>
            ) : null}
          </>
        ) : null}
      </LinearSettingsHeader>
      {view === "blocked" ? <BlockedSetup /> : null}
      {view === "finished" ? <FinishedSetup /> : null}
      {view !== "blocked" && view !== "finished" ? (
        <SetupSteps current={view} />
      ) : null}
    </>
  );
}

/** The page's header, which also shows while the settings load. */
export function LinearSettingsHeader({
  badge,
  children,
}: {
  badge?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <SettingsPageHeader
      badge={badge}
      description="Bugs and requests people send from Data Hub become issues in Linear."
      parent={{ href: "/settings/integrations", label: "Integrations" }}
      title="Linear"
    >
      {children}
    </SettingsPageHeader>
  );
}
