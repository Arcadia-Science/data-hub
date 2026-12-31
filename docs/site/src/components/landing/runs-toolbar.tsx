import { Menu } from "@base-ui/react/menu";
import { Calendar, Check, ChevronDown, ListFilter, X } from "lucide-react";
import type { ReactNode, RefObject } from "react";
import { cn } from "@/lib/cn";
import type { DashboardRun } from "./dashboard-runs";
import { RUN_STATUSES, type RunStatus, STATUSES } from "./run-statuses";

/**
 * The choices of `web/components/runs/runs-date-filter.tsx`, without its custom
 * range. The dates are fixed because the example runs are. For them it is a
 * quarter past two on Tuesday, July 21, 2026.
 */
const DATE_RANGES = [
  { id: "all", label: "All time" },
  { id: "today", label: "Today", from: new Date(2026, 6, 21) },
  {
    id: "yesterday",
    label: "Yesterday",
    from: new Date(2026, 6, 20),
    to: new Date(2026, 6, 21),
  },
  { id: "week", label: "This week", from: new Date(2026, 6, 20) },
  { id: "7d", label: "Last 7 days", from: new Date(2026, 6, 14, 14, 15) },
  { id: "2w", label: "Last 2 weeks", from: new Date(2026, 6, 7, 14, 15) },
  { id: "month", label: "This month", from: new Date(2026, 6, 1) },
  { id: "4w", label: "Last 4 weeks", from: new Date(2026, 5, 23, 14, 15) },
] as const satisfies readonly {
  from?: Date;
  id: string;
  label: string;
  to?: Date;
}[];

export interface RunFilters {
  dateRange: (typeof DATE_RANGES)[number]["id"];
  /** Runs with any status are listed if this is empty. */
  statuses: readonly RunStatus[];
}

export const DEFAULT_FILTERS: RunFilters = { dateRange: "2w", statuses: [] };

export function filterRuns(
  runs: readonly DashboardRun[],
  { dateRange, statuses }: RunFilters
) {
  const range: { from?: Date; id: string; to?: Date } | undefined =
    DATE_RANGES.find(({ id }) => id === dateRange);
  const from = range?.from?.getTime() ?? Number.NEGATIVE_INFINITY;
  const to = range?.to?.getTime() ?? Number.POSITIVE_INFINITY;
  return runs.filter(({ startedAt, status }) => {
    const started = Date.parse(startedAt);
    return (
      started >= from &&
      started < to &&
      (statuses.length === 0 || statuses.includes(status))
    );
  });
}

const BUTTON =
  "inline-flex h-9 cursor-pointer items-center rounded-md px-2.5 text-sm transition-colors hover:bg-muted";
const MENU_BUTTON =
  "gap-2 border bg-background shadow-xs data-popup-open:bg-muted dark:border-input dark:bg-input/30 dark:data-popup-open:bg-input/50 dark:hover:bg-input/50";
const ITEM =
  "flex cursor-pointer select-none items-center text-sm outline-none data-highlighted:bg-muted";

/**
 * Rebuilds `web/components/dashboard/runs-toolbar.tsx`, with a different range
 * to start with.
 */
