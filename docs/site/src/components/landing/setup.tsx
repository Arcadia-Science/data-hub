import {
  CenteredLinkTarget,
  GuideLink,
  PageSection,
  SectionHeading,
} from "./layout-parts";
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

const steps: readonly SetupStep[] = [
  {
    name: "Create an access token",
    window: <CreateTokenWindow />,
    status: <StatusBadge status="notRegistered" />,
    description:
      "The Create access token window, with the Watcher preset selected. The instrument is not registered yet.",
  },
  {
    name: "Install the watcher service",
    window: <InstallWindow />,
    status: <StatusBadge status="notRegistered" />,
    description:
      "A terminal installing data-hub-watcher with uv. The instrument is not registered yet.",
  },
  {
    name: "Tell it which folder to watch",
    window: <InitWindow />,
    status: <StatusBadge status="pending" />,
    description:
      "A terminal running data-hub-watcher init, which asks for the watch directory, file patterns, and upload mode. The instrument is Pending.",
  },
  {
    name: "Confirm it in the web app",
    window: <ConfirmInstrumentWindow />,
    status: <StatusBadge status="connecting" />,
    description:
      "The window for confirming an instrument, with its watch folder, file patterns, upload mode, and type. The instrument is Connecting.",
  },
  {
    name: "Start the watcher",
    window: <StartWindow />,
    status: <StatusBadge status="online" />,
    description:
      "A terminal installing and starting the watcher service. The instrument is Online, and a new run has arrived.",
  },
];

export function Setup() {
  return (
    <PageSection className="min-[941px]:pt-[70px] min-[941px]:pb-20">
      <div className="relative">
        <CenteredLinkTarget id="setup" />
        <SetupSteps
          guide={
            <GuideLink href="/docs/set-up-an-instrument">Setup guide</GuideLink>
          }
          heading={
            <SectionHeading>
              Get an instrument online in five steps
            </SectionHeading>
          }
          instrument="SpectraMax iD5 Plate Reader"
          newRun={<NewRunCard />}
          steps={steps}
        />
      </div>
    </PageSection>
  );
}
