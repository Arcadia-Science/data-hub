"use client";

import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { LEGACY_SCOPE_EXPANSIONS } from "@/lib/api/scopes";
import { cn } from "@/lib/utils";

// Client module so TooltipTrigger `asChild` hydrates correctly. Rendering
// that composition from an RSC intermittently drops the trigger children on
// soft navigation (radix-ui/primitives#3883); a full reload masked it.

// The Scopes column shows one of:
//
//   1. `[]` → "No scopes". The column defaults to `['*']` and the create form
//      rejects an empty list, so this shouldn't happen, but a label is clearer
//      than a blank cell if a manual SQL update ever leaves one.
//   2. `["*"]` (the backfill wildcard) → a "Full access (legacy)" warning, so
//      tokens from before scopes stand out as ones to replace.
//   3. Anything else → the first scope in sorted order, plus "+N" for the
//      rest. Hovering the cell lists them all, and screen readers hear the
//      full list.
//
// Deprecated coarse `:write` scopes (replaced by fine-grained ones but still
// honored on old tokens) are amber wherever they appear, to flag the token
// for replacement.
const LEGACY_COARSE_SCOPES = new Set(Object.keys(LEGACY_SCOPE_EXPANSIONS));

const LEGACY_SCOPE_TEXT = "text-amber-600 dark:text-amber-500";

function ScopeChip({ scope }: { scope: string }) {
  return (
    <code
      className={cn(
        "rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs",
        LEGACY_COARSE_SCOPES.has(scope) && LEGACY_SCOPE_TEXT
      )}
    >
      {scope}
    </code>
  );
}

export function TokenScopeBadges({ scopes }: { scopes: string[] }) {
  if (scopes.length === 0) {
    return <span className="text-muted-foreground italic">No scopes</span>;
  }

  if (scopes.length === 1 && scopes[0] === "*") {
    return <Badge variant="warning">Full access (legacy)</Badge>;
  }

  // Scopes of one resource share a prefix, so a plain sort groups them.
  const sorted = [...scopes].sort();
  const [first, ...rest] = sorted;

  if (rest.length === 0) {
    return <ScopeChip scope={first} />;
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden="true" className="contents">
            <ScopeChip scope={first} />
            <span className="text-muted-foreground text-xs">
              +{rest.length}
            </span>
          </span>
          <span className="sr-only">{sorted.join(", ")}</span>
        </span>
      </TooltipTrigger>
      <TooltipContent>
        <div className="flex flex-col gap-0.5 font-mono text-xs">
          {sorted.map((scope) => (
            <span
              className={
                LEGACY_COARSE_SCOPES.has(scope) ? LEGACY_SCOPE_TEXT : undefined
              }
              key={scope}
            >
              {scope}
            </span>
          ))}
        </div>
      </TooltipContent>
    </Tooltip>
  );
}
