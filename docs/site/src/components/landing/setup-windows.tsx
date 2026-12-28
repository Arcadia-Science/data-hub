import {
  CODE_BADGE_COLORS,
  GREEN_BADGE_COLORS,
  PENDING_BADGE_COLORS,
  SLATE_BADGE_COLORS,
} from "@data-hub/display/badge-colors";
import { ChevronDown, ChevronsUpDown, Clock, Radio } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { AppBadge } from "./app-parts";

// The windows in "Set up an instrument", one for each step.

const WATCH_FOLDER = String.raw`C:\SoftMax\Exports`;

function AppWindow({
  button,
  children,
  title,
}: {
  button: ReactNode;
  children: ReactNode;
  title: string;
}) {
  return (
    <div className="landing-shadow flex h-full flex-col rounded-[14px] border bg-card p-6 text-sm">
      <div className="mb-3.5 font-medium text-lg leading-normal">{title}</div>
      {children}
      <div className="mt-auto flex justify-end gap-2">{button}</div>
    </div>
  );
}

/** The look of `web/components/ui/button.tsx`. */
function AppButton({
  children,
  variant,
}: {
  children: ReactNode;
  variant: "default" | "outline";
}) {
  return (
    <span
      className={cn(
        "flex h-9 items-center whitespace-nowrap rounded-lg border px-2.5 font-medium",
        variant === "default"
          ? "border-transparent bg-primary text-primary-foreground"
          : "bg-background shadow-xs dark:border-input dark:bg-input/30"
      )}
    >
      {children}
    </span>
  );
}

/** A label above its control, with the look of `web/components/ui/input.tsx`. */
function Field({ children, label }: { children: ReactNode; label: string }) {
  return (
    <div className="mb-3.5 flex flex-col gap-2">
      <span className="font-medium leading-none">{label}</span>
      {children}
    </div>
  );
}

const CONTROL_CLASS =
  "flex h-9 items-center justify-between rounded-lg border border-input bg-background px-2.5 shadow-xs dark:bg-input/30";

/** Rebuilds the form in `web/components/tokens/create-token-dialog.tsx`. */
export function CreateTokenWindow() {
  return (
    <AppWindow
      button={<AppButton variant="default">Create token</AppButton>}
      title="Create access token"
    >
      <Field label="Name">
        <span className={CONTROL_CLASS}>Plate Reader PC</span>
      </Field>
      <Field label="Scopes">
        <span className="flex gap-2 *:h-8">
          <AppButton variant="outline">Read-only</AppButton>
          <AppButton variant="default">Watcher</AppButton>
          <AppButton variant="outline">Lambda</AppButton>
        </span>
        <span className="flex h-8 items-center justify-between px-2.5 font-medium text-muted-foreground">
          Customize scopes
          <ChevronsUpDown className="size-4" />
        </span>
      </Field>
    </AppWindow>
  );
}

/**
 * Rebuilds `web/components/instruments/confirm-instrument-dialog.tsx`, with
 * three of the rows in `confirm-review-summary.tsx`.
 */
export function ConfirmInstrumentWindow() {
  return (
    <AppWindow
      button={
        <>
          <AppButton variant="outline">Cancel</AppButton>
          <AppButton variant="default">Confirm instrument</AppButton>
        </>
      }
      title="Confirm SpectraMax iD5 Plate Reader?"
    >
      <div className="-mt-2 mb-3">
        <SummaryRow label="Watch folder">
          <span className="font-mono text-[13px]">{WATCH_FOLDER}</span>
        </SummaryRow>
        <SummaryRow label="File patterns">
          <AppBadge className={cn(CODE_BADGE_COLORS, "font-mono font-normal")}>
            *.xls
          </AppBadge>
        </SummaryRow>
        <SummaryRow label="Upload mode">Automatic</SummaryRow>
      </div>
      <Field label="Instrument type">
        <span className={CONTROL_CLASS}>
          Plate Reader
          <ChevronDown className="size-4 text-muted-foreground" />
        </span>
      </Field>
    </AppWindow>
  );
}

function SummaryRow({
  children,
  label,
}: {
  children: ReactNode;
  label: string;
}) {
  return (
    <div className="grid grid-cols-[100px_minmax(0,1fr)] items-center gap-x-3 border-t py-2 first:border-t-0 min-[601px]:grid-cols-[170px_minmax(0,1fr)]">
      <span className="text-muted-foreground">{label}</span>
      {children}
    </div>
  );
}

