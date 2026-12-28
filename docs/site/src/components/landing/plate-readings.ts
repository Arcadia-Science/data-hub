import { heatmapColor } from "@data-hub/display/plate-map-values";
import plate from "./kinetic-plate.json";

// `kinetic-plate.json` holds 24 of the 241 readings of the first plate, Plate4,
// in `lambda/tests/fixtures/spectramax_plate_reader_kinetic.xls`. They are
// closer together after hour 10, when the wells start to change. Each reading
// lists wells A1 to H12, row by row. `range` covers all 241 readings, because
// the run page colors every reading of a plate on one scale.
export const { range, readings } = plate;

export const LAST_READING = readings.length - 1;

/**
 * The color of a well at a point in the run. A `reading` of 2.5 is halfway
 * between the third and the fourth reading.
 */
export function wellColor(well: number, reading: number): string {
  const [color] = heatmapColor(
    between(reading, ({ values }) => values[well]),
    range.min,
    range.max
  );
  return color;
}

/** The seconds from the first reading to a point in the run. */
export function elapsedSeconds(reading: number): number {
  return between(reading, ({ seconds }) => seconds);
}

function between(
  reading: number,
  read: (reading: (typeof readings)[number]) => number
) {
  const before = Math.floor(reading);
  const start = read(readings[before]);
  const end = read(readings[Math.min(before + 1, LAST_READING)]);
  return start + (end - start) * (reading - before);
}

/** Writes a time as the plate reader does, such as `1.16:08:54`. */
export function formatElapsed(seconds: number): string {
  const total = Math.floor(seconds);
  const days = Math.floor(total / 86_400);
  const clock = [total / 3600, total / 60, total]
    .map((value, index) => Math.floor(value) % (index === 0 ? 24 : 60))
    .map((value) => String(value).padStart(2, "0"))
    .join(":");
  return days > 0 ? `${days}.${clock}` : clock;
}

/** The wells of a drawn plate map, from A1 to H12. */
export function findWells(plateMap: Element): HTMLElement[] {
  return Array.from(plateMap.querySelectorAll<HTMLElement>("[data-cell]"));
}

/** Colors the wells directly, because React would be too slow for every frame. */
export function showReading(wells: readonly HTMLElement[], reading: number) {
  for (const [index, well] of wells.entries()) {
    well.style.backgroundColor = wellColor(index, reading);
  }
}
