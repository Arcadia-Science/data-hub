import type { Metadata } from "next/types";
import { Suspense } from "react";
import { SignInRequired } from "@/components/auth/sign-in-required";
import { IntegrationStatusBadge } from "@/components/integrations/integration-status-badge";
import {
  SlackAppCredentials,
  SlackChannelPosts,
  SlackDangerZone,
} from "@/components/integrations/slack-settings";
import { AdminsOnly } from "@/components/settings/admins-only";
import { SettingsPageContent } from "@/components/settings/settings-page-content";
import { SettingsPageHeader } from "@/components/settings/settings-page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { auth } from "@/lib/auth";
import { integrationSecretsKeyStatus } from "@/lib/crypto/integration-secrets";
import { slackIntegrationStatus } from "@/lib/integrations/status";
import { getSlackAppConfigForAdmin } from "@/lib/slack/app-config";
import { getSlackChannelConfigForAdmin } from "@/lib/slack/channel-config";

const description =
  "Slack app credentials for direct messages, and the webhook for posts about new runs.";

export const metadata: Metadata = {
  title: "Slack",
  description,
  openGraph: { title: "Slack", description },
  twitter: { title: "Slack", description },
};

const INTEGRATIONS = { href: "/settings/integrations", label: "Integrations" };

export default async function SlackSettingsPage() {
  const session = await auth();
  if (!session?.user) {
    return <SignInRequired>Sign in to manage integrations.</SignInRequired>;
  }

  if (!session.user.isAdmin) {
    return <AdminsOnly>manage integrations</AdminsOnly>;
  }

  return (
    <SettingsPageContent>
      <Suspense fallback={<SlackSettingsSkeleton />}>
        <SlackSettings />
      </Suspense>
    </SettingsPageContent>
  );
}

async function SlackSettings() {
  const [slackApp, slackChannel] = await Promise.all([
    getSlackAppConfigForAdmin(),
    getSlackChannelConfigForAdmin(),
  ]);
  const { botToken, clientId, clientSecret, teamId } = slackApp;
  const credentialsSaved = [botToken, clientId, clientSecret, teamId].some(
    (field) => field.source === "database" || field.source === "unreadable"
  );

  return (
    <>
      <SettingsPageHeader
        badge={
          <IntegrationStatusBadge
            status={slackIntegrationStatus({
              ...slackApp,
              channelConfigured: slackChannel.configured,
            })}
          />
        }
        parent={INTEGRATIONS}
        title="Slack"
      />
      <SlackAppCredentials
        botToken={botToken}
        clientId={clientId}
        clientSecret={clientSecret}
        secretsKeyOk={integrationSecretsKeyStatus() === "ok"}
        teamId={teamId}
      />
      <SlackChannelPosts
        configured={slackChannel.configured}
        lastUpdated={slackChannel.lastUpdated}
      />
      <SlackDangerZone
        channelConfigured={slackChannel.configured}
        credentialsSaved={credentialsSaved}
      />
    </>
  );
}

function SlackSettingsSkeleton() {
  return (
    <>
      <SettingsPageHeader parent={INTEGRATIONS} title="Slack" />
      <div
        aria-busy="true"
        aria-label="Loading Slack settings"
        className="flex flex-col gap-8"
        role="status"
      >
        <Skeleton className="h-60 w-full rounded-xl" />
        <Skeleton className="h-32 w-full rounded-xl" />
      </div>
    </>
  );
}
