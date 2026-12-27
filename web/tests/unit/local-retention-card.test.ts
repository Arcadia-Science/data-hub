import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ConsentForm } from "@/components/auth/consent-form";
import { Dialog } from "@/components/ui/dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { LocalRetentionCard } from "@/components/watchers/local-retention-card";
import {
  DeleteWarning,
  RetentionFields,
  RetentionPreviewPanel,
  type RetentionPreviewState,
} from "@/components/watchers/local-retention-dialog";
import type {
  RetentionOverview,
  RetentionTotals,
} from "@/lib/api/local-deletion/overview";
import { SCOPE_METADATA } from "@/lib/api/scope-catalog";
import type { RetentionForm } from "@/lib/watchers/retention-form";

vi.mock("next/navigation", () => ({ useRouter: () => ({}) }));

// The "Delete from the instrument PC" card in each state it can be in, the parts
// of its dialog, and the screens that let a client or a token change the
// setting. A dialog's content renders only in a browser, so its parts are
// rendered here on their own.

function htmlOf(element: ReactElement): string {
  return renderToStaticMarkup(createElement(TooltipProvider, null, element));
}

/** The text a person reads, with one line for each element. */
function textOf(element: ReactElement): string {
  return htmlOf(element)
    .replaceAll("&#x27;", "'")
    .replace(/<[^>]+>/g, "\n")
    .replace(/\n+/g, "\n");
}

const NOTHING: RetentionTotals = {
  bytes: 0,
  deleted: 0,
  notDeleted: {
    changed: 0,
    locked: 0,
    not_found: 0,
    read_only: 0,
    s3_no_checksum: 0,
    s3_unverified: 0,
    unsafe_path: 0,
  },
};

const DRY_RUN_TOTALS: RetentionTotals = {
  bytes: 3 * 1024 ** 3,
  deleted: 1240,
  notDeleted: {
    ...NOTHING.notDeleted,
    changed: 1,
    locked: 8,
    not_found: 5,
    s3_no_checksum: 2,
    s3_unverified: 3,
  },
};

const REAL_TOTALS: RetentionTotals = {
  bytes: 2048,
  deleted: 7,
  notDeleted: { ...NOTHING.notDeleted, locked: 99, not_found: 1 },
};

function overview(values: Partial<RetentionOverview> = {}): RetentionOverview {
  return {
    changedBy: {
      kind: "token",
      token: { id: "token-1", name: "Lab automation", revoked: false },
    },
    keptNow: {},
    policy: {
      days: 30,
      mode: "dry_run",
      updatedAt: new Date("2026-03-01T00:00:00Z"),
      version: 2,
    },
    steppedDown: false,
    totals: { dryRun: DRY_RUN_TOTALS, real: REAL_TOTALS },
    watcherDryRunReason: null,
    ...values,
  };
}

const inMode = (
  mode: RetentionOverview["policy"]["mode"],
  values: Partial<RetentionOverview> = {}
) => overview({ policy: { ...overview().policy, mode }, ...values });

function card(
  opts: {
    isAdmin?: boolean;
    overview?: RetentionOverview;
    watcherVersion?: string | null;
  } = {}
): string {
  return renderCard(opts, textOf);
}

function renderCard(
  opts: Parameters<typeof card>[0],
  render: (element: ReactElement) => string
): string {
  return render(
    createElement(LocalRetentionCard, {
      instrumentId: "plate-reader",
      isAdmin: true,
      overview: overview(),
      watcherVersion: "1.6.0",
      ...opts,
    })
  );
}

const UPDATE_FIRST = "Update the watcher first";
const COUNTED = "Counted since the setting last changed.";
const COUNTED_EXCEPT_KEPT =
  "Counted since the setting last changed, except the files kept on the PC now.";
const NOT_PRODUCTION =
  "This watcher isn't on production, so it only does dry runs.";
const STEPPED_DOWN = "Switched to Dry run";

