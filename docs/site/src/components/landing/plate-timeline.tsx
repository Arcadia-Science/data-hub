"use client";

import { type ReactNode, useRef } from "react";
import {
  elapsedSeconds,
  findWells,
  formatElapsed,
  LAST_READING,
  readings,
  showReading,
} from "./plate-readings";
import { useScrollFrame } from "./use-scroll-frame";

const RUN_TIME = readings[LAST_READING].seconds;

/** Limits `value` to 0 to 1. */
function limit(value: number) {
  return Math.min(1, Math.max(0, value));
}

/**
 * The reading to show for two parts of the scroll, each from 0 to 1. `layers` is
 * the part where the layers of the opening scene come together, and `held` is
 * the part where the scene is held in the window. The plate rewinds to its first
 * reading during `layers`, and plays to the last one in the second half of
 * `held`.
 */
function readingAt(layers: number, held: number) {
  if (held >= 0.5) {
    return limit((held - 0.54) / 0.4) * LAST_READING;
  }
  const progress = limit(layers / 0.88);
  const eased =
    progress < 0.5 ? 4 * progress ** 3 : 1 - (2 - 2 * progress) ** 3 / 2;
  return (1 - eased) * LAST_READING;
}

/**
 * A plate map with the time slider of `PlateMapWithIndexSlider` in
 * `web/components/runs/plate-map-grid.tsx`. It shows the last reading, and with
 * motion the reading that belongs to the scroll position.
 */
export function PlateTimeline({ plateMap }: { plateMap: ReactNode }) {
  const plate = useRef<HTMLDivElement>(null);
  const fill = useRef<HTMLDivElement>(null);
  const handle = useRef<HTMLDivElement>(null);
  const time = useRef<HTMLSpanElement>(null);
  const shown = useRef(LAST_READING);

  function show(reading: number) {
    if (!(plate.current && fill.current && handle.current && time.current)) {
      return;
    }
    shown.current = reading;
    showReading(findWells(plate.current), reading);
    const seconds = elapsedSeconds(reading);
    // Both are as wide as the track, so this moves them along it.
    const left = `translateX(${(seconds / RUN_TIME - 1) * 100}%)`;
    fill.current.style.transform = left;
    handle.current.style.transform = left;
    time.current.textContent = formatElapsed(seconds);
  }

  useScrollFrame(
    () => {
      const scene = plate.current?.closest<HTMLElement>("[data-scroll=layers]");
      const box = scene?.firstElementChild as HTMLElement | undefined;
      if (!(scene && box)) {
        return;
      }
      const held = scene.offsetHeight - box.offsetHeight;
      const { top } = scene.getBoundingClientRect();
      // The same distance as `layers` in `landing-motion.ts`.
      const layers = window.scrollY / (window.scrollY + top + held / 2);
      const reading = readingAt(layers, -top / held);
      return reading === shown.current ? undefined : () => show(reading);
    },
    () => show(LAST_READING)
  );

  return (
    <>
      {/* The wells fade between colors, which would leave them behind the scroll
          position. */}
      <div
        className="landing-plate-timeline **:data-cell:transition-none"
        ref={plate}
      >
        {plateMap}
      </div>
      <div className="landing-plate-timeline flex items-center gap-4 pl-2 font-mono text-muted-foreground text-xs tabular-nums">
        {readings[0].time}
        <div className="relative h-1.5 min-w-0 flex-1 rounded-full bg-primary moving:bg-border">
          <div className="absolute inset-0 moving:block hidden overflow-hidden rounded-full">
            <div className="size-full bg-primary" ref={fill} />
          </div>
          <div className="absolute inset-0" ref={handle}>
            <span className="-translate-1/2 absolute top-1/2 left-full size-4 rounded-full border border-primary bg-white shadow-sm" />
            <span
              className="absolute bottom-full left-full mb-2.5 -translate-x-1/2 whitespace-nowrap rounded-lg bg-foreground px-1.5 py-0.5 text-background"
              ref={time}
            >
              {readings[LAST_READING].time}
            </span>
          </div>
        </div>
        {readings[LAST_READING].time}
      </div>
    </>
  );
}
