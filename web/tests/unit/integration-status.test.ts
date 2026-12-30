import { describe, expect, it } from "vitest";
import type { PlainFieldStatus } from "@/lib/integrations/field-status";
import {
  linearIntegrationStatus,
  slackIntegrationStatus,
} from "@/lib/integrations/status";

const missing: PlainFieldStatus = { set: false, source: null, value: null };
const fromEnv: PlainFieldStatus = {
  set: true,
  source: "environment",
  value: "from-env",
};
const saved: PlainFieldStatus = {
  set: true,
  source: "database",
  value: "saved",
};
const unreadable: PlainFieldStatus = {
  set: true,
  source: "unreadable",
  value: "from-env",
};

const app = {
  botToken: saved,
  clientId: fromEnv,
  clientSecret: saved,
  teamId: missing,
};

describe("slackIntegrationStatus", () => {
  it("is connected when the app has its token, client ID and secret", () => {
    expect(slackIntegrationStatus({ ...app, channelConfigured: false })).toBe(
      "connected"
    );
  });

  it("is connected with only a channel webhook", () => {
    expect(
      slackIntegrationStatus({
        botToken: missing,
        clientId: missing,
        clientSecret: missing,
        teamId: missing,
        channelConfigured: true,
      })
    ).toBe("connected");
  });

  it("is not set up when the app is missing a credential and there's no webhook", () => {
    expect(
      slackIntegrationStatus({
        ...app,
        clientSecret: missing,
        channelConfigured: false,
      })
    ).toBe("not-set-up");
  });

  it("needs attention when a saved value can't be read, even if it still works", () => {
    expect(
      slackIntegrationStatus({
        ...app,
        botToken: unreadable,
        channelConfigured: true,
      })
    ).toBe("needs-attention");
  });
});

describe("linearIntegrationStatus", () => {
  const readable = { set: true, source: "database" as const };
  const lost = { set: false, source: "unreadable" as const };
  const ready = {
    clientSecret: readable,
    connection: "connected" as const,
    team: { id: "team-1", name: "Data Hub" },
    webhookSecret: readable,
  };

  it("is connected once a team is saved, with or without status updates", () => {
    expect(linearIntegrationStatus(ready)).toBe("connected");
    expect(
      linearIntegrationStatus({
        ...ready,
        webhookSecret: { set: false, source: null },
      })
    ).toBe("connected");
  });

  it("is not set up until a team is saved, even with working credentials", () => {
    expect(linearIntegrationStatus({ ...ready, team: null })).toBe(
      "not-set-up"
    );
  });

  it("needs attention while Linear's updates are refused", () => {
    expect(
      linearIntegrationStatus({ ...ready, connection: "needs_attention" })
    ).toBe("needs-attention");
  });

  it("needs attention when a saved secret can't be read", () => {
    expect(
      linearIntegrationStatus({
        ...ready,
        clientSecret: lost,
        connection: "not_connected",
      })
    ).toBe("needs-attention");
    expect(linearIntegrationStatus({ ...ready, webhookSecret: lost })).toBe(
      "needs-attention"
    );
  });
});
