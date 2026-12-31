"use client";

import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { watchInMiddle } from "./autoplay";
import { whileMotionAllowed } from "./motion-setting";

export interface StepControls {
  /** Shows the next step. After the last one, the steps stop. */
  showNext: () => void;
  /** Shows a step that the reader picked, and stops there. */
  showStep: (step: number) => void;
  step: number;
}

/**
 * A section with steps. With motion the steps follow each other by themselves,
 * once the reader has scrolled to the drawing. They stop after the last one, or
 * when the reader picks one, and wait while the drawing is out of view.
 *
 * `children` draws the content for a step. In it, `data-steps-drawing` marks the
 * drawing.
 */
export function StepPlayer({
  children,
  className,
  count,
}: {
  children: (controls: StepControls) => ReactNode;
  className?: string;
  /** The number of steps. */
  count: number;
}) {
  const section = useRef<HTMLDivElement>(null);
  // Starts on the last step, so the page looks finished without JavaScript.
  const [step, setStep] = useState(count - 1);
  const [isPlaying, setIsPlaying] = useState(true);

  useLayoutEffect(() => {
    const element = section.current;
    const drawing = element?.querySelector("[data-steps-drawing]");
    if (!(element && drawing)) {
      return;
    }
    return whileMotionAllowed(
      () => {
        setStep(0);
        setIsPlaying(true);
        // One frame after the first step is drawn, so it isn't animated.
        let frame = requestAnimationFrame(() => {
          frame = requestAnimationFrame(() => {
            element.toggleAttribute("data-ready", true);
          });
        });
        const stopWatching = watchInMiddle(drawing, (isInMiddle) => {
          element.toggleAttribute("data-on-screen", isInMiddle);
        });
        return () => {
          cancelAnimationFrame(frame);
          stopWatching();
        };
      },
      () => {
        setStep(count - 1);
        element.removeAttribute("data-ready");
      }
    );
  }, [count]);

  return (
    <div
      className={className}
      data-autoplay={isPlaying || undefined}
      data-steps
      ref={section}
    >
      {children({
        showNext: () => {
          if (step < count - 1) {
            setStep(step + 1);
          } else {
            setIsPlaying(false);
          }
        },
        showStep: (picked) => {
          setIsPlaying(false);
          setStep(picked);
        },
        step,
      })}
    </div>
  );
}
