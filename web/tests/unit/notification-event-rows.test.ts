import { describe, expect, it } from "vitest";
import {
  isSwitchOn,
  NOTIFICATION_EVENT_GROUPS,
  switchRequestBody,
  visibleEventGroups,
} from "@/lib/notifications/event-rows";
import {
  PREFERENCE_FIELDS,
  type PreferenceField,
} from "@/lib/notifications/preference-fields";

const allRows = NOTIFICATION_EVENT_GROUPS.flatMap((group) => group.rows);

function row(label: string) {
  const found = allRows.find((candidate) => candidate.label === label);
  if (!found) {
    throw new Error(`No row ${label}`);
  }
  return found;
}

const allOff = Object.fromEntries(
  Object.values(PREFERENCE_FIELDS).map((field) => [field, false])
) as Record<PreferenceField, boolean>;

describe("notification event rows", () => {
  it("gives every stored preference exactly one switch", () => {
    const fields = allRows.flatMap((r) => [r.inApp.field, r.slack.field]);
    expect([...fields].sort()).toEqual(
      [...Object.values(PREFERENCE_FIELDS)].sort()
    );
  });

  it("sends each switch's own API key", () => {
    expect(switchRequestBody(row("Failed uploads").inApp, true)).toEqual({
      upload_failed_enabled: true,
    });
    expect(switchRequestBody(row("Failed uploads").slack, false)).toEqual({
      slack_upload_failed_enabled: false,
    });
    expect(
      switchRequestBody(row("Offline for 30 minutes").slack, true)
    ).toEqual({ slack_instrument_offline_enabled: true });
    expect(
      switchRequestBody(row("Messages from integrations").inApp, false)
    ).toEqual({
      generic_enabled: false,
    });
  });

  it("stores new runs in the app as a mute, the opposite of the switch", () => {
    const newRuns = row("New runs");
    expect(switchRequestBody(newRuns.inApp, true)).toEqual({
      runs_all_muted: false,
    });
    expect(switchRequestBody(newRuns.inApp, false)).toEqual({
      runs_all_muted: true,
    });
    expect(isSwitchOn(newRuns.inApp, allOff)).toBe(true);
    expect(isSwitchOn(newRuns.inApp, { ...allOff, runsAllMuted: true })).toBe(
      false
    );
    // Slack has no mute: its switch reads the stored value as is.
    expect(switchRequestBody(newRuns.slack, true)).toEqual({
      slack_runs_enabled: true,
    });
  });

  it("shows New feedback to admins only", () => {
    const labels = (isAdmin: boolean) =>
      visibleEventGroups(isAdmin).flatMap((group) =>
        group.rows.map((r) => r.label)
      );
    expect(labels(true)).toContain("New feedback");
    expect(labels(false)).not.toContain("New feedback");
    expect(labels(false)).toContain("Updates on your feedback");
  });
});
