import { GuideLink, PageWidth, SectionHeading } from "./layout-parts";
import { RunsTable } from "./runs-table";

export function WebApp() {
  return (
    <section className="scroll-mt-5 pt-[90px] pb-20" id="web">
      <PageWidth className="flex flex-col gap-14">
        <SectionHeading className="max-w-[820px] self-center text-center">
          Find a run and read its results in your browser
        </SectionHeading>
        <div className="flex flex-col items-center gap-3 text-center">
          <p className="max-w-[700px] text-balance text-[19px] text-fd-muted-foreground leading-normal">
            Filter by instrument, date, or who ran it. Plate maps, melting
            curves, and microscope images open right in the page, and files from
            any other instrument are there to download.
          </p>
          <GuideLink className="self-center" href="/docs/browse-runs">
            Web app guide
          </GuideLink>
        </div>
        <RunsTable />
      </PageWidth>
    </section>
  );
}
