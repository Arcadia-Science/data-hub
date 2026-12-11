import type { InstrumentType } from "@/lib/db/schema";

// Instrument types that have a processor entry in
// `lambda/src/data_hub_lambda/processors.py`. Keep in sync when adding a
// processor — types without a handler (e.g. `generic`, `instant_raman`) stay out.
// Add the type to `PROCESSOR_FILE_ENDINGS` below too.
// `lambda/tests/test_processors.py` fails when either list disagrees with
// `processors.py`.
export const PROCESSABLE_INSTRUMENT_TYPES = [
  "qpcr",
  "plate_reader",
  "gel_doc",
  "tape_station",
  "hina_microscope",
  "epson_v700_scanner",
  "fplc",
  "dishcam",
  "aunty",
] as const satisfies readonly InstrumentType[];

export type ProcessableInstrumentType =
  (typeof PROCESSABLE_INSTRUMENT_TYPES)[number];

const PROCESSABLE_SET = new Set<string>(PROCESSABLE_INSTRUMENT_TYPES);

export function isProcessableInstrumentType(
  instrumentType: InstrumentType
): instrumentType is ProcessableInstrumentType {
  return PROCESSABLE_SET.has(instrumentType);
}

// The lowercase file endings each processor reads. This mirrors the filename
// gates in `lambda/src/data_hub_lambda/processors.py`: the Lambda marks any
// file that misses its type's gate as Failed, so a whole-run reprocess must
// not queue those files. `lambda/tests/test_processors.py` checks that the two
// agree, and the test reads this object as text, so keep it a plain literal of
// double-quoted strings. DishCam also reads a `run.json` sidecar, which
// `DISHCAM_RUN_JSON_RE` covers.
export const PROCESSOR_FILE_ENDINGS = {
  qpcr: [".csv", ".pdf", ".aze"],
  plate_reader: [".xls"],
  gel_doc: [".tif", ".tiff"],
  tape_station: [".pdf"],
  hina_microscope: [".nd2"],
  epson_v700_scanner: [".tif", ".tiff"],
  fplc: [".pdf"],
  dishcam: [".tif", ".tiff"],
  aunty: [".xlsx"],
} as const satisfies Record<ProcessableInstrumentType, readonly string[]>;

// Mirrors `_RUN_JSON_RE` in `lambda/src/data_hub_lambda/dishcam/filenames.py`,
// which matches `run.json` and the `run~<hex>.json` name a later copy gets.
// The test in `lambda/tests/test_processors.py` compares the two sources, so
// change them together.
export const DISHCAM_RUN_JSON_RE =
  /^run(?:~[0-9a-f]{8}(?:[0-9a-f]{8})?)?\.json$/i;

// True when the Lambda would hand `filename` to the type's processor instead
// of marking it Failed. Types with no processor accept nothing.
export function processorAcceptsFilename(
  instrumentType: InstrumentType,
  filename: string
): boolean {
  if (!isProcessableInstrumentType(instrumentType)) {
    return false;
  }
  const name = filename.toLowerCase();
  if (PROCESSOR_FILE_ENDINGS[instrumentType].some((s) => name.endsWith(s))) {
    return true;
  }
  return instrumentType === "dishcam" && DISHCAM_RUN_JSON_RE.test(filename);
}
