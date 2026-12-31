import Link from "fumadocs-core/link";
import { ArrowRight } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/cn";

/** A plain section, with less room above and below it in a narrow window. */
export function PageSection({
  className,
  ...props
}: ComponentProps<"section">) {
  return (
    <section
      className={cn("py-14 min-[601px]:py-18 min-[941px]:py-[90px]", className)}
      {...props}
    />
  );
}

/**
 * Where a link to a section ends up, so that the section's content is in the
 * middle of the window. Content that is too tall for that starts 40 px from the
 * top. The content's box has to be `relative`.
 */
export function CenteredLinkTarget({ id }: { id: string }) {
  return (
    <span className="absolute top-[min(50%_-_50svh,-40px)] left-0" id={id} />
  );
}

/** Keeps a section's content at the page's width. */
export function PageWidth({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "mx-auto w-full max-w-[1392px] px-5 min-[601px]:px-8",
        className
      )}
      {...props}
    />
  );
}

/** Two columns side by side, or one above the other from 940 px down. */
export function TwoColumns({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "grid grid-cols-[minmax(0,1fr)] gap-10 min-[941px]:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] min-[941px]:gap-16",
        className
      )}
      {...props}
    />
  );
}

export function SectionHeading({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <h2
      className={cn(
        "text-balance font-medium text-[clamp(34px,4.2vw,60px)] leading-[1.04] tracking-[-0.045em]",
        className
      )}
    >
      {children}
    </h2>
  );
}

/** The link to a section's docs page. */
export function GuideLink({
  children,
  className,
  href,
}: {
  children: ReactNode;
  className?: string;
  href: string;
}) {
  return (
    <Link
      className={cn(
        "flex min-h-11 items-center gap-1 self-start font-medium",
        className
      )}
      href={href}
    >
      {children}
      <ArrowRight aria-hidden="true" className="size-4" />
    </Link>
  );
}

const BUTTON_VARIANTS = {
  primary: "border-transparent bg-fd-primary text-fd-primary-foreground",
  outline: "bg-fd-background dark:bg-fd-card",
  // For the open source section, whose background is the same in both themes.
  ink: "border-transparent bg-landing-ink text-[#fafafa]",
  inkOutline: "border-landing-ink text-landing-ink",
};

export function ButtonLink({
  arrow = false,
  children,
  href,
  variant,
}: {
  arrow?: boolean;
  children: ReactNode;
  href: string;
  variant: keyof typeof BUTTON_VARIANTS;
}) {
  return (
    <Link
      className={cn(
        "inline-flex min-h-12 items-center justify-center gap-2.5 rounded-[10px] border px-[22px] font-medium",
        "motion-safe:transition-transform motion-safe:duration-200 motion-safe:hover:-translate-y-0.5",
        BUTTON_VARIANTS[variant]
      )}
      href={href}
    >
      {children}
      {arrow ? <ArrowRight aria-hidden="true" className="size-[17px]" /> : null}
    </Link>
  );
}
