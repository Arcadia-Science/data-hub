import {
  getMetadataArray,
  getMetadataField,
  getMetadataObjectArray,
  getMetadataRecord,
  sortWavelengths,
} from "@/components/runs/metadata-badges";
import { RunFilterLink } from "@/components/runs/run-filter-link";
import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { RunMetadataFilterParam } from "@/lib/api/run-metadata-filters";
import {
  AUNTY_EXPERIMENT_TYPE_COLORS,
  AUNTY_EXPERIMENT_TYPE_LABELS,
  buildWavelengthColorMap,
  CAPTURE_TYPE_COLORS,
  CHANNEL_COLOR_STYLES,
  COLOR_MODE_COLORS,
  DPI_COLORS,
  formatColorMode,
  getDyeChannelColor,
  IMAGING_MODE_COLORS,
  MEASUREMENT_MODE_COLORS,
  MEASUREMENT_TYPE_COLORS,
} from "@/lib/instrument-colors";
import { encodeAuntyTemperatureFilter } from "@/lib/runs/aunty-temperature-filter";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// Shared field component: label above value(s)
// ---------------------------------------------------------------------------

export function MetadataField({
  label,
  children,
}: {
  label: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-muted-foreground text-sm">{label}</span>
      <div className="flex flex-wrap items-center gap-1">{children}</div>
    </div>
  );
}

function MetadataRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return <MetadataField label={label}>{children}</MetadataField>;
}

function ColorBadge({
  value,
  colorClass,
}: {
  value: string;
  colorClass?: string;
}) {
  return <Badge className={cn("font-mono", colorClass)}>{value}</Badge>;
}

function FilterBadge({
  param,
  value,
  label = value,
  colorClass,
}: {
  param: RunMetadataFilterParam;
  value: string;
  label?: string;
  colorClass?: string;
}) {
  return (
    <RunFilterLink param={param} value={value}>
      <ColorBadge colorClass={colorClass} value={label} />
    </RunFilterLink>
  );
}

