import { PageWidth } from "./layout-parts";
import { Scene } from "./scene";

const RUNS = ["RUN001", "RUN002", "RUN003"];
const FILES = ["quant.csv", "melt.csv", "report.pdf"];

export function FileSorting() {
  return (
    // Overlaps the end of the opening scene with its rounded top corners.
    <section className="relative z-2 -mt-10 rounded-t-[40px] bg-fd-background pt-[130px] pb-[110px]">
      <PageWidth className="flex flex-col gap-18">
        <h2 className="max-w-[1160px] font-medium text-[clamp(32px,4.6vw,66px)] leading-[1.1] tracking-[-0.045em]">
          A small program on each instrument PC uploads new files as they appear
          and groups them into runs.
        </h2>
        <Scene
          className="grid grid-cols-[repeat(auto-fit,minmax(min(300px,100%),1fr))] gap-5"
          description="Nine files sorted into the runs RUN001, RUN002, and RUN003. Each run has a quant.csv, a melt.csv, and a report.pdf file."
        >
          {RUNS.map((run) => (
            <div className="relative flex flex-col gap-2.5 p-[22px]" key={run}>
              <div className="absolute inset-0 rounded-[18px] bg-fd-muted dark:bg-fd-card" />
              <div className="relative flex items-center justify-between pb-2">
                <span className="font-medium font-mono text-xl leading-[1.3]">
                  {run}
                </span>
                <span className="text-foreground/70 text-sm">3 files</span>
              </div>
              {FILES.map((file) => (
                <div
                  className="landing-shadow relative rounded-xl border bg-card px-4 py-[13px] font-mono text-[14.5px] leading-[1.3]"
                  key={file}
                >
                  {run}_{file}
                </div>
              ))}
            </div>
          ))}
        </Scene>
      </PageWidth>
    </section>
  );
}