describe("the Delete from the instrument PC card", () => {
  it("shows a setting nobody has touched, with no counts", () => {
    const text = card({
      overview: overview({
        changedBy: null,
        policy: { days: null, mode: "off", updatedAt: null, version: 0 },
        totals: { dryRun: NOTHING, real: NOTHING },
      }),
    });
    expect(text).toContain("\nDelete from the instrument PC\n");
    expect(text).toContain("\nMode\nOff\n");
    expect(text).not.toContain("Last changed");
    expect(text).not.toMatch(
      /Would delete|Deleted|Kept on the PC now|Not found/
    );
    expect(text).not.toContain(UPDATE_FIRST);
    expect(text).not.toContain(NOT_PRODUCTION);
    expect(text).not.toContain(STEPPED_DOWN);
  });

  it("says who changed it", () => {
    expect(card()).toMatch(
      /\nLast changed\n.+ ago\nby \n(API token\n)?Lab automation\n/
    );
  });

  it("shows what a dry run would do", () => {
    const text = card();
    expect(text).toContain("\nMode\nDry run after 30 days\n");
    expect(text).toContain(
      "\nWould delete\n1,240 files, which would free 3.00 GB\n"
    );
    expect(text).toContain(
      "\nWould keep\n14 files: 8 open in another program, 3 not confirmed by Data Hub, 2 without a checksum in Data Hub to compare with, 1 changed since the upload\n"
    );
    expect(text).toContain("\nNot found\n5 files\n");
    expect(text).toContain(COUNTED);
    expect(text).not.toMatch(/\nDeleted\n|kept on the PC now/i);
  });

  it("lists files that were kept earlier in a dry run too", () => {
    const text = card({ overview: overview({ keptNow: { changed: 2 } }) });
    expect(text).toContain(
      "\nKept on the PC now\n2 files: changed since the upload\n"
    );
    expect(text).toContain(COUNTED_EXCEPT_KEPT);
  });

  it("shows what Delete did, and the files kept now", () => {
    const text = card({
      overview: inMode("delete", { keptNow: { locked: 1, read_only: 3 } }),
    });
    expect(text).toContain("\nMode\nDelete after 30 days\n");
    expect(text).toContain("\nDeleted\n7 files, 2.0 KB freed\n");
    // The files that are on the PC now, not every time one was kept.
    expect(text).toContain(
      "\nKept on the PC now\n4 files: 3 marked read-only, 1 open in another program\n"
    );
    expect(text).toContain("\nNot found\n1 file\n");
    expect(text).toContain(COUNTED_EXCEPT_KEPT);
    expect(text).not.toMatch(/Would/);
  });

  it("counts zero until the watcher gets to something", () => {
    const text = card({
      overview: inMode("delete", {
        totals: { dryRun: NOTHING, real: NOTHING },
      }),
    });
    expect(text).toContain("\nDeleted\n0 files\n");
    expect(text).toContain("\nKept on the PC now\n0 files\n");
    expect(text).toContain("\nNot found\n0 files\n");
  });

  it("says to update a watcher before 1.6.0 first", () => {
    const text = card({ watcherVersion: "1.5.0" });
    expect(text).toContain(UPDATE_FIRST);
    expect(text).toMatch(/needs watcher \n?1\.6\.0/);
    expect(text).toContain("This one runs 1.5.0.");
  });

  it("waits for the version of a watcher that hasn't checked in", () => {
    const text = card({ watcherVersion: null });
    expect(text).not.toContain(UPDATE_FIRST);
    expect(text).toContain("This one hasn't reported its version yet.");
  });

  it("says that a watcher outside production only does dry runs, and shows them", () => {
    const text = card({
      overview: inMode("delete", { watcherDryRunReason: "environment" }),
    });
    expect(text).toContain(NOT_PRODUCTION);
    expect(text).toContain("\nWould delete\n1,240 files");
    expect(text).not.toContain("\nDeleted\n");
  });

  it("says why it is a dry run after a new watcher registered", () => {
    const text = card({ overview: overview({ steppedDown: true }) });
    expect(text).toContain(STEPPED_DOWN);
    expect(text).toContain(
      "This was set to Delete when a new watcher registered."
    );
    // The change was Data Hub's, made with the new watcher's token.
    expect(text).toContain("by Data Hub");
    expect(text).not.toContain("Lab automation");
  });

  it("can be changed by an admin only", () => {
    const button = 'aria-label="Edit Delete from PC setting"';
    expect(renderCard({ isAdmin: true }, htmlOf)).toContain(button);
    expect(renderCard({ isAdmin: false }, htmlOf)).not.toContain(button);
    expect(card({ isAdmin: false })).toContain("1,240 files");
  });
});

