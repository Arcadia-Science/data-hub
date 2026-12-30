"use client";

import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface CopyButtonProps {
  className?: string;
  // Names what is copied for screen readers, for example "Copy callback URL".
  label?: string;
  size?: React.ComponentProps<typeof Button>["size"];
  value: string;
  variant?: React.ComponentProps<typeof Button>["variant"];
}

export function CopyButton({
  value,
  className,
  label = "Copy to clipboard",
  variant = "outline",
  size = "icon",
}: CopyButtonProps) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    await navigator.clipboard.writeText(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  return (
    <Button
      aria-label={copied ? "Copied" : label}
      aria-live="polite"
      className={cn(className)}
      onClick={handleCopy}
      size={size}
      // Without a type, a button inside a form submits it.
      type="button"
      variant={variant}
    >
      {copied ? (
        <Check aria-hidden="true" className="size-4" />
      ) : (
        <Copy aria-hidden="true" className="size-4" />
      )}
    </Button>
  );
}
