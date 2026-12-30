import type { FeedbackItem } from "@arcadiascience/app-feedback-toolkit/server";
import { describe, expect, it } from "vitest";
import {
  activityLines,
  type FeedbackReport,
  feedbackMarkdown,
  reportPage,
  toFeedbackReport,
  withoutAppLabels,
} from "@/lib/feedback-report";

const SITE = "https://datahub.example.com";

const item: FeedbackItem = {
  id: "11111111-1111-4111-8111-111111111111",
  kind: "bug",
  title: "Export fails",
  description: "It stops **halfway**.",
  attemptedAction: null,
  toolName: null,
  errorMessage: null,
  source: "web",
  oauthClientId: null,
  oauthClientName: null,
  pageUrl: null,
  status: "open",
  reporter: { id: "user-1", name: "Alice", email: "alice@example.com" },
  statusUpdatedAt: null,
  createdAt: new Date("2026-10-07T16:00:00.000Z"),
  updatedAt: new Date("2026-10-07T16:00:00.000Z"),
  linearIssue: {
    identifier: "DH-1",
    url: "https://linear.app/example/issue/DH-1",
    stateId: "state-1",
    stateName: "Todo",
    stateType: "unstarted",
    stateColor: "#e2e2e2",
    priority: null,
    priorityLabel: null,
    labels: [],
    assignee: null,
    projectName: null,
    teamName: "Data Hub",
  },
  activity: null,
};

function report(changes: Partial<FeedbackReport> = {}): FeedbackReport {
  return { ...toFeedbackReport(item), ...changes };
}

describe("toFeedbackReport", () => {
  it("names the reporter by email, or says the account is gone", () => {
    const byEmail = { id: "user-1", name: null, email: "alice@example.com" };
    expect(toFeedbackReport({ ...item, reporter: byEmail }).reporterName).toBe(
      "alice@example.com"
    );
    expect(toFeedbackReport({ ...item, reporter: null }).reporterName).toBe(
      "Deleted user"
    );
  });

  it("says where a report was sent from", () => {
    expect(report().sentFrom).toBe("the web app");
    const fromAgent = { ...item, source: "mcp" as const };
    expect(
      toFeedbackReport({ ...fromAgent, oauthClientName: "Claude" }).sentFrom
    ).toBe("Claude");
    expect(toFeedbackReport(fromAgent).sentFrom).toBe("an agent");
  });
});

describe("reportPage", () => {
  const nameOf = (path: string) => reportPage(`${SITE}${path}`)?.name;

  it("names an instrument, and the run when there is one", () => {
    expect(nameOf("/instruments/azure-600")).toBe("Azure 600");
    expect(nameOf("/instruments/azure-600/runs/2026-10-07_gel")).toBe(
      "Azure 600, run 2026-10-07_gel"
    );
  });

  it("decodes a run ID once", () => {
    expect(nameOf("/instruments/azure-600/runs/100%25%20agarose")).toBe(
      "Azure 600, run 100% agarose"
    );
    // The ID itself is "50%25", so one more decoding would change it.
    expect(nameOf("/instruments/azure-600/runs/50%2525")).toBe(
      "Azure 600, run 50%25"
    );
  });

  it("keeps a malformed escape as it is instead of throwing", () => {
    expect(nameOf("/instruments/azure-600/runs/100%")).toBe(
      "Azure 600, run 100%"
    );
    expect(nameOf("/lab-notebooks/%E0%A4%A")).toBe("%E0%A4%A");
  });

  it("names any other page by its last part", () => {
    expect(nameOf("/lab-notebooks")).toBe("Lab notebooks");
    expect(nameOf("/")).toBe("Page");
  });

  it("gives the address without the site", () => {
    expect(reportPage(`${SITE}/instruments/azure-600?page=2#top`)).toEqual({
      href: `${SITE}/instruments/azure-600?page=2#top`,
      name: "Azure 600",
      path: "/instruments/azure-600?page=2",
    });
  });

  it("links to web addresses only", () => {
    expect(reportPage("javascript:alert(1)")).toBeNull();
    expect(reportPage("file:///etc/hosts")).toBeNull();
    expect(reportPage("not an address")).toBeNull();
    expect(reportPage(null)).toBeNull();
  });
});

