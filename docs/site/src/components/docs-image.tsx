import type { ImageProps, StaticImageData } from "next/image";
import Image from "next/image";
import { ZoomAfterLoad } from "./zoom-after-load";

type DocsImageProps = Omit<ImageProps, "sizes" | "style" | "unoptimized">;

// Next.js reserves layout from width/height attrs; CSS `height: auto` plus
// `aspect-ratio` is what actually keeps a flex/prose box from collapsing
// before the file decodes. See next/dist/docs Image "responsive".
const responsiveStyle = {
  width: "100%",
  height: "auto",
} as const;

const PIXEL_DIMENSION = /^\d+$/;

export function toPixel(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && PIXEL_DIMENSION.test(value)) {
    return Number.parseInt(value, 10);
  }
}

function getStaticImageData(
  src: ImageProps["src"]
): StaticImageData | undefined {
  if (typeof src === "string") {
    return;
  }
  if ("default" in src) {
    return src.default;
  }
  return src;
}

// Clicking an image opens the original file in a modal that fills the window.
// Click it again or press Escape to close it.
//
// `unoptimized` serves the original file, for two reasons:
// - The optimizer shrinks a screenshot, and the browser then shrinks it again
//   to fit the page. Resizing twice blurs the text.
// - The optimizer adds a `srcset`. The modal copies it from the inline image,
//   and it wins over the modal's own `src`, so the modal would show a
//   recompressed copy.
// It comes after `props` so that a caller can't turn it off.
export function DocsImage({
  alt,
  height,
  placeholder,
  src,
  width,
  ...props
}: DocsImageProps) {
  const staticImage = getStaticImageData(src);
  const widthPx = toPixel(width) ?? staticImage?.width;
  const heightPx = toPixel(height) ?? staticImage?.height;

  return (
    <ZoomAfterLoad alt={alt} src={src}>
      <Image
        alt={alt}
        placeholder={placeholder ?? (staticImage ? "blur" : "empty")}
        src={src}
        {...props}
        height={heightPx}
        style={{
          ...responsiveStyle,
          ...(widthPx && heightPx
            ? { aspectRatio: `${widthPx} / ${heightPx}` }
            : {}),
        }}
        unoptimized
        width={widthPx}
      />
    </ZoomAfterLoad>
  );
}
