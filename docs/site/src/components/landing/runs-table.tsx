"use client";

import { Tooltip } from "@base-ui/react/tooltip";
import {
  ArrowDown,
  ArrowDownToLine,
  ArrowUpToLine,
  Calendar,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsUpDown,
  CircleCheck,
  CircleHelp,
  CircleX,
  ExternalLink,
  HardDrive,
  ListFilter,
  LoaderCircle,
  MessageSquare,
  NotebookPen,
  RotateCw,
  Trash2,
  UserPlus,
  X,
} from "lucide-react";
import {
  type ComponentProps,
  type ReactNode,
  useId,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/cn";
import { PersonAvatar } from "./app-parts";
import { type DashboardRun, dashboardRuns } from "./dashboard-runs";
import { alice } from "./people";

const RUNS_PER_PAGE = 10;
const PAGES = Array.from(
  { length: Math.ceil(dashboardRuns.length / RUNS_PER_PAGE) },
  (_, index) => index + 1
);

// The table is drawn as this person sees it.
const VIEWER = alice;

// From `RUN_STATUS_META` in `web/lib/runs/run-status.ts`, with the tooltips of
// `web/components/instruments/runs-table/run-status-icon.tsx`.
const STATUSES = {
  completed: {
    className: "text-green-600 dark:text-green-500",
    Icon: CircleCheck,
    label: "Completed",
    describe: (files: number) =>
      `${plural(files, "file")} processed successfully`,
  },
  failed: {
    className: "text-red-600 dark:text-red-400",
    Icon: CircleX,
    label: "Failed",
    describe: (files: number) => `${plural(files, "file")} failed`,
  },
  notUploaded: {
    className: "text-muted-foreground",
    Icon: HardDrive,
    label: "Not uploaded",
    describe: (files: number) =>
      `${files} of ${plural(files, "file")} only on the instrument PC`,
  },
  processing: {
    className: "text-sky-500 motion-safe:animate-spin",
    Icon: LoaderCircle,
    label: "Processing",
    describe: (files: number) => `${plural(files, "file")} processing`,
  },
};

function plural(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

// All of the table's tooltips are this one, which moves to whatever is pointed
// at and shows its text.
const tooltip = Tooltip.createHandle<string>();

/**
 * Rebuilds the "Instrument runs" section of the web app's home page, from
 * `web/app/(app)/page.tsx` and `web/components/dashboard/runs-table.tsx`,
 * without the "Last Updated" column.
 *
 * The checkboxes, the page buttons and the tooltips work. The filters and the
 * other controls are drawings, which are hidden from screen readers.
 */
export function RunsTable() {
  const [page, setPage] = useState(1);
  // The IDs of the selected runs. They stay selected on another page.
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const section = useRef<HTMLDivElement>(null);
  const runs = dashboardRuns.slice(
    (page - 1) * RUNS_PER_PAGE,
    page * RUNS_PER_PAGE
  );
  const isPageSelected = runs.every(({ id }) => selected.has(id));

  const select = (ids: readonly string[], isSelected: boolean) => {
    const next = new Set(selected);
    for (const id of ids) {
      if (isSelected) {
        next.add(id);
      } else {
        next.delete(id);
      }
    }
    setSelected(next);
  };

  return (
    // `relative`, because the tooltip is placed in it.
    <div className="app-theme @container relative" ref={section}>
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="font-medium text-lg tracking-tight">
            Instrument runs
          </h3>
          <Toolbar />
        </div>
        <div className="rounded-lg border bg-background dark:bg-muted">
          <div className="overflow-x-auto overscroll-x-contain">
            {/* The table is 63.25rem wide. In a box that is a little narrower
                its text is a bit smaller, so that no column is cut off. In a much
                narrower one it scrolls sideways, as it does in the app. Columns
                that are as wide as their text have their width in `em`. */}
            <table className="w-full min-w-[63.25rem] table-fixed whitespace-nowrap text-left text-sm @min-[59.625rem]:min-w-0 @min-[59.625rem]:text-[0.8125rem] @min-[63.375rem]:text-sm [&_td]:px-1.5 [&_td]:py-2 [&_th]:px-1.5 [&_tr>*:first-child]:pl-4 [&_tr>*:last-child]:pr-4">
              <thead>
                <tr className="border-b [&>th]:h-10 [&>th]:font-medium">
                  <td className="w-10">
                    <Checkbox
                      checked={isPageSelected}
                      label="Select all runs on this page"
                      onChange={(isSelected) =>
                        select(
                          runs.map(({ id }) => id),
                          isSelected
                        )
                      }
                    />
                  </td>
                  <th className="w-[9.9em]" scope="col">
                    <MenuHeader>Instrument</MenuHeader>
                  </th>
                  <th className="w-[19.8em]" scope="col">
                    <MenuHeader>Run ID</MenuHeader>
                  </th>
                  <th className="w-15.5" scope="col">
                    <HelpHeader>Files</HelpHeader>
                  </th>
                  <th className="w-[5.3em] text-right" scope="col">
                    <HelpHeader>Size</HelpHeader>
                  </th>
                  <th className="w-21" scope="col">
                    <MenuHeader>Ran By</MenuHeader>
                  </th>
                  <th className="w-[13.9em]" scope="col">
                    <MenuHeader>Lab Notebook</MenuHeader>
                  </th>
                  <th
                    aria-sort="descending"
                    className="w-[10em] text-right"
                    scope="col"
                  >
                    <MenuHeader icon={<ArrowDown className="size-3" />}>
                      Run Started
                    </MenuHeader>
                  </th>
                </tr>
              </thead>
              <tbody>
                {runs.map((run) => (
                  <RunRow
                    isSelected={selected.has(run.id)}
                    key={run.id}
                    onSelect={(isSelected) => select([run.id], isSelected)}
                    run={run}
                  />
                ))}
              </tbody>
            </table>
          </div>
          <p className="border-t px-4 py-2.5 text-muted-foreground text-xs tabular-nums">
            Showing {runs.length} of {dashboardRuns.length}
          </p>
        </div>
        <Pages onChange={setPage} page={page} />
        {selected.size > 0 ? (
          <SelectionToolbar
            onClear={() => setSelected(new Set())}
            runs={dashboardRuns.filter(({ id }) => selected.has(id))}
          />
        ) : null}
      </div>
      <Tooltip.Root handle={tooltip}>
        {({ payload }) => (
          <Tooltip.Portal container={section}>
            <Tooltip.Positioner className="z-50" sideOffset={6}>
              <Tooltip.Popup className="w-fit max-w-xs origin-(--transform-origin) rounded-md bg-foreground px-3 py-1.5 text-background text-xs transition-[opacity,scale] duration-150 data-ending-style:scale-95 data-starting-style:scale-95 data-ending-style:opacity-0 data-starting-style:opacity-0 data-instant:transition-none motion-reduce:transition-none">
                <Tooltip.Arrow className="size-2.5 rotate-45 rounded-[2px] bg-foreground data-[side=bottom]:-top-1 data-[side=top]:-bottom-1" />
                {payload}
              </Tooltip.Popup>
            </Tooltip.Positioner>
          </Tooltip.Portal>
        )}
      </Tooltip.Root>
    </div>
  );
}

/** Rebuilds `web/components/dashboard/runs-toolbar.tsx`, with a date range set. */
function Toolbar() {
  const button = "inline-flex h-9 items-center rounded-md px-2.5 text-sm";
  const outline =
    "gap-2 border bg-background shadow-xs dark:border-input dark:bg-input/30";
  return (
    <div aria-hidden="true" className="flex flex-wrap items-center gap-2">
      <span className={cn(button, "gap-1.5")}>
        <X className="size-3.5" />
        Clear
      </span>
      <span className={cn(button, outline)}>
        <Calendar className="size-3.5 text-muted-foreground" />
        Last 2 weeks
        <ChevronDown className="size-3.5 opacity-50" />
      </span>
      <span className={cn(button, outline)}>
        <ListFilter className="size-3.5 text-muted-foreground" />
        Add filter
      </span>
    </div>
  );
}

/** The header of a column with a menu to filter or sort by it. */
function MenuHeader({
  children,
  icon = <ChevronsUpDown className="size-3 opacity-50" />,
}: {
  children: ReactNode;
  icon?: ReactNode;
}) {
  return (
    <span className="inline-flex h-8 items-center gap-1">
      {icon}
      {children}
    </span>
  );
}

const RAW_FILES_HELP =
  "Counts raw instrument files only. Files derived by the processing pipeline are not included.";

/** The header of a column that only counts raw files, which the app explains. */
function HelpHeader({ children }: { children: string }) {
  const helpId = useId();
  return (
    <>
      <Tooltip.Trigger
        aria-describedby={helpId}
        aria-label={`About ${children}`}
        className="inline-flex h-8 cursor-help items-center gap-1.5"
        delay={0}
        handle={tooltip}
        payload={RAW_FILES_HELP}
      >
        {children}
        <CircleHelp
          aria-hidden="true"
          className="size-3 text-muted-foreground"
        />
      </Tooltip.Trigger>
      <span hidden id={helpId}>
        {RAW_FILES_HELP}
      </span>
    </>
  );
}

/** Something that shows a tooltip while it is pointed at. */
function Tip({
  children,
  text,
  ...props
}: ComponentProps<"span"> & { text: string }) {
  return (
    <Tooltip.Trigger
      delay={0}
      handle={tooltip}
      payload={text}
      render={<span {...props} />}
    >
      {children}
    </Tooltip.Trigger>
  );
}

function Checkbox({
  checked,
  label,
  onChange,
}: {
  checked: boolean;
  label: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    // The area to click is larger than the box, as in the app.
    <label className="relative block size-4 cursor-pointer after:absolute after:-inset-x-3 after:-inset-y-2">
      <input
        aria-label={label}
        checked={checked}
        className="peer block size-4 cursor-pointer appearance-none rounded-[4px] border border-input shadow-xs checked:border-primary checked:bg-primary dark:bg-input/30 dark:checked:bg-primary"
        onChange={(event) => onChange(event.target.checked)}
        type="checkbox"
      />
      <Check
        aria-hidden="true"
        className="absolute inset-0 m-auto hidden size-3.5 text-primary-foreground peer-checked:block"
      />
    </label>
  );
}

function RunRow({
  isSelected,
  onSelect,
  run,
}: {
  isSelected: boolean;
  onSelect: (isSelected: boolean) => void;
  run: DashboardRun;
}) {
  const { Icon, className, describe, label } = STATUSES[run.status];
  return (
    <tr className="border-b moving:animate-landing-rise last:border-b-0">
      <td>
        <Checkbox
          checked={isSelected}
          label={`Select run ${run.id}`}
          onChange={onSelect}
        />
      </td>
      <td className="font-medium">{run.instrument}</td>
      <th className="font-normal" scope="row">
        <span className="flex items-center gap-2.5">
          <Tip
            aria-hidden="true"
            className="shrink-0"
            text={describe(run.files)}
          >
            <Icon className={cn("size-4", className)} />
          </Tip>
          <span className="font-mono">{run.id}</span>
          <span className="sr-only">Status: {label}</span>
          {run.comments ? (
            <Tip
              className="inline-flex items-center gap-0.5 text-muted-foreground text-xs tabular-nums"
              text={plural(run.comments, "comment")}
            >
              <MessageSquare aria-hidden="true" className="size-3" />
              <span aria-hidden="true">{run.comments}</span>
              <span className="sr-only">{plural(run.comments, "comment")}</span>
            </Tip>
          ) : null}
        </span>
      </th>
      <td className="tabular-nums">{run.files}</td>
      <td className="text-right tabular-nums">{run.size}</td>
      <td>
        <RanBy people={run.ranBy} />
      </td>
      <td>
        {run.notebook ? (
          <span className="flex items-center gap-0.5">
            {run.notebook}
            <Tip
              aria-hidden="true"
              className="flex size-6 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
              text="Open in a new tab"
            >
              <ExternalLink className="size-3.5" />
            </Tip>
          </span>
        ) : (
          <span className="text-muted-foreground">
            <span aria-hidden="true">—</span>
            <span className="sr-only">In no lab notebook</span>
          </span>
        )}
      </td>
      <td className="text-right tabular-nums">
        <Tip text={run.startedAt}>{run.started}</Tip>
      </td>
    </tr>
  );
}

/** Rebuilds `web/components/instruments/runs-table/ran-by-cell.tsx`. */
function RanBy({ people }: { people: DashboardRun["ranBy"] }) {
  const isOwn = people.includes(VIEWER);
  return (
    <span className="group/ran-by flex h-7 items-center gap-1">
      <span className="sr-only">
        {people.map(({ name }) => name).join(", ") || "Unattributed"}
      </span>
      {people.length > 0 ? (
        <span aria-hidden="true" className="flex -space-x-1.5">
          {people.map((person) => (
            <Tip
              data-own={person === VIEWER || undefined}
              key={person.name}
              text={person.name}
            >
              <PersonAvatar
                className="ring-2 ring-background"
                person={person}
              />
            </Tip>
          ))}
        </span>
      ) : null}
      {/* The button to claim a run. On your own runs there is one to take your
          name off instead, which shows while your avatar is pointed at. */}
      <Tip
        aria-hidden="true"
        className={cn(
          "flex size-6 items-center justify-center text-muted-foreground/70 hover:text-foreground",
          isOwn &&
            "opacity-0 transition-opacity hover:opacity-100 group-has-[[data-own]:hover]/ran-by:opacity-100"
        )}
        text={claimLabel(people)}
      >
        {isOwn ? <X className="size-3.5" /> : <UserPlus className="size-3.5" />}
      </Tip>
    </span>
  );
}

function claimLabel(people: DashboardRun["ranBy"]) {
  if (people.includes(VIEWER)) {
    return "Remove my attribution";
  }
  return people.length > 0 ? "I ran this too" : "I ran this";
}

/**
 * Rebuilds `web/components/instruments/runs-table/run-bulk-action-bar.tsx`,
 * which offers only what can be done with every selected run. Only "Clear"
 * works.
 *
 * In the app it floats at the bottom of the window. Here it does so while the
 * table reaches further down than that, and otherwise it is below the table.
 */
function SelectionToolbar({
  onClear,
  runs,
}: {
  onClear: () => void;
  runs: readonly DashboardRun[];
}) {
  const canUpload = runs.every(({ status }) => status === "notUploaded");
  const canDownload = runs.every(({ status }) => status !== "notUploaded");
  const canReprocess = runs.every(
    ({ instrument, status }) =>
      // The app has no processor for this instrument's files.
      instrument !== "InstantRaman" &&
      (status === "completed" || status === "failed")
  );
  return (
    <section
      aria-label="Bulk actions for selected runs"
      className="sticky bottom-6 z-10 flex moving:animate-landing-toolbar flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg border bg-card px-4 py-2.5 text-sm shadow-2xl"
    >
      <p>
        <span className="font-medium">{runs.length}</span>{" "}
        <span className="text-muted-foreground">
          {runs.length === 1 ? "run" : "runs"} selected
        </span>
      </p>
      <div className="flex @min-[59.5rem]:flex-1 flex-wrap items-center justify-end gap-2">
        <DrawnAction className="border-transparent bg-primary text-primary-foreground dark:border-transparent dark:bg-primary">
          I ran these
        </DrawnAction>
        <DrawnAction>Remove my attribution</DrawnAction>
        <DrawnAction>
          <NotebookPen className="size-3.5" />
          Add to lab notebook
        </DrawnAction>
        {runs.some(({ notebook }) => notebook) ? (
          <DrawnAction>Remove from lab notebook</DrawnAction>
        ) : null}
        {canUpload ? (
          <Tip aria-hidden="true" text="Request upload for selected runs">
            <DrawnAction>
              <ArrowUpToLine className="size-3.5" />
              Upload
            </DrawnAction>
          </Tip>
        ) : null}
        {canDownload ? (
          <Tip aria-hidden="true" text="Download zip archive for each run">
            <DrawnAction>
              <ArrowDownToLine className="size-3.5" />
              Download
            </DrawnAction>
          </Tip>
        ) : null}
        {canReprocess ? (
          <DrawnAction>
            <RotateCw className="size-3.5" />
            Reprocess
          </DrawnAction>
        ) : null}
        <DrawnAction className="text-red-600 dark:text-red-400">
          <Trash2 className="size-3.5" />
          Delete
        </DrawnAction>
        <button
          className="inline-flex h-8 cursor-pointer items-center rounded-md px-2.5 font-medium hover:bg-muted dark:hover:bg-muted/50"
          onClick={onClear}
          type="button"
        >
          Clear
        </button>
      </div>
    </section>
  );
}

function DrawnAction({ className, ...props }: ComponentProps<"span">) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex h-8 cursor-default select-none items-center gap-1.5 whitespace-nowrap rounded-md border bg-background px-2.5 font-medium shadow-xs dark:border-input dark:bg-input/30",
        className
      )}
      {...props}
    />
  );
}

