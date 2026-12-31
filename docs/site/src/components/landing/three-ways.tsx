import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { ChatReplay } from "./chat-replay";
import { KineticPlate } from "./kinetic-plate";
import { PageSection, PageWidth, SectionHeading } from "./layout-parts";
import { PlateReplay } from "./plate-replay";
import { kineticRun } from "./runs";

export function ThreeWays() {
  return (
    <PageSection className="min-[941px]:pb-[100px]">
      <PageWidth className="flex flex-col gap-10 min-[601px]:gap-12 min-[941px]:gap-16">
        <SectionHeading className="text-center">
          Open your runs three ways
        </SectionHeading>
        {/* From 1064 px up the cards are in a row and start at different
            heights: the second is 56 px above the first, and the third 56 px
            below it. In a narrower window they are in a column, moved sideways
            by `--offset` in the same way: the second to the left, and the third
            to the right. On a phone they fill the column, with no offset.
            From 861 px up, a card in the column has its drawing next to its
            text instead of below it. */}
        <div
          className="grid grid-cols-[minmax(0,1fr)] justify-items-center gap-5 [--offset:0px] min-[601px]:[--offset:56px] min-[1064px]:grid-cols-3 min-[1064px]:items-start min-[1064px]:justify-items-stretch"
        >
          {/* Tab scrolls to the first card before it has risen, so it needs more
              room to end up below the header. */}
          <WayCard
            className="landing-rise-[140px] scroll-mt-40! bg-landing-indigo text-white min-[1064px]:mt-14"
            href="#web"
            text="Check a run’s plate maps and images, then download the files you need."
            title="In the browser"
          >
            <div className="absolute top-0 left-[54px] w-[max(460px,100%)] rotate-[-7deg] rounded-2xl bg-card py-4 pr-4 pl-2">
              <PlateReplay>
                <KineticPlate />
              </PlateReplay>
            </div>
          </WayCard>
          <WayCard
            className="landing-rise-[220px] -left-(--offset) bg-landing-amber text-landing-ink min-[1064px]:left-0"
            href="#agents"
            text="Ask how yesterday’s runs went, or have the agent download one for you."
            title="Through an AI agent"
          >
            <ChatReplay />
          </WayCard>
          <WayCard
            className="landing-rise-[300px] left-(--offset) bg-landing-magenta text-white min-[1064px]:left-0 min-[1064px]:mt-28"
            href="#api"
            text="Ask the API for an instrument’s newest run and download it as a zip."
            title="From a script"
          >
            <div className="absolute top-5 min-[861px]:max-[1064px]:top-1/2 left-2.5 min-[861px]:max-[1064px]:-translate-y-1/2 w-[max(520px,100%_+_40px)] rotate-[5deg] whitespace-nowrap rounded-2xl bg-landing-terminal px-6 py-[22px] font-mono text-[#f5f5f5] text-[14.5px] leading-[2]">
              {/* The main steps of the script in `script-replay.tsx`, for one
                  instrument, and what that script prints. `url` is the
                  instrument's address. */}
              <div>
                runs = session.get(
                <PythonString>{'f"{url}/runs"'}</PythonString>).json()
              </div>
              <div>
                run_id = runs[<PythonString>"data"</PythonString>][0][
                <PythonString>"run_id"</PythonString>]
              </div>
              <div>
                session.get(
                <PythonString>
                  {'f"{url}/runs/{run_id}/download-archive"'}
                </PythonString>
                )
              </div>
              <div className="text-[#b5b5b5]">Saved {kineticRun.id}.zip</div>
            </div>
          </WayCard>
        </div>
      </PageWidth>
    </PageSection>
  );
}

/** Links to a section further down. `children` is a drawing, for looks only. */
function WayCard({
  children,
  className,
  href,
  text,
  title,
}: {
  children: ReactNode;
  className: string;
  href: string;
  text: string;
  title: string;
}) {
  return (
    <a
      className={cn(
        "landing-play-[1000ms] relative flex min-h-[456px] w-[calc(100%_-_2*var(--offset))] flex-col overflow-hidden rounded-[28px] px-[30px] pt-[30px] min-[861px]:max-[1064px]:min-h-[330px] min-[861px]:max-[1064px]:flex-row min-[861px]:max-[1064px]:gap-6 min-[1064px]:w-auto [--play-ease:var(--ease-landing)]",
        className
      )}
      data-autoplay
      data-plays="0.9"
      href={href}
      // The inline script can start it before React does.
      suppressHydrationWarning
    >
      {/* The minimum height starts every drawing at the same place. Larger text
          pushes the drawing down instead of running under it. */}
      <div className="min-h-[174px] min-[861px]:max-[1064px]:w-[320px] shrink-0 pb-3">
        <h3 className="font-medium text-3xl leading-[1.3] tracking-[-0.035em]">
          {title}
        </h3>
        <p className="max-w-[310px] pt-2.5 text-[16.5px] leading-normal">
          {text}
        </p>
      </div>
      <div
        aria-hidden="true"
        className="app-theme app-drawing relative min-h-[252px] min-[861px]:max-[1064px]:flex-1"
      >
        {children}
      </div>
    </a>
  );
}

function PythonString({ children }: { children: string }) {
  return <span className="text-landing-amber">{children}</span>;
}
