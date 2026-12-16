import type { Metadata } from "next/types";
import { Suspense } from "react";
import { SignInRequired } from "@/components/auth/sign-in-required";
import { NotificationSettings } from "@/components/notifications/notification-settings";
import { NotificationsSettingsSkeleton } from "@/components/notifications/notifications-settings-skeleton";
import type { SlackDmStatus } from "@/components/notifications/slack-direct-messages";
import {
  SaveStatus,
  SaveStatusProvider,
} from "@/components/settings/save-status";
import { SettingsPageContent } from "@/components/settings/settings-page-content";
import { SettingsPageHeader } from "@/components/settings/settings-page-header";
import {
  getPreferences,
  listInstrumentSubscriptions,
} from "@/lib/api/notifications";
import { auth } from "@/lib/auth";
import { getSlackConnection } from "@/lib/slack/connections";

const description = "Choose which events send a notification.";

export const metadata: Metadata = {
  title: "Notifications",
  description,
  openGraph: { title: "Notifications", description },
  twitter: { title: "Notifications", description },
};

export default async function NotificationsSettingsPage() {
  const session = await auth();
  if (!session?.user) {
    return (
      <SignInRequired>Sign in to manage notification settings.</SignInRequired>
    );
  }

  const isAdmin = session.user.isAdmin === true;

  // Every switch saves on its own, and the header shows how the saves went.
  return (
    <SaveStatusProvider>
      <SettingsPageContent>
        <SettingsPageHeader title="Notifications">
          <SaveStatus />
        </SettingsPageHeader>
        {/*
          One boundary does double duty: it streams the settings data (so the
          header paints first) and satisfies the `useSearchParams` requirement
          inside the client component.
        */}
        <Suspense
          fallback={<NotificationsSettingsSkeleton isAdmin={isAdmin} />}
        >
          <NotificationsSection isAdmin={isAdmin} userId={session.user.id} />
        </Suspense>
      </SettingsPageContent>
    </SaveStatusProvider>
  );
}

async function NotificationsSection({
  isAdmin,
  userId,
}: {
  isAdmin: boolean;
  userId: string;
}) {
  const [preferences, instruments, slackConnection] = await Promise.all([
    getPreferences(userId),
    listInstrumentSubscriptions(userId, { activeOnly: true }),
    getSlackConnection(userId),
  ]);

  let slackStatus: SlackDmStatus = "not_connected";
  if (slackConnection) {
    slackStatus = slackConnection.revokedAt === null ? "connected" : "revoked";
  }

  return (
    <NotificationSettings
      initialPreferences={preferences}
      instruments={instruments}
      isAdmin={isAdmin}
      slackStatus={slackStatus}
      slackTeamName={slackConnection?.slackTeamName ?? null}
    />
  );
}
