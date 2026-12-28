import { QPCR_MELTING_SERIES_META } from "@data-hub/display/qpcr-melting-series";
import { QpcrMeltingSparkline } from "@data-hub/display/qpcr-melting-sparkline";
import { sparklineGeometry } from "@data-hub/display/sparkline-geometry";
import melting from "./melting-curves.json";

// `melting-curves.json` holds wells A1 to D6 of Channel3 in
// `lambda/tests/fixtures/azure_cielo_qpcr_MeltingCurve.csv`, after the qPCR
// processor worked out the derivative and thinned each curve to the 24 points
// that the run page draws.
const { temperatures, wells } = melting;

function line(id: "derivative" | "fluorescence", values: number[]) {
  return {
    geometry: sparklineGeometry(
      values.map((y, index) => ({ x: temperatures[index], y }))
    ),
    meta: QPCR_MELTING_SERIES_META[id],
  };
}

/**
 * One corner of a qPCR plate. The tiles rebuild
 * `web/components/runs/qpcr/qpcr-melting-plate-grid.tsx`.
 */
export function MeltingCurves() {
  return (
    <div className="grid grid-cols-6 gap-1.5">
      {wells.map((well) => (
        <div
          className="flex aspect-square flex-col overflow-hidden rounded-lg border bg-background"
          key={well.well}
        >
          <span className="px-1 pt-0.5 font-mono text-[10px] text-muted-foreground leading-none">
            {well.well}
          </span>
          <div className="min-h-0 flex-1 px-0.5 pb-0.5">
            <QpcrMeltingSparkline
              lines={[
                line("derivative", well.derivative),
                line("fluorescence", well.fluorescence),
              ]}
            />
          </div>
        </div>
      ))}
    </div>
  );
}
