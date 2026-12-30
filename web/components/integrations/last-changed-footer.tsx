"use client";

import { SettingsCardFooter } from "@/components/settings/settings-section";
import { useViewerTimeZone } from "@/components/viewer-time-zone-provider";
import { formatDateTime } from "@/lib/date";
import type { LastUpdated } from "@/lib/integrations/last-updated";
import { formatRelativeTime } from "@/lib/utils";

/** "Last changed 2 days ago by Alice", along the bottom of a settings card. */
export function LastChangedFooter({
  lastUpdated,
}: {
  lastUpdated: LastUpdated | null;
}) {
  const timeZone = useViewerTimeZone();
  if (!lastUpdated) {
    return null;
  }
  const changedBy = lastUpdated.byName ?? lastUpdated.byEmail;
  return (
    <SettingsCardFooter suppressHydrationWarning>
      Last changed{" "}
      <span title={formatDateTime(new Date(lastUpdated.at), timeZone)}>
        {formatRelativeTime(lastUpdated.at)}
      </span>
      {changedBy ? ` by ${changedBy}` : null}
    </SettingsCardFooter>
  );
}
