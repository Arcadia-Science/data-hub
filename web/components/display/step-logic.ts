// Decides which step a held section shows while the reader scrolls. A held
// section stays in the window for a stretch of scroll per step. These are plain
// functions, so they can be tested without a browser.
//
// A `position` is how far the reader has scrolled into the section, in pixels.
// Times are in milliseconds.

/**
 * Extra scroll after the last step, in pixels. The section still stays in place
 * for it, so the page can go this far too far and be moved back unseen.
 */
export const HOLD_ROOM = 160;

export interface StepLayout {
  /** The number of steps. */
  count: number;
  /** The shortest time a step stays on screen. */
  minTime: number;
  /** Pixels of scroll per step. */
  stepLength: number;
}

/** The step on screen, counted from 0. */
export interface ShownStep {
  index: number;
  /** When it appeared. */
  since: number;
}

/** The last wheel or touch event. */
export interface ScrollInput {
  time: number;
  type: "touch" | "wheel";
}

/** Where the last step ends. Scrolling past it leaves the section. */
export function endOfSteps({ count, stepLength }: StepLayout): number {
  return count * stepLength;
}

/** The step that belongs to a scroll position. */
export function stepAt(position: number, layout: StepLayout): number {
  const step = Math.floor(position / layout.stepLength);
  return Math.min(layout.count - 1, Math.max(0, step));
}

/**
 * Moves the step on screen one closer to `target`, once it has been there for
 * the shortest time. Until then it returns `shown` itself.
 */
export function moveStep(
  shown: ShownStep,
  target: number,
  now: number,
  { minTime }: StepLayout
): ShownStep {
  if (shown.index === target || now - shown.since < minTime) {
    return shown;
  }
  return { index: shown.index + Math.sign(target - shown.index), since: now };
}

/**
 * How full the line above the step on screen is, from 0 to 1. It follows the
 * scroll position. While the step on screen is still catching up it is full, or
 * empty when the reader scrolls back up.
 */
export function lineFill(
  position: number,
  shown: number,
  layout: StepLayout
): number {
  const target = stepAt(position, layout);
  if (target !== shown) {
    return target > shown ? 1 : 0;
  }
  return Math.min(1, Math.max(0, position / layout.stepLength - target));
}

// How long after its last event a wheel or a touch still counts as scrolling.
// A finger can rest on the screen without sending any events.
const INPUT_TIME = { touch: 1500, wheel: 250 };

/** Whether the reader is scrolling with a wheel or by touch. */
export function isScrolling(
  input: ScrollInput | undefined,
  now: number
): boolean {
  return input !== undefined && now - input.time < INPUT_TIME[input.type];
}

/**
 * Keeps a touch going while the page still moves after the finger has left the
 * screen. A wheel doesn't need this, because it sends events until it stops.
 */
export function continueInput(
  input: ScrollInput | undefined,
  now: number,
  hasMoved: boolean
): ScrollInput | undefined {
  return input?.type === "touch" && hasMoved && isScrolling(input, now)
    ? { ...input, time: now }
    : input;
}

/**
 * The position to move the page back to, if it has to be held. That is so when
 * a wheel or a touch scrolls down past the end of the last step before that step
 * has been on screen for its shortest time. Nothing else is ever held: not
 * scrolling up, and not the keyboard, the scrollbar or a link, which come
 * without an `input`.
 *
 * The page goes back to the end of the last step. The browser can draw one more
 * move before a script can undo it. If the reader scrolls so fast that such a
 * move is longer than `HOLD_ROOM`, the page goes back further to make up for it.
 */
export function holdPosition({
  input,
  layout,
  now,
  position,
  previous,
  shown,
}: {
  input: ScrollInput | undefined;
  layout: StepLayout;
  now: number;
  position: number;
  /** The position one frame earlier. */
  previous: number;
  shown: ShownStep;
}): number | undefined {
  const { count, minTime, stepLength } = layout;
  const isLastStepDone =
    shown.index === count - 1 && now - shown.since >= minTime;
  const end = endOfSteps(layout);
  // The browser rounds a scroll position, so it can rest just past the end.
  const wasInside = previous <= end + 1;
  if (isLastStepDone || !wasInside || !isScrolling(input, now)) {
    return;
  }
  const tooFar = Math.max(0, position - previous - HOLD_ROOM);
  // Half a step back is still in the last step.
  const hold = end - Math.min(tooFar, stepLength / 2);
  return position > hold ? hold : undefined;
}
