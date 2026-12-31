// An area with the attribute `data-autoplay` moves by itself while it is on
// screen, for readers who allow motion.

function watch(
  element: Element,
  onChange: (isInView: boolean) => void,
  options: IntersectionObserverInit
): () => void {
  const observer = new IntersectionObserver(
    (entries) => onChange(entries.at(-1)?.isIntersecting ?? false),
    options
  );
  observer.observe(element);
  return () => observer.disconnect();
}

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
  return watch(element, onChange, { threshold });
}

/**
 * The same for when an element reaches the middle fifth of the window. Unlike a
 * part of the element, that also works for one that is taller than the window.
 */
export function watchInMiddle(
  element: Element,
  onChange: (isInMiddle: boolean) => void
): () => void {
  return watch(element, onChange, { rootMargin: "-40% 0px" });
}

/** Whether the reader is pointing at an area or has the keyboard focus in it. */
export function isPaused(area: Element): boolean {
  const isHovered =
    window.matchMedia("(hover: hover)").matches && area.matches(":hover");
  return isHovered || area.matches(":focus-visible, :has(:focus-visible)");
}
