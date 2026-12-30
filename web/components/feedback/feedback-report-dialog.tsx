"use client";

import { FEEDBACK_STATUS_LABELS } from "@arcadiascience/app-feedback-toolkit/client";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  Link as LinkIcon,
  type LucideIcon,
  X,
} from "lucide-react";
import { useQueryState } from "nuqs";
import { type ReactNode, useRef, useState, useTransition } from "react";
import { toast } from "sonner";
import {
  FeedbackPriority,
  LinearChip,
} from "@/components/feedback/feedback-badges";
import { FeedbackReportBody } from "@/components/feedback/feedback-report-body";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UserAvatar } from "@/components/user-avatar";
import { useViewerTimeZone } from "@/components/viewer-time-zone-provider";
import { useReturnFocus } from "@/hooks/use-return-focus";
import { toUserAvatarUser } from "@/lib/avatar-color";
import { formatDateTime } from "@/lib/date";
import {
  type FeedbackReport,
  feedbackMarkdown,
  feedbackRowId,
} from "@/lib/feedback-report";
import { feedbackSearchParams } from "@/lib/search-params";
import { cn } from "@/lib/utils";

/**
 * One report, over the list it was opened from. `?item` in the URL opens it, so
 * a link to a report works, and the server loads the report it names.
 */