function FilterBadgeList({
  param,
  values,
  colorMap,
  maxVisible,
}: {
  param: RunMetadataFilterParam;
  values: string[];
  colorMap?: Record<string, string>;
  maxVisible?: number;
}) {
  const visible =
    maxVisible === undefined ? values : values.slice(0, maxVisible);
  const hidden = values.slice(visible.length);

  return (
    <>
      {visible.map((v) => (
        <FilterBadge
          colorClass={colorMap?.[v]}
          key={v}
          param={param}
          value={v}
        />
      ))}
      {hidden.length > 0 ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              aria-label={`${hidden.length} more`}
              className="cursor-default rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
              type="button"
            >
              <Badge className="font-mono" variant="outline">
                +{hidden.length}
              </Badge>
            </button>
          </TooltipTrigger>
          <TooltipContent className="max-w-sm">
            <div className="flex flex-wrap gap-1">
              {hidden.map((v) => (
                <ColorBadge colorClass={colorMap?.[v]} key={v} value={v} />
              ))}
            </div>
          </TooltipContent>
        </Tooltip>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// Plate reader
// ---------------------------------------------------------------------------

export function hasPlateReaderMetadata(metadata: Record<string, unknown>) {
  return Boolean(
    getMetadataArray(metadata, "wavelengths").length ||
      getMetadataField(metadata, "measurement_mode") ||
      getMetadataField(metadata, "measurement_type")
  );
}

export function PlateReaderRunBadges({
  metadata,
}: {
  metadata: Record<string, unknown>;
}) {
  const wavelengths = sortWavelengths(
    getMetadataArray(metadata, "wavelengths")
  );
  const mode = getMetadataField(metadata, "measurement_mode");
  const type = getMetadataField(metadata, "measurement_type");

  if (!(wavelengths.length || mode || type)) {
    return null;
  }

  const wavelengthColors = buildWavelengthColorMap(wavelengths);

  return (
    <>
      {type && (
        <MetadataRow label="Measurement Type">
          <FilterBadge
            colorClass={MEASUREMENT_TYPE_COLORS[type]}
            param="measurement_type"
            value={type}
          />
        </MetadataRow>
      )}
      {mode && (
        <MetadataRow label="Measurement Mode">
          <FilterBadge
            colorClass={MEASUREMENT_MODE_COLORS[mode]}
            param="measurement_mode"
            value={mode}
          />
        </MetadataRow>
      )}
      {wavelengths.length > 0 && (
        <MetadataRow
          label={wavelengths.length === 1 ? "Wavelength" : "Wavelengths"}
        >
          <FilterBadgeList
            colorMap={wavelengthColors}
            maxVisible={8}
            param="wavelength"
            values={wavelengths}
          />
        </MetadataRow>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Gel doc
// ---------------------------------------------------------------------------

export function hasGelDocMetadata(metadata: Record<string, unknown>) {
  return Boolean(
    getMetadataField(metadata, "capture_type") ||
      getMetadataField(metadata, "imaging_mode") ||
      getMetadataArray(metadata, "wavelengths").length ||
      getMetadataArray(metadata, "colors").length
  );
}

export function GelDocRunBadges({
  metadata,
}: {
  metadata: Record<string, unknown>;
}) {
  const captureType = getMetadataField(metadata, "capture_type");
  const imagingMode = getMetadataField(metadata, "imaging_mode");
  const wavelengths = sortWavelengths(
    getMetadataArray(metadata, "wavelengths")
  );
  const colors = getMetadataArray(metadata, "colors");

  if (!(captureType || imagingMode || wavelengths.length || colors.length)) {
    return null;
  }

  const wavelengthColors = buildWavelengthColorMap(wavelengths);

  return (
    <>
      {captureType && (
        <MetadataRow label="Capture Type">
          <FilterBadge
            colorClass={CAPTURE_TYPE_COLORS[captureType]}
            param="capture_type"
            value={captureType}
          />
        </MetadataRow>
      )}
      {imagingMode && (
        <MetadataRow label="Imaging Mode">
          <FilterBadge
            colorClass={IMAGING_MODE_COLORS[imagingMode]}
            param="imaging_mode"
            value={imagingMode}
          />
        </MetadataRow>
      )}
      {wavelengths.length > 0 && (
        <MetadataRow label="Wavelengths">
          <FilterBadgeList
            colorMap={wavelengthColors}
            param="gel_wavelength"
            values={wavelengths}
          />
        </MetadataRow>
      )}
      {colors.length > 0 && (
        <MetadataRow label="Colors">
          <FilterBadgeList
            colorMap={CHANNEL_COLOR_STYLES}
            param="gel_color"
            values={colors}
          />
        </MetadataRow>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// qPCR
// ---------------------------------------------------------------------------

export function hasQpcrMetadata(metadata: Record<string, unknown>) {
  return getMetadataArray(metadata, "dye_channels").length > 0;
}

export function QpcrRunBadges({
  metadata,
}: {
  metadata: Record<string, unknown>;
}) {
  const dyeChannels = getMetadataArray(metadata, "dye_channels");

  if (dyeChannels.length === 0) {
    return null;
  }

  return (
    <MetadataRow label="Dye Channels">
      {dyeChannels.map((ch) => (
        <FilterBadge
          colorClass={getDyeChannelColor(ch)}
          key={ch}
          param="dye_channel"
          value={ch}
        />
      ))}
    </MetadataRow>
  );
}

// ---------------------------------------------------------------------------
// TapeStation
// ---------------------------------------------------------------------------

export function hasTapeStationMetadata(metadata: Record<string, unknown>) {
  return Boolean(getMetadataField(metadata, "Tape Type"));
}

export function TapeStationRunBadges({
  metadata,
}: {
  metadata: Record<string, unknown>;
}) {
  const tapeType = getMetadataField(metadata, "Tape Type");

  if (!tapeType) {
    return null;
  }

  return (
    <MetadataRow label="Tape Type">
      <ColorBadge value={tapeType} />
    </MetadataRow>
  );
}

// ---------------------------------------------------------------------------
// Epson V700 Scanner
// ---------------------------------------------------------------------------

export function hasEpsonScannerMetadata(metadata: Record<string, unknown>) {
  return Boolean(
    getMetadataField(metadata, "dpi") ||
      getMetadataField(metadata, "color_mode")
  );
}

export function EpsonScannerRunBadges({
  metadata,
}: {
  metadata: Record<string, unknown>;
}) {
  const dpi = getMetadataField(metadata, "dpi");
  const colorMode = getMetadataField(metadata, "color_mode");

  if (!(dpi || colorMode)) {
    return null;
  }

  return (
    <>
      {dpi && (
        <MetadataRow label="DPI">
          <FilterBadge colorClass={DPI_COLORS[dpi]} param="dpi" value={dpi} />
        </MetadataRow>
      )}
      {colorMode && (
        <MetadataRow label="Color Mode">
          <FilterBadge
            colorClass={COLOR_MODE_COLORS[colorMode]}
            label={formatColorMode(colorMode)}
            param="color_mode"
            value={colorMode}
          />
        </MetadataRow>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Hina microscope
// ---------------------------------------------------------------------------

export interface HinaChannel {
  color: string | null;
  name: string;
}

// Parse `#rgb`, `#rrggbb`, `rgb(...)`, or the `white` literal into RGB. Anything
// else (named colors beyond `white`, hsl(), etc.) returns null and the caller
// falls back to using the raw color as-is.
function parseColorToRgb(
  color: string
): { r: number; g: number; b: number } | null {
  const trimmed = color.trim();
  const hex = trimmed.replace(/^#/, "");
  if (/^[0-9a-f]{3}$/i.test(hex)) {
    const [r, g, b] = hex.split("").map((c) => Number.parseInt(c + c, 16));
    return { r, g, b };
  }
  if (/^[0-9a-f]{6}$/i.test(hex)) {
    return {
      r: Number.parseInt(hex.slice(0, 2), 16),
      g: Number.parseInt(hex.slice(2, 4), 16),
      b: Number.parseInt(hex.slice(4, 6), 16),
    };
  }
  const rgbMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(trimmed);
  if (rgbMatch) {
    return {
      r: Number.parseInt(rgbMatch[1], 10),
      g: Number.parseInt(rgbMatch[2], 10),
      b: Number.parseInt(rgbMatch[3], 10),
    };
  }
  if (trimmed.toLowerCase() === "white") {
    return { r: 255, g: 255, b: 255 };
  }
  return null;
}

function relativeLuminance({
  r,
  g,
  b,
}: {
  r: number;
  g: number;
  b: number;
}): number {
  const linear = (v: number) => {
    const s = v / 255;
    return s <= 0.039_28 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

// Channel colors come straight from instrument metadata. Near-white colors are
// blended with `--foreground` so the text remains readable on light surfaces
// while staying vivid on dark ones, and the dot is ringed with `--border` so a
// white swatch is still visible.
const NEAR_WHITE_LUMINANCE = 0.85;

export interface ChannelBadgeStyle {
  badge: React.CSSProperties | undefined;
  dot: React.CSSProperties;
}

export function getHinaChannelBadgeStyle(
  color: string | null
): ChannelBadgeStyle {
  if (!color) {
    return { badge: undefined, dot: {} };
  }
  const rgb = parseColorToRgb(color);
  const isNearWhite =
    rgb !== null && relativeLuminance(rgb) > NEAR_WHITE_LUMINANCE;
  const textColor = isNearWhite ? "text-foreground" : color;
  return {
    badge: { color: textColor },
    dot: isNearWhite
      ? {
          backgroundColor: color,
          boxShadow: "inset 0 0 0 1px var(--border)",
        }
      : { backgroundColor: color },
  };
}

// Preferred dimension order for the `sizes` badge. ND2 files commonly include
// C (channels), Z (z-slices), T (time), Y (height), X (width); we render them
// in this order when present and append any unrecognised keys at the end so
// unknown dimensions still surface rather than being silently dropped.
const SIZE_DIMENSION_ORDER = ["T", "Z", "C", "Y", "X"];

export function extractHinaChannels(metadata: unknown): HinaChannel[] {
  const raw = getMetadataObjectArray(metadata, "channels");
  return raw
    .map((c) => {
      const name =
        c.name === null || c.name === undefined ? "" : String(c.name);
      const color = typeof c.color === "string" ? c.color : null;
      return { name, color };
    })
    .filter((c) => c.name.length > 0);
}

export function formatHinaSizes(sizes: Record<string, unknown>): string {
  const entries = Object.entries(sizes).filter(
    ([, v]) => typeof v === "number" || typeof v === "string"
  );
  if (entries.length === 0) {
    return "";
  }

  const known = SIZE_DIMENSION_ORDER.filter((k) =>
    entries.some(([ek]) => ek === k)
  );
  const unknown = entries
    .map(([k]) => k)
    .filter((k) => !SIZE_DIMENSION_ORDER.includes(k))
    .sort();
  const orderedKeys = [...known, ...unknown];

  const sizeMap = Object.fromEntries(entries) as Record<
    string,
    number | string
  >;

  // Separate spatial dimensions (Y x X) into a compact "HxW" group so the
  // badge reads like "C=4 · 256x256" rather than "C=4 · Y=256 · X=256".
  const spatial: string[] = [];
  if (sizeMap.Y !== null && sizeMap.Y !== undefined) {
    spatial.push(String(sizeMap.Y));
  }
  if (sizeMap.X !== null && sizeMap.X !== undefined) {
    spatial.push(String(sizeMap.X));
  }

  const scalar = orderedKeys
    .filter((k) => k !== "X" && k !== "Y")
    .map((k) => `${k}=${sizeMap[k]}`);

  const parts = [...scalar];
  if (spatial.length > 0) {
    parts.push(spatial.join("\u00d7"));
  }
  return parts.join(" \u00b7 ");
}

export function hasHinaMetadata(metadata: Record<string, unknown>) {
  return Boolean(
    extractHinaChannels(metadata).length ||
      getMetadataArray(metadata, "dimensions").length ||
      (getMetadataRecord(metadata, "sizes") &&
        Object.keys(getMetadataRecord(metadata, "sizes") ?? {}).length > 0)
  );
}

// Inline-styled badge using an arbitrary hex color for the label + dot.
// Used for Hina channels since channel color is run-specific and can't be
// baked into a static Tailwind palette.
function ChannelBadge({ name, color }: HinaChannel) {
  const { badge, dot } = getHinaChannelBadgeStyle(color);
  return (
    <Badge className="bg-slate-100 font-mono dark:bg-slate-950" style={badge}>
      {color ? (
        <span
          aria-hidden="true"
          className="inline-block size-2 rounded-full"
          style={dot}
        />
      ) : null}
      {name}
    </Badge>
  );
}

// Tooltip variant of `ChannelBadge`. The default tooltip surface uses
// `bg-foreground` + `text-background`, which inverts per theme — so the
// badge label inherits `currentColor` to stay readable on both the light-mode
// dark tooltip and the dark-mode light tooltip. The dot keeps the channel hex
// so the color cue is preserved.
function TooltipChannelBadge({ name, color }: HinaChannel) {
  return (
    <Badge className="bg-background/15 font-mono text-current">
      {color ? (
        <span
          aria-hidden="true"
          className="inline-block size-2 rounded-full"
          style={{ backgroundColor: color }}
        />
      ) : null}
      {name}
    </Badge>
  );
}

export function HinaChannelBadges({
  channels,
  maxVisible,
}: {
  channels: HinaChannel[];
  maxVisible?: number;
}) {
  if (channels.length === 0) {
    return <span className="text-foreground">&mdash;</span>;
  }

  if (maxVisible === undefined || channels.length <= maxVisible) {
    return (
      <div className="flex flex-wrap gap-1">
        {channels.map((c) => (
          <ChannelBadge color={c.color} key={c.name} name={c.name} />
        ))}
      </div>
    );
  }

  const visible = channels.slice(0, maxVisible);
  const hiddenCount = channels.length - maxVisible;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div className="flex flex-wrap gap-1">
          {visible.map((c) => (
            <ChannelBadge color={c.color} key={c.name} name={c.name} />
          ))}
          <Badge
            aria-label={`${hiddenCount} more`}
            className="font-mono text-muted-foreground"
            variant="outline"
          >
            +{hiddenCount}
          </Badge>
        </div>
      </TooltipTrigger>
      <TooltipContent className="max-w-none">
        <div className="flex flex-nowrap gap-1">
          {channels.map((c) => (
            <TooltipChannelBadge color={c.color} key={c.name} name={c.name} />
          ))}
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

export function HinaRunBadges({
  metadata,
}: {
  metadata: Record<string, unknown>;
}) {
  const channels = extractHinaChannels(metadata);
  const dimensions = getMetadataArray(metadata, "dimensions");
  const sizes = getMetadataRecord(metadata, "sizes");
  const sizesLabel = sizes ? formatHinaSizes(sizes) : "";

  if (channels.length === 0 && dimensions.length === 0 && !sizesLabel) {
    return null;
  }

  return (
    <>
      {channels.length > 0 && (
        <MetadataRow label={channels.length === 1 ? "Channel" : "Channels"}>
          {channels.map((c) => (
            <RunFilterLink key={c.name} param="hina_channel" value={c.name}>
              <ChannelBadge color={c.color} name={c.name} />
            </RunFilterLink>
          ))}
        </MetadataRow>
      )}
      {dimensions.length > 0 && (
        <MetadataRow label="Dimensions">
          <FilterBadgeList param="hina_dimension" values={dimensions} />
        </MetadataRow>
      )}
      {sizes && sizesLabel ? (
        <MetadataRow label="Sizes">
          <FilterBadge
            label={sizesLabel}
            param="hina_size"
            value={JSON.stringify(sizes)}
          />
        </MetadataRow>
      ) : null}
    </>
  );
}

// ---------- Aunty ----------

export function hasAuntyMetadata(metadata: Record<string, unknown>) {
  return Boolean(
    getMetadataField(metadata, "experiment_type") ||
      getMetadataField(metadata, "analysis_mode") ||
      getMetadataField(metadata, "start_temp_c") ||
      getMetadataField(metadata, "end_temp_c") ||
      getMetadataField(metadata, "temperature_c") ||
      getMetadataField(metadata, "rate_c_per_min")
  );
}

export function formatAuntyExperimentType(value: string): string {
  return AUNTY_EXPERIMENT_TYPE_LABELS[value] ?? value.replace(/_/g, " ");
}

export function formatAuntyTemperatureRange(
  start: string,
  end: string
): string {
  return `${start}\u2013${end} \u00b0C`;
}

export function formatAuntyHoldTemperature(value: string): string {
  return `${value} \u00b0C`;
}

export function formatAuntyTemperatureDisplay(
  metadata: Record<string, unknown>
): string | null {
  const startTemp = getMetadataField(metadata, "start_temp_c");
  const endTemp = getMetadataField(metadata, "end_temp_c");
  const holdTemp = getMetadataField(metadata, "temperature_c");
  if (startTemp && endTemp) {
    return formatAuntyTemperatureRange(startTemp, endTemp);
  }
  if (holdTemp) {
    return formatAuntyHoldTemperature(holdTemp);
  }
  return null;
}

function auntyTemperatureFilterValue(
  metadata: Record<string, unknown>
): string | null {
  const startTemp = getMetadataField(metadata, "start_temp_c");
  const endTemp = getMetadataField(metadata, "end_temp_c");
  if (startTemp && endTemp) {
    return encodeAuntyTemperatureFilter(startTemp, endTemp);
  }
  return getMetadataField(metadata, "temperature_c");
}

export function formatAuntyRampRate(rate: string): string {
  return `${rate} \u00b0C/min`;
}

export function AuntyRunBadges({
  metadata,
}: {
  metadata: Record<string, unknown>;
}) {
  // A workbook holding both a thermal ramp and a sizing run stores a list here.
  const experimentTypes = getMetadataArray(metadata, "experiment_type");
  const analysisMode = getMetadataField(metadata, "analysis_mode");
  const rate = getMetadataField(metadata, "rate_c_per_min");
  const tempRange = formatAuntyTemperatureDisplay(metadata);
  const tempFilter = auntyTemperatureFilterValue(metadata);

  if (!(experimentTypes.length || analysisMode || tempRange || rate)) {
    return null;
  }

  return (
    <>
      {experimentTypes.length > 0 && (
        <MetadataRow label="Experiment">
          {experimentTypes.map((type) => (
            <FilterBadge
              colorClass={AUNTY_EXPERIMENT_TYPE_COLORS[type]}
              key={type}
              label={formatAuntyExperimentType(type)}
              param="aunty_experiment_type"
              value={type}
            />
          ))}
        </MetadataRow>
      )}
      {analysisMode && (
        <MetadataRow label="Analysis mode">
          <FilterBadge param="aunty_analysis_mode" value={analysisMode} />
        </MetadataRow>
      )}
      {tempRange && tempFilter ? (
        <MetadataRow label="Temperature">
          <FilterBadge
            label={tempRange}
            param="aunty_temperature"
            value={tempFilter}
          />
        </MetadataRow>
      ) : null}
      {rate && (
        <MetadataRow label="Ramp rate">
          <FilterBadge
            label={formatAuntyRampRate(rate)}
            param="aunty_ramp_rate"
            value={rate}
          />
        </MetadataRow>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Default / generic — each key gets a row with outline badge value(s)
// ---------------------------------------------------------------------------

function formatBadgeValue(value: unknown): string[] | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (Array.isArray(value)) {
    const strings = value.map(String).filter(Boolean);
    return strings.length > 0 ? strings : null;
  }
  if (typeof value === "object") {
    return [JSON.stringify(value)];
  }
  const s = String(value);
  return s ? [s] : null;
}

function formatLabel(key: string): string {
  return key.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export function hasDefaultMetadata(metadata: Record<string, unknown>) {
  return Object.values(metadata).some((v) => formatBadgeValue(v) !== null);
}

export function DefaultRunBadges({
  metadata,
}: {
  metadata: Record<string, unknown>;
}) {
  const rows = Object.entries(metadata)
    .map(([key, value]) => ({
      key,
      label: formatLabel(key),
      values: formatBadgeValue(value),
    }))
    .filter((r): r is typeof r & { values: string[] } => r.values !== null);

  if (rows.length === 0) {
    return null;
  }

  return (
    <>
      {rows.map(({ key, label, values }) => (
        <MetadataRow key={key} label={label}>
          {values.map((v, i) => (
            <ColorBadge key={`${v}-${i}`} value={v} />
          ))}
        </MetadataRow>
      ))}
    </>
  );
}
