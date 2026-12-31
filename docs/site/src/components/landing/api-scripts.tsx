import {
  CenteredLinkTarget,
  GuideLink,
  PageSection,
  PageWidth,
  SectionHeading,
  TwoColumns,
} from "./layout-parts";
import { ScriptReplay } from "./script-replay";

const highlights = [
  "Get a token from an admin that allows only what your pipeline needs",
  "Find runs with the same filters the web app uses",
  "Run it on a schedule, and last night’s data is analyzed before you get in",
];

export function ApiScripts() {
  return (
    <PageSection>
      <PageWidth className="relative">
        <CenteredLinkTarget id="api" />
        <TwoColumns className="items-center">
          <div className="flex flex-col gap-8">
            <SectionHeading>
              Let your pipeline pick up every new instrument run
            </SectionHeading>
            <ul className="leading-normal">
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
    </PageSection>
  );
}
