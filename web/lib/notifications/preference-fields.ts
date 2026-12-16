import type { NotificationPreferencesDto } from "@/lib/api/notifications";

// Single source of truth mapping snake_case API keys to their camelCase DTO
// counterparts. The notifications route derives its schema, request parsing
// and response from this, and the settings page builds its request bodies
// from it, so a new toggle only has to be added here.
export const PREFERENCE_FIELDS = {
  runs_all_muted: "runsAllMuted",
  comments_attributed_enabled: "commentsAttributedEnabled",
  comments_participated_enabled: "commentsParticipatedEnabled",
  generic_enabled: "genericEnabled",
  slack_runs_enabled: "slackRunsEnabled",
  slack_comments_attributed_enabled: "slackCommentsAttributedEnabled",
  slack_comments_participated_enabled: "slackCommentsParticipatedEnabled",
  slack_generic_enabled: "slackGenericEnabled",
  feedback_submitted_enabled: "feedbackSubmittedEnabled",
  feedback_updated_enabled: "feedbackUpdatedEnabled",
  slack_feedback_submitted_enabled: "slackFeedbackSubmittedEnabled",
  slack_feedback_updated_enabled: "slackFeedbackUpdatedEnabled",
  upload_failed_enabled: "uploadFailedEnabled",
  slack_upload_failed_enabled: "slackUploadFailedEnabled",
  instrument_offline_enabled: "instrumentOfflineEnabled",
  slack_instrument_offline_enabled: "slackInstrumentOfflineEnabled",
} as const satisfies Record<string, keyof NotificationPreferencesDto>;

export type ApiPreferenceKey = keyof typeof PREFERENCE_FIELDS;

export type PreferenceField = (typeof PREFERENCE_FIELDS)[ApiPreferenceKey];

/** The API key for a DTO field, such as `runs_all_muted` for `runsAllMuted`. */
export function apiPreferenceKey(field: PreferenceField): ApiPreferenceKey {
  const entry = Object.entries(PREFERENCE_FIELDS).find(
    ([, value]) => value === field
  );
  if (!entry) {
    throw new Error(`Unknown notification preference: ${field}`);
  }
  return entry[0] as ApiPreferenceKey;
}
