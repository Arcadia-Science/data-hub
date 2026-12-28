import { Fragment, type ReactNode } from "react";
import { PlateMapColorBar, type PlateMapRange } from "./plate-map-color-bar";

/** 96-well is 8×12. Denser formats (384-well) use a full-width scrollport. */
const COMPACT_PLATE_MAX_COLS = 12;

/** Floor so 24-column plates stay readable instead of shrinking to fit. */
const WIDE_PLATE_WELL_TRACK = "4rem";

const AXIS_TEXT_CLASS =
  "font-medium text-muted-foreground text-[length:clamp(0.5rem,1.8cqw,0.875rem)]";

export interface PlateMapPosition {
  col: number;
  row: number;
  rowLabel: string;
}

/**
 * The drawing of a well plate: column numbers, row letters, wells, and a color
 * bar when `range` is set.
 *
 * `renderWell` draws the well at each position, with `PlateMapWell`. The run
 * page uses it to put each well in a tooltip.
 *
 * Text is sized with `cqw`, so the plate needs an ancestor with the
 * `@container` class. It follows the plate box and not the viewport, because
 * the same map renders in a wide run page and a narrow MCP iframe. Per-cell
 * sizing would be cyclic.
 */
export function PlateMap({
  cols,
  range,
  renderWell,
  rows,
}: {
  cols: number;
  range?: PlateMapRange;
  renderWell: (position: PlateMapPosition) => ReactNode;
  rows: number;
}) {
  const rowLabels = Array.from({ length: rows }, (_, i) =>
    String.fromCharCode(65 + i)
  );
  const colLabels = Array.from({ length: cols }, (_, i) => String(i + 1));
  const wide = cols > COMPACT_PLATE_MAX_COLS;
  const wellTrack = wide ? WIDE_PLATE_WELL_TRACK : "minmax(0, 1fr)";

  return (
    <div
      className={`grid gap-0.5 text-center ${wide ? "w-max min-w-full" : "w-full"}`}
      style={{
        // Extra column for the vertical color bar, sized to its labels.
        gridTemplateColumns: range
          ? `2rem repeat(${cols}, ${wellTrack}) auto`
          : `2rem repeat(${cols}, ${wellTrack})`,
      }}
    >
      {/* Column headers */}
      {colLabels.map((c, ci) => (
        <div
          aria-hidden="true"
          className={`py-1 ${AXIS_TEXT_CLASS}`}
          key={c}
          style={{ gridRow: 1, gridColumn: ci + 2 }}
        >
          {c}
        </div>
      ))}

      {/* Data rows */}
      {rowLabels.map((rowLabel, ri) => (
        <Fragment key={rowLabel}>
          <div
            aria-hidden="true"
            className={`flex items-center justify-center ${AXIS_TEXT_CLASS}`}
            style={{ gridRow: ri + 2, gridColumn: 1 }}
          >
            {rowLabel}
          </div>
          {colLabels.map((c, ci) => (
            <Fragment key={c}>
              {renderWell({ col: ci, row: ri, rowLabel })}
            </Fragment>
          ))}
        </Fragment>
      ))}

      {range ? (
        <PlateMapColorBar cols={cols} range={range} rows={rows} />
      ) : null}
    </div>
  );
}
