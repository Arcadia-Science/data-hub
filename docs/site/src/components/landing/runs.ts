import { alice, bob, carol, emma, grace, type Person } from "./people";

export interface Run {
  id: string;
  instrument: string;
  notebook: string;
  ranBy: Person;
}

// Run IDs, instruments and lab notebooks from the web app's seed data,
// `web/lib/db/seed.ts`. Instrument names are shortened to fit.
export const kineticRun: Run = {
  id: "260710_OD595_kinetic_EEE",
  instrument: "SpectraMax iD5",
  notebook: "Osmotic stress panel",
  ranBy: alice,
};

const endpointRun: Run = {
  id: "012926_AR_OD750",
  instrument: "SpectraMax iD3",
  notebook: "Osmotic stress panel",
  ranBy: bob,
};

const fplcRun: Run = {
  id: "260721",
  instrument: "Jolene FPLC",
  notebook: "Gel ladder calibration",
  ranBy: carol,
};

const secondEndpointRun: Run = {
  id: "260721_OD750_AAA",
  instrument: "SpectraMax iD5",
  notebook: "Heat stress time course",
  ranBy: alice,
};

export const qpcrRun: Run = {
  id: "Experiment_20260129",
  instrument: "Azure Cielo qPCR",
  notebook: "Osmotic stress panel",
  ranBy: grace,
};

export const microscopeRun: Run = {
  id: "20260315_091522_101",
  instrument: "Hina Microscope",
  notebook: "Heat stress time course",
  ranBy: emma,
};

/** The runs table in the web app section. */
export const tableRuns: readonly Run[] = [
  kineticRun,
  endpointRun,
  fplcRun,
  secondEndpointRun,
  qpcrRun,
  microscopeRun,
];

/** The list that the assistant finds the microscope run in. */
export const assistantRuns: readonly Run[] = [
  kineticRun,
  endpointRun,
  microscopeRun,
  fplcRun,
  qpcrRun,
];
