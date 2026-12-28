import type { ComponentProps } from "react";
import { cn } from "@/lib/cn";
import type { Person } from "./people";

/** Rebuilds `web/components/ui/badge.tsx`. */
export function AppBadge({ className, ...props }: ComponentProps<"span">) {
  return (
    <span
      className={cn(
        "inline-flex h-5 w-fit shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 font-medium text-xs [&>svg]:size-3",
        className
      )}
      {...props}
    />
  );
}

/** Rebuilds `web/components/user-avatar.tsx`, without photos. */
export function PersonAvatar({
  className,
  person,
}: {
  className?: string;
  person: Person;
}) {
  return (
    <span
      className={cn(
        "flex size-6 shrink-0 items-center justify-center rounded-full text-xs",
        person.avatar,
        person.avatarDark,
        className
      )}
    >
      {person.initials}
    </span>
  );
}
