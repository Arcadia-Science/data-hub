"use client";

import { useLayoutEffect, useRef } from "react";
import { landingMotion, startLandingMotion } from "./landing-motion";
import { whileMotionAllowed } from "./motion-setting";

const INLINE_SCRIPT = `(${startLandingMotion})(document.currentScript.parentElement,${landingMotion})`;

/**
 * Moves the scenes of the landing page as the reader scrolls to them. It goes
 * before the page's content, inside the element that holds the header and the
 * page, so that its inline script runs before any of that is drawn.
 */
export function LandingMotion() {
  const script = useRef<HTMLScriptElement>(null);

  useLayoutEffect(() => {
    const root = script.current?.parentElement;
    if (!root) {
      return;
    }
    const motion = landingMotion(root);
    return whileMotionAllowed(() => {
      const listening = new AbortController();
      const { signal } = listening;
      let request = 0;
      // At most once per frame.
      const requestPlace = () => {
        request ||= requestAnimationFrame(() => {
          request = 0;
          motion.place();
        });
      };
      motion.turnOn("on");
      window.addEventListener("scroll", requestPlace, {
        passive: true,
        signal,
      });
      window.addEventListener("resize", requestPlace, { signal });
      // Text can change its height when the fonts arrive.
      document.fonts.ready.then(() => {
        if (!signal.aborted) {
          requestPlace();
        }
      });
      return () => {
        listening.abort();
        cancelAnimationFrame(request);
      };
    }, motion.turnOff);
  }, []);

  return (
    <script
      // biome-ignore lint/security/noDangerouslySetInnerHtml: this app's own source.
      dangerouslySetInnerHTML={{ __html: INLINE_SCRIPT }}
      ref={script}
      suppressHydrationWarning
      // React warns about scripts that it adds to the page, which never run.
      type={typeof window === "undefined" ? "text/javascript" : "text/plain"}
    />
  );
}