function TerminalWindow({ children }: { children: ReactNode }) {
  return (
    <div className="landing-shadow h-full rounded-[14px] bg-landing-terminal text-[#f5f5f5]">
      <div className="border-b border-b-[#333] px-[22px] py-3.5 text-[#b5b5b5] text-[13.5px] leading-normal">
        Instrument PC
      </div>
      <div className="px-4 py-4 font-mono text-[12.5px] leading-[1.85] min-[601px]:px-[22px] min-[601px]:text-[15px]">
        {children}
      </div>
    </div>
  );
}

function Command({ children }: { children: ReactNode }) {
  return (
    <div>
      <span className="text-landing-amber">$</span> {children}
    </div>
  );
}

function Output({ children }: { children: ReactNode }) {
  return <div className="text-[#b5b5b5]">{children}</div>;
}

function Success({ children }: { children: ReactNode }) {
  return <div className="text-green-400">✓ {children}</div>;
}

export function InstallWindow() {
  return (
    <TerminalWindow>
      <Command>uv tool install "data-hub-watcher[windows-service]"</Command>
      <Output>Installed 1 executable: data-hub-watcher</Output>
    </TerminalWindow>
  );
}

/**
 * Four of the questions that `init` asks in
 * `watcher/src/data_hub_watcher/cli.py`, worded as Click prints them.
 */
export function InitWindow() {
  return (
    <TerminalWindow>
      <Command>data-hub-watcher init</Command>
      <Answer question="Instrument ID (kebab-case):">
        spectramax-id5-plate-reader
      </Answer>
      <Answer question="Watch directory (absolute path):">
        {WATCH_FOLDER}
      </Answer>
      <Answer question="File patterns (comma-separated) [*.*]:">*.xls</Answer>
      <Answer question="Upload mode (auto, manual) [auto]:">auto</Answer>
      <Success>Setup complete!</Success>
    </TerminalWindow>
  );
}

function Answer({
  children,
  question,
}: {
  children: ReactNode;
  question: string;
}) {
  return (
    <div className="[overflow-wrap:anywhere]">
      <span className="text-[#b5b5b5]">{question}</span> {children}
    </div>
  );
}

/** The commands and what `service` prints, from the same `cli.py`. */
export function StartWindow() {
  return (
    <TerminalWindow>
      <Command>data-hub-watcher service install</Command>
      <Success>Service installed.</Success>
      <Command>data-hub-watcher service start</Command>
      <Success>Service started.</Success>
    </TerminalWindow>
  );
}

/** The run that reaches Data Hub once the watcher is running. */
export function NewRunCard() {
  return (
    <div className="landing-shadow flex items-center gap-3.5 rounded-xl border bg-card px-[18px] py-4">
      <span className="h-[34px] w-11 shrink-0 rounded-md bg-[conic-gradient(from_90deg,var(--color-landing-coral)_25%,var(--color-landing-amber)_0_50%,var(--color-landing-purple)_0_75%,var(--color-landing-magenta)_0)]" />
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="font-medium font-mono text-[15px]">
          260721_OD750_AAA
        </span>
        <span className="text-muted-foreground text-sm">
          New run, 1 file uploaded
        </span>
      </span>
    </div>
  );
}

// Labels, icons and colors from
// `web/components/instruments/instrument-badge-config.ts`, except "Not
// registered". Before the setup wizard runs, the app has no instrument to show.
const STATUSES = {
  notRegistered: {
    className: "bg-muted text-foreground/70",
    icon: null,
    label: "Not registered",
  },
  pending: {
    className: PENDING_BADGE_COLORS,
    icon: <Clock />,
    label: "Pending",
  },
  connecting: {
    className: SLATE_BADGE_COLORS,
    icon: <Clock />,
    label: "Connecting",
  },
  online: {
    className: GREEN_BADGE_COLORS,
    icon: <Radio />,
    label: "Online",
  },
};

export function StatusBadge({ status }: { status: keyof typeof STATUSES }) {
  const { className, icon, label } = STATUSES[status];
  return (
    <AppBadge
      className={cn("h-8 gap-1.5 px-3 text-sm [&>svg]:size-3.5", className)}
    >
      {icon}
      {label}
    </AppBadge>
  );
}
