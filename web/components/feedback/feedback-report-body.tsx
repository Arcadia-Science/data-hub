"use client";

import { ChevronRight, ExternalLink } from "lucide-react";
import { lazy, type ReactNode, Suspense } from "react";
import { CopyButton } from "@/components/copy-button";
import { LoadErrorBoundary } from "@/components/load-error-boundary";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { useViewerTimeZone } from "@/components/viewer-time-zone-provider";
import { formatDateTimeCompact } from "@/lib/date";
import {
  activityLines,
  type FeedbackReport,
  type ReportPage,
  reportPage,
} from "@/lib/feedback-report";
import { cn } from "@/lib/utils";

// `React.lazy` and not `next/dynamic`, because the fallback needs the text.
const CommentMarkdown = lazy(() =>
  import("@/components/runs/comment-markdown").then((module) => ({
    default: module.CommentMarkdown,
  }))
);

/** What the person wrote, then what has happened to the report since. */
export function FeedbackReportBody({ report }: { report: FeedbackReport }) {
  const page = reportPage(report.pageUrl);
  return (
    <div className="flex flex-col gap-7 px-6 py-6">
      <div className="flex flex-col gap-5">
        <Section title="Description">
          <Markdown
            className="text-[15px] leading-relaxed"
            text={report.description}
          />
        </Section>
        {report.attemptedAction ? (
          <Section title="Trying to do">
            <p className="whitespace-pre-wrap break-words">
              {report.attemptedAction}
            </p>
          </Section>
        ) : null}
        {page ? (
          <Section title="Page">
            <PageLink page={page} />
          </Section>
        ) : null}
        {report.toolName || report.errorMessage ? (
          <TechnicalDetails
            errorMessage={report.errorMessage}
            toolName={report.toolName}
          />
        ) : null}
      </div>
      <Activity report={report} />
    </div>
  );
}

function Section({ children, title }: { children: ReactNode; title: string }) {
  return (
    <section className="flex flex-col gap-1.5">
      <SectionTitle>{title}</SectionTitle>
      {children}
    </section>
  );
}

function SectionTitle({ children }: { children: ReactNode }) {
  return (
    <h3 className="font-medium text-[13px] text-muted-foreground">
      {children}
    </h3>
  );
}

/** Shows the plain text until the Markdown renderer has loaded, or if it can't. */
function Markdown({ className, text }: { className?: string; text: string }) {
  const plainText = (
    <p className={cn("whitespace-pre-wrap break-words", className)}>{text}</p>
  );
  return (
    <LoadErrorBoundary fallback={plainText}>
      <Suspense fallback={plainText}>
        <CommentMarkdown body={text} className={className} />
      </Suspense>
    </LoadErrorBoundary>
  );
}

function PageLink({ page }: { page: ReportPage }) {
  return (
    <div className="flex min-w-0 flex-col items-start gap-0.5">
      <a
        className="inline-flex max-w-full items-center gap-1.5 rounded-sm font-medium underline underline-offset-[3px] hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        href={page.href}
        rel="noopener noreferrer"
        target="_blank"
      >
        <span className="truncate">{page.name}</span>
        <ExternalLink aria-hidden="true" className="size-3.5 shrink-0" />
      </a>
      <span
        className="max-w-full truncate font-mono text-muted-foreground text-xs"
        translate="no"
      >
        {page.path}
      </span>
    </div>
  );
}

function TechnicalDetails({
  errorMessage,
  toolName,
}: {
  errorMessage: string | null;
  toolName: string | null;
}) {
  const parts = [
    { label: "Tool", text: toolName },
    { label: "Error message", text: errorMessage },
  ].filter((part) => part.text);
  return (
    <Collapsible>
      <CollapsibleTrigger className="group inline-flex min-h-8 cursor-pointer items-center gap-2 rounded-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronRight
          aria-hidden="true"
          className="size-4 group-data-[state=open]:rotate-90"
        />
        Technical details
        <span className="font-normal text-muted-foreground">
          {parts.length === 2 ? "Tool and error message" : parts[0]?.label}
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 flex items-start gap-3 rounded-lg border bg-muted/50 p-3">
        <dl className="flex min-w-0 flex-1 flex-col gap-3">
          {parts.map((part) => (
            <div className="flex flex-col gap-1" key={part.label}>
              <dt className="font-medium text-muted-foreground text-xs">
                {part.label}
              </dt>
              <dd
                className="whitespace-pre-wrap break-words font-mono text-[13px]"
                translate="no"
              >
                {part.text}
              </dd>
            </div>
          ))}
        </dl>
        <CopyButton
          label="Copy technical details"
          size="icon-sm"
          value={parts.map((part) => `${part.label}: ${part.text}`).join("\n")}
        />
      </CollapsibleContent>
    </Collapsible>
  );
}

function Activity({ report }: { report: FeedbackReport }) {
  const timeZone = useViewerTimeZone();
  const lines = activityLines(report);
  return (
    <section className="flex flex-col gap-3.5 border-t pt-6">
      <SectionTitle>Activity</SectionTitle>
      <ol className="flex flex-col">
        {lines.map((line, index) => (
          <li className="group flex gap-3" key={index}>
            <div
              aria-hidden="true"
              className="flex w-3 shrink-0 flex-col items-center"
            >
              <span
                className="mt-1.5 size-2 rounded-full bg-muted-foreground/60"
                style={line.color ? { backgroundColor: line.color } : undefined}
              />
              <span className="mt-1 w-px flex-1 bg-border group-last:hidden" />
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-1 pb-4 group-last:pb-0">
              <p>{line.text}</p>
              {line.body ? (
                <div className="rounded-lg bg-muted px-3 py-2">
                  <Markdown text={line.body} />
                </div>
              ) : null}
              <time
                className="text-[13px] text-muted-foreground tabular-nums"
                dateTime={line.at}
                suppressHydrationWarning
              >
                {formatDateTimeCompact(new Date(line.at), timeZone)}
              </time>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
