import { describe, expect, it } from "vitest";
import type { PlainFieldStatus } from "@/lib/integrations/field-status";
import { slackIntegrationStatus } from "@/lib/integrations/status";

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
