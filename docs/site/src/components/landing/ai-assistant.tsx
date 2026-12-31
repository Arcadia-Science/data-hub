import { AssistantSteps } from "./assistant-steps";
import { GuideLink, SectionHeading } from "./layout-parts";

const highlights = [
  "Connect Claude, Gemini, ChatGPT, or any other MCP client with one URL",
  "Have it comment on a run or claim it as yours",
  "Sign in from the client, so the agent acts with your own permissions",
];

export function AiAssistant() {
  return (
    <section
      className="mx-[5%] scroll-mt-5 rounded-[40px] bg-landing-violet p-6 text-white [--focus-ring:#fff] min-[601px]:p-12"
      id="agents"
    >
      <AssistantSteps
        heading={
          <SectionHeading>
            Let your agent download and analyze your instrument runs
          </SectionHeading>
        }
      />
      <div className="flex flex-col gap-6 pt-12">
        <ul className="grid grid-cols-[repeat(auto-fit,minmax(min(280px,100%),1fr))] gap-8 leading-normal">
          {highlights.map((highlight) => (
            <li key={highlight}>{highlight}</li>
          ))}
        </ul>
        {/* Its tap area is 10 px taller than its text on each side, which would
            add to the card's padding. */}
        <GuideLink className="-mb-2.5" href="/docs/mcp">
          Connect your agent
        </GuideLink>
      </div>
    </section>
  );
}
