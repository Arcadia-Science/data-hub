import { FileSpreadsheet, FileText } from "lucide-react";
import { type CSSProperties, Fragment } from "react";
import { PageWidth } from "./layout-parts";
import { Scene } from "./scene";

const STATEMENT =
  "A small service on each lab PC watches for new files during data acquisition. It waits for the instrument to finish writing each one before uploading the file to its run.";

// `x`, `y` and `turn` are where a file starts, away from its place in the run.
const RUNS = [
  {
    id: "RUN001",
    files: [
      { name: "quant.csv", x: "320px", y: "120px", turn: "-14deg" },
      { name: "melt.csv", x: "520px", y: "-40px", turn: "11deg" },
      { name: "report.pdf", x: "120px", y: "60px", turn: "-7deg" },
    ],
  },
  {
    id: "RUN002",
    files: [
      { name: "quant.csv", x: "-210px", y: "90px", turn: "16deg" },
      { name: "melt.csv", x: "180px", y: "-70px", turn: "-19deg" },
      { name: "report.pdf", x: "-90px", y: "40px", turn: "8deg" },
    ],
  },
  {
    id: "RUN003",
    files: [
      { name: "quant.csv", x: "-460px", y: "110px", turn: "-12deg" },
      { name: "melt.csv", x: "-240px", y: "-60px", turn: "15deg" },
      { name: "report.pdf", x: "-520px", y: "10px", turn: "-9deg" },
    ],
  },
];

export function FileSorting() {
  return (
    // Its rounded top corners are drawn over the blue of the opening scene. With
    // motion that blue goes on for 40 px below the scene. Without it, the section
    // moves up over the scene instead, where there is room below the run page.
    <section className="relative z-2 -mt-10 moving:mt-0 rounded-t-[40px] bg-fd-background pt-20 pb-14 min-[601px]:pt-24 min-[941px]:pt-[130px] min-[601px]:pb-18 min-[941px]:pb-[110px]">
      <PageWidth className="flex flex-col gap-10 min-[601px]:gap-12 min-[941px]:gap-18">
        <h2
          className="landing-play-[2200ms] max-w-[1160px] font-medium text-[clamp(34px,4.2vw,60px)] leading-[1.1] tracking-[-0.045em] [--play-ease:linear]"
          data-plays="0.8"
          suppressHydrationWarning
        >
          {/* With motion, the text is drawn word by word instead. */}
          <span className="moving:sr-only">{STATEMENT}</span>
          <span aria-hidden="true" className="moving:inline hidden">
            <FillingText>{STATEMENT}</FillingText>
          </span>
        </h2>
        <Scene
          className="landing-play-[1800ms] grid grid-cols-[repeat(auto-fit,minmax(min(300px,100%),1fr))] gap-5"
          data-plays="0.8"
          data-replays
          description="Nine files sorted into the runs RUN001, RUN002, and RUN003. Each run has a quant.csv, a melt.csv, and a report.pdf file."
        >
          {RUNS.map(({ files, id }, run) => (
            <div className="relative flex flex-col gap-2.5 p-[22px]" key={id}>
              <div className="absolute inset-0 rounded-[18px] bg-fd-muted moving:opacity-(--played) dark:bg-fd-card" />
              <div className="relative flex items-center justify-between pb-2 moving:opacity-(--played)">
                <span className="font-medium font-mono text-xl leading-[1.3]">
                  {id}
                </span>
                <span className="text-foreground/70 text-sm">3 files</span>
              </div>
              {files.map(({ name, turn, x, y }, index) => (
                <div
                  className="landing-shadow landing-file relative flex items-center gap-2.5 rounded-xl border bg-card px-4 py-[13px] font-mono text-[14.5px] leading-[1.3]"
                  key={name}
                  style={
                    {
                      "--order": run * files.length + index,
                      "--turn": turn,
                      "--x": x,
                      "--y": y,
                    } as CSSProperties
                  }
                >
                  <FileTypeIcon name={name} />
                  {id}_{name}
                </div>
              ))}
            </div>
          ))}
        </Scene>
      </PageWidth>
    </section>
  );
}

/**
 * A spreadsheet for a CSV file, as in the web app's search results, and a page
 * of text for a PDF.
 */
function FileTypeIcon({ name }: { name: string }) {
  const Icon = name.endsWith(".csv") ? FileSpreadsheet : FileText;
  return <Icon className="size-[18px] shrink-0 text-muted-foreground" />;
}

/** Text whose words turn from gray to full color in reading order. */
function FillingText({ children }: { children: string }) {
  let start = 0;
  return children.split(" ").map((word) => {
    // Shares of the whole text, so a long word takes longer than a short one.
    const style = {
      "--length": word.length / children.length,
      "--start": start / children.length,
    } as CSSProperties;
    start += word.length + 1;
    return (
      <Fragment key={start}>
        <span className="landing-word" style={style}>
          {word}
        </span>{" "}
      </Fragment>
    );
  });
}
