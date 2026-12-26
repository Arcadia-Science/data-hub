"use client";

import { ChevronLeft } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar";

// Every link sets `prefetch={false}`. `router.refresh()` prefetches each
// visible link again, and a run page refreshes while files are in progress.
interface SettingsSection {
  href: string;
  label: string;
}

interface SettingsGroup {
  // Admin-only groups are mounted into the nav only when the viewer is an
  // admin. Filtering whole groups keeps the SettingsNav body free of per-item
  // `isAdmin && …` branches.
  adminOnly?: boolean;
  label: string;
  sections: SettingsSection[];
}

const SETTINGS_GROUPS: SettingsGroup[] = [
  {
    label: "Your account",
    sections: [
      { href: "/settings/notifications", label: "Notifications" },
      { href: "/settings/tokens", label: "Access tokens" },
    ],
  },
  {
    label: "Workspace",
    adminOnly: true,
    sections: [
      { href: "/settings/members", label: "Members" },
      { href: "/settings/integrations", label: "Integrations" },
      { href: "/settings/watchers", label: "Watchers" },
      { href: "/settings/feedback", label: "Feedback" },
    ],
  },
];

// Single, predictable destination for the "leave settings" affordance. A
// real `router.back()` is unreliable because `window.history.length` doesn't
// distinguish a fresh tab from one with prior in-app history, and back can
// land the user on an off-domain referrer. Always send them to the
// dashboard so middle-click / cmd-click / "Copy link" all behave too.
const EXIT_SETTINGS_HREF = "/";

export function SettingsNav({ isAdmin }: { isAdmin: boolean }) {
  const pathname = usePathname();
  const groups = SETTINGS_GROUPS.filter((group) => !group.adminOnly || isAdmin);

  return (
    <>
      {/* Full-width menu item: chevron pinned to the left edge while the
          "Settings" label stays optically centered, mirroring Vercel's
          settings sidebar header. */}
      <SidebarGroup className="pb-0">
        <SidebarGroupContent>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                asChild
                className="relative justify-center font-medium"
                tooltip="Exit settings"
              >
                <Link href={EXIT_SETTINGS_HREF} prefetch={false}>
                  <ChevronLeft className="absolute left-2" />
                  <span>Settings</span>
                </Link>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>

      {groups.map((group) => (
        <SidebarGroup key={group.label}>
          <SidebarGroupLabel>{group.label}</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              {group.sections.map((section) => (
                <SidebarMenuItem key={section.href}>
                  <SidebarMenuButton
                    asChild
                    isActive={pathname.startsWith(section.href)}
                    tooltip={section.label}
                  >
                    <Link href={section.href} prefetch={false}>
                      <span>{section.label}</span>
                    </Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      ))}
    </>
  );
}
