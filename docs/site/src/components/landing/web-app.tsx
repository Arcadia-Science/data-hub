import { GuideLink, PageWidth, SectionHeading } from "./layout-parts";
import { RunsTable } from "./runs-table";

const highlights = [
  "Filter by instrument, measurement type, date, or who ran it",
  "Read plate maps, melting curves, and images without downloading anything",
  "Claim a run to put your name on it, and leave notes in its comment thread",
  "Download one file, or the whole run as a zip",
];

export function WebApp() {
  return (
    <section className="scroll-mt-5 pt-[90px] pb-20" id="web">
      <PageWidth className="flex flex-col gap-14">
        <SectionHeading className="max-w-[820px] self-center text-center">
          Download instrument runs from your browser
        </SectionHeading>
        <div className="flex flex-col gap-8">
          <ul className="grid gap-x-8 gap-y-5 text-pretty leading-normal min-[601px]:grid-cols-2 min-[1200px]:grid-cols-4">
            {highlights.map((highlight) => (
              <li key={highlight}>{highlight}</li>
            ))}
          </ul>
          <GuideLink href="/docs/browse-runs">Web app guide</GuideLink>
        </div>
        <RunsTable />
      </PageWidth>
    </section>
  );
}