export function FeedbackReportDialog({
  listedIds,
  report,
  scope,
}: {
  /** The reports in the table, in order. Previous and Next step through them. */
  listedIds: string[];
  report: FeedbackReport | null;
  /** What the count in "2 of 5 open" counts. */
  scope: string;
}) {
  const [isLoading, startTransition] = useTransition();
  const [openId, setOpenId] = useQueryState(
    "item",
    feedbackSearchParams.item.withOptions({
      history: "push",
      scroll: false,
      shallow: false,
      startTransition,
    })
  );
  // The page drops the report as soon as the URL does. This keeps the last one,
  // so the window isn't empty while it fades out.
  const [shown, setShown] = useState(report);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const returnFocus = useReturnFocus();
  if (report && report !== shown) {
    setShown(report);
  }

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) {
          setOpenId(null);
        }
      }}
      open={openId !== null && report !== null}
    >
      {shown ? (
        <DialogContent
          className="top-[8svh] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-2xl"
          onCloseAutoFocus={(event) => {
            // Previous and Next may have moved on from the row that opened the
            // window, so focus goes to the row of the last report.
            const row = document.getElementById(feedbackRowId(shown.id));
            if (row) {
              event.preventDefault();
              row.focus();
              return;
            }
            returnFocus.onCloseAutoFocus(event);
          }}
          onOpenAutoFocus={(event) => {
            returnFocus.onOpenAutoFocus();
            event.preventDefault();
            titleRef.current?.focus();
          }}
          showCloseButton={false}
        >
          <ReportToolbar
            listedIds={listedIds}
            onSelect={setOpenId}
            report={shown}
            scope={scope}
          />
          {/* Keyed so each report starts at the top. The height leaves room for
              the toolbar, so only this part scrolls. */}
          <div
            aria-busy={isLoading}
            className={cn(
              "max-h-[calc(84svh-3.5rem)] overflow-y-auto overscroll-contain transition-opacity",
              isLoading && "opacity-60"
            )}
            key={shown.id}
          >
            <div className="flex flex-col gap-3 border-b px-6 pt-4 pb-5">
              <div className="flex flex-col gap-1">
                <p className="font-mono text-muted-foreground text-xs">
                  {shown.identifier}
                </p>
                <DialogTitle
                  className="text-pretty break-words font-semibold text-xl leading-snug outline-none"
                  ref={titleRef}
                  tabIndex={-1}
                >
                  {shown.title}
                </DialogTitle>
                <DialogDescription className="sr-only">
                  Sent by {shown.reporterName} from {shown.sentFrom}
                </DialogDescription>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <LinearChip color={shown.stateColor} name={shown.stateName} />
                <FeedbackPriority
                  empty={
                    <span className="text-muted-foreground">No priority</span>
                  }
                  label={shown.priorityLabel}
                  priority={shown.priority}
                />
                <span className="text-muted-foreground">
                  Reporter sees “{FEEDBACK_STATUS_LABELS[shown.status]}”
                </span>
              </div>
            </div>
            <ReportProperties report={shown} />
            <FeedbackReportBody report={shown} />
          </div>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

function ReportToolbar({
  listedIds,
  onSelect,
  report,
  scope,
}: {
  listedIds: string[];
  onSelect: (id: string) => void;
  report: FeedbackReport;
  scope: string;
}) {
  const timeZone = useViewerTimeZone();
  // -1 when a link opened a report that isn't on this page of the list.
  const index = listedIds.indexOf(report.id);
  const listed = index !== -1;

  return (
    <div className="flex h-14 items-center justify-between gap-2 border-b px-4 sm:px-6">
      <div className="flex items-center gap-1">
        <StepButton
          atEnd={
            listed
              ? "This is the first report on this page."
              : "This report isn’t on this page of the list."
          }
          icon={ChevronLeft}
          label="Previous report"
          onSelect={onSelect}
          targetId={listed ? listedIds[index - 1] : undefined}
        />
        <StepButton
          atEnd={
            listed
              ? "This is the last report on this page."
              : "This report isn’t on this page of the list."
          }
          icon={ChevronRight}
          label="Next report"
          onSelect={onSelect}
          targetId={listed ? listedIds[index + 1] : undefined}
        />
        {listed ? (
          <span
            aria-live="polite"
            className="ml-2 text-[13px] text-muted-foreground tabular-nums"
          >
            {index + 1} of {listedIds.length}
            <span className="max-sm:sr-only"> {scope}</span>
          </span>
        ) : null}
      </div>
      <div className="flex items-center gap-1">
        {/* Keyed so a new report starts without the last one's check mark. */}
        <CopyTextButton
          getText={() => feedbackMarkdown(report, timeZone)}
          icon={Copy}
          key={`${report.id}-markdown`}
          label="Copy as Markdown"
        />
        <CopyTextButton
          getText={() => window.location.href}
          icon={LinkIcon}
          key={`${report.id}-link`}
          label="Copy link"
        />
        <Button asChild className="ml-1" size="sm" variant="outline">
          <a href={report.linearUrl} rel="noopener noreferrer" target="_blank">
            <span className="max-sm:sr-only">Open in Linear</span>
            <ExternalLink aria-hidden="true" data-icon="inline-end" />
          </a>
        </Button>
        <span aria-hidden="true" className="mx-1 h-5 w-px bg-border" />
        <DialogClose asChild>
          <Button
            aria-label="Close"
            size="icon-sm"
            type="button"
            variant="ghost"
          >
            <X aria-hidden="true" />
          </Button>
        </DialogClose>
      </div>
    </div>
  );
}

/**
 * Previous or Next. At the end of the list it stays focusable and says why it
 * does nothing, so stepping to the last report doesn't lose the keyboard focus.
 */
function StepButton({
  atEnd,
  icon: Icon,
  label,
  onSelect,
  targetId,
}: {
  atEnd: string;
  icon: LucideIcon;
  label: string;
  onSelect: (id: string) => void;
  /** The report to show, or nothing at the end of the list. */
  targetId: string | undefined;
}) {
  const hint = targetId === undefined ? atEnd : label;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          aria-disabled={targetId === undefined}
          aria-label={label}
          onClick={() => {
            if (targetId !== undefined) {
              onSelect(targetId);
            }
          }}
          size="icon-sm"
          type="button"
          variant="outline"
        >
          <Icon aria-hidden="true" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{hint}</TooltipContent>
    </Tooltip>
  );
}

function CopyTextButton({
  getText,
  icon: Icon,
  label,
}: {
  /** Called on click, because the text can depend on the browser. */
  getText: () => string;
  icon: LucideIcon;
  label: string;
}) {
  const [copied, setCopied] = useState(false);
  const name = copied ? "Copied" : label;

  async function copy() {
    try {
      await navigator.clipboard.writeText(getText());
      setCopied(true);
    } catch {
      toast.error("Couldn’t copy. Try again.");
    }
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          aria-label={name}
          aria-live="polite"
          onClick={copy}
          size="icon-sm"
          type="button"
          variant="ghost"
        >
          {copied ? <Check aria-hidden="true" /> : <Icon aria-hidden="true" />}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{name}</TooltipContent>
    </Tooltip>
  );
}

function ReportProperties({ report }: { report: FeedbackReport }) {
  const timeZone = useViewerTimeZone();
  const sentAt = formatDateTime(new Date(report.createdAt), timeZone);
  const assignee = report.assignee
    ? toUserAvatarUser({
        userId: report.assignee.userId,
        name: report.assignee.name,
        email: report.assignee.email,
        image: report.assignee.avatarUrl,
      })
    : null;

  return (
    <dl className="grid grid-cols-[6rem_1fr] gap-x-6 gap-y-3 border-b px-6 py-4 sm:grid-cols-[9rem_1fr]">
      <Property name="Reported by">{report.reporterName}</Property>
      <Property name="Sent">
        {sentAt}, from {report.sentFrom}
      </Property>
      <Property name="Assignee">
        {assignee ? (
          <span className="inline-flex items-center gap-2">
            <UserAvatar aria-hidden="true" size="sm" user={assignee} />
            {assignee.displayName}
          </span>
        ) : (
          "Unassigned"
        )}
      </Property>
      <Property name="Labels">
        {report.labels.length > 0 ? (
          <span className="flex min-w-0 flex-wrap gap-1.5">
            {report.labels.map((label) => (
              <LinearChip
                color={label.color}
                key={label.name}
                name={label.name}
              />
            ))}
          </span>
        ) : (
          "None"
        )}
      </Property>
      <Property name="Project">{report.projectName ?? "None"}</Property>
      <Property name="Team">{report.teamName}</Property>
    </dl>
  );
}

function Property({ children, name }: { children: ReactNode; name: string }) {
  return (
    <>
      <dt className="flex min-h-7 items-center text-muted-foreground">
        {name}
      </dt>
      <dd className="flex min-h-7 min-w-0 items-center">{children}</dd>
    </>
  );
}
