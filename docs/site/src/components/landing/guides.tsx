import Link from "next/link";
import { PageWidth, SectionHeading } from "./layout-parts";

const guides = [
  {
    title: "Set up an instrument",
    description:
      "Take a new instrument PC from a fresh install to uploading runs.",
    href: "/docs/set-up-an-instrument",
  },
  {
    title: "Browse runs",
    description:
      "Find runs, check processed results, claim your work, download files, and leave lab notes.",
    href: "/docs/browse-runs",
  },
  {
    title: "Instrument data preprocessing",
    description:
      "What each supported instrument’s processor extracts and shows on the run page.",
    href: "/docs/instrument-preprocessing",
  },
];

export function Guides() {
  return (
    <section className="pt-[90px] pb-[100px]">
      <PageWidth className="flex flex-col gap-14">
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
    </section>
  );
}
