"use client";

import { ChevronDown, ChevronsUpDown, ChevronUp } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { RelativeTime } from "@/components/dashboard/relative-time";
import { RowControl, RowLink } from "@/components/row-link";
import { SettingsTable } from "@/components/settings/settings-section";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useViewerTimeZone } from "@/components/viewer-time-zone-provider";
import { WatcherActions } from "@/components/watchers/watcher-actions";
import {
  ConfigChangeBadge,
  RestartPendingBadge,
} from "@/components/watchers/watcher-config-status";
import { WatcherStatusBadge } from "@/components/watchers/watcher-status-badge";
import { formatDate } from "@/lib/date";
import type { InstrumentWatcherConfigState } from "@/lib/instruments/connection";
import {
  type ActiveWatcherRow,
  type ComputerSort,
  type DeregisteredWatcherRow,
  type SharedComputerMarker,
  sharedComputerMarker,
  sortActiveWatchers,
} from "@/lib/watchers/roster";
import { watcherPageHref } from "@/lib/watchers/routes";

/** Placeholder with the active table's columns, so the rows swap in without a shift. */
export function WatchersTableSkeleton({ rows = 7 }: { rows?: number }) {
  return (
    <SettingsTable
      aria-busy="true"
      aria-label="Loading watchers"
      className="min-w-180"
      role="status"
    >
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead scope="col">Instrument</TableHead>
          <TableHead scope="col">Computer</TableHead>
          <TableHead scope="col">Version</TableHead>
          <TableHead scope="col">Status</TableHead>
          <TableHead scope="col">Last heartbeat</TableHead>
          <TableHead className="w-12" scope="col">
            <span className="sr-only">Actions</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {Array.from({ length: rows }).map((_, i) => (
          <TableRow key={i}>
            <TableCell>
              <Skeleton className="h-4 w-40" />
            </TableCell>
            <TableCell>
              <Skeleton className="h-4 w-28" />
            </TableCell>
            <TableCell>
              <Skeleton className="h-4 w-10" />
            </TableCell>
            <TableCell>
              <Skeleton className="h-5 w-16" />
            </TableCell>
            <TableCell>
              <Skeleton className="h-4 w-16" />
            </TableCell>
            <TableCell>
              <Skeleton className="ml-auto size-7" />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </SettingsTable>
  );
}

/** The em dash that stands for a value a watcher doesn't have. */
function Dash() {
  return <span className="text-muted-foreground">—</span>;
}

// Keeps the instrument column at least 12rem wide, so the status badges don't
// squeeze a name onto two lines. A longer name still wraps.
function InstrumentName({ children }: { children: ReactNode }) {
  return <div className="min-w-48">{children}</div>;
}

/** The computer's name, or a dash when the watcher reported none or a blank one. */
function ComputerName({ hostname }: { hostname: string | null }) {
  const name = hostname?.trim();
  return name ? (
    <span className="whitespace-nowrap font-mono text-xs">{name}</span>
  ) : (
    <Dash />
  );
}

/** Active watchers, sortable by computer. Rows open the instrument's watcher page. */
export function ActiveWatchersTable({ rows }: { rows: ActiveWatcherRow[] }) {
  const [computerSort, setComputerSort] = useState<ComputerSort>(null);
  const sorted = useMemo(
    () => sortActiveWatchers(rows, computerSort),
    [rows, computerSort]
  );

  return (
    <SettingsTable className="min-w-180">
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead scope="col">Instrument</TableHead>
          <TableHead aria-sort={computerSort ?? "none"} scope="col">
            <button
              className="inline-flex items-center gap-1.5 rounded-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setComputerSort(nextComputerSort(computerSort))}
              type="button"
            >
              Computer
              <SortIcon sort={computerSort} />
            </button>
          </TableHead>
          <TableHead scope="col">Version</TableHead>
          <TableHead scope="col">Status</TableHead>
          <TableHead scope="col">Last heartbeat</TableHead>
          <TableHead className="w-12" scope="col">
            <span className="sr-only">Actions</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {sorted.map((row) => {
          const marker = sharedComputerMarker(row.sharedComputerWith);
          return (
            <TableRow className="relative" key={row.id}>
              <th scope="row">
                <InstrumentName>
                  <RowLink
                    className="font-medium text-sm"
                    href={watcherPageHref(row.instrumentId)}
                  >
                    {row.instrumentDisplayName ?? (
                      <span className="font-mono text-muted-foreground">
                        {row.instrumentId}
                      </span>
                    )}
                  </RowLink>
                </InstrumentName>
              </th>
              <TableCell>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <ComputerName hostname={row.hostname} />
                  {marker ? (
                    <RowControl className="flex">
                      <SharedComputerBadge marker={marker} />
                    </RowControl>
                  ) : null}
                </div>
              </TableCell>
              <TableCell className="font-mono text-xs">
                {row.watcherVersion ?? <Dash />}
              </TableCell>
              <TableCell>
                <RowControl className="flex flex-wrap items-center gap-1.5">
                  <WatcherStatusBadge
                    className="text-xs"
                    lastOnlineAt={row.lastHeartbeatAt}
                    reason={row.statusReason}
                    status={row.effectiveStatus}
                  />
                  <ConfigStateBadge state={row.configState} />
                </RowControl>
              </TableCell>
              <TableCell className="whitespace-nowrap text-muted-foreground">
                {row.lastHeartbeatAt ? (
                  <RelativeTime date={row.lastHeartbeatAt.toISOString()} />
                ) : (
                  <Dash />
                )}
              </TableCell>
              <TableCell>
                <RowControl className="ml-auto">
                  <WatcherActions watcher={row} />
                </RowControl>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </SettingsTable>
  );
}

/** Deregistered watchers, read-only. Rows open the registration they name. */
export function DeregisteredWatchersTable({
  rows,
}: {
  rows: DeregisteredWatcherRow[];
}) {
  const timeZone = useViewerTimeZone();

  return (
    <SettingsTable className="min-w-180">
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead scope="col">Instrument</TableHead>
          <TableHead scope="col">Computer</TableHead>
          <TableHead scope="col">Last version</TableHead>
          <TableHead scope="col">Deregistered on</TableHead>
          <TableHead scope="col">Deregistered by</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow className="relative" key={row.id}>
            <th scope="row">
              <InstrumentName>
                <RowLink
                  className="font-medium text-sm"
                  href={watcherPageHref(row.instrumentId, {
                    watcherId: row.id,
                  })}
                >
                  {row.instrumentDisplayName ?? (
                    <span className="font-mono text-muted-foreground">
                      {row.instrumentId}
                    </span>
                  )}
                </RowLink>
              </InstrumentName>
            </th>
            <TableCell>
              <ComputerName hostname={row.hostname} />
            </TableCell>
            <TableCell className="font-mono text-xs">
              {row.watcherVersion ?? <Dash />}
            </TableCell>
            <TableCell className="text-muted-foreground">
              {row.deletedAt ? formatDate(row.deletedAt, timeZone) : <Dash />}
            </TableCell>
            <TableCell>{row.deregisteredByName ?? <Dash />}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </SettingsTable>
  );
}

// The badge is focusable, so a keyboard user can open its tooltip too. The
// tooltip leads with how many watchers run on the computer, then names the
// others.
function SharedComputerBadge({ marker }: { marker: SharedComputerMarker }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge
          className="cursor-default whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring"
          tabIndex={0}
          variant="secondary"
        >
          Shared PC
        </Badge>
      </TooltipTrigger>
      <TooltipContent className="flex flex-col items-start gap-0.5">
        <p className="font-semibold">{marker.label}</p>
        <p>{marker.tooltip}</p>
      </TooltipContent>
    </Tooltip>
  );
}

function ConfigStateBadge({ state }: { state: InstrumentWatcherConfigState }) {
  if (state === "pending" || state === "rejected") {
    return <ConfigChangeBadge className="text-xs" status={state} />;
  }
  if (state === "edited_on_pc") {
    return <RestartPendingBadge className="text-xs" />;
  }
  return null;
}

function SortIcon({ sort }: { sort: ComputerSort }) {
  if (sort === "ascending") {
    return <ChevronUp aria-hidden="true" className="size-3" />;
  }
  if (sort === "descending") {
    return <ChevronDown aria-hidden="true" className="size-3" />;
  }
  return (
    <ChevronsUpDown
      aria-hidden="true"
      className="size-3 text-muted-foreground"
    />
  );
}

/** The header click cycles: none, then ascending, then descending, then none. */
function nextComputerSort(sort: ComputerSort): ComputerSort {
  if (sort === null) {
    return "ascending";
  }
  return sort === "ascending" ? "descending" : null;
}
