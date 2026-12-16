"use client";

import { useId, useState } from "react";
import { toast } from "sonner";
import type { SlackDmStatus } from "@/components/notifications/slack-direct-messages";
import { useTrackSave } from "@/components/settings/save-status";
import { SettingsCard } from "@/components/settings/settings-section";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { NotificationPreferencesDto } from "@/lib/api/notifications";
import {
  type ChannelSetting,
  isSwitchOn,
  storedValue,
  switchRequestBody,
  visibleEventGroups,
} from "@/lib/notifications/event-rows";
import { cn } from "@/lib/utils";

// Why the Slack column can't be used, by connection status.
const SLACK_OFF_REASON: Record<Exclude<SlackDmStatus, "connected">, string> = {
  not_connected: "Connect Slack below to choose Slack messages.",
  revoked: "Reconnect Slack below to get Slack messages again.",
};

/**
 * Every notification event with an in-app and a Slack switch. Each switch
 * saves the moment it's flipped and reports to the page's save status.
 */
export function NotificationEventsTable({
  initialPreferences,
  isAdmin,
  slackStatus,
}: {
  initialPreferences: NotificationPreferencesDto;
  isAdmin: boolean;
  slackStatus: SlackDmStatus;
}) {
  const [preferences, setPreferences] = useState(initialPreferences);
  const track = useTrackSave();
  const slackOffReasonId = useId();
  const slackOffReason =
    slackStatus === "connected" ? null : SLACK_OFF_REASON[slackStatus];

  function flip(setting: ChannelSetting, on: boolean, label: string) {
    const value = storedValue(setting, on);
    setPreferences((current) => ({ ...current, [setting.field]: value }));
    track(async () => {
      try {
        const res = await fetch("/api/v1/settings/notifications", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(switchRequestBody(setting, on)),
        });
        if (res.ok) {
          return true;
        }
      } catch {
        // Handled below, like a failed response.
      }
      // Put the switch back, unless a later flip already moved it.
      setPreferences((current) =>
        current[setting.field] === value
          ? { ...current, [setting.field]: !value }
          : current
      );
      toast.error(`Couldn't save “${label}”. Try again.`);
      return false;
    });
  }

  return (
    <SettingsCard>
      {slackOffReason ? (
        <p className="sr-only" id={slackOffReasonId}>
          {slackOffReason}
        </p>
      ) : null}
      <table className="w-full table-fixed">
        <colgroup>
          <col />
          <col className="w-16 sm:w-22" />
          {/* The Slack column also holds the card's 20 px right padding. */}
          <col className="w-21 sm:w-27" />
        </colgroup>
        <thead>
          <tr className="border-b text-muted-foreground text-xs">
            <th className="py-2.5 pl-5 text-left font-medium" scope="col">
              Event
            </th>
            <th className="py-2.5 text-center font-medium" scope="col">
              In-app
            </th>
            <th className="py-2.5 pr-5 text-center font-medium" scope="col">
              Slack
            </th>
          </tr>
        </thead>
        {visibleEventGroups(isAdmin).map((group, index) => (
          <tbody className={cn(index > 0 && "border-t")} key={group.label}>
            <tr>
              <th
                className="px-5 pt-3.5 pb-0.5 text-left font-medium text-muted-foreground text-xs"
                colSpan={3}
                scope="rowgroup"
              >
                {group.label}
              </th>
            </tr>
            {group.rows.map((row) => (
              <tr key={row.label}>
                <th className="py-2.5 pl-5 text-left font-normal" scope="row">
                  <span className="flex flex-wrap items-center gap-2">
                    {row.label}
                    {row.adminOnly ? (
                      <Badge variant="secondary">Admins</Badge>
                    ) : null}
                  </span>
                </th>
                <td className="py-2.5 text-center">
                  <Switch
                    aria-label={`${row.label}, in-app`}
                    checked={isSwitchOn(row.inApp, preferences)}
                    className="align-middle"
                    onCheckedChange={(on) => flip(row.inApp, on, row.label)}
                  />
                </td>
                <td className="py-2.5 pr-5 text-center">
                  {slackOffReason ? (
                    <UnavailableSwitch
                      label={`${row.label}, Slack`}
                      reason={slackOffReason}
                      reasonId={slackOffReasonId}
                    />
                  ) : (
                    <Switch
                      aria-label={`${row.label}, Slack`}
                      checked={isSwitchOn(row.slack, preferences)}
                      className="align-middle"
                      onCheckedChange={(on) => flip(row.slack, on, row.label)}
                    />
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        ))}
      </table>
    </SettingsCard>
  );
}

// An off switch that explains, on hover and focus, why it can't be turned on.
// `aria-disabled` keeps it in the tab order, where `disabled` would hide it
// from keyboard users along with its reason. The span takes the tooltip, whose
// `data-state` would otherwise replace the switch's own.
function UnavailableSwitch({
  label,
  reason,
  reasonId,
}: {
  label: string;
  reason: string;
  /** An element that reads the reason to screen readers. */
  reasonId: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex align-middle">
          <Switch
            aria-describedby={reasonId}
            aria-disabled="true"
            aria-label={label}
            checked={false}
            className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            onCheckedChange={() => undefined}
          />
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs" side="top">
        {reason}
      </TooltipContent>
    </Tooltip>
  );
}
