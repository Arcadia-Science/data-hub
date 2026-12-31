import { AssistantSteps } from "./assistant-steps";
import { GuideLink, PageWidth, SectionHeading } from "./layout-parts";

const highlights = [
  "Connect Claude Code, Claude Desktop, or Cursor with one URL",
  "Ask which runs failed last week, then pull the files you need",
  "Sign in from the client, so the agent acts with your own permissions",
];

export function AiAssistant() {
  return (
    <section
      className="landing-fill mx-4 rounded-[40px] bg-landing-violet text-white [--focus-ring:#fff]"
      data-header-color="var(--color-landing-violet)"
      data-scroll="fill"
      suppressHydrationWarning
    >
      {/* A link to the section goes to its content, past the room above it. */}
      <div className="scroll-mt-5 moving:scroll-mt-0 pb-18" id="agents">
        <AssistantSteps
          heading={
            <SectionHeading>
              Let your agent fetch and analyze any run
            </SectionHeading>
          }
        />
        <PageWidth className="landing-fill-content flex flex-col gap-12 pt-12">
          <ul className="grid grid-cols-[repeat(auto-fit,minmax(min(280px,100%),1fr))] gap-8 leading-normal">
            {highlights.map((highlight) => (
              <li key={highlight}>{highlight}</li>
            ))}
          </ul>
          <GuideLink href="/docs/mcp">Connect your agent</GuideLink>
        </PageWidth>
      </div>
    </section>
  );
}
