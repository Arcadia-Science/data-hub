import {
  GuideLink,
  PageSection,
  PageWidth,
  SectionHeading,
} from "./layout-parts";
import { RunsTable } from "./runs-table";

export function WebApp() {
  return (
    <PageSection className="min-[941px]:pb-20" id="web">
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
        <RunsTable />
      </PageWidth>
    </PageSection>
  );
}
