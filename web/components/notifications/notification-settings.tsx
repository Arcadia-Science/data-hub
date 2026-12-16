"use client";

import { useSearchParams } from "next/navigation";
import { useEffect } from "react";
import { toast } from "sonner";
import {
  type FollowableInstrument,
  FollowedInstruments,
} from "@/components/notifications/followed-instruments";
import { NotificationEventsTable } from "@/components/notifications/notification-events-table";
import {
  SlackDirectMessages,
  type SlackDmStatus,
} from "@/components/notifications/slack-direct-messages";
import { SettingsSection } from "@/components/settings/settings-section";
import type { NotificationPreferencesDto } from "@/lib/api/notifications";

/** The body of Settings → Notifications, below the page header. */
export function NotificationSettings({
  initialPreferences,
  instruments,
  isAdmin,
  slackStatus,
  slackTeamName,
}: {
  initialPreferences: NotificationPreferencesDto;
  /** Every active instrument, with whether the viewer follows it. */
  instruments: FollowableInstrument[];
  isAdmin: boolean;
  slackStatus: SlackDmStatus;
  slackTeamName: string | null;
}) {
  useSlackConnectResultToast();

  return (
    <>
      <SettingsSection title="Events">
        <NotificationEventsTable
          initialPreferences={initialPreferences}
          isAdmin={isAdmin}
          slackStatus={slackStatus}
        />
      </SettingsSection>
      <SettingsSection title="Instruments you follow">
        <FollowedInstruments initialInstruments={instruments} />
      </SettingsSection>
      <SettingsSection title="Slack">
        <SlackDirectMessages
          slackTeamName={slackTeamName}
          status={slackStatus}
        />
      </SettingsSection>
    </>
  );
}

// The Slack connect callback redirects here with `?slack=<result>`. Say how it
// went, then drop the parameter without a reload.
function useSlackConnectResultToast() {
  const searchParams = useSearchParams();

  useEffect(() => {
    const slackResult = searchParams.get("slack");
    if (!slackResult) {
      return;
    }

    if (slackResult === "connected") {
      toast.success("Slack connected successfully");
    } else if (slackResult === "cancelled") {
      toast.info("Slack connection cancelled");
    } else if (slackResult === "wrong_workspace") {
      toast.error("Please connect using your organisation's Slack workspace");
    } else {
      toast.error("Couldn't connect Slack — please try again");
    }

    const params = new URLSearchParams(searchParams.toString());
    params.delete("slack");
    const next = params.size > 0 ? `?${params}` : window.location.pathname;
    window.history.replaceState(null, "", next);
  }, [searchParams]);
}
