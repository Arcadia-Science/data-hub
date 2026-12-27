// Every docs screenshot the script retakes, in the order it takes them.
//
// To add one: add an entry here, run
// `npm run docs:screenshots -- --only <name>`, then reference
// `/images/<name>.webp` from a docs page. Order matters in two places. The
// integrations shots come before any feedback shot, because feedback connects
// Linear. The shots that change data come last, and undo their change.

import { eq } from "drizzle-orm";
import type { Page } from "playwright";
import { personalAccessTokens } from "@/lib/db/schema";
import {
  addPendingUploadRun,
  addQuietRuns,
  insertConsentClient,
  pendingUploadRunPath,
  RETENTION_PATH,
  removePendingUploadRun,
  removeQuietRuns,
  setCanDeleteFromPc,
  setRunDeleted,
  setWaitingRunFiles,
  WAITING_RUN,
  type World,
} from "./setup";
import type { ManualShot, Shot } from "./types";

// Shown in the browser frame where the real address holds a random ID.
const EXAMPLE_ID = "3f2a9c1e-7b4d-4e0a-9c55-1d2e8f6a7b90";

// Saved for the Slack shot, and cleared after it. The webhook is never
// called, because no run arrives while the shot is taken.
const SAMPLE_SLACK = {
  app: {
    bot_token: "xoxb-docs-screenshots",
    client_id: "1234567890.1234567890123",
    client_secret: "docs-screenshots",
  },
  webhookUrl: "https://hooks.slack.com/services/T0000/B0000/docs-screenshots",
} as const;

const NO_SLACK = {
  app: { bot_token: null, client_id: null, client_secret: null },
  webhookUrl: null,
} as const;

async function saveSlack(
  world: World,
  values: {
    app: Record<string, string | null>;
    webhookUrl: string | null;
  }
): Promise<void> {
  const responses = [
    await world.fetchAs(
      world.admin.userId,
      "/api/v1/settings/integrations/slack",
      { method: "PUT", body: values.app }
    ),
    await world.fetchAs(world.admin.userId, "/api/v1/settings/slack-channel", {
      method: "PUT",
      body: { webhook_url: values.webhookUrl },
    }),
  ];
  for (const res of responses) {
    if (!res.ok) {
      throw new Error(
        `Saving Slack settings failed with ${res.status}: ${await res.text()}`
      );
    }
  }
}

// Run pages are long, so they get a taller window than the default.
const RUN_PAGE = { height: 1000 } as const;

const GEL_DOC_RUN = "/instruments/azure-600-gel-doc/runs/26.02.02_10.45.05";
const PLATE_READER_RUN =
  "/instruments/spectramax-id5-plate-reader/runs/260721_OD750_AAA";
const KINETIC_RUN =
  "/instruments/spectramax-id5-plate-reader/runs/260710_OD595_kinetic_EEE";

const DELETED_RUN = {
  instrumentId: "spectramax-id5-plate-reader",
  runId: "260720_OD595_flat_BBB",
} as const;

const TOKEN_NAME = "Gel doc watcher, Lab 204";
// Same length as a real token, so the layout does not change.
const PLACEHOLDER_TOKEN = `dhub_${"0123456789abcdef".repeat(4)}`;

const waitFor = (page: Page, text: string | RegExp) =>
  page.getByText(text).first().waitFor();

// The "Delete from the instrument PC" card on a watcher's Settings tab. It is
// below the current settings, so its shots need a taller window.
const RETENTION_PAGE = { height: 1500 } as const;

const retentionCard = (page: Page) =>
  page
    .locator('[data-slot="card"]')
    .filter({ hasText: "Delete from the instrument PC" });

const connectLinear = (world: World) => world.ensureLinearConnected();

async function openAccountMenu(page: Page, item: string | RegExp) {
  await page.getByText("Alice Zimmerman").first().click();
  await page.getByRole("menuitem", { name: item }).click();
  await page.getByRole("dialog").waitFor();
}

// Retiring asks for confirmation in an alert dialog, which has its own role.
async function openInstrumentMenu(
  page: Page,
  item: string,
  row: RegExp,
  dialogRole: "dialog" | "alertdialog" = "dialog"
) {
  await page.getByRole("row", { name: row }).getByRole("button").last().click();
  await page.getByRole("menuitem", { name: item }).click();
  await page.getByRole(dialogRole).waitFor();
}

