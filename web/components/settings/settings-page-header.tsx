import Link from "next/link";
import type { ReactNode } from "react";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { cn } from "@/lib/utils";

/**
 * The top of a settings page: the page's only `h1`, an optional one-line
 * description, and, on the right, the page's one primary action or a small
 * status such as a search field. Leave the description out when the title
 * says it all. Section headings inside the page are `h2`.
 *
 * A page one level down names its parent in `parent`, which shows as a
 * breadcrumb above the title. `badge` sits beside the title, for a status
 * such as Connected.
 */
export function SettingsPageHeader({
  title,
  description,
  parent,
  badge,
  children,
}: {
  title: string;
  description?: ReactNode;
  parent?: { href: string; label: string };
  badge?: ReactNode;
  /** Shown on the right, and below the title on a narrow screen. */
  children?: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex flex-wrap justify-between gap-4",
        description || parent ? "items-start" : "items-center"
      )}
    >
      <div className="flex min-w-0 flex-col gap-1">
        {parent ? <SettingsBreadcrumb parent={parent} title={title} /> : null}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h1 className="text-pretty font-semibold text-xl">{title}</h1>
          {badge}
        </div>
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

/**
 * "Integrations / Slack" above a page one level down. `SettingsPageHeader`
 * shows it for a `parent`. A page whose package draws its own title uses it
 * on its own.
 */
export function SettingsBreadcrumb({
  parent,
  title,
}: {
  parent: { href: string; label: string };
  title: string;
}) {
  return (
    <Breadcrumb>
      <BreadcrumbList className="text-[13px]">
        <BreadcrumbItem>
          <BreadcrumbLink asChild>
            <Link href={parent.href} prefetch={false}>
              {parent.label}
            </Link>
          </BreadcrumbLink>
        </BreadcrumbItem>
        <BreadcrumbSeparator>/</BreadcrumbSeparator>
        <BreadcrumbItem>
          <BreadcrumbPage>{title}</BreadcrumbPage>
        </BreadcrumbItem>
      </BreadcrumbList>
    </Breadcrumb>
  );
}
