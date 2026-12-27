import {
  SettingsCard,
  SettingsCardFooter,
} from "@/components/settings/settings-section";
import { ValueRow } from "@/components/settings/value-row";
import { Skeleton } from "@/components/ui/skeleton";

/** The Updates card while the release and the PyPI versions load. */
export function WatcherUpdatesSkeleton() {
  return (
    <SettingsCard
      aria-busy="true"
      aria-label="Loading release settings"
      className="divide-y"
      role="status"
    >
      {["Latest version", "Minimum version"].map((label) => (
        <ValueRow
          action={<Skeleton className="h-8 w-17" />}
          key={label}
          label={label}
        >
          <Skeleton className="h-4 w-12" />
          <Skeleton className="h-4 w-44" />
        </ValueRow>
      ))}
      <div className="flex items-center justify-between gap-4 px-5 py-3">
        <div className="flex flex-col gap-1.5">
          <span className="text-sm">Mandatory update</span>
          <Skeleton className="h-4 w-72 max-w-full" />
        </div>
        <Skeleton className="h-5 w-9 rounded-full" />
      </div>
      <SettingsCardFooter>
        <Skeleton className="h-3 w-48" />
      </SettingsCardFooter>
    </SettingsCard>
  );
}
