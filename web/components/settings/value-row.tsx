import type { ReactNode } from "react";

/**
 * One saved setting in a settings card: a grey label, the current value, and
 * one button that changes it. The button usually opens a `ValueRowDialog`, so
 * the row itself never holds a form. On a narrow screen the value and button
 * wrap under the label.
 */
export function ValueRow({
  label,
  action,
  children,
}: {
  label: string;
  /** The row's one button. */
  action?: ReactNode;
  /** The current value: text, code, or a status badge. */
  children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3">
      <span className="w-45 shrink-0 text-muted-foreground text-sm">
        {label}
      </span>
      <span className="flex min-w-0 flex-1 basis-50 flex-wrap items-center gap-2 text-sm">
        {children}
      </span>
      {action ? <span className="shrink-0">{action}</span> : null}
    </div>
  );
}

/**
 * A row in a danger zone card: what the action does, and a red outline
 * button that asks before it acts.
 */
export function DangerRow({
  title,
  description,
  action,
}: {
  title: string;
  description: ReactNode;
  action: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-3.5">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="font-medium text-sm">{title}</span>
        <span className="text-[13px] text-muted-foreground">{description}</span>
      </div>
      <span className="shrink-0">{action}</span>
    </div>
  );
}
