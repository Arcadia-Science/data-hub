import { describe, expect, it } from "vitest";
import {
  firstLinearView,
  isLinearStepDone,
  type LinearSettingsData,
  linearView,
  nextOpenLinearStep,
} from "@/lib/integrations/linear-setup";

type Setup = Pick<
  LinearSettingsData,
  "clientSecret" | "nextStep" | "team" | "webhookSecret"
>;

const missing = { set: false, source: null };
const saved = { set: true, source: "database" as const };
const unreadable = { set: false, source: "unreadable" as const };
const team = { id: "team-1", name: "Data Hub" };

const NO_KEY: Setup = {
  clientSecret: missing,
  nextStep: "secrets_key",
  team: null,
  webhookSecret: missing,
};
const NEW: Setup = { ...NO_KEY, nextStep: "connect" };
const CONNECTED: Setup = {
  ...NEW,
  clientSecret: saved,
  nextStep: "destination",
};
const WITH_TEAM: Setup = { ...CONNECTED, nextStep: "status_updates", team };
const COMPLETE: Setup = { ...WITH_TEAM, nextStep: null, webhookSecret: saved };

describe("firstLinearView", () => {
  it("opens the step that is next, or the finished page", () => {
    expect(firstLinearView(NO_KEY)).toBe("blocked");
    expect(firstLinearView(NEW)).toBe("connect");
    expect(firstLinearView(CONNECTED)).toBe("destination");
    expect(firstLinearView(WITH_TEAM)).toBe("updates");
    expect(firstLinearView(COMPLETE)).toBe("finished");
  });

  it("opens the finished page when a saved secret can't be read anymore", () => {
    expect(
      firstLinearView({
        ...COMPLETE,
        clientSecret: unreadable,
        nextStep: "connect",
      })
    ).toBe("finished");
    expect(
      firstLinearView({
        ...COMPLETE,
        nextStep: "status_updates",
        webhookSecret: unreadable,
      })
    ).toBe("finished");
    // Without a team, setup was never finished.
    expect(firstLinearView({ ...NEW, clientSecret: unreadable })).toBe(
      "connect"
    );
  });
});

describe("linearView", () => {
  it("stays on a step after the last value is saved", () => {
    expect(linearView(COMPLETE, "updates")).toBe("updates");
    expect(linearView(COMPLETE, "test")).toBe("test");
  });

  it("lets an admin go back, and skip status updates", () => {
    expect(linearView(COMPLETE, "connect")).toBe("connect");
    expect(linearView(WITH_TEAM, "destination")).toBe("destination");
    expect(linearView(WITH_TEAM, "finished")).toBe("finished");
  });

  it("goes back to what is missing", () => {
    // Disconnected.
    expect(linearView(NEW, "finished")).toBe("connect");
    expect(linearView(NEW, "test")).toBe("connect");
    // Connected to another workspace, which clears the team.
    expect(linearView(CONNECTED, "finished")).toBe("destination");
    expect(linearView(CONNECTED, "updates")).toBe("destination");
  });

  it("shows the missing key over anything else, and moves on once it is set", () => {
    expect(linearView(NO_KEY, "connect")).toBe("blocked");
    expect(linearView(NEW, "blocked")).toBe("connect");
  });
});

describe("the steps' state", () => {
  it("counts a step as done once its value is saved", () => {
    expect(isLinearStepDone(NEW, "connect")).toBe(false);
    expect(isLinearStepDone(CONNECTED, "connect")).toBe(true);
    expect(isLinearStepDone(CONNECTED, "destination")).toBe(false);
    expect(isLinearStepDone(WITH_TEAM, "destination")).toBe(true);
    expect(isLinearStepDone(WITH_TEAM, "updates")).toBe(false);
    expect(isLinearStepDone(COMPLETE, "updates")).toBe(true);
    expect(isLinearStepDone(COMPLETE, "test")).toBe(false);
  });

  it("finds the first step that isn't done", () => {
    expect(nextOpenLinearStep(NEW)).toBe("connect");
    expect(nextOpenLinearStep(WITH_TEAM)).toBe("updates");
    expect(nextOpenLinearStep(COMPLETE)).toBe("test");
  });
});
