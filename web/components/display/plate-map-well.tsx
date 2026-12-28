import type { ComponentProps } from "react";

const WELL_CLASS =
  "flex aspect-square w-full min-w-0 items-center justify-center overflow-hidden rounded font-mono tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring text-[length:clamp(0.5rem,1.6cqw,0.75rem)] leading-none";

const VARIANT_CLASS = {
  empty: "border border-transparent",
  heatmap: "transition-colors",
  plain: "border border-border bg-muted/50",
};

// `cn` can't be imported here, so classes are joined, never merged. That is why
// a well takes a `variant` and no `className` or `style`.
interface PlateMapWellProps
  extends Omit<ComponentProps<"div">, "className" | "style"> {
  /** Fill color of a `heatmap` well. */
  background?: string;
  /** Zero-based column. */
  col: number;
  /** Text color of a `heatmap` well. */
  foreground?: string;
  /** Zero-based row. */
  row: number;
  variant?: keyof typeof VARIANT_CLASS;
}

/**
 * One well of a `PlateMap`. Its text, if any, goes in `children`.
 *
 * Other props and the ref go to the element, so it can be a tooltip's trigger.
 * `data-cell="row-col"` identifies the well to code that works on the DOM.
 */
export function PlateMapWell({
  background,
  children,
  col,
  foreground,
  row,
  variant = "heatmap",
  ...props
}: PlateMapWellProps) {
  return (
    <div
      {...props}
      className={`${WELL_CLASS} ${VARIANT_CLASS[variant]}`}
      data-cell={`${row}-${col}`}
      style={{
        gridRow: row + 2,
        gridColumn: col + 2,
        ...(variant === "heatmap"
          ? { backgroundColor: background, color: foreground }
          : {}),
      }}
    >
      {children}
    </div>
  );
}
