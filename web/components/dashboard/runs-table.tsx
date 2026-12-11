import { SearchX } from "lucide-react";
import Link from "next/link";
import {
  InstrumentColumnHeader,
  type InstrumentFilterOption,
} from "@/components/dashboard/instrument-column-header";
import { SearchColumnHeader } from "@/components/dashboard/search-column-header";
import { EmptyState } from "@/components/empty-state";
import { FilterableColumnHeader } from "@/components/instruments/runs-table/filterable-column-header";
import {
  type RanByOption,
  RUNS_TABLE_EDGE_PADDING,
} from "@/components/instruments/runs-table/index";
import { NotebookLinkColumnHeader } from "@/components/instruments/runs-table/notebook-link-column-header";
import { NotebookLinksCell } from "@/components/instruments/runs-table/notebook-links-cell";
import { RanByCell } from "@/components/instruments/runs-table/ran-by-cell";
import { RawFileColumnHeader } from "@/components/instruments/runs-table/raw-file-column-header";
import { RunIdCell } from "@/components/instruments/runs-table/run-id-cell";
import {
  RunSelectAllCheckbox,
  RunSelectCheckbox,
} from "@/components/instruments/runs-table/run-select-checkbox";
import type { RunRef } from "@/components/instruments/runs-table/run-selection-provider";
import {
  RunTimeCells,
  RunTimeHeads,
} from "@/components/instruments/runs-table/run-time-columns";
import { RunsTableFooter } from "@/components/instruments/runs-table/runs-table-footer";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { RunListRow } from "@/lib/api/instrument-runs";
import type { NotebookFilterOption } from "@/lib/api/notebooks";
import { runRowToRef } from "@/lib/runs/row-actions";
import { cn, formatBytes } from "@/lib/utils";

