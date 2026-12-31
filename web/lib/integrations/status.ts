// The one-word status that Settings → Integrations shows for each service.

import type { LinearSetup } from "@arcadiascience/app-feedback-toolkit/server";
import type {
  PlainFieldStatus,
  SecretFieldStatus,
} from "@/lib/integrations/field-status";

export type IntegrationStatus = "connected" | "needs-attention" | "not-set-up";

export const INTEGRATION_STATUS_LABEL: Record<IntegrationStatus, string> = {
  connected: "Connected",
  "needs-attention": "Needs attention",
  "not-set-up": "Not set up",
};

/**
 * Slack counts as connected when either half is set up: the app credentials
 * that direct messages and Connect Slack need, or the channel webhook. A saved
 * credential that can't be read needs attention, even when the server's
 * environment variable covers for it.
 */
export function slackIntegrationStatus({
  botToken,
  clientId,
  clientSecret,
  teamId,
  channelConfigured,
}: {
  botToken: SecretFieldStatus;
  clientId: PlainFieldStatus;
  clientSecret: SecretFieldStatus;
  teamId: PlainFieldStatus;
  channelConfigured: boolean;
}): IntegrationStatus {
  const fields = [botToken, clientId, clientSecret, teamId];
  if (fields.some((field) => field.source === "unreadable")) {
    return "needs-attention";
  }
  const appReady = botToken.set && clientId.set && clientSecret.set;
  return appReady || channelConfigured ? "connected" : "not-set-up";
}

/**
 * Linear counts as set up once a team is saved, because feedback is off until
 * then. The package's own `connection` says "connected" as soon as the
 * credentials are saved. It needs attention when Data Hub is refusing Linear's
 * updates, or can't read a saved secret anymore.
 */
export function linearIntegrationStatus({
  clientSecret,
  connection,
  team,
  webhookSecret,
}: Pick<
  LinearSetup,
  "clientSecret" | "connection" | "team" | "webhookSecret"
>): IntegrationStatus {
  if (!team) {
    return "not-set-up";
  }
  const unreadable = [clientSecret, webhookSecret].some(
    (secret) => secret.source === "unreadable"
  );
  if (unreadable || connection === "needs_attention") {
    return "needs-attention";
  }
  return connection === "connected" ? "connected" : "not-set-up";
}
