"use client";

import {
  HOLD_ROOM,
  holdPosition,
  isScrolling,
  lineFill,
  moveStep,
  type StepLayout,
  stepAt,
} from "@data-hub/display/step-logic";
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { cn } from "@/lib/cn";
import { watchOnScreen } from "./autoplay";
import {
  requestScrollFrame,
  type ScrollFrame,
  useScrollFrame,
} from "./use-scroll-frame";

export interface StepControls {
  /** Shows the next step, and the first one after the last. */
  showNext: () => void;
  /** Shows a step that the reader picked. */
  showStep: (step: number) => void;
  step: number;
}

/** The longest that scrolling to a picked step can take, in milliseconds. */
const PICK_TIME = 1000;

/**
 * A section with steps. With motion it is held in the window while the reader
 * scrolls through them, for half a window height per step. Where its content
 * doesn't fit the window it isn't held, and the steps follow each other by
 * themselves until the reader picks one.
 *
 * `children` draws the content for a step. In it, `data-held-content` marks
 * everything that has to fit the window, and `data-held-scene` the drawing that
 * is scaled down in a narrow window. `landing-motion.ts` measures both.
 */
export function HeldSteps({
  children,
  className,
  clearsHeader,
  count,
  minTime,
}: {
  children: (controls: StepControls) => ReactNode;
  className?: string;
  /** Whether the header is see-through while the section is held. */
  clearsHeader?: boolean;
  /** The number of steps. */
  count: number;
  /** The shortest time a step stays on screen, in milliseconds. */
  minTime: number;
}) {
  const section = useRef<HTMLDivElement>(null);
  // Starts on the last step, so the page looks finished without JavaScript.
  const [step, setStep] = useState(count - 1);
  const [isPicked, setIsPicked] = useState(false);

  // What the scroll code remembers between frames. Not in state, because it
  // changes while the page scrolls and nothing draws it.
  const memory = useRef<{
    /** The section's height, to notice a new layout. */
    height: number;
    /** When the page last moved. */
    movedAt: number;
    /** A step to show while the page scrolls to it. */
    picked?: { index: number; until: number };
    position: number;
    /** When the step on screen appeared. Missing until the first frame. */
    since?: number;
  }>({ height: 0, movedAt: 0, position: 0 });

  /** Follows the scroll position in a section that is held. */
  function measureHeld(element: HTMLElement, { input, now }: ScrollFrame) {
    const { bottom, height, top } = element.getBoundingClientRect();
    const layout = readLayout(element, count, minTime);
    const { movedAt, picked, since } = memory.current;
    // A new layout moves the section without the reader scrolling.
    const previous =
      height === memory.current.height ? memory.current.position : -top;
    const shown = { index: step, since: since ?? now };

    const hold = holdPosition({
      input,
      layout,
      now,
      position: -top,
      previous,
      shown,
    });
    const isHeldBack = hold !== undefined;
    const position = hold ?? -top;

    const scrolledTo = stepAt(position, layout);
    const isPicking =
      picked !== undefined &&
      picked.index !== scrolledTo &&
      now < picked.until &&
      input === undefined;
    const target = isPicking ? picked.index : scrolledTo;

    // The steps in between are skipped on the first frame, out of sight, and
    // after a jump, when a link moves a page at rest by more than a window.
    const move = Math.abs(position - previous);
    const isOutOfSight =
      !isHeldBack && (bottom <= 0 || top >= window.innerHeight);
    const hasJumped =
      move > window.innerHeight &&
      now - movedAt > 100 &&
      !isScrolling(input, now);
    const next =
      since === undefined || isOutOfSight || hasJumped
        ? { index: target, since: now }
        : moveStep(shown, target, now, layout);

    memory.current = {
      height,
      movedAt: move > 0 ? now : movedAt,
      picked: isPicking ? picked : undefined,
      position,
      since: next.index === step ? shown.since : next.since,
    };

    return () => {
      if (isHeldBack) {
        window.scrollBy({ behavior: "instant", top: top + hold });
      }
      const line = isHeldBack ? 1 : lineFill(position, next.index, layout);
      element.style.setProperty("--line", line.toFixed(3));
      if (next.index !== step) {
        // In this same frame, so that no step stays for less than its time.
        flushSync(() => setStep(next.index));
      }
      if (isHeldBack || next.index !== target) {
        requestScrollFrame();
      }
    };
  }

  useScrollFrame(
    (frame) => {
      const element = section.current;
      if (!element) {
        return;
      }
      const isFirstFrame = memory.current.since === undefined;
      let follow: (() => void) | undefined;
      if (isHeld(element)) {
        follow = measureHeld(element, frame);
      } else {
        memory.current = {
          height: 0,
          movedAt: 0,
          position: 0,
          since: frame.now,
        };
        if (isFirstFrame) {
          follow = () => flushSync(() => setStep(0));
        }
      }
      return () => {
        follow?.();
        if (isFirstFrame) {
          requestScrollFrame();
        } else {
          // One frame after the first step is drawn, so it isn't animated.
          element.toggleAttribute("data-ready", true);
        }
      };
    },
    () => {
      memory.current = { height: 0, movedAt: 0, position: 0 };
      setStep(count - 1);
      setIsPicked(false);
      section.current?.removeAttribute("data-ready");
    }
  );

  useEffect(() => {
    const element = section.current;
    return element
      ? watchOnScreen(element, (isOnScreen) => {
          element.toggleAttribute("data-on-screen", isOnScreen);
        })
      : undefined;
  }, []);

  function showStep(index: number) {
    setIsPicked(true);
    setStep(index);
    const element = section.current;
    if (!(element && isHeld(element))) {
      return;
    }
    const now = performance.now();
    memory.current.picked = { index, until: now + PICK_TIME };
    memory.current.since = now;
    const { bottom, top } = element.getBoundingClientRect();
    const { stepLength } = readLayout(element, count, minTime);
    // Held content stays where it is, so a jump can't be seen. Before and after
    // that the section moves, and it should be seen to move.
    const isInPlace = top <= 0 && bottom >= getBox(element).offsetHeight;
    window.scrollBy({
      behavior: isInPlace ? "instant" : "smooth",
      top: top + (index + 0.1) * stepLength,
    });
  }

  return (
    <div
      className={cn("moving:data-held:h-(--held-height)", className)}
      data-autoplay={isPicked ? undefined : true}
      data-clears-header={clearsHeader}
      // Held from the start, so that with motion the page has its full height
      // before the browser scrolls to a link or back to where the reader was.
      // `landing-motion.ts` takes it off where the content doesn't fit.
      data-held
      data-steps={count}
      ref={section}
      style={
        {
          "--held-height": `calc(100svh + ${count} * 50svh + ${HOLD_ROOM}px)`,
        } as CSSProperties
      }
      // The inline script changes it before React starts.
      suppressHydrationWarning
    >
      {/* The top padding is the header's height. */}
      <div className="held:sticky held:top-0 held:flex held:h-svh held:items-center held:pt-[76px]">
        {children({
          showNext: () => setStep((step + 1) % count),
          showStep,
          step,
        })}
      </div>
    </div>
  );
}

/**
 * Whether a section is held at the moment. It has `data-held` even without
 * motion, which then has no effect.
 */
function isHeld(element: HTMLElement) {
  return element.matches('[data-motion="on"] [data-held]');
}

/** The part of a held section that stays in place. */
function getBox(element: HTMLElement) {
  return element.firstElementChild as HTMLElement;
}

function readLayout(
  element: HTMLElement,
  count: number,
  minTime: number
): StepLayout {
  const scroll =
    element.offsetHeight - getBox(element).offsetHeight - HOLD_ROOM;
  return { count, minTime, stepLength: scroll / count };
}
