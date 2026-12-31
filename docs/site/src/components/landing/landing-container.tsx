"use client";

import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

/**
 * Replaces the `<main>` that `HomeLayout` draws around the header and the page.
 * The page has its own `<main>`, so this one is a plain box, and the header
 * sits outside the main content.
 */
export function LandingContainer({
  children,
  className,
}: {
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        // Clipped sideways, because some drawings reach past the window's edge.
        "relative flex flex-1 flex-col overflow-x-clip [--landing-height:100svh]",
        // Sections with a bright background set their own `--focus-ring`.
        "[--focus-ring:#5088c5] [&_:focus-visible]:outline-(--focus-ring) [&_:focus-visible]:outline-3 [&_:focus-visible]:outline-offset-3",
        // Keeps a button or link that Tab scrolls to clear of the header.
        "[&_:is(main,footer)_:is(a,button)]:scroll-mt-24",
        className
      )}
      // The inline script sets attributes on it before React starts.
      suppressHydrationWarning
    >
      {children}
    </div>
  );
}
