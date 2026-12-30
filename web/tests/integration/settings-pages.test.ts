import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  api,
  closeTestDb,
  renderedHtml,
  resetDb,
  seedSessionCookie,
  seedTestUser,
} from "@/tests/integration/helpers";

// Renders each settings page as an admin against the production build, so a
// server component that throws while rendering fails here instead of showing
// Next.js's "This page couldn't load" screen on staging.
const SETTINGS_PAGES = [
  "/settings/integrations",
  "/settings/integrations/linear",
  "/settings/integrations/slack",
  "/settings/notifications",
  "/settings/feedback",
  "/settings/members",
  "/settings/watchers",
  "/settings/tokens",
];

// These pages each check the role themselves.
const ADMIN_ONLY_PAGES = [
  "/settings/feedback",
  "/settings/integrations",
  "/settings/integrations/linear",
  "/settings/integrations/slack",
];

describe("Settings pages", () => {
  let adminCookie: string;
  let memberCookie: string;

  beforeAll(async () => {
    await resetDb();
    const admin = await seedTestUser({ isAdmin: true, name: "Admin" });
    adminCookie = await seedSessionCookie(admin.userId);
    const member = await seedTestUser({ isAdmin: false, name: "Member" });
    memberCookie = await seedSessionCookie(member.userId);
  });

  afterAll(async () => {
    await closeTestDb();
  });

  it.each(SETTINGS_PAGES)("renders %s for an admin", async (path) => {
    const res = await api(path, {
      headers: { Accept: "text/html", Cookie: adminCookie },
      redirect: "manual",
    });
    const html = await renderedHtml(res);
    expect(html).not.toContain("This page couldn’t load");
    expect(html).not.toContain("Couldn’t load this.");
    expect(res.status).toBe(200);
  });

  it.each(ADMIN_ONLY_PAGES)(
    "shows %s to a member as admins only",
    async (path) => {
      const res = await api(path, {
        headers: { Accept: "text/html", Cookie: memberCookie },
        redirect: "manual",
      });
      const html = await renderedHtml(res);
      expect(res.status).toBe(200);
      expect(html).toContain("Admins only");
      expect(html).not.toContain("App credentials");
    }
  );

  it("walks an admin through the Linear setup before it is connected", async () => {
    const res = await api("/settings/integrations/linear", {
      headers: { Accept: "text/html", Cookie: adminCookie },
      redirect: "manual",
    });
    const html = await renderedHtml(res);
    for (const text of [
      "Not set up",
      "Connect your Linear app",
      "Choose where reports go",
      "Get status updates from Linear",
      "Send a test report",
    ]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain("Danger zone");
  });
});
