import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

/**
 * A drawing of the product, in the web app's colors. It is hidden from screen
 * readers, which read `description` instead.
 */
export function Scene({
  children,
  className,
  description,
}: {
  children: ReactNode;
  className?: string;
  description: string;
}) {
  return (
    <>
      <p className="sr-only">{description}</p>
      <div
        aria-hidden="true"
        className={cn("app-theme app-drawing", className)}
      >
        {children}
      </div>
    </>
  );
}