export function RunsTable({
  data,
  hasFilters,
  totalCount,
  instruments,
  notebookOptions,
  notebookId,
  ranByOptions,
  emptyLabel = "No instrument runs yet.",
}: {
  data: RunListRow[];
  hasFilters: boolean;
  totalCount: number;
  // The instruments the "Instrument" column's menu lists.
  instruments: InstrumentFilterOption[];
  // The notebooks the "Lab Notebook" menu lists, with their runs counted over
  // the runs this page can show. Omitted on a notebook's page, where every
  // row is in that notebook, so a plain header is rendered instead.
  notebookOptions?: NotebookFilterOption[];
  // On a notebook's page, that notebook. Each row lists it first.
  notebookId?: string;
  // When provided, the "Ran By" column becomes a filterable dropdown bound to
  // the dashboard `ran_by` search param. Omitted on a member's runs page, where
  // every row is the same user, so a plain header is rendered instead.
  ranByOptions?: RanByOption[];
  // Copy shown when there are no rows and no active filters. Overridden on a
  // member's runs page, where "No instrument runs yet." would misdescribe the
  // user-scoped list.
  emptyLabel?: string;
}) {
  if (data.length === 0) {
    return (
      <EmptyState icon={SearchX}>
        {hasFilters ? "No runs match your filters." : (emptyLabel ?? null)}
      </EmptyState>
    );
  }

  const runRefs: RunRef[] = data.map(runRowToRef);

  return (
    // `isolate` contains the rows' internal `z-10` (status icon / run-id link)
    // so they don't paint over the fixed sidebar, which shares `z-10`.
    <div
      className={cn(
        "isolate rounded-lg border bg-background dark:bg-muted",
        RUNS_TABLE_EDGE_PADDING
      )}
    >
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-10">
              <RunSelectAllCheckbox refs={runRefs} />
            </TableHead>
            <TableHead>
              <InstrumentColumnHeader instruments={instruments} />
            </TableHead>
            <TableHead>
              <SearchColumnHeader
                inputLabel="Search run IDs"
                label="Run ID"
                param="search"
                placeholder="Search run IDs…"
              />
            </TableHead>
            <TableHead>
              <RawFileColumnHeader label="Files" />
            </TableHead>
            <TableHead className="text-right">
              <RawFileColumnHeader label="Size" />
            </TableHead>
            <TableHead>
              {ranByOptions ? (
                <FilterableColumnHeader
                  label="Ran By"
                  options={ranByOptions}
                  paramKey="ran_by"
                  paramsSource="dashboard"
                />
              ) : (
                "Ran By"
              )}
            </TableHead>
            <TableHead>
              {notebookOptions ? (
                <NotebookLinkColumnHeader options={notebookOptions} />
              ) : (
                "Lab Notebook"
              )}
            </TableHead>
            <RunTimeHeads />
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.map((row) => {
            const isDeleted = row.deleted_at !== null;
            const href = `/instruments/${row.instrument_id}/runs/${encodeURIComponent(row.run_id)}`;
            return (
              <TableRow className={cn(isDeleted && "opacity-50")} key={row.id}>
                <TableCell>
                  <RunSelectCheckbox runRef={runRowToRef(row)} />
                </TableCell>
                <TableCell>
                  <Link
                    className="inline-flex items-center gap-1.5 rounded-sm font-medium text-sm hover:underline focus-visible:underline focus-visible:outline-none"
                    href={`/instruments/${row.instrument_id}`}
                  >
                    {row.instrument_display_name}
                  </Link>
                </TableCell>
                <TableCell>
                  <RunIdCell href={href} run={row} />
                </TableCell>
                <TableCell className="text-sm tabular-nums">
                  {row.file_count}
                </TableCell>
                <TableCell className="text-right text-sm tabular-nums">
                  {formatBytes(row.total_size_bytes)}
                </TableCell>
                <TableCell>
                  <RanByCell
                    attributions={row.attributions}
                    instrumentId={row.instrument_id}
                    runId={row.run_id}
                  />
                </TableCell>
                <TableCell>
                  <NotebookLinksCell
                    notebooks={row.lab_notebooks}
                    pageNotebookId={notebookId}
                  />
                </TableCell>
                <RunTimeCells row={row} />
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      <RunsTableFooter shownCount={data.length} totalCount={totalCount} />
    </div>
  );
}

export function RunsTableSkeleton() {
  return (
    <div
      className={cn(
        "rounded-lg border bg-background dark:bg-muted",
        RUNS_TABLE_EDGE_PADDING
      )}
    >
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-10" />
            <TableHead>Instrument</TableHead>
            <TableHead>Run ID</TableHead>
            <TableHead>
              <RawFileColumnHeader label="Files" />
            </TableHead>
            <TableHead className="text-right">
              <RawFileColumnHeader label="Size" />
            </TableHead>
            <TableHead>Ran By</TableHead>
            <TableHead>Lab Notebook</TableHead>
            <TableHead className="text-right">Run Started</TableHead>
            <TableHead className="text-right">Last Updated</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {Array.from({ length: 5 }).map((_, i) => (
            <TableRow key={i}>
              <TableCell>
                <Skeleton className="size-4" />
              </TableCell>
              <TableCell>
                <Skeleton className="h-4 w-28" />
              </TableCell>
              <TableCell>
                <Skeleton className="h-4 w-36" />
              </TableCell>
              <TableCell>
                <Skeleton className="h-5 w-24" />
              </TableCell>
              <TableCell className="text-right">
                <Skeleton className="ml-auto h-4 w-16" />
              </TableCell>
              <TableCell>
                <Skeleton className="h-6 w-16" />
              </TableCell>
              <TableCell>
                <Skeleton className="h-4 w-28" />
              </TableCell>
              <TableCell className="text-right">
                <Skeleton className="ml-auto h-4 w-20" />
              </TableCell>
              <TableCell className="text-right">
                <Skeleton className="ml-auto h-4 w-20" />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function RunsTableEmptyPlaceholder() {
  return (
    <div
      aria-hidden
      className="rounded-lg border border-dashed bg-background py-16 dark:bg-muted"
    />
  );
}

// Dashboard default is often an empty filtered run list (today lookback), not
// a populated table, so mirror that here. The toolbar renders beside the
// section heading, outside this placeholder.
export function DashboardRunsSkeleton() {
  return (
    <div
      aria-busy="true"
      aria-label="Loading recent runs"
      className="flex flex-col gap-3"
      role="status"
    >
      <RunsTableEmptyPlaceholder />
    </div>
  );
}
