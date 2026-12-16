import type { ComponentProps, ReactNode } from "react";
import { Table } from "@/components/ui/table";
import { cn } from "@/lib/utils";

/** One section of a settings page: an `h2`, then its card 12 px below. */
export function SettingsSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-pretty font-semibold text-[15px] leading-5">
        {title}
      </h2>
      {children}
    </section>
  );
}

/** The rounded card that holds a section's rows, table or chips. */
export function SettingsCard({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "overflow-hidden rounded-xl bg-card text-card-foreground text-sm shadow-xs ring-1 ring-foreground/10",
        className
      )}
      data-slot="settings-card"
      {...props}
    />
  );
}

/**
 * A table that fills a settings card: 16 px cell padding, small grey column
 * headings, and row headings in body text. On a narrow screen it scrolls
 * sideways inside the card.
 */
export function SettingsTable({
  className,
  ...props
}: ComponentProps<typeof Table>) {
  return (
    <Table
      className={cn(
        "text-[13px] [&_tbody_th]:py-3 [&_tbody_th]:text-left [&_tbody_th]:font-normal [&_td]:px-4 [&_td]:py-3 [&_th]:px-4 [&_thead_th]:h-10 [&_thead_th]:text-muted-foreground [&_thead_th]:text-xs",
        className
      )}
      {...props}
    />
  );
}
