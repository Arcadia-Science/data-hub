"use client";

import { type ReactNode, useState } from "react";
import { TwoColumns } from "./layout-parts";
import { Scene } from "./scene";
import { StepButton } from "./step-button";

export interface SetupStep {
  /** What the drawing shows, for screen readers. */
  description: string;
  name: string;
  /** The instrument's status badge, under the window. */
  status: ReactNode;
  /** Where the step happens. */
  where: string;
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
  // Starts on the last step, so the page looks finished without JavaScript.
  const lastStep = steps.length - 1;
  const [step, setStep] = useState(lastStep);

  return (
    <TwoColumns className="items-center">
      <div className="flex flex-col gap-9">
        {heading}
        <ol>
          {steps.map(({ name, where }, index) => (
            <li key={name}>
              <StepButton
                aria-current={index === step ? "step" : undefined}
                className="grid min-h-16 grid-cols-[minmax(0,1fr)_auto] items-center gap-4 py-3.5"
                onClick={() => setStep(index)}
                selected={index === step}
              >
                <span
                  className={`text-[19px] tracking-[-0.02em] ${index === step ? "" : "text-fd-muted-foreground"}`}
                >
                  {name}
                </span>
                <span className="font-normal text-fd-muted-foreground text-sm">
                  {where}
                </span>
              </StepButton>
            </li>
          ))}
        </ol>
        {guide}
      </div>
      <Scene
        className="relative h-[600px] overflow-hidden rounded-[32px] bg-landing-amber"
        description={steps[step].description}
      >
        {steps.map(({ name, window }, index) => (
          <div
            className="absolute top-[108px] left-1/2 h-[332px] w-[min(560px,88%)] -translate-x-1/2"
            key={name}
            style={windowStyle(index - step)}
          >
            {window}
          </div>
        ))}
        <div
          className="absolute top-[312px] left-1/2 z-15 w-[min(440px,80%)] -translate-x-1/2"
          style={{
            opacity: step === lastStep ? 1 : 0,
            transform: step === lastStep ? undefined : "translateY(40px)",
          }}
        >
          {newRun}
        </div>
        <div className="landing-shadow absolute inset-x-7 bottom-7 z-20 flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card px-5 py-[18px]">
          <span className="font-medium">{instrument}</span>
          {steps[step].status}
        </div>
      </Scene>
    </TwoColumns>
  );
}
