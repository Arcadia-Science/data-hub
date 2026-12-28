import { PlateMap } from "@data-hub/display/plate-map";
import { heatmapColor } from "@data-hub/display/plate-map-values";
import { PlateMapWell } from "@data-hub/display/plate-map-well";
import plate from "./kinetic-plate.json";

// `kinetic-plate.json` holds 24 of the 241 readings of the first plate, Plate4,
// in `lambda/tests/fixtures/spectramax_plate_reader_kinetic.xls`. They are
// closer together after hour 10, when the wells start to change. Each reading
// lists wells A1 to H12, row by row. `range` covers all 241 readings, because
// the run page colors every reading of a plate on one scale.
const ROWS = 8;
const COLS = 12;

const { range, readings } = plate;

export const [firstReading] = readings;
export const lastReading = readings.at(-1) ?? firstReading;

/** The plate at its last reading, colored as the run page colors it. */
export function KineticPlate({ colorBar = false }: { colorBar?: boolean }) {
  return (
    <div className="@container">
      <PlateMap
        cols={COLS}
        range={colorBar ? range : undefined}
        renderWell={({ col, row }) => {
          const [background] = heatmapColor(
            lastReading.values[row * COLS + col],
            range.min,
            range.max
          );
          return <PlateMapWell background={background} col={col} row={row} />;
        }}
        rows={ROWS}
      />
    </div>
  );
}
