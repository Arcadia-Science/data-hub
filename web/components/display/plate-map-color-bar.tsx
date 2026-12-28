import { formatWellValue } from "./plate-map-values";

const SCALE_TEXT_CLASS =
  "text-muted-foreground text-[length:clamp(0.4375rem,1.6cqw,0.75rem)]";

export interface PlateMapRange {
  max: number;
  min: number;
}

/**
 * The color bar of a `PlateMap`. It shares the plate's grid so the rectangle
 * aligns with wells A…H; max and min sit in the header row and a trailing row.
 */
export function PlateMapColorBar({
  cols,
  range,
  rows,
}: {
  cols: number;
  range: PlateMapRange;
  rows: number;
}) {
  return (
    <>
      <div
        className={`ml-4 flex items-end justify-center pb-0.5 ${SCALE_TEXT_CLASS}`}
        style={{ gridRow: 1, gridColumn: cols + 3 }}
      >
        <span className="font-mono tabular-nums">
          {formatWellValue(range.max)}
        </span>
      </div>
      <div
        className="ml-4 w-4 self-stretch overflow-hidden rounded-md"
        style={{
          gridRow: `2 / ${rows + 2}`,
          gridColumn: cols + 3,
          background:
            "linear-gradient(to top, rgb(13,8,135), rgb(189,55,134), rgb(253,202,38), rgb(240,249,33))",
        }}
      />
      <div
        className={`ml-4 flex items-start justify-center pt-0.5 ${SCALE_TEXT_CLASS}`}
        style={{ gridRow: rows + 2, gridColumn: cols + 3 }}
      >
        <span className="font-mono tabular-nums">
          {formatWellValue(range.min)}
        </span>
      </div>
    </>
  );
}
