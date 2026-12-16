import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps, ReactNode } from "react";
import { Table } from "@/components/ui/table";
import { cn } from "@/lib/utils";

/**
 * One section of a settings page: an `h2` and an optional line under it, then
 * its card 12 px below.
 */
export function SettingsSection({
  title,
  description,
  children,
}: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h2 className="text-pretty font-semibold text-[15px] leading-5">
          {title}
        </h2>
        {description ? (
          <p className="text-pretty text-[13px] text-muted-foreground">
            {description}
          </p>
        ) : null}
      </div>
      {children}
    </section>
  );
}

const settingsCardVariants = cva(
  "overflow-hidden rounded-xl text-card-foreground text-sm",
  {
    variants: {
      variant: {
        default: "bg-card shadow-xs ring-1 ring-foreground/10",
        // The danger zone: always the last card on a page, red only at the
        // edges so its buttons carry the warning.
        danger: "divide-y divide-destructive/20 ring-1 ring-destructive/40",
      },
    },
    defaultVariants: { variant: "default" },
  }
);

/** The rounded card that holds a section's rows, table or chips. */
export function SettingsCard({
  className,
  variant,
  ...props
}: ComponentProps<"div"> & VariantProps<typeof settingsCardVariants>) {
  return (
    <div
      className={cn(settingsCardVariants({ variant }), className)}
      data-slot="settings-card"
      {...props}
    />
  );
}

/** Small grey text along the bottom of a card, such as who last changed it. */
export function SettingsCardFooter({
  className,
  ...props
}: ComponentProps<"div">) {
  return (
    <div
      className={cn("px-5 py-2.5 text-muted-foreground text-xs", className)}
      data-slot="settings-card-footer"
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
