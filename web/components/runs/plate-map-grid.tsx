"use client";

import {
  type KeyboardEvent,
  memo,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { PlateMap } from "@/components/display/plate-map";
import {
  formatWellValue,
  heatmapColor,
} from "@/components/display/plate-map-values";
import { PlateMapWell } from "@/components/display/plate-map-well";
import { Slider } from "@/components/ui/slider";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { isGridKey, nextGridCell } from "@/lib/grid-keyboard";
import { parseWellPosition } from "@/lib/runs/plate-wells";
import { cn } from "@/lib/utils";

export interface PlateWellData {
  value: unknown;
  well: string;
}

// Sized against the plate box, not the viewport, because the same map renders
// in a wide run page and a narrow MCP iframe.
const PLATE_META_TEXT = "text-[length:clamp(0.75rem,2.2cqw,0.875rem)]";
const PLATE_SLIDER_TEXT = "text-[length:clamp(0.625rem,1.8cqw,0.75rem)]";

// One well. Every prop is a string, number, or boolean, so the memo skips the
// cells that did not change when focus moves and a 384-well plate does not
// re-render 384 tooltips on each key press.
const PlateMapCell = memo(function PlateMapCellView({
  background,
  col,
  display,
  foreground,
  full,
  isTabStop,
  row,
  rowLabel,
  useHeatmap,
}: {
  background: string;
  col: number;
  display: string;
  foreground: string;
  full: string;
  isTabStop: boolean;
  row: number;
  rowLabel: string;
  useHeatmap: boolean;
}) {
  const hasValue = display !== "";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <PlateMapWell
          // Wells with a value read as "A1: 0.532" and take focus, so keyboard
          // and screen reader users get the full value that sighted users get
          // from the tooltip.
          {...(hasValue
            ? {
                "aria-label": `${rowLabel}${col + 1}: ${full}`,
                role: "img",
                tabIndex: isTabStop ? 0 : -1,
              }
            : { "aria-hidden": true })}
          background={background}
          col={col}
          foreground={foreground}
          row={row}
          variant={useHeatmap ? "heatmap" : hasValue ? "plain" : "empty"}
        >
          {display || "·"}
        </PlateMapWell>
      </TooltipTrigger>
      {hasValue && (
        <TooltipContent>
          <span className="font-mono">
            {rowLabel}
            {col + 1}: {full}
          </span>
        </TooltipContent>
      )}
    </Tooltip>
  );
});

interface PlateMapGridProps {
  className?: string;
  data: unknown;
  heatmap?: boolean;
  /** When heatmap is on, use this scale instead of inferring min/max from `data`. */
  heatmapRange?: { min: number; max: number };
  plateName?: string;
  wavelength?: string;
}

export function PlateMapGrid(props: PlateMapGridProps) {
  const { data } = props;
  if (!Array.isArray(data) || data.length === 0) {
    return null;
  }
  return <PlateMapGridView {...props} wells={data as PlateWellData[]} />;
}

