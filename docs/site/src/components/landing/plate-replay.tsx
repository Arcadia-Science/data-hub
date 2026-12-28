"use client";

import { type ReactNode, useEffect, useRef } from "react";
import { isPaused, watchOnScreen } from "./autoplay";
import { whileMotionAllowed } from "./motion-setting";
import { findWells, LAST_READING, showReading } from "./plate-readings";

/** Milliseconds from one reading to the next. */
const READING_TIME = 260;

/** How many turns the last reading stays before the plate starts over. */
const REST = 9;

/**
 * Plays the readings of a plate map over and over, until the area around it
 * loses its `data-autoplay`.
 */
export function PlateReplay({ children }: { children: ReactNode }) {
  const plate = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = plate.current;
    const area = element?.closest("[data-autoplay]");
    if (!(element && area)) {
      return;
    }
    const wells = findWells(element);
    let timer: ReturnType<typeof setInterval> | undefined;
    let turn = LAST_READING;

    const finish = () => {
      turn = LAST_READING;
      showReading(wells, LAST_READING);
    };

    const playNext = () => {
      if (!area.hasAttribute("data-autoplay")) {
        clearInterval(timer);
        finish();
        return;
      }
      // The plate is transparent while another tab is selected.
      const isVisible = element.checkVisibility({ opacityProperty: true });
      if (isVisible && !isPaused(area)) {
        turn = (turn + 1) % (LAST_READING + 1 + REST);
        if (turn <= LAST_READING) {
          showReading(wells, turn);
        }
      }
    };

    return whileMotionAllowed(() => {
      const stopWatching = watchOnScreen(element, (isOnScreen) => {
        clearInterval(timer);
        if (isOnScreen) {
          timer = setInterval(playNext, READING_TIME);
        }
      });
      return () => {
        stopWatching();
        clearInterval(timer);
      };
    }, finish);
  }, []);

  return (
    <div
      className="moving:**:data-cell:duration-260 moving:**:data-cell:ease-linear"
      ref={plate}
    >
      {children}
    </div>
  );
}
