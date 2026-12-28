import { GuideLink, PageWidth, SectionHeading } from "./layout-parts";
import { type SetupStep, SetupSteps } from "./setup-steps";
import {
  ConfirmInstrumentWindow,
  CreateTokenWindow,
  InitWindow,
  InstallWindow,
  NewRunCard,
  StartWindow,
  StatusBadge,
} from "./setup-windows";

const IN_DATA_HUB = "In Data Hub";
const ON_THE_PC = "On the instrument PC";

const steps: readonly SetupStep[] = [
  {
    name: "Create an access token",
    where: IN_DATA_HUB,
    window: <CreateTokenWindow />,
    status: <StatusBadge status="notRegistered" />,
    description:
      "The Create access token window, with the Watcher preset selected. The instrument is not registered yet.",
  },
  {
    name: "Install the watcher",
    where: ON_THE_PC,
    window: <InstallWindow />,
    status: <StatusBadge status="notRegistered" />,
    description:
      "A terminal installing data-hub-watcher with uv. The instrument is not registered yet.",
  },
  {
    name: "Answer the setup questions",
    where: ON_THE_PC,
    window: <InitWindow />,
    status: <StatusBadge status="pending" />,
    description:
      "A terminal running data-hub-watcher init, which asks for the watch directory, file patterns, and upload mode. The instrument is Pending.",
  },
  {
    name: "Confirm the instrument",
    where: IN_DATA_HUB,
    window: <ConfirmInstrumentWindow />,
    status: <StatusBadge status="connecting" />,
    description:
      "The window for confirming an instrument, with its watch folder, file patterns, upload mode, and type. The instrument is Connecting.",
  },
  {
    name: "Start the watcher",
    where: ON_THE_PC,
    window: <StartWindow />,
    status: <StatusBadge status="online" />,
    description:
      "A terminal installing and starting the watcher service. The instrument is Online, and a new run has arrived.",
  },
];

export function Setup() {
  return (
    <section className="scroll-mt-10 pt-[70px] pb-20" id="setup">
      <PageWidth>
        <SetupSteps
          guide={
            <GuideLink href="/docs/set-up-an-instrument">Setup guide</GuideLink>
          }
          heading={<SectionHeading>Set up an instrument</SectionHeading>}
          instrument="SpectraMax iD5 Plate Reader"
          newRun={<NewRunCard />}
          steps={steps}
        />
      </PageWidth>
    </section>
  );
}
