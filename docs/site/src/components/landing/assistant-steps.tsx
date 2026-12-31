"use client";

import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { HeldSteps } from "./held-steps";
import { PageWidth, TwoColumns } from "./layout-parts";
import { Cells, CHANNELS, TILTED } from "./microscope-channels";
import { assistantRuns, microscopeRun } from "./runs";
import { Scene } from "./scene";
import { StepButton } from "./step-button";

const steps = [
  {
    name: "Ask",
    description:
      "A chat asks for today’s runs on the Hina microscope, beside a list of instrument runs.",
  },
  {
    name: "Find the run",
    description:
      "The assistant finds run 20260315_091522_101, which stands out in the list of runs.",
  },
  {
    name: "Download the files",
    description:
      "The assistant downloads the run. Its Brightfield, FITC, and TRITC images sit one above the other.",
  },
  {
    name: "Run your analysis",
    description:
      "The assistant runs segment_cells.py. The three channels are combined, with an outline around each cell.",
  },
] as const;

// The steps that change a drawing.
const FIND = 1;
const DOWNLOAD = 2;
const ANALYZE = 3;

export function AssistantSteps({ heading }: { heading: ReactNode }) {
  return (
    <HeldSteps
      className="pt-24 moving:data-held:pt-0"
      clearsHeader
      count={steps.length}
      minTime={600}
    >
      {({ showNext, showStep, step }) => (
        <PageWidth
          className="landing-fill-content flex flex-col gap-12 held-narrow:gap-2.5 held:gap-8 held-wide:[zoom:var(--fit)]"
          data-held-content
        >
          {heading}
          <ol className="grid grid-cols-[repeat(auto-fit,minmax(min(200px,100%),1fr))] held-narrow:grid-cols-2 gap-5 held-narrow:gap-x-4 held-narrow:gap-y-0">
            {steps.map(({ name }, index) => (
              <li key={name}>
                <StepButton
                  aria-current={index === step ? "step" : undefined}
                  className="held-narrow:min-h-11 min-h-14 border-white/32 held-narrow:text-[15px] text-lg"
                  current={step}
                  index={index}
                  onClick={() => showStep(index)}
                  onLineEnd={showNext}
                >
                  {name}
                </StepButton>
              </li>
            ))}
          </ol>
          <Scene className="text-base" description={steps[step].description}>
            <TwoColumns className="gap-6 held-narrow:gap-2.5 min-[941px]:gap-6">
              <Chat step={step} />
              <div
                className="@container relative held-narrow:h-[390px] held-narrow:min-h-0 min-h-[520px] overflow-hidden rounded-3xl bg-landing-violet-deep held-narrow:[zoom:var(--fit)]"
                data-held-scene
              >
                <RunList step={step} />
                <ChannelImages step={step} />
              </div>
            </TwoColumns>
          </Scene>
        </PageWidth>
      )}
    </HeldSteps>
  );
}

function Chat({ step }: { step: number }) {
  return (
    // In a narrow held section it is short, and only the newest messages show.
    <div className="flex held-narrow:h-[188px] held-narrow:min-h-0 min-h-[520px] flex-col held-narrow:justify-end gap-3.5 held-narrow:overflow-hidden rounded-3xl border bg-card held-narrow:p-4 p-[26px] held-narrow:text-[14.5px] leading-normal unready:*:invisible held-narrow:*:shrink-0">
      <Question>
        Any runs on the Hina microscope today? Check Data Hub for me.
      </Question>
      <Message shown={step >= FIND}>
        <ToolCall>search_runs</ToolCall>
        <p>
          One run today, {microscopeRun.id}. It has three channels: Brightfield,
          FITC, and TRITC.
        </p>
      </Message>
      <Message shown={step >= DOWNLOAD}>
        <Question>Download it and run our cell segmentation pipeline.</Question>
        <ToolCall>get_run_archive</ToolCall>
      </Message>
      <Message shown={step >= ANALYZE}>
        <ToolCall>python segment_cells.py</ToolCall>
        <p>Segmentation finished. Here are the outlines over the image.</p>
      </Message>
    </div>
  );
}

function Message({ children, shown }: { children: ReactNode; shown: boolean }) {
  return (
    <div
      className={cn(
        "ready:landing-move flex flex-col gap-3",
        !shown && "held-narrow:hidden translate-y-4 opacity-0"
      )}
    >
      {children}
    </div>
  );
}

function Question({ children }: { children: ReactNode }) {
  return (
    <p className="max-w-[88%] self-end rounded-[18px] rounded-br-[4px] bg-[#efefef] px-[17px] py-[13px] dark:bg-[#303030]">
      {children}
    </p>
  );
}

