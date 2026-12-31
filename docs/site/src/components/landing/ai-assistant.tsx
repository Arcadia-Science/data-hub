import { AssistantSteps } from "./assistant-steps";
import { GuideLink, PageWidth, SectionHeading } from "./layout-parts";

const highlights = [
  "Connect Claude, Gemini, ChatGPT, or any other MCP client with one URL",
  "Have it comment on a run or claim it as yours",
  "Sign in from the client, so the agent acts with your own permissions",
];

export function AiAssistant() {
  return (
    <section
      className="mx-4 scroll-mt-5 rounded-[40px] bg-landing-violet pb-18 text-white [--focus-ring:#fff]"
      id="agents"
    >
      <AssistantSteps
        heading={
          <SectionHeading>
            Let your agent download and analyze your instrument runs
          </SectionHeading>
        }
      />
      <PageWidth className="flex flex-col gap-12 pt-12">
        <ul className="grid grid-cols-[repeat(auto-fit,minmax(min(280px,100%),1fr))] gap-8 leading-normal">
          {highlights.map((highlight) => (
            <li key={highlight}>{highlight}</li>
          ))}
        </ul>
        <GuideLink href="/docs/mcp">Connect your agent</GuideLink>
      </PageWidth>
    </section>
  );
}
