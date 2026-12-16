import {
  SettingsCard,
  SettingsSection,
} from "@/components/settings/settings-section";
import { Skeleton } from "@/components/ui/skeleton";

// Rows in each group of the events table, as a member sees it. Admins also
// get "New feedback" in the third group, Feedback.
const MEMBER_GROUP_ROWS = [2, 3, 1, 1];
const FEEDBACK_GROUP = 2;

// Same columns as the events table, whose Slack column holds the right padding.
function EventRowSkeleton() {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_4rem_5.25rem] items-center py-3 pl-5 sm:grid-cols-[minmax(0,1fr)_5.5rem_6.75rem]">
      <Skeleton className="h-4 w-44 max-w-full" />
      <Skeleton className="mx-auto h-[18px] w-8 rounded-full" />
      <div className="flex justify-center pr-5">
        <Skeleton className="h-[18px] w-8 rounded-full" />
      </div>
    </div>
  );
}

/** Mirrors `NotificationSettings` so the streamed page swaps in cleanly. */
export function NotificationsSettingsSkeleton({
  isAdmin = false,
}: {
  isAdmin?: boolean;
}) {
  const groupRows = MEMBER_GROUP_ROWS.map((rows, index) =>
    isAdmin && index === FEEDBACK_GROUP ? rows + 1 : rows
  );
  return (
    <div
      aria-busy="true"
      aria-label="Loading notification settings"
      className="flex flex-col gap-8"
      role="status"
    >
      <SettingsSection title="Events">
        <SettingsCard>
          <div className="border-b px-5 py-2.5">
            <Skeleton className="h-3 w-12" />
          </div>
          {groupRows.map((rows, group) => (
            <div className={group > 0 ? "border-t" : undefined} key={group}>
              <div className="px-5 pt-4 pb-1">
                <Skeleton className="h-3 w-28" />
              </div>
              {Array.from({ length: rows }, (_, row) => (
                <EventRowSkeleton key={row} />
              ))}
            </div>
          ))}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Instruments you follow">
        <SettingsCard className="flex flex-wrap gap-2 px-5 py-4">
          <Skeleton className="h-8 w-32 rounded-lg" />
          <Skeleton className="h-8 w-24 rounded-lg" />
          <Skeleton className="h-8 w-36 rounded-lg" />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Slack">
        <SettingsCard className="flex items-center justify-between gap-4 px-5 py-4">
          <div className="flex flex-col gap-2">
            <Skeleton className="h-4 w-40" />
            <Skeleton className="h-4 w-64" />
          </div>
          <Skeleton className="h-8 w-24" />
        </SettingsCard>
      </SettingsSection>
    </div>
  );
}
