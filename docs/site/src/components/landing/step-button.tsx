import type { ComponentProps } from "react";
import { cn } from "@/lib/cn";

/**
 * A button with a line above it, which is drawn over in the text color while
 * `selected` is set. The caller says what kind of button it is to screen
 * readers, with `aria-current` for a step or `aria-pressed` for a tab.
 */
export function StepButton({
  children,
  className,
  selected,
  ...props
}: Omit<ComponentProps<"button">, "type"> & { selected: boolean }) {
  return (
    <button
      {...props}
      className={cn(
        "relative w-full cursor-pointer border-t text-left font-medium",
        className
      )}
      type="button"
    >
      {selected ? (
        <span
          aria-hidden="true"
          className="absolute -top-px left-0 h-0.5 w-full bg-current"
        />
      ) : null}
      {children}
    </button>
  );
}
