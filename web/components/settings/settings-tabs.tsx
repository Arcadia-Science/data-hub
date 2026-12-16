import type { ComponentProps } from "react";
import { TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";

/**
 * The line tabs above a settings table: a rule across the full width, with
 * the active tab underlined on it.
 */
export function SettingsTabsList({
  className,
  ...props
}: Omit<ComponentProps<typeof TabsList>, "variant">) {
  return (
    <TabsList
      className={cn("w-full justify-start gap-6 border-b", className)}
      variant="line"
      {...props}
    />
  );
}

/** One line tab, as wide as its label. */
export function SettingsTabsTrigger({
  className,
  ...props
}: ComponentProps<typeof TabsTrigger>) {
  return <TabsTrigger className={cn("flex-none px-0", className)} {...props} />;
}

/** The grey count after a tab's label, as in "Admins 3". */
export function TabCount({ count }: { count: number }) {
  return (
    <span className="font-normal text-muted-foreground tabular-nums">
      {count}
    </span>
  );
}
