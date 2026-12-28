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
      className="mx-4 scroll-mt-5 rounded-[40px] bg-landing-violet pt-24 pb-18 text-white [--focus-ring:#fff]"
      id="agents"
    >
      <PageWidth className="flex flex-col gap-12">
        <SectionHeading className="max-w-[800px]">
          Ask an AI assistant about your runs
        </SectionHeading>
        <AssistantSteps />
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
