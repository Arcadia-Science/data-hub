"use client";

import { FileText, HardDrive, Play, RefreshCw } from "lucide-react";
import { useViewerTimeZone } from "@/components/viewer-time-zone-provider";
import type { RunDetail } from "@/lib/api/instrument-runs";
import { formatDateTimeCompact, formatDateTimeShort } from "@/lib/date";
import { type LocalCopy, localCopyText } from "@/lib/runs/local-copy";

export function RunTimestamps({
  localCopy,
  run,
}: {
  localCopy: LocalCopy;
  run: Pick<RunDetail, "acquiredAt" | "createdAt" | "updatedAt">;
}) {
  const timeZone = useViewerTimeZone();
  // With the year when it isn't this one: files can be due a year from now.
  const pcCopy = localCopyText(localCopy, (date) =>
    formatDateTimeCompact(date, timeZone)
  );

  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 px-4 py-3 text-muted-foreground text-xs">
      {run.acquiredAt ? (
        <span className="inline-flex items-center gap-1.5">
          <Play aria-hidden="true" className="size-3.5 shrink-0" />
          Run started {formatDateTimeShort(run.acquiredAt, timeZone)}
        </span>
      ) : null}
      <span className="inline-flex items-center gap-1.5">
        <FileText aria-hidden="true" className="size-3.5 shrink-0" />
        Reported {formatDateTimeShort(run.createdAt, timeZone)}
      </span>
      <span className="inline-flex items-center gap-1.5">
        <RefreshCw aria-hidden="true" className="size-3.5 shrink-0" />
        Updated {formatDateTimeShort(run.updatedAt, timeZone)}
      </span>
      {pcCopy ? (
        <span className="inline-flex items-center gap-1.5">
          <HardDrive aria-hidden="true" className="size-3.5 shrink-0" />
          {pcCopy}
        </span>
      ) : null}
    </div>
  );
}
