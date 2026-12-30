// The text behind Settings → Feedback: a report as the page shows it, its
// activity lines, the page it was sent from, and the Markdown that the copy
// button writes. Nothing here needs the server, so client components use it too.

import {
  FEEDBACK_KIND_LABELS,
  FEEDBACK_STATUS_LABELS,
} from "@arcadiascience/app-feedback-toolkit/client";
import { APP_LABEL_PREFIX } from "@arcadiascience/app-feedback-toolkit/contract";
import type {
  FeedbackActivityEvent,
  FeedbackAssignee,
  FeedbackItem,
  FeedbackLabel,
  FeedbackStatus,
} from "@arcadiascience/app-feedback-toolkit/server";
import { formatDateTime } from "@/lib/date";
import { isHttpUrl } from "@/lib/http-url";
import { decodePageParam } from "@/lib/runs/page-param";

/** One report with plain values only, so a page can pass it to the browser. */
export interface FeedbackReport {
  activity: FeedbackActivityEvent[];
  assignee: FeedbackAssignee | null;
  attemptedAction: string | null;
  createdAt: string;
  description: string;
  errorMessage: string | null;
  id: string;
  identifier: string;
  kind: FeedbackItem["kind"];
  labels: FeedbackLabel[];
  linearUrl: string;
  pageUrl: string | null;
  priority: number | null;
  priorityLabel: string | null;
  projectName: string | null;
  reporterName: string;
  /** Where it was sent from: "the web app", or an agent such as "Claude". */
  sentFrom: string;
  stateColor: string;
  stateName: string;
  status: FeedbackStatus;
  teamName: string;
  title: string;
  toolName: string | null;
}

export function toFeedbackReport(item: FeedbackItem): FeedbackReport {
  const { linearIssue } = item;
  return {
    activity: item.activity ?? [],
    assignee: linearIssue.assignee,
    attemptedAction: item.attemptedAction,
    createdAt: item.createdAt.toISOString(),
    description: item.description,
    errorMessage: item.errorMessage,
    id: item.id,
    identifier: linearIssue.identifier,
    kind: item.kind,
    labels: linearIssue.labels,
    linearUrl: linearIssue.url,
    pageUrl: item.pageUrl,
    priority: linearIssue.priority,
    priorityLabel: linearIssue.priorityLabel,
    projectName: linearIssue.projectName,
    reporterName: feedbackReporterName(item),
    sentFrom:
      item.source === "web"
        ? "the web app"
        : (item.oauthClientName ?? "an agent"),
    stateColor: linearIssue.stateColor,
    stateName: linearIssue.stateName,
    status: item.status,
    teamName: linearIssue.teamName,
    title: item.title,
    toolName: item.toolName,
  };
}

export function feedbackReporterName(
  item: Pick<FeedbackItem, "reporter">
): string {
  return item.reporter?.name ?? item.reporter?.email ?? "Deleted user";
}

/** The element ID of a report's link in the table, which takes focus back. */
export function feedbackRowId(reportId: string): string {
  return `feedback-${reportId}`;
}

/**
 * A report's labels without the ones that name the app it came from. In
 * production every report has `app:data-hub`, so in a list it says nothing and
 * could hide a label such as "Bug".
 */
export function withoutAppLabels<T extends { name: string }>(labels: T[]): T[] {
  return labels.filter((label) => !label.name.startsWith(APP_LABEL_PREFIX));
}

export interface ReportPage {
  href: string;
  name: string;
  /** The address without the site, such as "/instruments/azure-600?page=2". */
  path: string;
}

/**
 * The page a report was sent from. Null when the address is not a web address,
 * so a link never points at anything else.
 */
export function reportPage(url: string | null): ReportPage | null {
  if (!(url && isHttpUrl(url))) {
    return null;
  }
  const { href, pathname, search } = new URL(url);
  const segments = pathname
    .split("/")
    .filter((segment) => segment.length > 0)
    .map(decodePageParam);
  return { href, name: pageName(segments), path: `${pathname}${search}` };
}

