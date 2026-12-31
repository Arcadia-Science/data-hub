"use client";

import { ImageZoom } from "fumadocs-ui/components/image-zoom";
import type { ImageProps } from "next/image";
import { type ReactNode, useCallback, useState } from "react";

// Adds click-to-expand to an image once the image has loaded.
//
// The zoom library fetches the inline image again as soon as it mounts. Safari
// already reports the address of a lazy image that has not loaded, so there the
// library would download every image on the page up front, in both themes.
export function ZoomAfterLoad({
  alt,
  children,
  src,
}: {
  alt: string;
  children: ReactNode;
  src: ImageProps["src"];
}) {
  const [loaded, setLoaded] = useState(false);

  const watchImage = useCallback((wrapper: HTMLSpanElement | null) => {
    const image = wrapper?.querySelector("img");
    if (!image) {
      return;
    }
    // The image can finish loading before React takes over the page.
    if (image.complete && image.naturalWidth > 0) {
      setLoaded(true);
      return;
    }
    const handleLoad = () => setLoaded(true);
    image.addEventListener("load", handleLoad, { once: true });
    return () => image.removeEventListener("load", handleLoad);
  }, []);

  if (loaded) {
    return (
      <ImageZoom alt={alt} src={src}>
        {children}
      </ImageZoom>
    );
  }
  return (
    <span className="block" ref={watchImage}>
      {children}
    </span>
  );
}
