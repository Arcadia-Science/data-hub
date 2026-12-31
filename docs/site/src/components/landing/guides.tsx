import Link from "next/link";
import { PageSection, PageWidth, SectionHeading } from "./layout-parts";

const guides = [
  {
    title: "Deploy Data Hub",
    description:
      "Set up the database, the web app, and storage on your own cloud accounts. An engineer does this once.",
    href: "/docs/self-hosting",
  },
  {
    title: "Set up an instrument",
    description:
      "Install the watcher service on a lab PC and start uploading its data.",
    href: "/docs/set-up-an-instrument",
  },
  {
    title: "Browse runs",
    description:
      "Filter the runs table, preview results, and see what each status means.",
    href: "/docs/browse-runs",
  },
];

export function Guides() {
  return (
    <PageSection className="min-[941px]:pb-22">
      <PageWidth className="flex flex-col gap-10 min-[601px]:gap-12 min-[941px]:gap-14">
        <div className="flex flex-col items-center gap-6 text-center">
          <SectionHeading>Get started with Data Hub</SectionHeading>
          <p className="max-w-[700px] text-balance text-[19px] text-fd-muted-foreground leading-normal">
            Deploy it once, connect one lab PC, and see its data in the web app.
            Then add the rest of your instruments one at a time.
          </p>
        </div>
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
