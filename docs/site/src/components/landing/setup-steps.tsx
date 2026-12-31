"use client";

import { Check } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { PageWidth, TwoColumns } from "./layout-parts";
import { Scene } from "./scene";
import { StepButton } from "./step-button";
import { StepPlayer } from "./step-player";

export interface SetupStep {
  /** What the drawing shows, for screen readers. */
  description: string;
  name: string;
  /** The instrument's status badge, under the window. */
  status: ReactNode;
  window: ReactNode;
}

/**
 * Where a step's window sits: the current one in front, the two before it
 * behind and a little higher, and later ones out of sight below.
 */
function windowStyle(offset: number) {
  if (offset > 0) {
    return {
      opacity: 0,
      transform: "translateY(90px) scale(1.04)",
      zIndex: 11,
    };
  }
  return {
    opacity: offset < -2 ? 0 : 1,
    transform: `translateY(${offset * 26}px) scale(${1 + offset * 0.06})`,
    zIndex: 10 + offset,
  };
}

/**
 * How the check mark of a step looks. It takes up room before the step is done
 * too, so the name next to it never moves.
 */
function checkClass(index: number, step: number, lastStep: number) {
  if (index < step) {
    return "opacity-100";
  }
  return index === step && step === lastStep
    ? "landing-last-check"
    : "opacity-0";
}

export function SetupSteps({
  guide,
  heading,
  instrument,
  newRun,
  steps,
}: {
  guide: ReactNode;
  heading: ReactNode;
  instrument: string;
  /** A card that arrives on the last step. */
  newRun: ReactNode;
  steps: readonly SetupStep[];
}) {
  const lastStep = steps.length - 1;

  return (
    <StepPlayer className="pt-[70px] pb-20" count={steps.length}>
      {({ showNext, showStep, step }) => (
        <PageWidth>
          <TwoColumns className="items-center narrow:gap-3.5">
            <div className="flex flex-col gap-9 narrow:gap-2.5">
              {heading}
              <ol>
                {steps.map(({ name }, index) => (
                  <li key={name}>
                    <StepButton
                      aria-current={index === step ? "step" : undefined}
                      className="grid narrow:min-h-11 min-h-16 grid-cols-[minmax(0,1fr)_auto] items-center gap-4 narrow:py-1 py-3.5"
                      current={step}
                      index={index}
                      onClick={() => showStep(index)}
                      onLineEnd={showNext}
                    >
                      <span
                        className={cn(
                          "text-[19px] unready:text-fd-muted-foreground tracking-[-0.02em] ready:transition-colors",
                          index > step && "text-fd-muted-foreground"
                        )}
                      >
                        {name}
                      </span>
                      <Check
                        className={`unready:invisible size-5 ready:transition-opacity ${checkClass(index, step, lastStep)}`}
                      />
                    </StepButton>
                  </li>
                ))}
              </ol>
              {guide}
            </div>
            <Scene
              className="relative h-[600px] narrow:h-[464px] overflow-hidden narrow:rounded-[28px] rounded-[32px] bg-landing-amber"
              data-steps-drawing
              description={steps[step].description}
            >
              {steps.map(({ name, window }, index) => (
                <div
                  className="unready:invisible absolute narrow:top-[42px] top-[108px] left-1/2 h-[332px] narrow:h-[340px] w-[min(560px,88%)] -translate-x-1/2 ready:[transition:transform_700ms_var(--ease-landing),opacity_160ms]"
                  key={name}
                  style={windowStyle(index - step)}
                >
                  {window}
                </div>
              ))}
              <div
                className="ready:landing-move unready:invisible absolute narrow:top-[240px] top-[312px] left-1/2 z-15 w-[min(440px,80%)] -translate-x-1/2"
                style={{
                  opacity: step === lastStep ? 1 : 0,
                  transform: step === lastStep ? undefined : "translateY(40px)",
                  // The run arrives after the last window is in place.
                  transitionDelay: step === lastStep ? "700ms" : undefined,
                }}
              >
                {newRun}
              </div>
              <div className="landing-shadow absolute narrow:inset-x-3 inset-x-7 bottom-7 narrow:bottom-4 z-20 flex flex-wrap narrow:flex-nowrap items-center justify-between gap-3 narrow:gap-2 rounded-xl border bg-card narrow:p-3 px-5 py-[18px]">
                <span className="narrow:truncate font-medium narrow:text-sm">
                  {instrument}
                </span>
                <span className="unready:invisible flex">
                  {steps[step].status}
                </span>
              </div>
            </Scene>
          </TwoColumns>
        </PageWidth>
      )}
    </StepPlayer>
  );
}