export function RunsToolbar({
  container,
  filters,
  onChange,
}: {
  /** Where the menus go. They need the app's colors. */
  container: RefObject<HTMLElement | null>;
  filters: RunFilters;
  onChange: (filters: RunFilters) => void;
}) {
  const { dateRange, statuses } = filters;
  const dateLabel = DATE_RANGES.find(({ id }) => id === dateRange)?.label;
  const hasFilters =
    dateRange !== DEFAULT_FILTERS.dateRange || statuses.length > 0;

  return (
    <div className="flex flex-wrap items-center gap-2">
      {hasFilters ? (
        <button
          className={cn(BUTTON, "gap-1.5 hover:bg-foreground/6")}
          onClick={() => onChange(DEFAULT_FILTERS)}
          type="button"
        >
          <X aria-hidden="true" className="size-3.5" />
          Clear
        </button>
      ) : null}
      <Menu.Root modal={false}>
        <Menu.Trigger
          aria-label={`Date range: ${dateLabel}`}
          className={cn(BUTTON, MENU_BUTTON)}
        >
          <Calendar
            aria-hidden="true"
            className="size-3.5 text-muted-foreground"
          />
          {dateLabel}
          <ChevronDown aria-hidden="true" className="size-3.5 opacity-50" />
        </Menu.Trigger>
        <MenuPopup className="w-56 py-1" container={container}>
          <Menu.RadioGroup
            onValueChange={(next: RunFilters["dateRange"]) =>
              onChange({ ...filters, dateRange: next })
            }
            value={dateRange}
          >
            {DATE_RANGES.map(({ id, label }) => (
              <Menu.RadioItem
                className={cn(
                  ITEM,
                  "justify-between px-3 py-1.5 data-checked:font-medium",
                  // A line below "All time", as in the app.
                  id === "all" &&
                    "relative mb-2.25 after:absolute after:inset-x-0 after:-bottom-1.25 after:border-b"
                )}
                closeOnClick
                key={id}
                value={id}
              >
                {label}
                <Menu.RadioItemIndicator>
                  <Check
                    aria-hidden="true"
                    className="size-3.5 text-muted-foreground"
                  />
                </Menu.RadioItemIndicator>
              </Menu.RadioItem>
            ))}
          </Menu.RadioGroup>
        </MenuPopup>
      </Menu.Root>
      <Menu.Root modal={false}>
        <Menu.Trigger className={cn(BUTTON, MENU_BUTTON)}>
          <ListFilter
            aria-hidden="true"
            className="size-3.5 text-muted-foreground"
          />
          Add filter
          {statuses.length > 0 ? (
            <span className="ml-0.5 rounded-full bg-slate-200 px-1.5 py-0.5 font-medium text-[10px] text-slate-800 tabular-nums dark:bg-slate-700 dark:text-slate-100">
              {statuses.length}
              <span className="sr-only"> active</span>
            </span>
          ) : null}
        </Menu.Trigger>
        <MenuPopup className="w-64 p-1" container={container}>
          <Menu.Group>
            <Menu.GroupLabel className="px-2 py-1.5 font-medium text-muted-foreground text-xs">
              Status
            </Menu.GroupLabel>
            {RUN_STATUSES.map((status) => {
              const { className, Icon, label } = STATUSES[status];
              return (
                <Menu.CheckboxItem
                  checked={statuses.includes(status)}
                  className={cn(ITEM, "gap-2 rounded-sm px-2 py-1.5")}
                  key={status}
                  onCheckedChange={(isChecked) =>
                    onChange({
                      ...filters,
                      statuses: isChecked
                        ? [...statuses, status]
                        : statuses.filter((other) => other !== status),
                    })
                  }
                >
                  <Icon
                    aria-hidden="true"
                    className={cn("size-4", className, "animate-none!")}
                  />
                  {label}
                  <Menu.CheckboxItemIndicator className="ml-auto">
                    <Check aria-hidden="true" className="size-4" />
                  </Menu.CheckboxItemIndicator>
                </Menu.CheckboxItem>
              );
            })}
          </Menu.Group>
        </MenuPopup>
      </Menu.Root>
    </div>
  );
}

function MenuPopup({
  children,
  className,
  container,
}: {
  children: ReactNode;
  className: string;
  container: RefObject<HTMLElement | null>;
}) {
  return (
    <Menu.Portal container={container}>
      <Menu.Positioner align="end" className="z-50" sideOffset={4}>
        <Menu.Popup
          className={cn(
            "origin-(--transform-origin) rounded-md bg-card text-foreground shadow-md outline-none ring-1 ring-foreground/10 transition-[opacity,scale] duration-100 data-ending-style:scale-95 data-starting-style:scale-95 data-ending-style:opacity-0 data-starting-style:opacity-0 motion-reduce:transition-none",
            className
          )}
        >
          {children}
        </Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  );
}
