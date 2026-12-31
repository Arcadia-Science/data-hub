// An area with the attribute `data-autoplay` moves by itself while it is on
// screen, for readers who allow motion.

/**
 * Tells `onChange` when enough of an element comes on screen, and when it leaves
 * again. That is 15% of it, unless `threshold` is another part. Returns a
 * function that stops watching.
 */
export function watchOnScreen(
  element: Element,
  onChange: (isOnScreen: boolean) => void,
  threshold = 0.15
): () => void {
  const observer = new IntersectionObserver(
    (entries) => onChange(entries.at(-1)?.isIntersecting ?? false),
    { threshold }
  );
  observer.observe(element);
  return () => observer.disconnect();
}

/**
 * Whether the reader is pointing at an area or has the keyboard focus in it. The
 * `landing-line` class pauses for the same reasons.
 */
export function isPaused(area: Element): boolean {
  const isHovered =
    window.matchMedia("(hover: hover)").matches && area.matches(":hover");
  return isHovered || area.matches(":focus-visible, :has(:focus-visible)");
}
