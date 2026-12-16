import type { ComponentProps, ReactNode } from "react";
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
