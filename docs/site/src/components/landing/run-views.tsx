"use client";

import { type ReactNode, useState } from "react";
import { cn } from "@/lib/cn";
import { Scene } from "./scene";
import { StepButton } from "./step-button";

export interface RunView {
  /** What the drawing shows, for screen readers. */
  description: string;
  drawing: ReactNode;
  instrument: string;
  /** The tab's label. */
  name: string;
  runId: string;
}

export function RunViews({ views }: { views: readonly RunView[] }) {
  const [selected, setSelected] = useState(0);

  return (
    <div className="flex min-w-0 flex-col gap-[22px] rounded-[28px] bg-fd-muted p-7 dark:bg-fd-card">
      {/* The views share one grid cell, so the panel is as tall as the tallest
          and doesn't change size with the view. */}
      <Scene
        className="grid min-h-[400px] grid-cols-[minmax(0,1fr)]"
        description={views[selected].description}
      >
        {views.map(({ drawing, instrument, name, runId }, index) => (
          <div
            className={cn(
              "col-start-1 row-start-1 flex flex-col gap-[18px]",
              index !== selected && "opacity-0"
            )}
            key={name}
          >
            <div>
              <div className="font-medium text-[22px] leading-[1.3] tracking-[-0.03em]">
                {instrument}
              </div>
              <div className="pt-1.5 font-mono text-[13.5px] text-foreground/70 leading-[1.3]">
                {runId}
              </div>
            </div>
            {drawing}
          </div>
        ))}
      </Scene>
      <div className="grid grid-cols-3 gap-3.5">
        {views.map(({ name }, index) => (
          <StepButton
            aria-pressed={index === selected}
            className="min-h-12 text-[15px] leading-[1.3]"
            key={name}
            onClick={() => setSelected(index)}
            selected={index === selected}
          >
            {name}
          </StepButton>
        ))}
      </div>
    </div>
  );
}
