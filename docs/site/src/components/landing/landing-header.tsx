"use client";

import { useSearchContext } from "fumadocs-ui/contexts/search";
import { Search } from "lucide-react";
import Link from "next/link";
import { DataHubLogo } from "@/components/data-hub-logo";
import { GitHubLogo } from "@/components/github-logo";
import { appName, docsRoute, githubUrl } from "@/lib/shared";

const sections = [
  { href: "#setup", label: "Setup" },
  { href: "#web", label: "Web" },
  { href: "#agents", label: "MCP" },
  { href: "#api", label: "API" },
] as const;

const GROUP_CLASS =
  "flex h-12 items-center whitespace-nowrap rounded-xl bg-fd-background dark:bg-fd-card";

export function LandingHeader() {
  const { setOpenSearch } = useSearchContext();

  return (
    // The shadow is a 1px line above the header, in its own color. Firefox can
    // draw a sticky element 1px low, and the page would show through above it.
    //
    // In front of a bright section it has that section's color, which
    // `landing-motion.ts` sets.
    <header className="sticky top-0 z-40 flex items-center justify-between gap-2 bg-(--header-color,var(--color-fd-background)) px-5 py-2.5 shadow-[0_-1px_0_var(--header-color,var(--color-fd-background))] max-[360px]:px-3 min-[601px]:gap-4 min-[601px]:px-8 min-[601px]:py-3.5">
      <Link
        className={`${GROUP_CLASS} gap-2.5 pr-4 pl-3 text-[17px] tracking-[-0.02em]`}
        href={docsRoute}
      >
        <DataHubLogo className="size-6" />
        {appName}
      </Link>
      <nav
        aria-label="Page sections"
        className={`${GROUP_CLASS} px-2 text-[15px] max-[941px]:hidden`}
      >
        {sections.map((section) => (
          <a className="px-4 py-3" href={section.href} key={section.href}>
            {section.label}
          </a>
        ))}
      </nav>
      <div className={`${GROUP_CLASS} px-1.5 text-[15px]`}>
        <button
          className="flex min-h-11 cursor-pointer items-center gap-2 px-3"
          onClick={() => setOpenSearch(true)}
          type="button"
        >
          <Search aria-hidden="true" className="size-[17px]" />
          Search
        </button>
        <Link
          className="flex min-h-11 min-w-11 items-center justify-center gap-2 px-3"
          href={githubUrl}
        >
          <GitHubLogo className="size-[17px]" />
          {/* On a phone the header has room for the logo only. */}
          <span className="max-[601px]:sr-only">GitHub</span>
        </Link>
      </div>
    </header>
  );
}
