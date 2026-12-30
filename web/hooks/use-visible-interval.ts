import { useEffect, useEffectEvent } from "react";

/**
 * Calls `tick` every `intervalMs` while `enabled` is true and the tab is
 * visible, and right away when a hidden tab comes back. A slow call is never
 * overlapped by the next one. `tick` handles its own errors.
 */
export function useVisibleInterval(
  enabled: boolean,
  intervalMs: number,
  tick: () => Promise<void>
) {
  const onTick = useEffectEvent(tick);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    let running = false;
    async function run() {
      if (running || document.visibilityState === "hidden") {
        return;
      }
      running = true;
      try {
        await onTick();
      } finally {
        running = false;
      }
    }
    const timer = window.setInterval(run, intervalMs);
    document.addEventListener("visibilitychange", run);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", run);
    };
  }, [enabled, intervalMs]);
}