/** Rebuilds `web/components/pagination-nav.tsx`, with buttons for its links. */
function Pages({
  onChange,
  page,
}: {
  onChange: (page: number) => void;
  page: number;
}) {
  return (
    <nav aria-label="Pages of instrument runs">
      <ul className="flex items-center justify-center gap-1">
        <li>
          <PageButton
            aria-label="Go to previous page"
            className="gap-1.5 pr-2.5 pl-2"
            disabled={page === 1}
            onClick={() => onChange(page - 1)}
          >
            <ChevronLeft aria-hidden="true" className="size-4" />
            <span className="hidden min-[640px]:block">Previous</span>
          </PageButton>
        </li>
        {PAGES.map((number) => (
          <li key={number}>
            <PageButton
              aria-current={number === page ? "page" : undefined}
              aria-label={`Page ${number}`}
              className={cn(
                "w-9",
                number === page &&
                  "border-border bg-background shadow-xs dark:border-input dark:bg-input/30"
              )}
              onClick={() => onChange(number)}
            >
              {number}
            </PageButton>
          </li>
        ))}
        <li>
          <PageButton
            aria-label="Go to next page"
            className="gap-1.5 pr-2 pl-2.5"
            disabled={page === PAGES.length}
            onClick={() => onChange(page + 1)}
          >
            <span className="hidden min-[640px]:block">Next</span>
            <ChevronRight aria-hidden="true" className="size-4" />
          </PageButton>
        </li>
      </ul>
    </nav>
  );
}

/**
 * At either end an arrow is `aria-disabled` instead of `disabled`, so that a
 * reader who got there with the keyboard doesn't lose their place.
 */
function PageButton({
  className,
  disabled = false,
  onClick,
  ...props
}: Omit<ComponentProps<"button">, "type">) {
  return (
    <button
      {...props}
      aria-disabled={disabled || undefined}
      className={cn(
        "inline-flex h-9 cursor-pointer items-center justify-center rounded-md border border-transparent font-medium text-sm transition-colors hover:bg-muted aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-transparent dark:hover:bg-muted/50",
        className
      )}
      onClick={disabled ? undefined : onClick}
      type="button"
    />
  );
}
