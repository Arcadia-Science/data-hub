import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

/** The colored dot that Linear shows beside a status or a label. */
export function LinearDot({ color }: { color: string }) {
  return (
    <span
      aria-hidden="true"
      className="size-2 shrink-0 rounded-full"
      style={{ backgroundColor: color }}
    />
  );
}

/** A Linear status or label as an outlined chip with its own color. */
export function LinearChip({
  className,
  color,
  name,
}: {
  className?: string;
  color: string;
  name: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex h-6 max-w-full items-center gap-1.5 rounded-full border bg-background px-2.5 font-medium text-xs",
        className
      )}
    >
      <LinearDot color={color} />
      <span className="truncate">{name}</span>
    </span>
  );
}

// Linear's priorities. It uses 0 for "No priority".
const PRIORITY_VARIANT: Record<
  number,
  "destructive" | "secondary" | "warning"
> = {
  1: "destructive",
  2: "warning",
  3: "secondary",
  4: "secondary",
};

/** `empty` shows when Linear has no priority for the report. */
export function FeedbackPriority({
  empty,
  label,
  priority,
}: {
  empty: ReactNode;
  label: string | null;
  priority: number | null;
}) {
  if (!(priority && label)) {
    return empty;
  }
  return (
    <Badge variant={PRIORITY_VARIANT[priority] ?? "secondary"}>{label}</Badge>
  );
}
