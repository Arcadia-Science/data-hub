"use client";

import Link from "fumadocs-core/link";
import { useSearchContext } from "fumadocs-ui/contexts/search";
import { Search } from "lucide-react";
import { DataHubLogo } from "@/components/data-hub-logo";
import { GitHubLogo } from "@/components/github-logo";
import { appName, docsRoute, githubUrl } from "@/lib/shared";

const sections = [
  { href: "#setup", label: "Setup" },
  { href: "#web", label: "Web" },
  { href: "#agents", label: "MCP" },
  { href: "#api", label: "API" },
] as const;

const GROUP_CLASS = "flex h-12 items-center whitespace-nowrap";

/**
 * Lets the browser scroll to a clicked section instead of jumping there. It is on
 * only around the click, so that opening another page still starts at its top. A
 * scroll that has started keeps going after this is off again.
 */
function scrollSmoothly() {
  if (window.matchMedia("(prefers-reduced-motion: no-preference)").matches) {
    const { style } = document.documentElement;
    style.scrollBehavior = "smooth";
    setTimeout(() => style.removeProperty("scroll-behavior"), 1000);
  }
}

export function LandingHeader() {
  const { setOpenSearch } = useSearchContext();

  return (
    <header className="flex items-center justify-between gap-2 px-5 py-2.5 max-[360px]:px-3 min-[601px]:gap-4 min-[601px]:px-8 min-[601px]:py-3.5">
      <Link
        className={`${GROUP_CLASS} gap-2.5 pr-4 pl-3 font-medium tracking-[-0.02em]`}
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
          <a
            className="px-4 py-3"
            href={section.href}
            key={section.href}
            onClick={scrollSmoothly}
          >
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
