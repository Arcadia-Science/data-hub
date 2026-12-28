import {
  COMPLETED_STATUS_COLORS,
  FILE_CATEGORY_COLORS,
  MEASUREMENT_MODE_COLORS,
  MEASUREMENT_TYPE_COLORS,
  WAVELENGTH_COLOR_CYCLE,
} from "@data-hub/display/badge-colors";
import {
  ChevronDown,
  ChevronRight,
  CircleCheck,
  Cloud,
  Cpu,
  Download,
  Home,
  ListChecks,
  type LucideIcon,
  NotebookText,
} from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { AppBadge, PersonAvatar } from "./app-parts";
import { firstReading, KineticPlate, lastReading } from "./kinetic-plate";
import { alice, zoe } from "./people";
import { kineticRun } from "./runs";

// The run page of `kineticRun`, drawn at 1120 x 720 px. Each part below is its
// own layer at a fixed place on the page.

const RUN_ID = kineticRun.id;

/** Rebuilds `web/components/app-sidebar/`. */
function SidebarLayer() {
  return (
    <div className="absolute top-0 left-0 h-full w-[212px] rounded-l-2xl border-r border-r-sidebar-border bg-sidebar px-2 text-[13px] text-sidebar-foreground">
      <div className="flex h-14 items-center gap-2 px-2 font-medium text-[15px]">
        <AppIcon />
        Data Hub
      </div>
      <SidebarItem icon={Home}>Home</SidebarItem>
      <SidebarItem icon={ListChecks}>My activity</SidebarItem>
      <SidebarGroup
        icon={Cpu}
        items={[
          "SpectraMax iD5",
          "SpectraMax iD3",
          "Jolene FPLC",
          "Hina Microscope",
        ]}
        label="Instruments"
        openItem="SpectraMax iD5"
      />
      <SidebarGroup
        icon={NotebookText}
        items={["Osmotic stress panel", "Heat stress time course"]}
        label="Lab Notebooks"
      />
    </div>
  );
}

function SidebarItem({
  children,
  icon: Icon,
}: {
  children: ReactNode;
  icon: LucideIcon;
}) {
  return (
    <div className="flex h-9 items-center gap-2 px-2">
      <Icon className="size-4 shrink-0" />
      {children}
    </div>
  );
}

function SidebarGroup({
  icon,
  items,
  label,
  openItem,
}: {
  icon: LucideIcon;
  items: readonly string[];
  label: string;
  openItem?: string;
}) {
  return (
    <>
      <SidebarItem icon={icon}>
        {label}
        <ChevronDown className="ml-auto size-4" />
      </SidebarItem>
      <div className="mr-1 ml-4 flex flex-col gap-1 border-l border-l-sidebar-border py-0.5 pl-2">
        {[...items, "View all"].map((item) => (
          <span
            className={cn(
              "flex h-7 items-center whitespace-nowrap rounded-lg px-2",
              item === "View all" && "text-muted-foreground",
              item === openItem &&
                "bg-sidebar-accent text-sidebar-accent-foreground"
            )}
            key={item}
          >
            {item}
          </span>
        ))}
      </div>
    </>
  );
}

/** `web/public/images/data-hub-logo.svg`. */
function AppIcon() {
  return (
    <svg aria-hidden="true" className="size-5.5" viewBox="0 0 100 100">
      <rect fill="#5088c5" height="100" rx="22" width="100" />
      <g
        fill="#fff"
        stroke="#fff"
        strokeLinecap="round"
        strokeWidth="4"
        transform="translate(50 50) scale(0.7) translate(-50 -50)"
      >
        <path d="M50 50h32M50 50 34 22.3M50 50 34 77.7" />
        <g stroke="none">
          <circle cx="66" cy="22.3" r="7" />
          <circle cx="18" cy="50" r="7" />
          <circle cx="66" cy="77.7" r="7" />
          <circle cx="82" cy="50" r="7" />
          <circle cx="34" cy="22.3" r="7" />
          <circle cx="34" cy="77.7" r="7" />
          <circle cx="50" cy="50" r="11" />
        </g>
      </g>
    </svg>
  );
}

/**
 * Rebuilds `web/components/runs/run-header.tsx`, with the Download all button
 * from `run-files-section.tsx`.
 */
function RunHeaderLayer() {
  return (
    <div className="absolute top-2.5 left-[222px] flex w-[888px] items-end justify-between rounded-xl bg-muted px-3.5 py-2.5 dark:bg-background">
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
          Home
          <ChevronRight className="size-3.5" />
          Instruments
          <ChevronRight className="size-3.5" />
          SpectraMax iD5 Plate Reader
        </div>
        <div className="font-mono font-semibold text-[22px] leading-[1.4] tracking-tight">
          {RUN_ID}
        </div>
      </div>
      <div className="flex h-9 items-center gap-1.5 rounded-lg border bg-background px-2.5 font-medium text-sm shadow-xs dark:border-input dark:bg-input/30">
        <Download className="size-3.5" />
        Download all (2)
      </div>
    </div>
  );
}

