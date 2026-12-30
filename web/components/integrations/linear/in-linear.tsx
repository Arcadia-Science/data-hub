"use client";

// The instructions for what an admin does in Linear itself.

import { ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import { CopyButton } from "@/components/copy-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export const LINEAR_NEW_APP_URL =
  "https://linear.app/settings/api/applications/new";
export const LINEAR_APPS_URL = "https://linear.app/settings/api/applications";
export const LINEAR_WEBHOOKS_URL = "https://linear.app/settings/api";

/** A button that opens a page in Linear in a new tab. */
export function LinearLinkButton({
  children,
  href,
}: {
  children: ReactNode;
  href: string;
}) {
  return (
    <Button asChild size="sm" variant="outline">
      <a href={href} rel="noopener noreferrer" target="_blank">
        {children}
        <ExternalLink aria-hidden="true" data-icon="inline-end" />
      </a>
    </Button>
  );
}

/** Numbered steps to follow in Linear. Pass `li` elements. */
export function InLinearInstructions({
  children,
  href,
}: {
  children: ReactNode;
  href: string;
}) {
  return (
    <div className="rounded-lg bg-muted p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-semibold">In Linear</h3>
        <LinearLinkButton href={href}>Open in Linear</LinearLinkButton>
      </div>
      <ol className="mt-3 flex list-decimal flex-col gap-2.5 pl-5 marker:text-muted-foreground">
        {children}
      </ol>
    </div>
  );
}

/** Text to paste somewhere else, such as the callback URL, with a copy button. */
export function CopyValue({ label, value }: { label: string; value: string }) {
  return (
    <div className="mt-2 flex gap-2">
      <Input
        aria-label={label}
        autoComplete="off"
        className="bg-background font-mono text-[13px] md:text-[13px]"
        onFocus={(event) => event.currentTarget.select()}
        readOnly
        spellCheck={false}
        translate="no"
        value={value}
      />
      <CopyButton
        className="shrink-0"
        label={`Copy ${label.charAt(0).toLowerCase()}${label.slice(1)}`}
        value={value}
      />
    </div>
  );
}
