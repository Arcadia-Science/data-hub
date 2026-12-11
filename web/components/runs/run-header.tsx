"use client";

import { Trash2 } from "lucide-react";
import Link from "next/link";
import { CopyButton } from "@/components/copy-button";
import { RecordInstrumentVisit } from "@/components/recent-instrument-visit";
import { RunSwitcher } from "@/components/runs/run-switcher";
import { ActorLabel } from "@/components/token-actor";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { useViewerTimeZone } from "@/components/viewer-time-zone-provider";
import type { RunDetail } from "@/lib/api/instrument-runs";
import { formatDateTime } from "@/lib/date";

// Breadcrumb links set `prefetch={false}`. `router.refresh()` prefetches each
// visible link again, and a run page refreshes while files are in progress.

export function RunHeader({
  run,
  runNavSlot,
  children,
}: {
  run: RunDetail;
  // Previous/next run navigation, rendered to the left of the action buttons.
  runNavSlot?: React.ReactNode;
  children?: React.ReactNode;
}) {
  const timeZone = useViewerTimeZone();

  return (
    <div className="flex flex-col gap-4">
      <RecordInstrumentVisit
        displayName={run.instrumentDisplayName}
        instrumentId={run.instrumentId}
      />
      <Breadcrumb>
        <BreadcrumbList>
          <BreadcrumbItem>
            <BreadcrumbLink asChild>
              <Link href="/" prefetch={false}>
                Home
              </Link>
            </BreadcrumbLink>
          </BreadcrumbItem>
          <BreadcrumbSeparator />
          <BreadcrumbItem>
            <BreadcrumbLink asChild>
              <Link href="/instruments" prefetch={false}>
                Instruments
              </Link>
            </BreadcrumbLink>
          </BreadcrumbItem>
          <BreadcrumbSeparator />
          <BreadcrumbItem>
            <BreadcrumbLink asChild>
              <Link href={`/instruments/${run.instrumentId}`} prefetch={false}>
                {run.instrumentDisplayName}
              </Link>
            </BreadcrumbLink>
          </BreadcrumbItem>
          <BreadcrumbSeparator />
          <RunSwitcher run={run} />
        </BreadcrumbList>
      </Breadcrumb>

      {run.deletedAt ? (
        <div className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-2.5 text-destructive text-sm">
          <Trash2 className="size-4 shrink-0" />
          <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
            <span>Deleted {formatDateTime(run.deletedAt, timeZone)}</span>
            {run.deletedBy ? (
              <span className="flex items-center gap-1.5">
                <span>by</span>
                <ActorLabel actor={run.deletedBy} />
              </span>
            ) : null}
          </span>
        </div>
      ) : null}

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-1.5">
          <h1 className="wrap-anywhere min-w-0 font-mono font-semibold text-2xl tracking-tight">
            {run.runId}
          </h1>
          <CopyButton
            className="text-muted-foreground"
            label="Copy run ID"
            size="icon-sm"
            value={run.runId}
            variant="ghost"
          />
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {runNavSlot}
          {children}
        </div>
      </div>
    </div>
  );
}
