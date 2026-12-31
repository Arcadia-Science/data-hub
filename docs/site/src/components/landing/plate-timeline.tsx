"use client";

import { type ReactNode, useLayoutEffect, useRef } from "react";
import { watchInMiddle } from "./autoplay";
import { whileMotionAllowed } from "./motion-setting";
import {
  elapsedSeconds,
  findWells,
  formatElapsed,
  LAST_READING,
  readings,
  showReading,
} from "./plate-readings";

const RUN_TIME = readings[LAST_READING].seconds;

/** Milliseconds that the plate plays for. */
const PLAY_TIME = 5000;

/**
 * A plate map with the time slider of `PlateMapWithIndexSlider` in
 * `web/components/runs/plate-map-grid.tsx`. It shows the last reading. With
 * motion it rewinds to the first one while the layers of the opening scene come
 * together. Then it plays to the last one, once the reader has scrolled to it.
 */
export function PlateTimeline({ plateMap }: { plateMap: ReactNode }) {
  const plate = useRef<HTMLDivElement>(null);
  const fill = useRef<HTMLDivElement>(null);
  const handle = useRef<HTMLDivElement>(null);
  const time = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const plateBox = plate.current;
    const scene = plateBox?.closest<HTMLElement>("[data-plays]");
    if (!(plateBox && scene)) {
      return;
    }
    const wells = findWells(plateBox);

    const show = (reading: number) => {
      if (!(fill.current && handle.current && time.current)) {
        return;
      }
      showReading(wells, reading);
      const seconds = elapsedSeconds(reading);
      // Both are as wide as the track, so this moves them along it.
      const left = `translateX(${(seconds / RUN_TIME - 1) * 100}%)`;
      fill.current.style.transform = left;
      handle.current.style.transform = left;
      time.current.textContent = formatElapsed(seconds);
    };

    return whileMotionAllowed(
      () => {
        let frame = 0;
        let stopWatching: (() => void) | undefined;

        const play = (startTime: number, now: number) => {
          const progress = Math.min(
            1,
            Math.max(0, (now - startTime) / PLAY_TIME)
          );
          show(progress * LAST_READING);
          // The comments drop in along with it.
          scene.style.setProperty("--playback", progress.toFixed(4));
          if (progress < 1) {
            frame = requestAnimationFrame((next) => play(startTime, next));
          }
        };

        const rewind = () => {
          const played = Number(
            getComputedStyle(scene).getPropertyValue("--played")
          );
          show((1 - played) * LAST_READING);
          if (played < 1) {
            frame = requestAnimationFrame(rewind);
            return;
          }
          stopWatching = watchInMiddle(plateBox, (isInMiddle) => {
            if (isInMiddle) {
              stopWatching?.();
              frame = requestAnimationFrame((now) => play(now, now));
            }
          });
        };

        // The scene can have started before React did.
        const start = () => {
          if (scene.hasAttribute("data-played")) {
            starting.disconnect();
            frame = requestAnimationFrame(rewind);
          }
        };
        const starting = new MutationObserver(start);
        starting.observe(scene, { attributeFilter: ["data-played"] });
        start();

        return () => {
          starting.disconnect();
          stopWatching?.();
          cancelAnimationFrame(frame);
        };
      },
      () => show(LAST_READING)
    );
  }, []);

  return (
    <>
      {/* The wells fade between colors, which would leave them behind the
          slider. */}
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
