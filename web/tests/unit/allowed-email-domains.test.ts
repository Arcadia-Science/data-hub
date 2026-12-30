import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { refuseGoogleSignIn } from "@/lib/allowed-email-domains";

const NOT_ALLOWED = { error: "account_not_allowed" };
const NOT_CONFIGURED = { error: "sign_in_not_configured" };

const workspaceProfile = (hd: string) => ({
  email: `alice@${hd}`,
  hd,
  name: "Alice Smith",
});

// A personal Google account made on a company address has no `hd` claim.
const personalProfile = { email: "alice@example.com", name: "Alice Smith" };

describe("refuseGoogleSignIn", () => {
  const warn = vi.spyOn(console, "warn");

  beforeEach(() => {
    warn.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("allows an account from a listed domain", () => {
    vi.stubEnv("ALLOWED_EMAIL_DOMAINS", "example.com");
    expect(refuseGoogleSignIn(workspaceProfile("example.com"))).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it("refuses an account from another domain", () => {
    vi.stubEnv("ALLOWED_EMAIL_DOMAINS", "example.com");
    for (const domain of ["example.org", "sub.example.com"]) {
      expect(refuseGoogleSignIn(workspaceProfile(domain))).toEqual(NOT_ALLOWED);
    }
  });

  it("refuses an account with no hd even when its email is on a listed domain", () => {
    vi.stubEnv("ALLOWED_EMAIL_DOMAINS", "example.com");
    expect(refuseGoogleSignIn(personalProfile)).toEqual(NOT_ALLOWED);
    expect(refuseGoogleSignIn(undefined)).toEqual(NOT_ALLOWED);
  });

  it("allows any Google account when * is listed", () => {
    for (const value of ["*", "example.com, *"]) {
      vi.stubEnv("ALLOWED_EMAIL_DOMAINS", value);
      expect(
        refuseGoogleSignIn(workspaceProfile("example.org"))
      ).toBeUndefined();
      expect(refuseGoogleSignIn(personalProfile)).toBeUndefined();
    }
  });

  it("ignores spaces, case and empty entries in the list", () => {
    vi.stubEnv("ALLOWED_EMAIL_DOMAINS", " Example.com ,, EXAMPLE.ORG,");
    expect(refuseGoogleSignIn(workspaceProfile("example.com"))).toBeUndefined();
    expect(refuseGoogleSignIn(workspaceProfile("Example.org"))).toBeUndefined();
    expect(refuseGoogleSignIn(workspaceProfile("example.net"))).toEqual(
      NOT_ALLOWED
    );
    expect(refuseGoogleSignIn(personalProfile)).toEqual(NOT_ALLOWED);
  });

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["only commas and spaces", " , ,"],
  ])("refuses every account when the list is %s", (_name, value) => {
    vi.stubEnv("ALLOWED_EMAIL_DOMAINS", value);
    expect(refuseGoogleSignIn(workspaceProfile("example.com"))).toEqual(
      NOT_CONFIGURED
    );
    expect(refuseGoogleSignIn(personalProfile)).toEqual(NOT_CONFIGURED);
  });

  it.each([
    ["the list doesn't allow it", "example.net"],
    ["the list is unset", undefined],
  ])("logs one line without the email or name when %s", (_name, value) => {
    vi.stubEnv("ALLOWED_EMAIL_DOMAINS", value);

    refuseGoogleSignIn(workspaceProfile("example.org"));
    expect(warn).toHaveBeenCalledTimes(1);
    const workspaceLine = String(warn.mock.calls[0]);
    expect(workspaceLine).toContain("ALLOWED_EMAIL_DOMAINS");
    expect(workspaceLine).toContain("example.org");

    refuseGoogleSignIn(personalProfile);
    expect(warn).toHaveBeenCalledTimes(2);
    const personalLine = String(warn.mock.calls[1]);
    expect(personalLine).toContain("ALLOWED_EMAIL_DOMAINS");
    expect(personalLine).toContain("no Google Workspace domain");

    for (const line of [workspaceLine, personalLine]) {
      expect(line).not.toMatch(/alice/i);
      expect(line).not.toContain("@");
    }
  });
});
