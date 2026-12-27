import type { ReactNode } from "react";

/**
 * One line of a settings card on the watcher page: a grey label beside its
 * value, or above it on a narrow screen. Goes in a `dl` with `flex flex-col`.
 */
export function SettingRow({
  children,
  label,
}: {
  children: ReactNode;
  label: string;
}) {
  return (
    <div className="grid grid-cols-1 gap-1 border-t py-2.5 first:border-t-0 first:pt-0 last:pb-0 sm:grid-cols-[minmax(160px,220px)_minmax(0,1fr)] sm:gap-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}
