import type { Metadata } from "next/types";
import { Suspense } from "react";
import { SignInRequired } from "@/components/auth/sign-in-required";
import { IntegrationRow } from "@/components/integrations/integration-row";
import { AdminsOnly } from "@/components/settings/admins-only";
import { SettingsPageContent } from "@/components/settings/settings-page-content";
import { SettingsPageHeader } from "@/components/settings/settings-page-header";
import {
  SettingsCard,
  SettingsSection,
} from "@/components/settings/settings-section";
import { Skeleton } from "@/components/ui/skeleton";
import { auth } from "@/lib/auth";
import { feedback, viewerById } from "@/lib/feedback";
import {
  linearIntegrationStatus,
  slackIntegrationStatus,
} from "@/lib/integrations/status";
import { getSlackAppConfigForAdmin } from "@/lib/slack/app-config";
import { getSlackChannelConfigForAdmin } from "@/lib/slack/channel-config";

const description =
  "Services connected for everyone in Data Hub. Your own notification choices are under Notifications.";

export const metadata: Metadata = {
  title: "Integrations",
  description,
  openGraph: { title: "Integrations", description },
  twitter: { title: "Integrations", description },
};

export default async function IntegrationsSettingsPage() {
  const session = await auth();
  if (!session?.user) {
    return <SignInRequired>Sign in to manage integrations.</SignInRequired>;
  }

  if (!session.user.isAdmin) {
    return <AdminsOnly>manage integrations</AdminsOnly>;
  }

  return (
    <SettingsPageContent>
      <SettingsPageHeader title="Integrations" />
      <SettingsSection title="Services">
        <SettingsCard className="divide-y">
          <Suspense fallback={<IntegrationRowsSkeleton />}>
            <IntegrationRows userId={session.user.id} />
          </Suspense>
        </SettingsCard>
      </SettingsSection>
    </SettingsPageContent>
  );
}

async function IntegrationRows({ userId }: { userId: string }) {
  const viewer = await viewerById(userId);
  const [linear, slackApp, slackChannel] = await Promise.all([
    feedback.linear.getSetup(viewer),
    getSlackAppConfigForAdmin(),
    getSlackChannelConfigForAdmin(),
  ]);

  return (
    <>
      <IntegrationRow
        description="Feedback sent from Data Hub becomes Linear issues."
        href="/settings/integrations/linear"
        name="Linear"
        status={
          linear.ok ? linearIntegrationStatus(linear.setup) : "not-set-up"
        }
      />
      <IntegrationRow
        description="Direct messages to people, and posts about new runs to a team channel."
        href="/settings/integrations/slack"
        name="Slack"
        status={slackIntegrationStatus({
          ...slackApp,
          channelConfigured: slackChannel.configured,
        })}
      />
    </>
  );
}

function IntegrationRowsSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading integrations" role="status">
      {["linear", "slack"].map((key) => (
        <div
          className="flex items-center gap-4 border-b px-5 py-4 last:border-b-0"
          key={key}
        >
          <Skeleton className="size-10 rounded-[10px]" />
          <div className="flex flex-1 flex-col gap-1.5">
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-3.5 w-72 max-w-full" />
          </div>
          <Skeleton className="h-8 w-22 rounded-md" />
        </div>
      ))}
    </div>
  );
}
