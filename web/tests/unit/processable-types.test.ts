import { describe, expect, it } from "vitest";
import type { InstrumentType } from "@/lib/db/schema";
import {
  PROCESSABLE_INSTRUMENT_TYPES,
  PROCESSOR_FILE_ENDINGS,
  processorAcceptsFilename,
} from "@/lib/instruments/processable-types";

// The cases mirror `TestFilenameGates.test_per_type_gate` in
// `lambda/tests/test_processors.py`. Other tests in that file check that the
// endings map and the run.json pattern match the Lambda's.

const CASES: [InstrumentType, string, boolean][] = [
  ["qpcr", "Experiment_20260101_Cq Values.csv", true],
  ["qpcr", "Experiment_20260101_cq values.CSV", true],
  ["qpcr", "Experiment_20260101_MeltingCurve.csv", true],
  ["qpcr", "Experiment_20260101_meltingcurve.CSV", true],
  ["qpcr", "Experiment_20260101_Amplification Values.csv", true],
  ["qpcr", "Experiment_20260101_Dye calibration.csv", true],
  ["qpcr", "Experiment_20260101_Post Processed Amp Values.csv", true],
  ["qpcr", "Experiment_20260101_JBEM_rep1_Report.PDF", true],
  ["qpcr", "Experiment_20260101_Report.pdf", true],
  ["qpcr", "Experiment_20260101.AZE", true],
  ["qpcr", "experiment.aze", true],
  ["qpcr", "Experiment_20260101.aze.bak", false],
  ["qpcr", "Experiment_20260101_notes.txt", false],
  ["plate_reader", "plate.xls", true],
  ["plate_reader", "PLATE.XLS", true],
  ["plate_reader", "plate.xlsx", false],
  ["gel_doc", "gel.tif", true],
  ["gel_doc", "gel.tiff", true],
  ["gel_doc", "gel.TIF", true],
  ["gel_doc", "gel.png", false],
  ["tape_station", "report.pdf", true],
  ["tape_station", "peaks.csv", false],
  ["hina_microscope", "well.nd2", true],
  ["hina_microscope", "well.tif", false],
  ["epson_v700_scanner", "scan.tif", true],
  ["epson_v700_scanner", "scan.tiff", true],
  ["epson_v700_scanner", "scan.jpg", false],
  ["fplc", "chromatogram.pdf", true],
  ["fplc", "notes.txt", false],
  ["dishcam", "stack.tif", true],
  ["dishcam", "stack.tiff", true],
  ["dishcam", "stack.TIF", true],
  ["dishcam", "run.json", true],
  ["dishcam", "RUN.JSON", true],
  ["dishcam", "notes.json", false],
  ["dishcam", "stack.png", false],
  ["aunty", "Aunty_export_2026-03-15T09-22-11.xlsx", true],
  ["aunty", "Aunty_export_2026-03-15T09-22-11.XLSX", true],
  ["aunty", "Aunty_export_2026-03-15T09-22-11.xls", false],
];

describe("processorAcceptsFilename", () => {
  it.each(CASES)("%s accepts %j: %s", (instrumentType, filename, expected) => {
    expect(processorAcceptsFilename(instrumentType, filename)).toBe(expected);
  });

  it("accepts the run.json name a later copy gets, in any case", () => {
    expect(processorAcceptsFilename("dishcam", "run~0123abcd.json")).toBe(true);
    expect(
      processorAcceptsFilename("dishcam", "run~0123abcd0123abcd.json")
    ).toBe(true);
    expect(processorAcceptsFilename("dishcam", "RUN~0123ABCD.JSON")).toBe(true);
  });

  it("rejects a run.json name with a bad suffix", () => {
    expect(processorAcceptsFilename("dishcam", "run~xyz.json")).toBe(false);
    expect(processorAcceptsFilename("dishcam", "run~0123abc.json")).toBe(false);
    expect(processorAcceptsFilename("dishcam", "my-run.json")).toBe(false);
  });

  it("reads a PDF only on the types whose processor reads PDFs", () => {
    expect(processorAcceptsFilename("dishcam", "report.pdf")).toBe(false);
    expect(processorAcceptsFilename("tape_station", "report.pdf")).toBe(true);
  });

  it("accepts nothing on a type with no processor", () => {
    expect(processorAcceptsFilename("generic", "report.pdf")).toBe(false);
    expect(processorAcceptsFilename("generic", "run.json")).toBe(false);
    expect(processorAcceptsFilename("generic", "stack.tif")).toBe(false);
  });

  it("applies the run.json pattern to DishCam only", () => {
    expect(processorAcceptsFilename("gel_doc", "run.json")).toBe(false);
  });
});

describe("PROCESSOR_FILE_ENDINGS", () => {
  it("has an entry for every processable type, in lowercase", () => {
    expect(Object.keys(PROCESSOR_FILE_ENDINGS).sort()).toEqual(
      [...PROCESSABLE_INSTRUMENT_TYPES].sort()
    );
    for (const endings of Object.values(PROCESSOR_FILE_ENDINGS)) {
      for (const ending of endings) {
        expect(ending).toBe(ending.toLowerCase());
        expect(ending.startsWith(".")).toBe(true);
      }
    }
  });
});
