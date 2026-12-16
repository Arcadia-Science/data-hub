import { asc } from "drizzle-orm";
import type { Metadata } from "next/types";
import { Suspense } from "react";
import { SignInRequired } from "@/components/auth/sign-in-required";
import { MembersSearch } from "@/components/members/members-search";
import {
  MembersView,
  MembersViewSkeleton,
} from "@/components/members/members-view";
import { AdminsOnly } from "@/components/settings/admins-only";
import { SettingsPageContent } from "@/components/settings/settings-page-content";
import { SettingsPageHeader } from "@/components/settings/settings-page-header";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";

const description = "Manage who can use Data Hub and who has admin access.";

export const metadata: Metadata = {
  title: "Members",
  description,
  openGraph: { title: "Members", description },
  twitter: { title: "Members", description },
};

export default async function MembersPage() {
  const session = await auth();
  if (!session?.user) {
    return <SignInRequired>Sign in to manage members.</SignInRequired>;
  }

  // Page-level admin gate. Non-admins reach this URL via a stale link,
  // bookmark, or by typing it in — render an explicit explanation rather
  // than redirecting silently so the missing-permission failure mode is
  // visible. The settings sidebar already hides this entry for non-admins.
  if (!session.user.isAdmin) {
    return <AdminsOnly>view or change member roles</AdminsOnly>;
  }

  return (
    <SettingsPageContent>
      <SettingsPageHeader title="Members">
        <MembersSearch />
      </SettingsPageHeader>
      <Suspense fallback={<MembersViewSkeleton />}>
        <MembersSection currentUserId={session.user.id} />
      </Suspense>
    </SettingsPageContent>
  );
}

async function MembersSection({ currentUserId }: { currentUserId: string }) {
  const members = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      image: users.image,
      isAdmin: users.isAdmin,
    })
    .from(users)
    .orderBy(asc(users.email));

  return <MembersView currentUserId={currentUserId} members={members} />;
}
