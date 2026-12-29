/**
 * Calls `start` if the reader allows motion, and again whenever they turn it
 * back on. `start` returns a function that stops the motion. `finish` runs after
 * that when they have asked for reduced motion, to put back the finished page.
 *
 * Returns a function that stops the motion and no longer follows the setting.
 */
export function whileMotionAllowed(
  start: () => () => void,
  finish: () => void
): () => void {
  // The inline script has given up waiting for React and shows the finished
  // page. Starting now would move what the reader is looking at.
  if (document.querySelector('[data-motion="off"]')) {
    return () => undefined;
  }
  const query = window.matchMedia("(prefers-reduced-motion: no-preference)");
  let stop = query.matches ? start() : undefined;
  const update = () => {
    if (query.matches) {
      stop ??= start();
    } else if (stop) {
      stop();
      stop = undefined;
      finish();
    }
  };
  query.addEventListener("change", update);
  return () => {
    query.removeEventListener("change", update);
    stop?.();
  };
}
