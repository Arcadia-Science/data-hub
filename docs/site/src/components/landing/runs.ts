import { alice } from "./people";

export interface Run {
  id: string;
  instrument: string;
}

// Run IDs, instruments and lab notebooks from the web app's seed data,
// `web/lib/db/seed.ts`. Instrument names are shortened to fit.
export const kineticRun = {
  id: "260710_OD595_kinetic_EEE",
  instrument: "SpectraMax iD5",
  notebook: "Osmotic stress panel",
  ranBy: alice,
};

const endpointRun: Run = {
  id: "012926_AR_OD750",
  instrument: "SpectraMax iD3",
};

const fplcRun: Run = {
  id: "260721",
  instrument: "Jolene FPLC",
};

// This ID is made up instead of taken from the seed data, so that it doesn't
// look like a real run.
const qpcrRun: Run = {
  id: "Experiment_20260214",
  instrument: "Azure Cielo qPCR",
};

export const microscopeRun: Run = {
  id: "20260315_091522_101",
  instrument: "Hina Microscope",
};

/** The list that the assistant finds the microscope run in. */
export const assistantRuns: readonly Run[] = [
  kineticRun,
  endpointRun,
  microscopeRun,
  fplcRun,
  qpcrRun,
];