function pageName(segments: string[]): string {
  const [section, instrument, subsection, runId] = segments;
  if (section === "instruments" && instrument) {
    const name = humanizeSlug(instrument);
    return subsection === "runs" && runId ? `${name}, run ${runId}` : name;
  }
  const last = segments.at(-1);
  return last ? humanizeSlug(last) : "Page";
}

function humanizeSlug(slug: string): string {
  const words = slug.replaceAll("-", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export interface ActivityLine {
  at: string;
  /** A comment's text, as Markdown. */
  body: string | null;
  /** The color of the Linear status the issue moved to. */
  color: string | null;
  text: string;
}

/** What happened to a report, oldest first, starting with when it was sent. */
export function activityLines(report: FeedbackReport): ActivityLine[] {
  return [
    {
      at: report.createdAt,
      body: null,
      color: null,
      text: `${report.reporterName} sent this report from ${report.sentFrom}. Linear filed it as ${report.identifier}.`,
    },
    ...report.activity.map((event) => {
      const actor = event.actorName ?? "Someone";
      return event.kind === "comment"
        ? {
            at: event.at,
            body: event.body,
            color: null,
            text: `${actor} commented in Linear:`,
          }
        : {
            at: event.at,
            body: null,
            color: event.toStateColor,
            text: `${actor} ${statusChange(event)}.`,
          };
    }),
  ];
}

function statusChange({ fromState, toState }: FeedbackActivityEvent): string {
  if (!toState) {
    return "changed its status";
  }
  return fromState
    ? `moved it from ${fromState} to ${toState}`
    : `moved it to ${toState}`;
}

/** The whole report as Markdown, for the copy button. */
export function feedbackMarkdown(
  report: FeedbackReport,
  timeZone: string
): string {
  const sentAt = formatDateTime(new Date(report.createdAt), timeZone);
  const lines = [
    `# ${report.identifier} ${report.title}`,
    "",
    `**Reporter:** ${report.reporterName}`,
    `**Received:** ${sentAt}`,
    `**Status:** ${report.stateName} (${FEEDBACK_STATUS_LABELS[report.status]})`,
    `**Type:** ${FEEDBACK_KIND_LABELS[report.kind]}`,
    `**Priority:** ${report.priorityLabel ?? "No priority"}`,
    `**Assignee:** ${report.assignee?.name ?? "Unassigned"}`,
    `**Project:** ${report.projectName ?? "None"}`,
    `**Team:** ${report.teamName}`,
    "",
    "## Description",
    "",
    report.description,
  ];

  if (report.attemptedAction) {
    lines.push("", "## Trying to do", "", report.attemptedAction);
  }

  if (report.pageUrl) {
    const page = reportPage(report.pageUrl);
    lines.push("", "## Page", "");
    if (page) {
      lines.push(`[${page.name}](${page.href})`, "", `\`${page.path}\``);
    } else {
      lines.push(report.pageUrl);
    }
  }

  if (report.toolName || report.errorMessage) {
    lines.push("", "## Technical details");
    if (report.toolName) {
      lines.push("", "**Tool**", "", fenced(report.toolName));
    }
    if (report.errorMessage) {
      lines.push("", "**Error message**", "", fenced(report.errorMessage));
    }
  }

  lines.push("", "## Activity", "");
  for (const event of activityLines(report)) {
    const at = formatDateTime(new Date(event.at), timeZone);
    lines.push(`- ${event.text} — ${at}`);
    if (event.body) {
      lines.push("", event.body, "");
    }
  }

  return lines.join("\n").trimEnd();
}

// A code block whose fence is longer than any run of backticks inside it, so
// the text can't close the block early.
function fenced(text: string): string {
  const longest = Math.max(
    0,
    ...(text.match(/`+/g) ?? []).map((run) => run.length)
  );
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}
