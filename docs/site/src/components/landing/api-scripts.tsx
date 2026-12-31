import {
  GuideLink,
  PageWidth,
  SectionHeading,
  TwoColumns,
} from "./layout-parts";
import { ScriptReplay } from "./script-replay";

const highlights = [
  "Authenticate with a token an admin creates in the app, limited to the scopes it needs",
  "List instruments, runs, and files, and filter runs the way the app does",
  "Put a script on a schedule and last night’s plates are counted before you get in",
];

export function ApiScripts() {
  return (
    <section className="scroll-mt-5 py-[90px]" id="api">
      <PageWidth>
        <TwoColumns className="items-center">
          <div className="flex flex-col gap-8">
            <SectionHeading>
              Pull runs into your own analysis scripts
            </SectionHeading>
            <ul className="text-[16.5px] leading-normal">
              {highlights.map((highlight) => (
                <li className="border-t py-4" key={highlight}>
                  {highlight}
                </li>
              ))}
            </ul>
            <GuideLink href="/docs/api">API reference</GuideLink>
          </div>
          <ScriptReplay />
        </TwoColumns>
      </PageWidth>
    </section>
  );
}
