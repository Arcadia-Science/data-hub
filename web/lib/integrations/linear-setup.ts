// What Settings → Integrations → Linear shows. The page is a server component
// that turns the feedback package's setup into plain values here, and these
// functions pick the part of the page to show. Nothing here needs the server.

import type { FeedbackKind } from "@arcadiascience/app-feedback-toolkit/client";
import type { LinearSetup } from "@arcadiascience/app-feedback-toolkit/server";
import {
  type IntegrationStatus,
  linearIntegrationStatus,
} from "@/lib/integrations/status";

/** A team, project, or label in Linear, with the fields that get saved. */
export interface LinearChoice {
  id: string;
  key?: string;
  name: string;
  url?: string;
}

export type LinearLabelChoices = Record<FeedbackKind, LinearChoice | null>;

/** Where reports go. The three are saved together, because the project and
 * labels belong to the team. */
export interface LinearDestination {
  labels: LinearLabelChoices;
  project: LinearChoice | null;
  team: LinearChoice | null;
}

export interface LinearSettingsData
  extends LinearDestination,
    Pick<
      LinearSetup,
      | "clientSecret"
      | "connection"
      | "lastUpdated"
      | "lastWebhookRejectionReason"
      | "nextStep"
      | "secretsKeyName"
      | "viewUrl"
      | "webhookRejections"
      | "webhookSecret"
      | "webhookUrl"
      | "workspaceName"
    > {
  /** The label that new reports get, or null outside production. */
  appLabel: string | null;
  /** This deployment's address. */
  appUrl: string;
  clientId: string | null;
  lastWebhookAt: string | null;
  status: IntegrationStatus;
}

export function toLinearSettingsData(
  setup: LinearSetup,
  app: { label: string | null; url: string }
): LinearSettingsData {
  return {
    appLabel: app.label,
    appUrl: app.url,
    clientId: setup.clientId.value,
    clientSecret: setup.clientSecret,
    connection: setup.connection,
    labels: setup.labels,
    lastUpdated: setup.lastUpdated,
    lastWebhookAt: setup.lastWebhookAt?.toISOString() ?? null,
    lastWebhookRejectionReason: setup.lastWebhookRejectionReason,
    nextStep: setup.nextStep,
    project: setup.project && {
      ...setup.project,
      url: setup.projectUrl ?? undefined,
    },
    secretsKeyName: setup.secretsKeyName,
    status: linearIntegrationStatus(setup),
    team: setup.team && { ...setup.team, key: setup.teamKey ?? undefined },
    viewUrl: setup.viewUrl,
    webhookRejections: setup.webhookRejections,
    webhookSecret: setup.webhookSecret,
    webhookUrl: setup.webhookUrl,
    workspaceName: setup.workspaceName,
  };
}

export const LINEAR_STEPS = [
  "connect",
  "destination",
  "updates",
  "test",
] as const;
export type LinearStep = (typeof LINEAR_STEPS)[number];

/**
 * The part of the page that shows: one step of the first-time setup, the
 * finished page, or the four steps with nothing to do yet, because the server
 * has no key to encrypt secrets with.
 */
export type LinearView = LinearStep | "blocked" | "finished";

type SetupFacts = Pick<
  LinearSettingsData,
  "clientSecret" | "nextStep" | "team" | "webhookSecret"
>;

const VIEW_FOR_NEXT_STEP: Record<
  NonNullable<LinearSettingsData["nextStep"]>,
  LinearView
> = {
  secrets_key: "blocked",
  connect: "connect",
  destination: "destination",
  status_updates: "updates",
};

/** What a page load shows. */
export function firstLinearView(setup: SetupFacts): LinearView {
  if (setup.nextStep === null) {
    return "finished";
  }
  // Setup was done before, and only a saved secret has become unreadable. The
  // finished page says which one and has a button to replace it.
  const lostSecret = [setup.clientSecret, setup.webhookSecret].some(
    (secret) => secret.source === "unreadable"
  );
  if (setup.nextStep !== "secrets_key" && setup.team && lostSecret) {
    return "finished";
  }
  return VIEW_FOR_NEXT_STEP[setup.nextStep];
}

/**
 * What to show now. `chosen` is where the admin is, and it stays there even
 * when saving the signing secret leaves nothing more to set up, so the test in
 * step 4 isn't skipped. A view whose own needs are gone, such as after
 * disconnecting, gives way to the first thing that is missing.
 */
export function linearView(setup: SetupFacts, chosen: LinearView): LinearView {
  const first = firstLinearView(setup);
  if (first === "blocked" || chosen === "blocked") {
    return first;
  }
  if (chosen === "connect") {
    return chosen;
  }
  if (chosen === "finished") {
    return setup.team && setup.clientSecret.source !== null ? chosen : first;
  }
  if (!setup.clientSecret.set) {
    return "connect";
  }
  return setup.team ? chosen : "destination";
}

/** Whether a step's own setting is saved. The test is never done for good. */
export function isLinearStepDone(setup: SetupFacts, step: LinearStep): boolean {
  switch (step) {
    case "connect":
      return setup.clientSecret.set;
    case "destination":
      return setup.team !== null;
    case "updates":
      return setup.webhookSecret.set;
    default:
      return false;
  }
}

/** The first step that isn't done, for an admin who went back to change one. */
export function nextOpenLinearStep(setup: SetupFacts): LinearStep {
  return LINEAR_STEPS.find((step) => !isLinearStepDone(setup, step)) ?? "test";
}
