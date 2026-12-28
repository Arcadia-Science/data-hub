import { describe, expect, it } from "vitest";
import {
  continueInput,
  endOfSteps,
  HOLD_ROOM,
  holdPosition,
  lineFill,
  moveStep,
  type ScrollInput,
  type ShownStep,
  type StepLayout,
  stepAt,
} from "@/components/display/step-logic";

// Five steps of 400 px, so they end at 2,000 px.
const layout: StepLayout = { count: 5, minTime: 380, stepLength: 400 };
const END = 2000;
const LAST = 4;
const FRAME = 16;

describe("stepAt", () => {
  it.each([
    [0, 0],
    [399, 0],
    [400, 1],
    [1999, 4],
  ])("shows at %i px the step with index %i", (position, step) => {
    expect(stepAt(position, layout)).toBe(step);
  });

  it("stays on the first step above the section and on the last one below", () => {
    expect(stepAt(-900, layout)).toBe(0);
    expect(stepAt(END, layout)).toBe(LAST);
    expect(stepAt(END + 5000, layout)).toBe(LAST);
  });
});

describe("moveStep", () => {
  /** Runs frames until the target step is shown. */
  function play(from: number, target: number) {
    let shown: ShownStep = { index: from, since: 0 };
    const changes: ShownStep[] = [];
    for (let now = 0; now < 5000; now += FRAME) {
      const next = moveStep(shown, target, now, layout);
      if (next !== shown) {
        changes.push(next);
      }
      shown = next;
    }
    return changes;
  }

  it.each([
    { from: 0, target: 4, order: [1, 2, 3, 4] },
    { from: 4, target: 0, order: [3, 2, 1, 0] },
  ])(
    "plays every step from $from to $target, each for its time",
    ({ from, target, order }) => {
      const changes = play(from, target);
      expect(changes.map(({ index }) => index)).toEqual(order);

      let previous = 0;
      for (const { since } of changes) {
        expect(since - previous).toBeGreaterThanOrEqual(layout.minTime);
        expect(since - previous).toBeLessThan(layout.minTime + FRAME);
        previous = since;
      }
    }
  );

  it("moves at once when the step has already had its time", () => {
    const shown = { index: 1, since: 0 };
    expect(moveStep(shown, 2, 379, layout)).toBe(shown);
    expect(moveStep(shown, 2, 380, layout)).toEqual({ index: 2, since: 380 });
  });

  it("keeps the time of a step that is already the right one", () => {
    const shown = { index: 2, since: 100 };
    expect(moveStep(shown, 2, 9000, layout)).toBe(shown);
  });
});

describe("lineFill", () => {
  it("follows the scroll position within the step on screen", () => {
    expect(lineFill(400, 1, layout)).toBe(0);
    expect(lineFill(500, 1, layout)).toBe(0.25);
    expect(lineFill(780, 1, layout)).toBeCloseTo(0.95);
  });

  it("is empty before the first step and full after the last one", () => {
    expect(lineFill(-300, 0, layout)).toBe(0);
    expect(lineFill(END, LAST, layout)).toBe(1);
    expect(lineFill(END + 900, LAST, layout)).toBe(1);
  });

  it("is full while the steps catch up, and empty on the way back", () => {
    expect(lineFill(1700, 1, layout)).toBe(1);
    expect(lineFill(100, 3, layout)).toBe(0);
  });
});

describe("holdPosition", () => {
  const wheel: ScrollInput = { time: 1000, type: "wheel" };
  // One frame later, 60 px past the end, with the last step 100 ms on screen.
  const leaving = {
    input: wheel,
    layout,
    now: 1010,
    position: END + 60,
    previous: END - 40,
    shown: { index: LAST, since: 910 },
  };

  it("moves the page back to the end of the last step", () => {
    expect(endOfSteps(layout)).toBe(END);
    expect(holdPosition(leaving)).toBe(END);
  });

  it("holds until the last step has had its time, and then lets go", () => {
    const at = (now: number) =>
      holdPosition({ ...leaving, input: { ...wheel, time: now }, now });
    expect(at(910 + 379)).toBe(END);
    expect(at(910 + 380)).toBeUndefined();
  });

  it("holds while earlier steps still have to be shown", () => {
    const shown = { index: LAST - 1, since: 0 };
    expect(holdPosition({ ...leaving, shown })).toBe(END);
  });

  it("holds a touch for longer than a wheel", () => {
    const later = { ...leaving, now: 2000, shown: { index: 2, since: 1900 } };
    expect(holdPosition(later)).toBeUndefined();
    const touch: ScrollInput = { time: 1000, type: "touch" };
    expect(holdPosition({ ...later, input: touch })).toBe(END);
    expect(
      holdPosition({ ...later, input: { ...touch, time: 500 } })
    ).toBeUndefined();
  });

  it("does not hold the keyboard, the scrollbar or a link", () => {
    expect(holdPosition({ ...leaving, input: undefined })).toBeUndefined();
  });

  it("does not hold a page that is scrolling up", () => {
    expect(
      holdPosition({ ...leaving, position: END - 60, previous: END })
    ).toBeUndefined();
    expect(
      holdPosition({ ...leaving, position: END + 60, previous: END + 300 })
    ).toBeUndefined();
  });

  it("does not pull back a reader who is already past the section", () => {
    expect(
      holdPosition({ ...leaving, position: END + 400, previous: END + 300 })
    ).toBeUndefined();
  });

  it("does not hold before the end of the last step", () => {
    expect(
      holdPosition({ ...leaving, position: END, previous: END - 100 })
    ).toBeUndefined();
  });

  it("leaves room for the next move when the page scrolls very fast", () => {
    const move = 300;
    const held = holdPosition({
      ...leaving,
      position: END + 200,
      previous: END + 200 - move,
    });
    expect(held).toBe(END + HOLD_ROOM - move);
    // Also just before the end, when the next move would go too far.
    expect(
      holdPosition({
        ...leaving,
        position: END - 50,
        previous: END - 50 - move,
      })
    ).toBe(held);
    // However fast it goes, the page stays within the last step.
    const fastest = holdPosition({
      ...leaving,
      position: END + 4000,
      previous: END - 1000,
    });
    expect(fastest).toBe(END - layout.stepLength / 2);
    expect(stepAt(fastest ?? 0, layout)).toBe(LAST);
  });
});

describe("continueInput", () => {
  const touch: ScrollInput = { time: 1000, type: "touch" };

  it("keeps a swipe going while the page still moves", () => {
    expect(continueInput(touch, 2400, true)).toEqual({ ...touch, time: 2400 });
    expect(continueInput(touch, 2400, false)).toBe(touch);
  });

  it("does not revive a swipe that is over, or a wheel", () => {
    expect(continueInput(touch, 2600, true)).toBe(touch);
    const wheel: ScrollInput = { time: 1000, type: "wheel" };
    expect(continueInput(wheel, 1100, true)).toBe(wheel);
    expect(continueInput(undefined, 1100, true)).toBeUndefined();
  });
});
