import type { NotificationPreferencesDto } from "@/lib/api/notifications";
import {
  type ApiPreferenceKey,
  apiPreferenceKey,
  type PreferenceField,
} from "@/lib/notifications/preference-fields";

export type NotificationChannel = "inApp" | "slack";

/** How one switch in the events table reads and writes its preference. */
export interface ChannelSetting {
  field: PreferenceField;
  /**
   * The stored preference says the opposite of the switch. New runs in the
   * app are stored as a mute, so the switch is on when the mute is off.
   */
  inverted?: true;
}

export interface NotificationEventRow {
  /** Only admins see this row. */
  adminOnly?: true;
  inApp: ChannelSetting;
  label: string;
  slack: ChannelSetting;
}

export interface NotificationEventGroup {
  label: string;
  rows: NotificationEventRow[];
}

/** Every row of the events table on Settings → Notifications, in order. */
export const NOTIFICATION_EVENT_GROUPS: NotificationEventGroup[] = [
  {
    label: "Instruments you follow",
    rows: [
      {
        label: "New runs",
        inApp: { field: "runsAllMuted", inverted: true },
        slack: { field: "slackRunsEnabled" },
      },
      {
        label: "Offline for 30 minutes",
        inApp: { field: "instrumentOfflineEnabled" },
        slack: { field: "slackInstrumentOfflineEnabled" },
      },
    ],
  },
  {
    label: "Runs",
    rows: [
      {
        label: "Comments on your runs",
        inApp: { field: "commentsAttributedEnabled" },
        slack: { field: "slackCommentsAttributedEnabled" },
      },
      {
        label: "Replies to your comments",
        inApp: { field: "commentsParticipatedEnabled" },
        slack: { field: "slackCommentsParticipatedEnabled" },
      },
      {
        label: "Failed uploads",
        inApp: { field: "uploadFailedEnabled" },
        slack: { field: "slackUploadFailedEnabled" },
      },
    ],
  },
  {
    label: "Feedback",
    rows: [
      {
        label: "Updates on your feedback",
        inApp: { field: "feedbackUpdatedEnabled" },
        slack: { field: "slackFeedbackUpdatedEnabled" },
      },
      {
        label: "New feedback",
        adminOnly: true,
        inApp: { field: "feedbackSubmittedEnabled" },
        slack: { field: "slackFeedbackSubmittedEnabled" },
      },
    ],
  },
  {
    label: "Other",
    rows: [
      {
        label: "Messages from integrations",
        inApp: { field: "genericEnabled" },
        slack: { field: "slackGenericEnabled" },
      },
    ],
  },
];

/** The groups a viewer sees: admin-only rows are left out for members. */
export function visibleEventGroups(isAdmin: boolean): NotificationEventGroup[] {
  return NOTIFICATION_EVENT_GROUPS.map((group) => ({
    ...group,
    rows: group.rows.filter((row) => isAdmin || !row.adminOnly),
  })).filter((group) => group.rows.length > 0);
}

/** Whether a switch is on, given the stored preferences. */
export function isSwitchOn(
  setting: ChannelSetting,
  preferences: Pick<NotificationPreferencesDto, PreferenceField>
): boolean {
  const stored = preferences[setting.field];
  return setting.inverted ? !stored : stored;
}

/** The stored value for a switch turned on or off. */
export function storedValue(setting: ChannelSetting, on: boolean): boolean {
  return setting.inverted ? !on : on;
}

/** The `PUT /api/v1/settings/notifications` body for one flipped switch. */
export function switchRequestBody(
  setting: ChannelSetting,
  on: boolean
): Partial<Record<ApiPreferenceKey, boolean>> {
  return { [apiPreferenceKey(setting.field)]: storedValue(setting, on) };
}