async function scrollToBottom(page: Page) {
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
}

async function fillTokenForm(page: Page) {
  const dialog = page.getByRole("dialog");
  await dialog.getByPlaceholder(/Plate Reader PC/).fill(TOKEN_NAME);
  await dialog.getByRole("button", { name: "Watcher", exact: true }).click();
}

export const SHOTS: Shot[] = [
  // Web app tour, from Browse and analyze runs.
  {
    name: "home",
    pages: ["browse-runs", "home"],
    path: "/",
    ready: (page) => waitFor(page, "Instrument runs"),
  },
  {
    name: "plate-reader-runs-table",
    pages: ["browse-runs"],
    path: "/instruments/spectramax-id5-plate-reader",
    ready: (page) => waitFor(page, "260721_OD750_AAA"),
  },
  {
    name: "my-runs",
    pages: ["browse-runs"],
    path: (world) => `/users/${world.admin.userId}`,
    address: `/users/${EXAMPLE_ID}`,
    ready: (page) => waitFor(page, "Instrument runs"),
  },
  {
    name: "search-modal",
    pages: ["browse-runs"],
    path: "/",
    ready: (page) => waitFor(page, "Instrument runs"),
    steps: async ({ page }) => {
      await page.keyboard.press("Control+k");
      const input = page.getByPlaceholder(
        /Search or paste a lab notebook link/
      );
      await input.fill("colony");
      await page
        .getByRole("option", { name: /colony/i })
        .first()
        .waitFor();
    },
  },
  {
    name: "gel-doc-run-details",
    pages: ["browse-runs"],
    path: GEL_DOC_RUN,
    viewport: RUN_PAGE,
    ready: (page) => waitFor(page, "Report Data"),
  },
  {
    name: "plate-reader-run-details-1",
    pages: ["browse-runs", "home"],
    path: PLATE_READER_RUN,
    viewport: RUN_PAGE,
    ready: (page) => waitFor(page, "Plate Maps"),
  },
  {
    name: "plate-reader-run-details-2",
    pages: ["browse-runs"],
    path: KINETIC_RUN,
    viewport: RUN_PAGE,
    ready: (page) => waitFor(page, "Plate Maps"),
    steps: async ({ page }) => {
      await waitFor(page, "Comments (1)");
      await scrollToBottom(page);
    },
  },
  {
    name: "bulk-actions",
    pages: ["browse-runs"],
    path: "/instruments/azure-600-gel-doc",
    ready: (page) => waitFor(page, "26.01.26_15.10.30"),
    steps: async ({ page }) => {
      for (const runId of [
        "26.01.26_15.10.30",
        "26.01.05_09.30.00",
        "26.01.12_14.22.18",
      ]) {
        await page
          .getByRole("row", { name: new RegExp(runId.replaceAll(".", "\\.")) })
          .getByRole("checkbox")
          .check();
      }
      await waitFor(page, "3 runs selected");
    },
  },
  {
    name: "gel-doc-run-comments",
    pages: ["browse-runs"],
    path: GEL_DOC_RUN,
    viewport: RUN_PAGE,
    ready: (page) => waitFor(page, "Comments (3)"),
    steps: async ({ page }) => {
      await scrollToBottom(page);
    },
  },
  {
    name: "comments-page",
    pages: ["browse-runs"],
    path: "/comments",
    ready: (page) => waitFor(page, "All comments"),
  },
  {
    name: "csv-preview",
    pages: ["browse-runs"],
    path: PLATE_READER_RUN,
    viewport: RUN_PAGE,
    closeup: (page) => page.getByRole("dialog"),
    ready: (page) => waitFor(page, "260721_OD750_AAA_raw_well_data.csv"),
    steps: async ({ page }) => {
      await page.getByText("260721_OD750_AAA_raw_well_data.csv").click();
      await page.getByRole("dialog").getByRole("table").waitFor();
    },
  },
  {
    name: "notification-bell",
    pages: ["configure-notifications"],
    path: "/",
    closeup: (page) => page.getByRole("dialog"),
    ready: (page) => waitFor(page, "Instrument runs"),
    steps: async ({ page }) => {
      await page
        .getByRole("button", { name: /notification/i })
        .first()
        .click();
      await waitFor(page, "Mark all read");
    },
  },
  {
    name: "notifications",
    pages: ["configure-notifications"],
    path: "/settings/notifications",
    ready: (page) => waitFor(page, "Notifications"),
  },

  // Instruments, watchers, and run processing.
  {
    name: "instruments-table",
    pages: ["manage-instruments"],
    path: "/instruments",
    ready: (page) => waitFor(page, "Agilent 4150 TapeStation"),
  },
  {
    name: "instruments-pending",
    pages: ["set-up-an-instrument", "manage-instruments"],
    path: "/instruments?tab=pending",
    ready: (page) => page.getByRole("button", { name: /Confirm…/ }).waitFor(),
  },
  {
    name: "instrument-edit-dialog",
    pages: ["manage-instruments", "instrument-preprocessing"],
    path: "/instruments",
    address: "/instruments",
    closeup: (page) => page.getByRole("dialog"),
    ready: (page) => waitFor(page, "Azure 600 Gel Doc"),
    steps: async ({ page }) => {
      await openInstrumentMenu(page, "Edit details", /Azure 600 Gel Doc/);
      // The dialog selects the name shortly after it opens. Waiting, then
      // moving the cursor to the end, clears the highlight.
      await page.waitForTimeout(500);
      await page
        .getByRole("dialog")
        .getByRole("textbox")
        .first()
        .evaluate((input: HTMLInputElement) => {
          input.setSelectionRange(input.value.length, input.value.length);
        });
    },
  },
  {
    name: "instrument-retire-dialog",
    pages: ["retire-an-instrument"],
    path: "/instruments",
    closeup: (page) => page.getByRole("alertdialog"),
    ready: (page) => waitFor(page, "Azure 600 Gel Doc"),
    steps: async ({ page }) => {
      await openInstrumentMenu(
        page,
        "Retire",
        /Azure 600 Gel Doc/,
        "alertdialog"
      );
    },
  },
  {
    name: "instrument-confirm-dialog",
    pages: ["manage-instruments", "set-up-an-instrument"],
    path: "/instruments?tab=pending",
    address: "/instruments",
    closeup: (page) => page.getByRole("dialog"),
    ready: (page) => page.getByRole("button", { name: /Confirm…/ }).waitFor(),
    steps: async ({ page }) => {
      await page.getByRole("button", { name: /Confirm…/ }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByText("Instrument type", { exact: true }).waitFor();
      // The review of the watcher's settings loads after the dialog opens.
      await dialog.getByText("Registered from").waitFor();
      await dialog.getByText("Upload mode", { exact: true }).waitFor();
    },
  },
  {
    name: "instrument-status-badge",
    pages: ["browse-runs"],
    path: "/instruments/spectramax-id5-plate-reader",
    viewport: { height: 560 },
    ready: (page) => waitFor(page, "260721_OD750_AAA"),
    // The badge is a link, and its tooltip opens on hover or focus.
    steps: async ({ page }) => {
      await page.getByRole("link", { name: /watcher details for/ }).hover();
      await page.getByRole("tooltip").waitFor();
    },
  },
  {
    name: "instrument-offline-notice",
    pages: ["browse-runs", "manage-instruments", "troubleshoot-a-watcher"],
    path: "/instruments/colony-counter-g",
    viewport: { height: 640 },
    ready: (page) => waitFor(page, "New files aren't being picked up"),
  },
  {
    name: "watcher-activity",
    pages: ["manage-watchers"],
    path: "/instruments/jolene-fplc/watcher",
    viewport: { height: 1100 },
    ready: (page) => waitFor(page, "Event log"),
  },
  {
    name: "watcher-health",
    pages: ["manage-watchers"],
    path: "/instruments/jolene-fplc/watcher/health",
    viewport: { height: 1250 },
    ready: (page) => waitFor(page, /Each block is 30 minutes/),
  },
  {
    name: "watcher-settings",
    pages: ["manage-watchers"],
    path: "/instruments/instantraman/watcher/settings",
    viewport: { height: 2000 },
    prepare: (world) => setCanDeleteFromPc(world, "instantraman", true),
    cleanup: (world) => setCanDeleteFromPc(world, "instantraman", false),
    ready: (page) => waitFor(page, "Current settings"),
  },
  {
    name: "qpcr-run-detail",
    pages: ["instrument-preprocessing"],
    path: "/instruments/azure-cielo-qpcr/runs/Experiment_20260129",
    viewport: { height: 900 },
    ready: (page) => waitFor(page, "Melting Curves"),
    steps: async ({ page }) => {
      // Channel 1 of the sample file is flat. Channel 2 has real curves.
      await page
        .getByRole("combobox", { name: "Channel", exact: true })
        .click();
      await page.getByRole("option", { name: "Channel2" }).click();
      await page.locator('[data-well="A1"]').waitFor();
    },
  },
  {
    name: "aunty-run-detail",
    pages: ["instrument-preprocessing"],
    path: "/instruments/unchained-labs-aunty/runs/2026-03-15T09-18-44",
    viewport: { height: 900 },
    ready: (page) => waitFor(page, "Report Data"),
  },

  // Settings.
  {
    name: "workspace-members",
    pages: ["manage-members"],
    path: "/settings/members",
    ready: (page) => waitFor(page, "bob@example.com"),
  },
  {
    // The Updates card above the list of every watcher, so one image serves
    // both docs pages.
    name: "settings-watchers",
    pages: ["manage-watchers", "watcher-releases"],
    path: "/settings/watchers",
    viewport: { height: 1300 },
    ready: (page) => waitFor(page, "Mandatory update"),
    steps: async ({ page }) => {
      await waitFor(page, "Azure 600 Gel Doc");
      await waitFor(page, "Shared PC");
      await waitFor(page, "on the latest version");
    },
  },
  {
    name: "tokens-list",
    pages: ["manage-tokens", "set-up-an-instrument"],
    path: "/settings/tokens",
    // The default tab, Apps and scripts. The FPLC watcher's token is on the
    // other tab.
    ready: (page) => waitFor(page, "Plate reader analysis notebook"),
  },
  {
    name: "token-create-dialog",
    pages: ["manage-tokens", "set-up-an-instrument"],
    path: "/settings/tokens",
    closeup: (page) => page.getByRole("dialog"),
    ready: (page) => waitFor(page, "Plate reader analysis notebook"),
    steps: async ({ page }) => {
      await page.getByRole("button", { name: "Create token" }).click();
      await fillTokenForm(page);
      await waitFor(page, "This token will be able to:");
    },
  },
  {
    name: "token-created",
    pages: ["manage-tokens"],
    path: "/settings/tokens",
    closeup: (page) => page.getByRole("dialog"),
    ready: (page) => waitFor(page, "Plate reader analysis notebook"),
    steps: async ({ page }) => {
      await page.getByRole("button", { name: "Create token" }).click();
      await fillTokenForm(page);
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "Create token" })
        .click();
      const token = page.getByRole("dialog").locator("code");
      await token.waitFor();
      // The real token is a throwaway, but the docs should never show one.
      await token.evaluate((el, text) => {
        el.textContent = text;
      }, PLACEHOLDER_TOKEN);
    },
    // Creating the token wrote a row. Later shots list tokens, so remove it.
    cleanup: async (world) => {
      await world.db
        .delete(personalAccessTokens)
        .where(eq(personalAccessTokens.name, TOKEN_NAME));
    },
  },
  // Before any feedback shot, because those connect Linear.
  {
    name: "integrations",
    pages: ["integrations"],
    path: "/settings/integrations",
    prepare: (world) => world.disconnectLinear(),
    ready: (page) => waitFor(page, "Direct messages to people"),
  },
  {
    name: "integrations-linear",
    pages: ["integrations"],
    path: "/settings/integrations/linear",
    viewport: { height: 1000 },
    prepare: (world) => world.disconnectLinear(),
    ready: (page) => waitFor(page, "Connect your Linear app"),
  },
  {
    name: "integrations-slack",
    pages: ["integrations"],
    path: "/settings/integrations/slack",
    viewport: { height: 1000 },
    prepare: (world) => saveSlack(world, SAMPLE_SLACK),
    ready: (page) => waitFor(page, "Stop channel posts"),
    cleanup: (world) => saveSlack(world, NO_SLACK),
  },

  // Feedback, which needs Linear connected.
  {
    name: "feedback-send-dialog",
    pages: ["send-feedback"],
    path: "/",
    closeup: (page) => page.getByRole("dialog"),
    prepare: connectLinear,
    ready: (page) => waitFor(page, "Instrument runs"),
    steps: async ({ page }) => {
      await openAccountMenu(page, "Feedback");
      const dialog = page.getByRole("dialog");
      await dialog
        .getByPlaceholder(/short summary of the problem/)
        .fill("Plate map colors don't match the legend");
      await dialog
        .getByPlaceholder(/What you expected/)
        .fill(
          "On a 384-well kinetic run the bottom rows use the same blue as the legend's lowest value."
        );
    },
  },
  {
    name: "feedback-review",
    pages: ["send-feedback"],
    path: "/settings/feedback",
    prepare: connectLinear,
    ready: (page) => waitFor(page, "Plate map colors don't match the legend"),
  },
  {
    name: "changelog-dialog",
    pages: ["send-feedback"],
    path: "/",
    closeup: (page) => page.getByRole("dialog"),
    ready: (page) => waitFor(page, "Instrument runs"),
    steps: async ({ page }) => {
      await openAccountMenu(page, "Changelog");
      await waitFor(page, /newest first/);
    },
  },
  {
    name: "mcp-consent",
    pages: ["mcp"],
    path: "/consent?client_id=docs-claude&scope=openid%20read%20write",
    address: "/consent",
    viewport: { height: 550 },
    prepare: (world) => insertConsentClient(world, "docs-claude"),
    ready: (page) => waitFor(page, "Authorize application"),
  },

  // These change data, so they run last and undo it.
  {
    name: "delete-from-pc-dialog",
    pages: ["delete-files-from-instrument-pcs"],
    path: RETENTION_PATH,
    viewport: RETENTION_PAGE,
    closeup: (page) => page.getByRole("dialog"),
    prepare: (world) => addQuietRuns(world, { deleted: false }),
    cleanup: removeQuietRuns,
    ready: (page) => retentionCard(page).waitFor(),
    steps: async ({ page }) => {
      await retentionCard(page).getByRole("button", { name: "Edit" }).click();
      // The preview is counted after the dialog opens.
      await waitFor(page, /due right away: /);
    },
  },
  {
    name: "delete-from-pc-card",
    pages: ["delete-files-from-instrument-pcs"],
    path: RETENTION_PATH,
    viewport: RETENTION_PAGE,
    closeup: retentionCard,
    prepare: (world) => addQuietRuns(world, { deleted: true }),
    cleanup: removeQuietRuns,
    ready: (page) => waitFor(page, "Kept on the PC now"),
  },
  {
    name: "manual-upload",
    pages: ["manage-watchers", "browse-runs"],
    path: pendingUploadRunPath(),
    prepare: addPendingUploadRun,
    cleanup: removePendingUploadRun,
    ready: (page) => waitFor(page, /Files \(6 raw/),
    // Selecting the files opens the bar with Upload and Delete. The exact name
    // keeps the run header's "Delete run" button out of the match.
    steps: async ({ page }) => {
      await page.getByRole("table").getByRole("checkbox").first().check();
      await page
        .getByRole("button", { exact: true, name: "Delete" })
        .first()
        .waitFor();
    },
  },
  {
    name: "run-offline-notice",
    pages: ["browse-runs"],
    path: `/instruments/${WAITING_RUN.instrumentId}/runs/${WAITING_RUN.runId}`,
    viewport: RUN_PAGE,
    prepare: (world) => setWaitingRunFiles(world, true),
    cleanup: (world) => setWaitingRunFiles(world, false),
    ready: (page) => waitFor(page, /files from this run are still on/),
  },
  {
    name: "deleted-run",
    pages: ["browse-runs"],
    path: `/instruments/${DELETED_RUN.instrumentId}/runs/${DELETED_RUN.runId}`,
    prepare: (world) =>
      setRunDeleted(world, DELETED_RUN.instrumentId, DELETED_RUN.runId, true),
    cleanup: (world) =>
      setRunDeleted(world, DELETED_RUN.instrumentId, DELETED_RUN.runId, false),
    ready: (page) => page.getByRole("button", { name: "Restore" }).waitFor(),
  },
];

export const MANUAL_SHOTS: readonly ManualShot[] = [
  {
    name: "mcp",
    lastTaken: "2026-07-22",
    pages: ["home"],
    note: "The Claude desktop app answering a question about microscope runs over MCP. Retake it by hand when the Claude app or the MCP setup changes.",
  },
];