/** Rebuilds `web/components/runs/run-metadata.tsx`. */
function RunDetailsLayer() {
  return (
    <div className="absolute top-[92px] left-[236px] flex w-[860px] gap-11 rounded-[10px] border bg-background px-4 py-3 text-sm dark:bg-muted">
      <MetadataField label="Ran By">
        <PersonAvatar className="size-5 text-[10px]" person={alice} />
        <span className="ml-0.5 font-medium">{alice.name}</span>
      </MetadataField>
      <MetadataField label="Measurement Type">
        <AppBadge className={cn("font-mono", MEASUREMENT_TYPE_COLORS.Kinetic)}>
          Kinetic
        </AppBadge>
      </MetadataField>
      <MetadataField label="Measurement Mode">
        <AppBadge
          className={cn("font-mono", MEASUREMENT_MODE_COLORS.Absorbance)}
        >
          Absorbance
        </AppBadge>
      </MetadataField>
      <MetadataField label="Wavelength">
        <AppBadge className={cn("font-mono", WAVELENGTH_COLOR_CYCLE[0])}>
          595
        </AppBadge>
      </MetadataField>
    </div>
  );
}

/** Rebuilds `MetadataField` in `web/components/runs/run-metadata-badges.tsx`. */
function MetadataField({
  children,
  label,
}: {
  children: ReactNode;
  label: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-muted-foreground">{label}</span>
      <div className="flex h-5 items-center gap-1">{children}</div>
    </div>
  );
}

/** Rebuilds the rows of `web/components/runs/run-files-table.tsx`. */
function FilesLayer() {
  return (
    <div className="absolute top-[180px] left-[236px] w-[860px] rounded-[10px] border bg-background text-sm dark:bg-muted">
      <FileRow
        category="raw"
        name={`${RUN_ID}.xls`}
        status={
          <span
            className={cn("flex items-center gap-1.5", COMPLETED_STATUS_COLORS)}
          >
            <CircleCheck className="size-4" />
            Completed
          </span>
        }
      />
      <FileRow
        category="processed"
        name={`${RUN_ID}_raw_well_data.csv`}
        status={
          <span className="flex items-center gap-1.5 text-muted-foreground">
            <Cloud className="size-4" />
            Uploaded
          </span>
        }
      />
    </div>
  );
}

function FileRow({
  category,
  name,
  status,
}: {
  category: string;
  name: string;
  status: ReactNode;
}) {
  return (
    <div className="grid h-12 grid-cols-[minmax(0,1fr)_130px_120px] items-center border-b px-4 last:border-b-0">
      <span className="font-mono">{name}</span>
      <AppBadge className={cn("capitalize", FILE_CATEGORY_COLORS[category])}>
        {category}
      </AppBadge>
      {status}
    </div>
  );
}

/**
 * The shared plate map, with the time slider of `PlateMapWithIndexSlider` in
 * `web/components/runs/plate-map-grid.tsx`.
 */
function PlateLayer() {
  return (
    <div className="absolute top-[288px] left-[236px] flex h-[416px] w-[540px] flex-col justify-between rounded-[14px] border bg-card pt-3 pr-4 pb-4 pl-2 dark:bg-muted">
      <KineticPlate colorBar />
      <div className="flex items-center gap-4 pl-2 font-mono text-muted-foreground text-xs tabular-nums">
        {firstReading.time}
        <div className="relative h-1.5 min-w-0 flex-1 rounded-full bg-primary">
          <span className="-translate-1/2 absolute top-1/2 left-full size-4 rounded-full border border-primary bg-white shadow-sm" />
          <span className="absolute bottom-full left-full mb-2.5 -translate-x-1/2 whitespace-nowrap rounded-lg bg-foreground px-1.5 py-0.5 text-background">
            {lastReading.time}
          </span>
        </div>
        {lastReading.time}
      </div>
    </div>
  );
}

/** Rebuilds `web/components/runs/run-comment-item.tsx`. */
function CommentLayer() {
  return (
    <div className="landing-shadow absolute top-[288px] left-[792px] flex w-[356px] flex-col gap-2 rounded-[14px] border bg-card p-4 text-sm leading-normal dark:bg-muted">
      <div className="flex items-center gap-2 text-muted-foreground">
        <PersonAvatar person={zoe} />
        <span className="font-medium text-foreground">{zoe.name}</span>4 minutes
        ago
      </div>
      <p>Logged {RUN_ID}. Samples stored in box E-5.</p>
    </div>
  );
}

export function RunPage() {
  return (
    <>
      <div className="landing-shadow absolute inset-0 rounded-2xl bg-muted dark:bg-background" />
      <SidebarLayer />
      <RunHeaderLayer />
      <RunDetailsLayer />
      <FilesLayer />
      <PlateLayer />
      <CommentLayer />
    </>
  );
}
