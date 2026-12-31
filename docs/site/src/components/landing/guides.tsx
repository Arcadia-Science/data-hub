import Link from "next/link";
import { PageSection, PageWidth, SectionHeading } from "./layout-parts";

const guides = [
  {
    title: "Set up an instrument",
    description:
      "Install the watcher on an instrument PC and start uploading its runs.",
    href: "/docs/set-up-an-instrument",
  },
  {
    title: "Browse runs",
    description:
      "Filter the runs table, read results, and see what each status means.",
    href: "/docs/browse-runs",
  },
  {
    title: "Supported instruments",
    description:
      "Which instruments Data Hub can read, and what it shows for each one.",
    href: "/docs/instrument-preprocessing#supported-instruments-at-a-glance",
  },
];

export function Guides() {
  return (
    <PageSection className="min-[941px]:pb-22">
      <PageWidth className="flex flex-col gap-10 min-[601px]:gap-12 min-[941px]:gap-14">
        <SectionHeading className="text-center">
          Start with a guide
        </SectionHeading>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-4 min-[941px]:grid-cols-3">
          {guides.map(({ description, href, title }) => (
            <Link
              className="flex flex-col gap-2.5 rounded-[20px] border p-7 leading-normal transition-colors hover:bg-fd-muted dark:bg-fd-card dark:hover:bg-fd-muted"
              href={href}
              key={href}
            >
              <h3 className="text-balance font-medium text-2xl leading-[1.3] tracking-[-0.03em]">
                {title}
              </h3>
              <p className="text-fd-muted-foreground">{description}</p>
            </Link>
          ))}
        </div>
      </PageWidth>
    </PageSection>
  );
}
