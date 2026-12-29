"use client";

import { useLayoutEffect, useRef } from "react";
import { landingMotion, startLandingMotion } from "./landing-motion";
import { whileMotionAllowed } from "./motion-setting";
import { onScrollFrame, requestScrollFrame } from "./use-scroll-frame";

const INLINE_SCRIPT = `(${startLandingMotion})(document.currentScript.parentElement,${landingMotion})`;

/**
 * Moves the scenes of the landing page as it scrolls. It goes before the page's
 * content, inside the element that holds the header and the page. That way its
 * effect runs before the effects of the sections, which then find their held
 * layout in place.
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
      motion.turnOn("on");
      // Text can change its height when the fonts arrive.
      document.fonts.ready.then(requestScrollFrame);
      return onScrollFrame(motion.measure);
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