describe("the dialog's fields", () => {
  function fields(form: RetentionForm, watcherCanDelete = true): string {
    return htmlOf(
      createElement(RetentionFields, {
        form,
        onChange: () => undefined,
        watcherCanDelete,
      })
    );
  }
  const radios = (html: string) =>
    (html.match(/<button[^>]*role="radio"[^>]*>/g) ?? []).map((tag) => ({
      blocked: tag.includes('aria-disabled="true"'),
      checked: tag.includes('aria-checked="true"'),
      mode: /value="(\w+)"/.exec(tag)?.[1],
    }));

  it("offer the three modes, with the current one chosen", () => {
    expect(radios(fields({ days: "30", mode: "dry_run" }))).toEqual([
      { blocked: false, checked: false, mode: "off" },
      { blocked: false, checked: true, mode: "dry_run" },
      { blocked: false, checked: false, mode: "delete" },
    ]);
  });

  it("don't ask for days in Off", () => {
    expect(fields({ days: "30", mode: "off" })).not.toContain('type="number"');
  });

  it("show an error for days outside 1 to 365", () => {
    const wrong = fields({ days: "366", mode: "delete" });
    expect(wrong).toContain("Enter a whole number from 1 to 365.");
    expect(wrong).toContain('aria-invalid="true"');
    const right = fields({ days: "365", mode: "delete" });
    expect(right).not.toContain("Enter a whole number");
    expect(right).toContain('aria-invalid="false"');
  });

  it("let an old watcher only be switched off, and say why", () => {
    const html = fields({ days: "30", mode: "delete" }, false);
    expect(radios(html)).toEqual([
      { blocked: false, checked: false, mode: "off" },
      { blocked: true, checked: false, mode: "dry_run" },
      { blocked: true, checked: true, mode: "delete" },
    ]);
    expect(html).toContain("Dry run and Delete need watcher 1.6.0 or later.");
    // It stays reachable, and points at the reason.
    expect(html).not.toMatch(/<button[^>]*\sdisabled=/);
    expect(html).toMatch(/aria-describedby="[^"]*-blocked"/);
    expect(html).not.toContain('type="number"');
  });
});

describe("the dialog's preview and warning", () => {
  const ready: RetentionPreviewState = {
    preview: {
      bytes_due: 2048,
      days: 5,
      files_due: 4,
      files_folder_changed: 0,
      files_folder_unknown: 0,
      files_not_uploaded: 1,
      runs_due: 2,
      watch_directory: "D:\\Lab Data",
    },
    status: "ready",
  };
  const DUE = "2 runs are due right away: 4 files, 2.0 KB.";
  const panel = (state: RetentionPreviewState) =>
    textOf(createElement(RetentionPreviewPanel, { state }));

  it("show the counts, that they are loading, or that they failed", () => {
    expect(panel(ready)).toContain(DUE);
    expect(panel(ready)).toContain("1 file would stay");
    expect(panel({ status: "loading" })).toContain("Counting what is due…");
    expect(panel({ message: "No luck.", status: "error" })).toContain(
      "No luck."
    );
  });

  const warning = (days: number, preview: RetentionPreviewState) =>
    textOf(
      createElement(
        Dialog,
        { open: true },
        createElement(DeleteWarning, { days, preview })
      )
    );

  it("say that Delete removes files from the PC for good, and what is due", () => {
    const text = warning(5, ready);
    expect(text).toContain(
      "will permanently delete uploaded files from the instrument PC 5 days after"
    );
    expect(text).toContain(DUE);
    expect(warning(1, { status: "loading" })).toContain("PC 1 day after");
  });
});

describe("the screens that give out the right to turn it on", () => {
  it("say so when someone connects an AI client", () => {
    const consent = (scopes: string[]) =>
      textOf(
        createElement(ConsentForm, {
          clientId: "client-1",
          clientName: "An assistant",
          oauthQuery: "",
          redirectHosts: [],
          scopes,
        })
      );
    expect(consent(["read", "write"])).toContain(
      "if you're an admin, have uploaded files deleted from instrument PCs"
    );
    expect(consent(["read"])).not.toContain("instrument PCs");
  });

  it("say so when an admin creates an API token", () => {
    expect(SCOPE_METADATA["watchers:admin"].description).toContain(
      "deletes uploaded files from its PC"
    );
  });
});