function PlateMapGridView({
  className,
  heatmap = false,
  heatmapRange,
  plateName,
  wavelength,
  wells,
}: PlateMapGridProps & { wells: PlateWellData[] }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const hintId = useId();
  // The cell that Tab lands on. It follows focus, so leaving the plate and
  // coming back returns to the last cell used.
  const [activeCell, setActiveCell] = useState<string | null>(null);

  let maxRow = 0;
  let maxCol = 0;
  const cellMap = new Map<string, unknown>();

  for (const w of wells) {
    const pos = parseWellPosition(w.well);
    if (!pos) {
      continue;
    }
    if (pos.row > maxRow) {
      maxRow = pos.row;
    }
    if (pos.col > maxCol) {
      maxCol = pos.col;
    }
    cellMap.set(`${pos.row}-${pos.col}`, w.value);
  }

  const rows = maxRow + 1;
  const cols = maxCol + 1;

  let vMin = Number.POSITIVE_INFINITY;
  let vMax = Number.NEGATIVE_INFINITY;
  if (heatmap) {
    if (heatmapRange) {
      vMin = heatmapRange.min;
      vMax = heatmapRange.max;
    } else {
      for (const v of cellMap.values()) {
        if (typeof v === "number") {
          if (v < vMin) {
            vMin = v;
          }
          if (v > vMax) {
            vMax = v;
          }
        }
      }
    }
  }
  // Undefined when the heatmap is off, or when no range was given and no well
  // holds a number. The wells then have no color and there is no color bar.
  const range =
    Number.isFinite(vMin) && Number.isFinite(vMax)
      ? { min: vMin, max: vMax }
      : undefined;

  // Only wells with a value take focus: they are the ones with something to
  // read. The whole plate is one tab stop and arrow keys move between them.
  const hasValueAt = (row: number, col: number) =>
    formatWellValue(cellMap.get(`${row}-${col}`)) !== "";
  let firstValueCell: string | null = null;
  for (let row = 0; row <= maxRow && firstValueCell === null; row += 1) {
    for (let col = 0; col <= maxCol; col += 1) {
      if (hasValueAt(row, col)) {
        firstValueCell = `${row}-${col}`;
        break;
      }
    }
  }
  const tabStopCell =
    activeCell !== null &&
    hasValueAt(...(activeCell.split("-").map(Number) as [number, number]))
      ? activeCell
      : firstValueCell;

  function focusCell(key: string) {
    setActiveCell(key);
    containerRef.current
      ?.querySelector<HTMLElement>(`[data-cell="${key}"]`)
      ?.focus();
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!isGridKey(event)) {
      return;
    }
    const key = (event.target as HTMLElement).closest<HTMLElement>(
      "[data-cell]"
    )?.dataset.cell;
    if (!key) {
      return;
    }
    // Always handled, so an arrow key at the edge never scrolls the page.
    event.preventDefault();
    const [row, col] = key.split("-").map(Number);
    const next = nextGridCell(
      { rows, cols, has: hasValueAt },
      { row, col },
      event.key,
      event.ctrlKey
    );
    if (next) {
      focusCell(`${next.row}-${next.col}`);
    }
  }

  function onFocus(event: React.FocusEvent<HTMLDivElement>) {
    const key = (event.target as HTMLElement).dataset.cell;
    if (key) {
      setActiveCell(key);
    }
  }

  return (
    <div
      className={cn("@container flex w-full min-w-0 flex-col gap-3", className)}
    >
      {plateName || wavelength ? (
        <div className="flex min-w-0 items-baseline justify-between gap-4">
          <h4
            className={cn(
              "min-w-0 text-pretty font-medium font-mono text-foreground leading-snug",
              PLATE_META_TEXT
            )}
          >
            {plateName}
          </h4>
          {wavelength ? (
            <span
              className={cn(
                "shrink-0 font-mono text-muted-foreground",
                PLATE_META_TEXT
              )}
            >
              {wavelength} nm
            </span>
          ) : null}
        </div>
      ) : null}
      {/* `hidden` keeps it out of browsing; it still describes the plate. */}
      <p hidden id={hintId}>
        Use the arrow keys to move between wells.
      </p>
      <div
        aria-describedby={hintId}
        aria-label={plateName ? `${plateName} plate map` : "Plate map"}
        className="w-full min-w-0 overflow-x-auto overscroll-x-contain"
        onFocus={onFocus}
        onKeyDown={onKeyDown}
        ref={containerRef}
        role="group"
      >
        <PlateMap
          cols={cols}
          range={range}
          renderWell={({ col, row, rowLabel }) => {
            const value = cellMap.get(`${row}-${col}`);
            const useHeatmap = range !== undefined && typeof value === "number";
            const [background, foreground] = useHeatmap
              ? heatmapColor(value, range.min, range.max)
              : ["", ""];

            return (
              <PlateMapCell
                background={background}
                col={col}
                display={formatWellValue(value)}
                foreground={foreground}
                full={
                  value !== null && value !== undefined ? String(value) : ""
                }
                isTabStop={`${row}-${col}` === tabStopCell}
                row={row}
                rowLabel={rowLabel}
                useHeatmap={useHeatmap}
              />
            );
          }}
          rows={rows}
        />
      </div>
    </div>
  );
}

