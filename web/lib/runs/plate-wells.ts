// Plate geometry shared by every well-plate report (Aunty, qPCR melting).
// Kept instrument-agnostic so a new plate viewer does not have to import from
// another instrument's module.

// biome-ignore lint/performance/noBarrelFile: the docs site can import the sparkline geometry only from the shared folder.
export {
  type PlatePoint,
  SPARKLINE_HEIGHT,
  SPARKLINE_PAD,
  SPARKLINE_WIDTH,
  type SparklineGeometry,
  sparklineGeometry,
} from "@/components/display/sparkline-geometry";

export function parseWellPosition(
  well: string
): { col: number; row: number } | null {
  const match = /^([A-P])(\d{1,2})$/i.exec(well.trim());
  if (!match) {
    return null;
  }
  return {
    row: match[1].toUpperCase().charCodeAt(0) - 65,
    col: Number.parseInt(match[2], 10) - 1,
  };
}

export function compareWells(a: string, b: string): number {
  const pa = parseWellPosition(a);
  const pb = parseWellPosition(b);
  if (pa && pb) {
    return pa.row - pb.row || pa.col - pb.col;
  }
  return a.localeCompare(b);
}

export interface PlateLayout<W> {
  byPos: Map<string, W>;
  cols: number;
  rows: number;
  // Wells whose label is not a plate position such as `A1`. The grid lists
  // them apart from the plate instead of dropping them.
  unplaced: W[];
}

export function plateCellKey(row: number, col: number): string {
  return `${row}-${col}`;
}

// Places each well on a row and column from its label. The grid is as large as
// the furthest well, so a 96-well and a 384-well plate both fit.
export function buildPlateLayout<W extends { well: string }>(
  wells: readonly W[]
): PlateLayout<W> {
  let maxRow = 0;
  let maxCol = 0;
  const byPos = new Map<string, W>();
  const unplaced: W[] = [];
  for (const well of wells) {
    const pos = parseWellPosition(well.well);
    if (!pos) {
      unplaced.push(well);
      continue;
    }
    maxRow = Math.max(maxRow, pos.row);
    maxCol = Math.max(maxCol, pos.col);
    byPos.set(plateCellKey(pos.row, pos.col), well);
  }
  return { rows: maxRow + 1, cols: maxCol + 1, byPos, unplaced };
}
