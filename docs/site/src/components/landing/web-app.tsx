import { KineticPlate } from "./kinetic-plate";
import {
  GuideLink,
  PageWidth,
  SectionHeading,
  TwoColumns,
} from "./layout-parts";
import { MeltingCurves } from "./melting-curves";
import { Cells, CHANNELS, TILTED } from "./microscope-channels";
import { PlateReplay } from "./plate-replay";
import { type RunView, RunViews } from "./run-views";
import { kineticRun, microscopeRun, qpcrRun } from "./runs";
import { RunsTable } from "./runs-table";

const views: readonly RunView[] = [
  {
    name: "Plate maps",
    instrument: "SpectraMax iD5 Plate Reader",
    runId: kineticRun.id,
    description: "A 96-well plate map, colored by absorbance.",
    drawing: (
      <div className="rounded-xl border bg-card py-4 pr-4 pl-1 dark:bg-muted">
        <PlateReplay>
          <KineticPlate />
        </PlateReplay>
      </div>
    ),
  },
  {
    name: "Melting curves",
    instrument: "Azure Cielo qPCR",
    runId: qpcrRun.id,
    description:
      "Melting curves for 24 wells of a qPCR plate, with the melt curve and its derivative in each well.",
    drawing: (
      <div className="rounded-xl border bg-card p-4 dark:bg-muted">
        <MeltingCurves />
      </div>
    ),
  },
  {
    name: "Microscope images",
    instrument: "Hina Microscope",
    runId: microscopeRun.id,
    description:
      "The Brightfield, FITC, and TRITC channels of a microscope image, one above the other.",
    drawing: <ChannelStack />,
  },
];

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
        <TwoColumns className="gap-5 min-[941px]:gap-5">
          <RunViews views={views} />
          <RunsTable />
        </TwoColumns>
        <ul className="grid grid-cols-[repeat(auto-fit,minmax(min(250px,100%),1fr))] gap-8 leading-normal">
          {highlights.map((highlight) => (
            <li key={highlight}>{highlight}</li>
          ))}
        </ul>
        <GuideLink href="/docs/browse-runs">Web app guide</GuideLink>
      </PageWidth>
    </section>
  );
}

function ChannelStack() {
  return (
    <div className="relative min-h-[330px] flex-1">
      {CHANNELS.map(({ background, layer, name }, index) => (
        <div
          className="absolute top-1/2 left-1/2 -mt-[145px] -ml-[145px] size-[290px] overflow-hidden rounded-[14px]"
          key={name}
          style={{
            background,
            transform: `translateY(${62 - index * 62}px) ${TILTED} scale(.86)`,
          }}
        >
          <Cells layer={layer} />
        </div>
      ))}
    </div>
  );
}