function computeGlobalHeatmapRange(
  frames: PlateWellData[][]
): { min: number; max: number } | undefined {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const frame of frames) {
    for (const w of frame) {
      if (typeof w.value === "number") {
        if (w.value < min) {
          min = w.value;
        }
        if (w.value > max) {
          max = w.value;
        }
      }
    }
  }
  if (!(Number.isFinite(min) && Number.isFinite(max))) {
    return;
  }
  return { min, max };
}

interface PlateMapWithIndexSliderProps {
  frameLabels: string[];
  frames: PlateWellData[][];
  heatmap: boolean;
  plateName?: string;
  sliderAxis?: "time" | "wavelength";
  wavelength?: string;
}

/**
 * Plate map with an index slider (kinetic time-points or Spectrum
 * wavelengths). Heatmap scale is global across all frames so colors stay
 * comparable while scrubbing.
 */
export function PlateMapWithIndexSlider({
  frameLabels,
  frames,
  heatmap,
  plateName,
  wavelength,
  sliderAxis = "time",
}: PlateMapWithIndexSliderProps) {
  const [index, setIndex] = useState(0);
  const maxIdx = Math.max(0, frames.length - 1);
  const selectedIndex = Math.min(Math.max(0, index), maxIdx);

  const heatmapRange = useMemo(
    () => (heatmap ? computeGlobalHeatmapRange(frames) : undefined),
    [heatmap, frames]
  );

  if (frames.length === 0) {
    return null;
  }

  // Thumb centers track from 0–100%; avoid div-by-zero on a single frame.
  const thumbPercent = maxIdx === 0 ? 0 : (selectedIndex / maxIdx) * 100;
  const displayWavelength =
    sliderAxis === "wavelength"
      ? (frameLabels[selectedIndex] ?? wavelength)
      : wavelength;

  return (
    <div className="@container flex w-full min-w-0 flex-col gap-3">
      <PlateMapGrid
        className="w-full"
        data={frames[selectedIndex]}
        heatmap={heatmap}
        heatmapRange={heatmapRange}
        plateName={plateName}
        wavelength={displayWavelength}
      />
      {frames.length > 1 && (
        <div className="mt-3 flex items-center gap-2">
          <span
            className={cn(
              "shrink-0 font-mono text-muted-foreground tabular-nums",
              PLATE_SLIDER_TEXT
            )}
          >
            {frameLabels[0]}
          </span>
          <div className="relative min-w-0 flex-1">
            <div
              aria-hidden
              className={cn(
                "pointer-events-none absolute bottom-full z-10 mb-1 -translate-x-1/2 whitespace-nowrap rounded-md bg-foreground px-1.5 py-0.5 font-mono text-background tabular-nums",
                PLATE_SLIDER_TEXT
              )}
              style={{ left: `${thumbPercent}%` }}
            >
              {frameLabels[selectedIndex] ?? "—"}
            </div>
            <Slider
              aria-label={
                sliderAxis === "wavelength"
                  ? "Select wavelength"
                  : "Select measurement time"
              }
              className="w-full py-1"
              max={maxIdx}
              min={0}
              onValueChange={(v) => setIndex(v[0] ?? 0)}
              step={1}
              value={[selectedIndex]}
            />
          </div>
          <span
            className={cn(
              "shrink-0 font-mono text-muted-foreground tabular-nums",
              PLATE_SLIDER_TEXT
            )}
          >
            {frameLabels[maxIdx]}
          </span>
        </div>
      )}
    </div>
  );
}
