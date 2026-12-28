import { PlateMap } from "@data-hub/display/plate-map";
import { PlateMapWell } from "@data-hub/display/plate-map-well";
import { LAST_READING, range, wellColor } from "./plate-readings";

const ROWS = 8;
const COLS = 12;

/** The plate at its last reading, colored as the run page colors it. */
export function KineticPlate({ colorBar = false }: { colorBar?: boolean }) {
  return (
    <div className="@container">
      <PlateMap
        cols={COLS}
        range={colorBar ? range : undefined}
        renderWell={({ col, row }) => (
          <PlateMapWell
            background={wellColor(row * COLS + col, LAST_READING)}
            col={col}
            row={row}
          />
        )}
        rows={ROWS}
      />
    </div>
  );
}
