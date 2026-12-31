import { AssistantSteps } from "./assistant-steps";
import { GuideLink, PageWidth, SectionHeading } from "./layout-parts";

const highlights = [
  "Connect Claude Code, Claude Desktop, or Cursor by pasting one URL",
  "Ask which runs failed last week, then pull the files you need",
  "Sign in from the client, so the assistant acts with your own permissions",
];

export function AiAssistant() {
  return (
    <section
      className="landing-fill mx-4 scroll-mt-5 rounded-[40px] bg-landing-violet pb-18 text-white [--focus-ring:#fff] moving:has-data-held:scroll-mt-0"
      data-scroll="fill"
      id="agents"
      suppressHydrationWarning
    >
      <AssistantSteps
        heading={
          <SectionHeading className="held:max-w-none max-w-[800px]">
            Ask an AI assistant about your runs
          </SectionHeading>
        }
      />
      <PageWidth className="landing-fill-content flex flex-col gap-12 pt-12 moving:[[data-held]+&]:pt-4">
        <ul className="grid grid-cols-[repeat(auto-fit,minmax(min(280px,100%),1fr))] gap-8 leading-normal">
          {highlights.map((highlight) => (
            <li key={highlight}>{highlight}</li>
          ))}
        </ul>
        <GuideLink href="/docs/mcp">MCP setup</GuideLink>
      </PageWidth>
    </section>
  );
}
