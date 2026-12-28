// How a well's value becomes a color and a label. Plain functions, so an
// animation can color wells without rendering React.

// Plotly Plasma sequential colorscale stops as [R, G, B].
const PLASMA_STOPS: [number, number, number][] = [
  [13, 8, 135],
  [70, 3, 159],
  [114, 1, 168],
  [156, 23, 158],
  [189, 55, 134],
  [216, 87, 107],
  [237, 121, 83],
  [251, 159, 58],
  [253, 202, 38],
  [240, 249, 33],
];

function lerpRgb(
  a: [number, number, number],
  b: [number, number, number],
  t: number
): [number, number, number] {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

function plasmaRgb(t: number): [number, number, number] {
  const n = PLASMA_STOPS.length - 1;
  const scaled = Math.max(0, Math.min(1, t)) * n;
  const i = Math.min(Math.floor(scaled), n - 1);
  return lerpRgb(PLASMA_STOPS[i], PLASMA_STOPS[i + 1], scaled - i);
}

/** The scale's CSS color at `t`, from 0 (lowest) to 1 (highest). */
export function plasmaColor(t: number): string {
  const [r, g, b] = plasmaRgb(t);
  return `rgb(${r},${g},${b})`;
}

// Returns [background, foreground] CSS color strings.
export function heatmapColor(
  value: number,
  min: number,
  max: number
): [string, string] {
  if (max === min) {
    const mid = PLASMA_STOPS[Math.floor((PLASMA_STOPS.length - 1) / 2)];
    return [`rgb(${mid[0]},${mid[1]},${mid[2]})`, "#fff"];
  }
  const [r, g, b] = plasmaRgb((value - min) / (max - min));
  // Perceived luminance (rec. 709) for text contrast.
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const fg = lum < 140 ? "#fff" : "hsl(330 30% 15%)";
  return [`rgb(${r},${g},${b})`, fg];
}

export function formatWellValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "number") {
    return Number.isInteger(value)
      ? String(value)
      : value.toPrecision(4).replace(/\.?0+$/, "");
  }
  return String(value);
}
