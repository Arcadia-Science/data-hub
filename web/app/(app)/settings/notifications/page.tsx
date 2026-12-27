import type { Metadata } from "next/types";
import { Suspense } from "react";
import { SignInRequired } from "@/components/auth/sign-in-required";
import { NotificationsSettingsForm } from "@/components/notifications/notifications-settings-form";
import { NotificationsSettingsFormSkeleton } from "@/components/notifications/notifications-settings-skeleton";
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

  return (
    <SettingsPageContent>
      <SettingsPageHeader title="Notifications" />
      {/*
        One boundary does double duty: it streams the settings data (so the
        header paints first) and satisfies the `useSearchParams` requirement
        inside the client form.
      */}
      <Suspense
        fallback={<NotificationsSettingsFormSkeleton isAdmin={isAdmin} />}
      >
        <NotificationsFormSection isAdmin={isAdmin} userId={session.user.id} />
      </Suspense>
    </SettingsPageContent>
  );
}

async function NotificationsFormSection({
  isAdmin,
  userId,
}: {
  isAdmin: boolean;
  userId: string;
}) {
  const [prefs, subscriptions, slackConn] = await Promise.all([
    getPreferences(userId),
    listInstrumentSubscriptions(userId, { activeOnly: true }),
    getSlackConnection(userId),
  ]);

  return (
    <NotificationsSettingsForm
      initialInstruments={subscriptions.map((s) => ({
        instrumentId: s.instrumentId,
        displayName: s.displayName,
        enabled: s.enabled,
      }))}
      initialPreferences={{
        runsAllMuted: prefs.runsAllMuted,
        commentsAttributedEnabled: prefs.commentsAttributedEnabled,
        commentsParticipatedEnabled: prefs.commentsParticipatedEnabled,
        genericEnabled: prefs.genericEnabled,
        feedbackUpdatedEnabled: prefs.feedbackUpdatedEnabled,
        uploadFailedEnabled: prefs.uploadFailedEnabled,
        instrumentOfflineEnabled: prefs.instrumentOfflineEnabled,
        slackRunsEnabled: prefs.slackRunsEnabled,
        slackCommentsAttributedEnabled: prefs.slackCommentsAttributedEnabled,
        slackCommentsParticipatedEnabled:
          prefs.slackCommentsParticipatedEnabled,
        slackGenericEnabled: prefs.slackGenericEnabled,
        slackFeedbackUpdatedEnabled: prefs.slackFeedbackUpdatedEnabled,
        slackUploadFailedEnabled: prefs.slackUploadFailedEnabled,
        slackInstrumentOfflineEnabled: prefs.slackInstrumentOfflineEnabled,
      }}
      slackConnection={
        slackConn
          ? {
              connected: true,
              slackTeamName: slackConn.slackTeamName,
              revoked: slackConn.revokedAt !== null,
            }
          : { connected: false, slackTeamName: null, revoked: false }
      }
      {...(isAdmin
        ? {
            adminNewFeedback: {
              inApp: prefs.feedbackSubmittedEnabled,
              slack:
                slackConn !== null && slackConn.revokedAt === null
                  ? prefs.slackFeedbackSubmittedEnabled
                  : null,
            },
          }
        : {})}
    />
  );
}
