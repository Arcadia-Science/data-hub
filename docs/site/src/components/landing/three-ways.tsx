import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { KineticPlate } from "./kinetic-plate";
import { PageWidth, SectionHeading } from "./layout-parts";
import { PlateReplay } from "./plate-replay";
import { kineticRun } from "./runs";

export function ThreeWays() {
  return (
    <section className="pt-[90px] pb-[100px]">
      <PageWidth className="flex flex-col gap-16">
        <SectionHeading className="text-center">
          Open the same run three ways
        </SectionHeading>
        {/* The cards start at different heights once three fit in a row. */}
        <div
          className="grid grid-cols-[repeat(auto-fit,minmax(min(320px,100%),1fr))] items-start gap-5 [--rise:var(--ways,1)]"
          data-scroll="ways"
          suppressHydrationWarning
        >
          {/* Tab scrolls to the first card before it has risen, so it needs more
              room to end up below the header. */}
          <WayCard
            className="landing-rise-[140px] scroll-mt-40! bg-landing-indigo text-white min-[1064px]:mt-14"
            href="#web"
            text="Check a run’s plate maps and images, then download the files you need."
            title="In the browser"
          >
            <div className="absolute top-0 left-[54px] w-[460px] rotate-[-7deg] rounded-2xl bg-card py-4 pr-4 pl-2">
              <PlateReplay>
                <KineticPlate />
              </PlateReplay>
            </div>
          </WayCard>
          <WayCard
            className="landing-rise-[220px] bg-landing-magenta text-white"
            href="#api"
            text="Ask the API for an instrument’s newest run and download it as a zip."
            title="From a script"
          >
            <div className="absolute top-5 left-2.5 w-[520px] rotate-[5deg] whitespace-nowrap rounded-2xl bg-landing-terminal px-6 py-[22px] font-mono text-[#f5f5f5] text-[14.5px] leading-[2]">
              <Request path="/api/v1/instruments" />
              <Request path="…/instruments/{id}/runs" />
              <Request path="…/{id}/runs/{run_id}/download-archive" />
              <div className="text-[#b5b5b5]">{kineticRun.id}.zip</div>
            </div>
          </WayCard>
          <WayCard
            className="landing-rise-[300px] bg-landing-amber text-landing-ink min-[1064px]:mt-28"
            href="#agents"
            text="Ask for a run in a sentence and have the assistant fetch the files."
            title="Through an AI assistant"
          >
            <div className="absolute inset-x-0 top-[22px] flex flex-col gap-3 text-[15.5px] leading-[1.45]">
              <div className="max-w-[280px] self-end rounded-[18px] rounded-br-[4px] bg-landing-ink px-[17px] py-3.5 text-white">
                Which plate reader runs failed last week?
              </div>
              <div className="self-start rounded-xl bg-white px-[15px] py-[11px] font-mono text-[13.5px] text-landing-ink">
                search_runs
              </div>
            </div>
          </WayCard>
        </div>
      </PageWidth>
    </section>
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
        "flex min-h-[440px] flex-col overflow-hidden rounded-[28px] px-[30px] pt-[30px]",
        className
      )}
      data-autoplay
      href={href}
    >
      {/* The minimum height starts every drawing at the same place. Larger text
          pushes the drawing down instead of running under it. */}
      <div className="min-h-[174px] pb-3">
        <h3 className="font-medium text-3xl leading-[1.3] tracking-[-0.035em]">
          {title}
        </h3>
        <p className="max-w-[310px] pt-2.5 text-[16.5px] leading-normal">
          {text}
        </p>
      </div>
      <div
        aria-hidden="true"
        className="app-theme app-drawing relative h-[236px]"
      >
        {children}
      </div>
    </a>
  );
}

function Request({ path }: { path: string }) {
  return (
    <div>
      <span className="text-landing-amber">GET</span> {path}
    </div>
  );
}
