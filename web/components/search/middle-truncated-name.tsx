"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { Highlight } from "@/components/search/highlight";
import { middleTruncate } from "@/lib/middle-truncate";
import { cn } from "@/lib/utils";

// Without side padding, so every character, marked or not, is the same width
// and the count of characters that fit stays right.
const MARK_CLASS_NAME =
  "rounded-[3px] bg-primary/15 text-primary dark:bg-primary/25";

let measuringContext: CanvasRenderingContext2D | null | undefined;

// How many characters of the element's font fit across it. The font is
// monospaced, so one character's width gives the count.
function charsThatFit(element: HTMLElement): number | null {
  measuringContext ??= document.createElement("canvas").getContext("2d");
  if (!measuringContext) {
    return null;
  }
  const style = getComputedStyle(element);
  measuringContext.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const charWidth = measuringContext.measureText("0").width;
  return charWidth > 0 ? Math.floor(element.clientWidth / charWidth) : null;
}

/**
 * A run ID or filename in monospace that fills the rest of its row and, when
 * it's too long, loses characters from the middle rather than the end. It
 * measures its own width, so the cut follows the dialog's size. Screen readers
 * and the hover tooltip get the whole name.
 */
export function MiddleTruncatedName({
  text,
  query,
  className,
}: {
  text: string;
  query: string;
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [maxChars, setMaxChars] = useState<number | null>(null);

  // A layout effect, so the first paint already shows the shortened name.
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) {
      return;
    }
    const measure = () => setMaxChars(charsThatFit(element));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const shown =
    maxChars === null ? text : middleTruncate(text, maxChars, query);
  const shortened = shown !== text;

  return (
    <span
      className={cn(
        // Before the first measurement, or if measuring fails, the end is cut.
        "min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap font-mono",
        className
      )}
      ref={ref}
      title={shortened ? text : undefined}
    >
      {shortened ? <span className="sr-only">{text}</span> : null}
      <span aria-hidden={shortened ? true : undefined}>
        <Highlight className={MARK_CLASS_NAME} query={query} text={shown} />
      </span>
    </span>
  );
}
