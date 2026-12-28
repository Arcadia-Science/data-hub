import type { ComponentProps } from "react";
import { cn } from "@/lib/cn";

/**
 * A drawing of the product, in the web app's colors. It is hidden from screen
 * readers, which read `description` instead.
 */
export function Scene({
  className,
  description,
  ...props
}: ComponentProps<"div"> & { description: string }) {
  return (
    <>
      <p className="sr-only">{description}</p>
      <div
        {...props}
        aria-hidden="true"
        className={cn("app-theme app-drawing", className)}
        // The inline script changes some scenes before React starts.
        suppressHydrationWarning
      />
    </>
  );
}
