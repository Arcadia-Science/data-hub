import { continueInput, type ScrollInput } from "@data-hub/display/step-logic";
import { useEffectEvent, useLayoutEffect } from "react";
import { whileMotionAllowed } from "./motion-setting";

export interface ScrollFrame {
  /** The last wheel or touch event, unless the reader did something else since. */
  input: ScrollInput | undefined;
  now: number;
}

/** Reads the layout and returns a function that writes the changes. */
type Measure = (frame: ScrollFrame) => (() => void) | undefined;

const measures = new Set<Measure>();
let request = 0;
let input: ScrollInput | undefined;
let lastScrollY = 0;

function drawFrame(now: number) {
  request = 0;
  input = continueInput(input, now, window.scrollY !== lastScrollY);
  lastScrollY = window.scrollY;
  // All reads come before all writes, so the browser lays out the page once.
  const writes = Array.from(measures, (measure) => measure({ input, now }));
  for (const write of writes) {
    write?.();
  }
}

/** Runs every measure before the browser draws the next frame. */
export function requestScrollFrame() {
  request ||= requestAnimationFrame(drawFrame);
}

function rememberInput(event: Event) {
  const type = event.type === "wheel" ? "wheel" : "touch";
  input = { time: performance.now(), type };
}

function forgetInput() {
  input = undefined;
}

const LISTENERS = [
  { listener: requestScrollFrame, types: ["scroll", "resize"] },
  {
    listener: rememberInput,
    types: ["wheel", "touchstart", "touchmove", "touchend"],
  },
  // A key, a link or the scrollbar moves the page from here on.
  { listener: forgetInput, types: ["keydown", "mousedown", "click"] },
];

function updateListeners(action: "addEventListener" | "removeEventListener") {
  for (const { listener, types } of LISTENERS) {
    for (const type of types) {
      window[action](type, listener, { passive: true });
    }
  }
}

/** Runs `measure` with the page's scroll frames until the returned function is called. */
export function onScrollFrame(measure: Measure): () => void {
  if (measures.size === 0) {
    updateListeners("addEventListener");
  }
  measures.add(measure);
  requestScrollFrame();
  return () => {
    measures.delete(measure);
    if (measures.size === 0) {
      updateListeners("removeEventListener");
      cancelAnimationFrame(request);
      request = 0;
      input = undefined;
    }
  };
}

/**
 * Runs `measure` once per frame while the page scrolls or changes size, without
 * rendering React. It never runs for a reader who asked for reduced motion.
 * `finish` runs when they ask for it later, to put back the finished state.
 */
export function useScrollFrame(measure: Measure, finish: () => void) {
  const onFrame = useEffectEvent(measure);
  const onFinish = useEffectEvent(finish);
  useLayoutEffect(
    () =>
      whileMotionAllowed(
        () => onScrollFrame((frame) => onFrame(frame)),
        () => onFinish()
      ),
    []
  );
}
