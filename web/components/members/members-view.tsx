"use client";

import Link from "next/link";
import { parseAsStringLiteral, useQueryState } from "nuqs";
import { useMembersSearch } from "@/components/members/members-search";
import { RoleMenu } from "@/components/members/role-menu";
import {
  SettingsCard,
  SettingsTable,
} from "@/components/settings/settings-section";
import {
  SettingsTabsList,
  SettingsTabsTrigger,
  TabCount,
} from "@/components/settings/settings-tabs";
import { Skeleton } from "@/components/ui/skeleton";
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { UserAvatar } from "@/components/user-avatar";
import { toUserAvatarUser } from "@/lib/avatar-color";
import { matchesMemberSearch } from "@/lib/members-search";

export interface MemberRow {
  email: string | null;
  id: string;
  image: string | null;
  isAdmin: boolean;
  name: string | null;
}

const TABS = ["everyone", "admins"] as const;
type Tab = (typeof TABS)[number];

/**
 * Everyone in the workspace, or only the admins, filtered by the search in
 * the page header. Both live in the URL (`?tab=admins&q=…`), so a reload or a
 * shared link shows the same list. The counts follow the search.
 */
export function MembersView({
  currentUserId,
  members,
}: {
  /** The signed-in admin, whose own role can't be changed here. */
  currentUserId: string;
  members: MemberRow[];
}) {
  const [search] = useMembersSearch();
  const [tab, setTab] = useQueryState(
    "tab",
    parseAsStringLiteral(TABS)
      .withDefault("everyone")
      .withOptions({ history: "push" })
  );

  const matching = members.filter((member) =>
    matchesMemberSearch(member, search)
  );
  const membersByTab: Record<Tab, MemberRow[]> = {
    everyone: matching,
    admins: matching.filter((member) => member.isAdmin),
  };

  return (
    <Tabs
      className="gap-4"
      onValueChange={(value) => setTab(value as Tab)}
      value={tab}
    >
      <SettingsTabsList aria-label="Filter members">
        <SettingsTabsTrigger value="everyone">
          Everyone <TabCount count={membersByTab.everyone.length} />
        </SettingsTabsTrigger>
        <SettingsTabsTrigger value="admins">
          Admins <TabCount count={membersByTab.admins.length} />
        </SettingsTabsTrigger>
      </SettingsTabsList>
      {TABS.map((value) => (
        <TabsContent key={value} value={value}>
          {membersByTab[value].length === 0 ? (
            <SettingsCard className="px-5 py-10 text-center text-muted-foreground">
              No members match “{search.trim()}”.
            </SettingsCard>
          ) : (
            <SettingsCard>
              <MembersTable
                currentUserId={currentUserId}
                members={membersByTab[value]}
              />
            </SettingsCard>
          )}
        </TabsContent>
      ))}
    </Tabs>
  );
}

function MembersTable({
  currentUserId,
  members,
}: {
  currentUserId: string;
  members: MemberRow[];
}) {
  return (
    <SettingsTable className="table-fixed [&_tbody_th]:py-2 [&_td]:py-2">
      <TableHeader>
        <MembersTableHeadings />
      </TableHeader>
      <TableBody>
        {members.map((member) => {
          const user = toUserAvatarUser({
            userId: member.id,
            name: member.name,
            email: member.email,
            image: member.image,
          });
          const isSelf = member.id === currentUserId;
          return (
            <TableRow key={member.id}>
              <th scope="row">
                <span className="flex min-w-0 items-center gap-3">
                  <UserAvatar className="size-7" size="default" user={user} />
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate text-sm">
                      <Link
                        className="font-medium underline-offset-4 hover:underline"
                        href={`/users/${user.userId}`}
                        prefetch={false}
                      >
                        {user.displayName}
                      </Link>
                      {isSelf ? (
                        <span className="ml-1.5 text-muted-foreground text-xs">
                          (you)
                        </span>
                      ) : null}
                    </span>
                    {member.email && member.email !== user.displayName ? (
                      <span className="truncate text-muted-foreground text-xs">
                        {member.email}
                      </span>
                    ) : null}
                  </span>
                </span>
              </th>
              <TableCell className="text-right">
                <RoleMenu
                  displayName={user.displayName}
                  isAdmin={member.isAdmin}
                  isSelf={isSelf}
                  userId={member.id}
                />
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </SettingsTable>
  );
}

function MembersTableHeadings() {
  return (
    <TableRow className="hover:bg-transparent">
      <TableHead scope="col">Member</TableHead>
      {/* Fixed, so on a phone the member column shrinks and truncates. */}
      <TableHead className="w-32 text-right" scope="col">
        Role
      </TableHead>
    </TableRow>
  );
}

/**
 * The members view while it loads: the tab labels without counts, and the
 * table's columns, so nothing shifts when the list arrives.
 */
export function MembersViewSkeleton() {
  return (
    <Tabs aria-busy="true" className="gap-4" value="everyone">
      <SettingsTabsList aria-hidden="true">
        <SettingsTabsTrigger disabled tabIndex={-1} value="everyone">
          Everyone
        </SettingsTabsTrigger>
        <SettingsTabsTrigger disabled tabIndex={-1} value="admins">
          Admins
        </SettingsTabsTrigger>
      </SettingsTabsList>
      <SettingsCard aria-label="Loading members" role="status">
        <SettingsTable className="table-fixed [&_td]:py-2">
          <TableHeader>
            <MembersTableHeadings />
          </TableHeader>
          <TableBody>
            {Array.from({ length: 5 }).map((_, i) => (
              <TableRow key={i}>
                <TableCell>
                  <span className="flex items-center gap-3">
                    <Skeleton className="size-7 shrink-0 rounded-full" />
                    <span className="flex flex-col gap-1.5">
                      <Skeleton className="h-4 w-32" />
                      <Skeleton className="h-3 w-44" />
                    </span>
                  </span>
                </TableCell>
                <TableCell>
                  <Skeleton className="ml-auto h-8 w-24 rounded-md" />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </SettingsTable>
      </SettingsCard>
    </Tabs>
  );
}
