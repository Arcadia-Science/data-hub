import {
  GuideLink,
  PageSection,
  PageWidth,
  SectionHeading,
} from "./layout-parts";
import { RunsTable } from "./runs-table";

export function WebApp() {
  return (
    // A link to it ends up with 40 px above its content.
    <PageSection
      className="-scroll-mt-4 min-[601px]:-scroll-mt-8 min-[941px]:-scroll-mt-[50px] min-[941px]:pb-20"
      id="web"
    >
      <PageWidth className="flex flex-col gap-6">
        <div className="flex flex-col items-center gap-6 text-center">
          <SectionHeading className="max-w-[820px]">
            Preview any instrument run from your browser
          </SectionHeading>
          <div className="flex flex-col items-center gap-2">
            <p className="max-w-[700px] text-balance text-[19px] text-fd-muted-foreground leading-normal">
              Filter runs by instrument, date, or who ran them. Open one to see
              its results on the page and download the raw data.
            </p>
            <GuideLink className="self-center" href="/docs/browse-runs">
              Web app guide
            </GuideLink>
          </div>
        </div>
        {/* Up to 1152 px it reaches into the page's margins, so that the table keeps
            the room it needs to show every column. */}
        <div className="-mx-2.5 rounded-[28px] bg-fd-muted p-4 min-[1152px]:mx-auto min-[601px]:-mx-5 min-[1152px]:w-full min-[1152px]:max-w-[1120px] min-[1152px]:rounded-[40px] min-[1152px]:p-12 min-[601px]:p-5 dark:bg-fd-card">
          <RunsTable />
        </div>
      </PageWidth>
    </PageSection>
  );
}
