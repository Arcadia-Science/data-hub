import Link from "next/link";
import { PageWidth } from "./layout-parts";

const guides = [
  {
    title: "Set up an instrument",
    description:
      "Take a new instrument PC from a fresh install to uploading runs.",
    audience: "Operators and admins",
    href: "/docs/set-up-an-instrument",
  },
  {
    title: "Browse runs",
    description:
      "Find runs, check processed results, claim your work, download files, and leave lab notes.",
    audience: "Everyone",
    href: "/docs/browse-runs",
  },
  {
    title: "Instrument data preprocessing",
    description:
      "What each supported instrument’s processor extracts and shows on the run page.",
    audience: "Everyone",
    href: "/docs/instrument-preprocessing",
  },
];

export function Guides() {
  return (
    <section aria-label="Guides" className="pt-[90px] pb-20">
      <PageWidth className="grid grid-cols-[repeat(auto-fit,minmax(min(340px,100%),1fr))] gap-4">
        {guides.map(({ audience, description, href, title }) => (
          <Link
            className="flex flex-col gap-2.5 rounded-[20px] border p-7 leading-normal transition-colors hover:bg-fd-muted dark:bg-fd-card dark:hover:bg-fd-muted"
            href={href}
            key={href}
          >
            <span className="text-fd-muted-foreground text-sm">{audience}</span>
            <h3 className="font-medium text-2xl leading-[1.3] tracking-[-0.03em]">
              {title}
            </h3>
            <p className="text-fd-muted-foreground">{description}</p>
          </Link>
        ))}
      </PageWidth>
    </section>
  );
}