describe("withoutAppLabels", () => {
  it("drops the labels that name an app and keeps the order of the rest", () => {
    const labels = ["app:data-hub", "Bug", "Application", "Export"].map(
      (name) => ({ name })
    );
    expect(withoutAppLabels(labels).map((label) => label.name)).toEqual([
      "Bug",
      "Application",
      "Export",
    ]);
  });
});

const status = {
  kind: "status" as const,
  at: "2026-10-08T16:00:00.000Z",
  actorName: "Bob",
  fromState: "Todo",
  toState: "Done",
  toStateColor: "#5e6ad2",
  body: null,
};

const comment = {
  kind: "comment" as const,
  at: "2026-10-08T17:30:00.000Z",
  actorName: null,
  fromState: null,
  toState: null,
  toStateColor: null,
  body: "Fixed in the next release.",
};

describe("activityLines", () => {
  it("starts with the report, then lists status changes and comments", () => {
    const lines = activityLines(report({ activity: [status, comment] }));
    expect(lines.map((line) => line.text)).toEqual([
      "Alice sent this report from the web app. Linear filed it as DH-1.",
      "Bob moved it from Todo to Done.",
      "Someone commented in Linear:",
    ]);
    expect(lines.map((line) => line.color)).toEqual([null, "#5e6ad2", null]);
    expect(lines.at(-1)?.body).toBe("Fixed in the next release.");
  });

  it("leaves out a status it doesn't know", () => {
    const texts = [
      { ...status, fromState: null },
      { ...status, toState: null },
    ].map((event) => activityLines(report({ activity: [event] }))[1]?.text);
    expect(texts).toEqual(["Bob moved it to Done.", "Bob changed its status."]);
  });
});

describe("feedbackMarkdown", () => {
  it("writes a short report, with dates in the viewer's time zone", () => {
    expect(feedbackMarkdown(report(), "America/Los_Angeles")).toBe(
      [
        "# DH-1 Export fails",
        "",
        "**Reporter:** Alice",
        "**Received:** Oct 7, 2026 9:00 AM",
        "**Status:** Todo (Open)",
        "**Type:** Bug",
        "**Priority:** No priority",
        "**Assignee:** Unassigned",
        "**Project:** None",
        "**Team:** Data Hub",
        "",
        "## Description",
        "",
        "It stops **halfway**.",
        "",
        "## Activity",
        "",
        "- Alice sent this report from the web app. Linear filed it as DH-1. — Oct 7, 2026 9:00 AM",
      ].join("\n")
    );
  });

  it("adds the optional parts, and comments under their line", () => {
    const markdown = feedbackMarkdown(
      report({
        activity: [comment],
        attemptedAction: "Download a run",
        errorMessage: "Unexpected ``` in reply",
        pageUrl: `${SITE}/instruments/azure-600`,
        toolName: "get_run",
      }),
      "UTC"
    );
    expect(markdown).toContain("## Trying to do\n\nDownload a run");
    expect(markdown).toContain(
      `## Page\n\n[Azure 600](${SITE}/instruments/azure-600)\n\n\`/instruments/azure-600\``
    );
    expect(markdown).toContain("**Tool**\n\n```\nget_run\n```");
    // The fence is longer than the backticks in the text.
    expect(markdown).toContain(
      "**Error message**\n\n````\nUnexpected ``` in reply\n````"
    );
    expect(
      markdown.endsWith(
        "- Someone commented in Linear: — Oct 8, 2026 5:30 PM\n\nFixed in the next release."
      )
    ).toBe(true);
  });

  it("writes an address it can't link to as plain text", () => {
    const markdown = feedbackMarkdown(
      report({ pageUrl: "javascript:alert(1)" }),
      "UTC"
    );
    expect(markdown).toContain("## Page\n\njavascript:alert(1)");
    expect(markdown).not.toContain("](javascript:");
  });
});
