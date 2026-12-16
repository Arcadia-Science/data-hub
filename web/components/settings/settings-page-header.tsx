import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * The top of a settings page: the page's only `h1`, an optional one-line
 * description, and, on the right, the page's one primary action or a small
 * status such as a search field. Leave the description out when the title
 * says it all. Section headings inside the page are `h2`.
 */
export function SettingsPageHeader({
  title,
  description,
  children,
}: {
  title: string;
  description?: ReactNode;
  /** Shown on the right, and below the title on a narrow screen. */
  children?: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex flex-wrap justify-between gap-4",
        description ? "items-start" : "items-center"
      )}
    >
      <div className="flex min-w-0 flex-col gap-1">
        <h1 className="text-pretty font-semibold text-xl">{title}</h1>
        {description ? (
          <p className="text-pretty text-muted-foreground text-sm">
            {description}
          </p>
        ) : null}
      </div>
      {children ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {children}
        </div>
      ) : null}
    </div>
  );
}
