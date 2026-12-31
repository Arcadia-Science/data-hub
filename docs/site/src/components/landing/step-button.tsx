import type { ComponentProps } from "react";
import { cn } from "@/lib/cn";

/**
 * A button with a line above it, which is drawn over in the text color while the
 * button's step is the current one. In a held section the lines of the steps
 * before it stay drawn too.
 */
export function StepButton({
  children,
  className,
  current,
  index,
  onLineEnd,
  ...props
}: Omit<ComponentProps<"button">, "type"> & {
  /** The current step, counted from 0. */
  current: number;
  /** This button's own step. */
  index: number;
  /** Runs when the line has filled by itself, to show the next step. */
  onLineEnd: () => void;
}) {
  return (
    <button
      {...props}
      className={cn(
        "relative w-full cursor-pointer border-t text-left font-medium",
        className
      )}
      type="button"
    >
      {index === current ? (
        <span
          aria-hidden="true"
          className="landing-line unready:invisible absolute -top-px left-0 h-[1.5px] w-full bg-current"
          onAnimationEnd={onLineEnd}
        />
      ) : null}
      {index < current ? (
        <span
          aria-hidden="true"
          className="unready:invisible absolute -top-px left-0 held:block hidden h-[1.5px] w-full bg-current"
        />
      ) : null}
      {children}
    </button>
  );
}
