export const QPCR_MELTING_SERIES_IDS = ["derivative", "fluorescence"] as const;

export type QpcrMeltingSeriesId = (typeof QPCR_MELTING_SERIES_IDS)[number];

export interface QpcrMeltingSeriesMeta {
  color: string;
  id: QpcrMeltingSeriesId;
  label: string;
  yLabel: string;
}

export const QPCR_MELTING_SERIES_META: Record<
  QpcrMeltingSeriesId,
  QpcrMeltingSeriesMeta
> = {
  derivative: {
    id: "derivative",
    label: "Derivative",
    yLabel: "\u2212dF%/dT",
    color: "#0d9488",
  },
  fluorescence: {
    id: "fluorescence",
    label: "Melt curve",
    yLabel: "Fluorescence (% of max)",
    color: "#2563eb",
  },
};
