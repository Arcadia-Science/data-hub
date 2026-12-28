import { cn } from "@/lib/cn";

// A drawn field of 14 cells. Positions and sizes are percentages of the image.
const CELLS = [
  { x: 8, y: 10, size: 13.1, radius: "44% 52% 54% 47%" },
  { x: 34, y: 5, size: 14.2, radius: "56% 52% 58% 50%" },
  { x: 62, y: 9, size: 15.6, radius: "44% 50% 49% 54%" },
  { x: 82, y: 24, size: 17.1, radius: "47% 50% 54% 58%" },
  { x: 20, y: 32, size: 18.9, radius: "50% 54% 52% 49%" },
  { x: 46, y: 28, size: 15.1, radius: "54% 44% 52% 54%" },
  { x: 66, y: 40, size: 17.5, radius: "58% 55% 50% 52%" },
  { x: 6, y: 54, size: 16.6, radius: "49% 51% 50% 52%" },
  { x: 32, y: 56, size: 16.4, radius: "54% 58% 54% 50%" },
  { x: 54, y: 62, size: 15.6, radius: "52% 52% 44% 50%" },
  { x: 78, y: 62, size: 15.5, radius: "52% 45% 55% 54%" },
  { x: 16, y: 78, size: 17.4, radius: "50% 49% 51% 44%" },
  { x: 42, y: 82, size: 13.1, radius: "50% 44% 58% 55%" },
  { x: 66, y: 82, size: 17.8, radius: "54% 45% 52% 51%" },
] as const;

/**
 * What each layer draws in a cell. `inset` is how far it sits inside the
 * cell's edge, as a percentage of the image, so that a cell's nucleus is
 * smaller than its body.
 */
const LAYERS = {
  brightfield: {
    className: "border-2 border-white/50 bg-white/8",
    inset: 0,
  },
  fitc: {
    className: "bg-[radial-gradient(circle_at_45%_40%,#7cf29c,#12803a_80%)]",
    inset: 2,
  },
  tritc: {
    className: "bg-[radial-gradient(circle,#ffd0b5,#ed4f53_70%)]",
    inset: 4.6,
  },
  outlines: {
    className: "border-[2.5px] border-landing-yellow",
    inset: 0,
  },
};

/** The three channels of the Hina Microscope run, from the bottom layer up. */
export const CHANNELS = [
  { background: "#262626", layer: "brightfield", name: "Brightfield" },
  { background: "rgb(18 128 58 / 28%)", layer: "fitc", name: "FITC" },
  { background: "rgb(237 79 83 / 28%)", layer: "tritc", name: "TRITC" },
] as const;

/** Turns a channel image so that several can sit above each other in depth. */
export const TILTED = "perspective(1400px) rotateX(50deg) rotateZ(-38deg)";

export function Cells({ layer }: { layer: keyof typeof LAYERS }) {
  const { className, inset } = LAYERS[layer];
  return CELLS.map((cell) => (
    <span
      className={cn("absolute", className)}
      key={`${cell.x}-${cell.y}`}
      style={{
        borderRadius: cell.radius,
        height: `${cell.size - inset * 2}%`,
        left: `${cell.x + inset}%`,
        top: `${cell.y + inset}%`,
        width: `${cell.size - inset * 2}%`,
      }}
    />
  ));
}
