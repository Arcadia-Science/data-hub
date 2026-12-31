import Link from "next/link";
import { ArcadiaScienceLogo } from "@/components/arcadia-science-logo";
import { DataHubLogo } from "@/components/data-hub-logo";
import { appName, docsRoute, gitConfig, githubUrl } from "@/lib/shared";
import { PageWidth } from "./layout-parts";

const groups = [
  {
    title: "Get started",
    links: [
      { href: "/docs/overview", label: "Overview" },
      { href: "/docs/self-hosting", label: "Deploy Data Hub" },
      { href: "/docs/set-up-an-instrument", label: "Set up an instrument" },
      {
        href: "/docs/instrument-preprocessing#supported-instruments-at-a-glance",
        label: "Supported instruments",
      },
    ],
  },
  {
    title: "Work with your data",
    links: [
      { href: "/docs/browse-runs", label: "Browse runs" },
      { href: "/docs/lab-notebooks", label: "Lab notebooks" },
      { href: "/docs/api", label: "API reference" },
      { href: "/docs/mcp", label: "Connect your agent" },
    ],
  },
  {
    title: "Run Data Hub",
    links: [
      { href: "/docs/administration", label: "Administration" },
      { href: "/docs/troubleshoot-a-watcher", label: "Troubleshoot a watcher" },
      { href: "/docs/security", label: "Security and permissions" },
      { href: "/docs/architecture", label: "Architecture" },
    ],
  },
  {
    title: "Project",
    links: [
      { href: githubUrl, label: "GitHub" },
      { href: `${githubUrl}/issues`, label: "Report an issue" },
      {
        href: "https://doi.org/10.57844/arcadia-kdw3-emfz",
        label: "Publication",
      },
    ],
  },
];

export function LandingFooter() {
  return (
    <footer className="pb-9 leading-normal min-[601px]:pb-[38px]">
      <PageWidth>
        <div className="flex flex-col gap-7 border-black/14 border-t pt-7 min-[1201px]:flex-row min-[1201px]:justify-between min-[601px]:gap-8 min-[601px]:pt-12 dark:border-white/14">
          <Link
            className="flex min-h-11 items-center gap-2.5 self-start font-medium text-[22px] tracking-[-0.03em] min-[601px]:min-h-0"
            href={docsRoute}
          >
            <DataHubLogo className="size-7" />
            {appName}
          </Link>
          {/* In a wide window the columns keep the width at which every link
              fits on one line. */}
          <nav
            aria-label="Footer"
            className="grid gap-x-6 gap-y-7 min-[1201px]:w-[870px] min-[601px]:grid-cols-2 min-[941px]:grid-cols-4 min-[601px]:gap-y-9"
          >
            {groups.map(({ links, title }) => (
              <div key={title}>
                <h3 className="mb-1 text-fd-muted-foreground min-[601px]:mb-2">
                  {title}
                </h3>
                <ul>
                  {links.map(({ href, label }) => (
                    <li key={href}>
                      <Link
                        className="flex min-h-11 items-center font-medium text-lg underline-offset-4 hover:underline max-[601px]:tracking-[-0.01em] min-[601px]:min-h-10 min-[601px]:text-base"
                        href={href}
                      >
                        {label}
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </nav>
        </div>
        <div className="mt-9 flex flex-col-reverse items-start gap-5 min-[601px]:mt-[30px] min-[601px]:flex-row min-[601px]:items-center min-[601px]:justify-between min-[601px]:gap-8">
          <p className="text-fd-muted-foreground">
            © 2026 Arcadia Science.{" "}
            <span className="whitespace-nowrap">
              Code under the{" "}
              <Link
                className="text-fd-foreground underline underline-offset-4"
                href={`${githubUrl}/blob/${gitConfig.branch}/LICENSE`}
              >
                MIT license
              </Link>
              .
            </span>
          </p>
          <Link
            className="flex min-h-12 items-center min-[601px]:min-h-11"
            href="https://www.arcadiascience.com"
          >
            <ArcadiaScienceLogo className="h-[24.2px] w-[140px]" />
          </Link>
        </div>
      </PageWidth>
    </footer>
  );
}
