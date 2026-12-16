import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsNav } from "@/components/app-sidebar/settings-nav";
import { SidebarProvider } from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";

const navigation = vi.hoisted(() => ({ pathname: "/settings/notifications" }));
vi.mock("next/navigation", () => ({
  usePathname: () => navigation.pathname,
}));

function render(isAdmin: boolean): string {
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(
        SidebarProvider,
        null,
        createElement(SettingsNav, { isAdmin })
      )
    )
  );
}

/** The `href` of every link in the nav, in order. */
function hrefs(html: string): string[] {
  return [...html.matchAll(/href="([^"]+)"/g)].map((match) => match[1]);
}

describe("SettingsNav", () => {
  beforeEach(() => {
    navigation.pathname = "/settings/notifications";
  });

  it("shows members only their own pages", () => {
    const html = render(false);

    expect(html).toContain("Your account");
    expect(html).not.toContain("Workspace");
    expect(hrefs(html)).toEqual([
      "/",
      "/settings/notifications",
      "/settings/tokens",
    ]);
  });

  it("shows admins the workspace pages after their own", () => {
    const html = render(true);

    expect(html.indexOf("Your account")).toBeLessThan(
      html.indexOf("Workspace")
    );
    expect(hrefs(html)).toEqual([
      "/",
      "/settings/notifications",
      "/settings/tokens",
      "/settings/members",
      "/settings/integrations",
      "/settings/watchers",
      "/settings/feedback",
    ]);
  });

  it("marks the open page, including its subpages", () => {
    navigation.pathname = "/settings/integrations/slack";
    const html = render(true);

    const active = [
      ...html.matchAll(/data-active="true"[^>]*href="([^"]+)"/g),
    ].map((match) => match[1]);
    expect(active).toEqual(["/settings/integrations"]);
  });
});