function ToolCall({ children }: { children: ReactNode }) {
  return (
    <span className="self-start rounded-lg border px-3 py-2 font-mono text-[13.5px]">
      {children}
    </span>
  );
}

function RunList({ step }: { step: number }) {
  const found = step >= FIND;
  const shown = step < DOWNLOAD;
  return (
    <div
      className="ready:landing-move unready:invisible absolute top-1/2 left-1/2 -mt-[190px] held-narrow:-mt-[160px] held-narrow:@max-[400px]:-mt-[180px] w-[min(520px,88%)] -translate-x-1/2 rounded-xl border bg-card py-2 text-[14.5px]"
      style={{
        opacity: shown ? 1 : 0,
        transform: shown ? undefined : "translateY(-120px) scale(.8)",
      }}
    >
      <div className="px-5 py-3.5 font-semibold text-base">Instrument runs</div>
      {assistantRuns.map((run) => {
        const highlighted = found && run === microscopeRun;
        return (
          <div
            className={cn(
              "ready:landing-move flex @min-[400px]:flex-row flex-col @min-[400px]:items-center @min-[400px]:justify-between gap-x-4 border-t px-5 held-narrow:@max-[400px]:py-2 py-[15px]",
              highlighted &&
                "scale-107 rounded-xl border-transparent bg-landing-amber text-landing-ink",
              found && !highlighted && "opacity-45"
            )}
            key={run.id}
          >
            <span className="font-medium">{run.instrument}</span>
            <span className="font-mono text-[13px]">{run.id}</span>
          </div>
        );
      })}
    </div>
  );
}

const IMAGE_CLASS =
  "absolute top-1/2 left-1/2 -mt-[170px] -ml-[170px] size-[340px]";

/**
 * Where a channel's image sits: out of sight, then tilted in a stack, then flat
 * on top of the others. `--stack-x` and `--stack-scale` leave room for the
 * labels beside the stack in a narrow panel.
 */
function imageTransform(step: number, index: number) {
  if (step < DOWNLOAD) {
    return "scale(.3)";
  }
  if (step === DOWNLOAD) {
    return `translate(var(--stack-x), calc(${88 - index * 88}px * var(--stack-scale))) ${TILTED} scale(calc(.94 * var(--stack-scale)))`;
  }
  return "scale(1.24)";
}

function ChannelImages({ step }: { step: number }) {
  const stacked = step === DOWNLOAD;
  const outlined = step === ANALYZE;
  return (
    <div className="unready:invisible absolute inset-0 @min-[460px]:scale-100 held-narrow:@min-[460px]:scale-80 held-narrow:scale-74 scale-68 @min-[580px]:[--stack-scale:1] @min-[580px]:[--stack-x:-40px] [--stack-scale:0.68] [--stack-x:-65px]">
      {CHANNELS.map(({ background, layer, name }, index) => (
        <div
          className={cn(
            IMAGE_CLASS,
            "ready:landing-move overflow-hidden rounded-[18px]"
          )}
          key={name}
          style={{
            // Combined, only the bottom channel keeps its background.
            background: stacked || index === 0 ? background : undefined,
            opacity: step >= DOWNLOAD ? 1 : 0,
            transform: imageTransform(step, index),
          }}
        >
          <Cells layer={layer} />
        </div>
      ))}
      {CHANNELS.map(({ name }, index) => (
        <span
          className="ready:landing-move absolute left-[calc(50%_+_var(--stack-x)_+_250px_*_var(--stack-scale))] font-medium text-[15px] text-white"
          key={name}
          style={{
            opacity: stacked ? 1 : 0,
            top: `calc(50% + ${76 - index * 88}px * var(--stack-scale))`,
          }}
        >
          {name}
        </span>
      ))}
      {/* The outlines appear from left to right. The box that crops them and the
          outlines inside it move in opposite directions, so the outlines
          themselves stay in place. */}
      <div
        className={cn(
          IMAGE_CLASS,
          "ready:landing-move scale-124 [clip-path:inset(0)]"
        )}
        style={{ opacity: outlined ? 1 : 0 }}
      >
        <div
          className={cn(
            "size-full moving:overflow-hidden",
            outlined ? "ready:landing-reveal" : "-translate-x-full"
          )}
        >
          <div
            className={cn(
              "relative size-full",
              outlined ? "ready:landing-reveal" : "translate-x-full"
            )}
          >
            <Cells layer="outlines" />
          </div>
        </div>
      </div>
    </div>
  );
}
