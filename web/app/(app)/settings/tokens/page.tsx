import { desc, eq, isNull, sql } from "drizzle-orm";
import type { Metadata } from "next/types";
import { Suspense } from "react";
import { SignInRequired } from "@/components/auth/sign-in-required";
import { SettingsPageContent } from "@/components/settings/settings-page-content";
import { SettingsPageHeader } from "@/components/settings/settings-page-header";
import { CreateTokenDialog } from "@/components/tokens/create-token-dialog";
import { CreateTokenDisabledButton } from "@/components/tokens/create-token-disabled-button";
import type { TokenRow } from "@/components/tokens/tokens-table";
import { TokensTableSkeleton } from "@/components/tokens/tokens-table-skeleton";
import { TokensView } from "@/components/tokens/tokens-view";
import { isWatcherToken } from "@/lib/api/watcher-binding";
import { auth } from "@/lib/auth";
import { toUserAvatarUser } from "@/lib/avatar-color";
import { db } from "@/lib/db";
import { personalAccessTokens, users, watchers } from "@/lib/db/schema";

const description =
  "Create and revoke tokens for scripts and tools that call the Data Hub API.";

export const metadata: Metadata = {
  title: "Access tokens",
  description,
  openGraph: { title: "Access tokens", description },
  twitter: { title: "Access tokens", description },
};

export default async function TokensPage() {
  // Page-level auth gate so we never run the workspace-wide PAT query for
  // an unauthenticated visitor. The settings layout (`../layout.tsx`) also
  // renders `SignInRequired` when there's no session, but layouts can't
  // short-circuit page rendering — without this check the `db.select` below
  // would still execute (its result is then discarded by the layout, but
  // it's wasted DB work and a 500 from this query would slip past the
  // layout guard). `auth()` is React-cached per request, so the duplicate
  // call is free.
  const session = await auth();
  if (!session?.user) {
    return <SignInRequired>Sign in to manage access tokens.</SignInRequired>;
  }

  // Mount the create dialog only for admins. Non-admins get a disabled button
  // with a tooltip so the form never enters the tree (and can't be re-enabled
  // via DevTools).
  const isAdmin = session.user.isAdmin === true;

  return (
    <SettingsPageContent>
      <SettingsPageHeader
        description="Scripts and apps use these to call the Data Hub API."
        title="Access tokens"
      >
        {isAdmin ? <CreateTokenDialog /> : <CreateTokenDisabledButton />}
      </SettingsPageHeader>
      <Suspense fallback={<TokensTableSkeleton withAdmin={isAdmin} />}>
        <TokensSection isAdmin={isAdmin} />
      </Suspense>
    </SettingsPageContent>
  );
}

async function TokensSection({ isAdmin }: { isAdmin: boolean }) {
  // This is an internal-tool settings page; we intentionally show every PAT
  // across the workspace so admins can audit them.
  const tokens = await db
    .select({
      id: personalAccessTokens.id,
      name: personalAccessTokens.name,
      tokenPrefix: personalAccessTokens.tokenPrefix,
      scopes: personalAccessTokens.scopes,
      lastUsedAt: personalAccessTokens.lastUsedAt,
      expiresAt: personalAccessTokens.expiresAt,
      // Deregistered watchers count, as they do for `tokenMayAdminister`.
      registeredWatcher: sql<boolean>`exists (
        select 1 from ${watchers}
        where ${watchers.registeredByToken} = ${personalAccessTokens.id}
      )`,
      // NULL when the creator's account was deleted, or when the token
      // predates `created_by`.
      creator: {
        id: users.id,
        name: users.name,
        email: users.email,
        image: users.image,
      },
    })
    .from(personalAccessTokens)
    .leftJoin(users, eq(users.id, personalAccessTokens.createdBy))
    .where(isNull(personalAccessTokens.revokedAt))
    // Most recently used first; tokens never used go last, newest first.
    .orderBy(
      sql`${personalAccessTokens.lastUsedAt} desc nulls last`,
      desc(personalAccessTokens.createdAt)
    );

  const appTokens: TokenRow[] = [];
  const watcherTokens: TokenRow[] = [];
  for (const { creator, registeredWatcher, ...token } of tokens) {
    const row: TokenRow = {
      ...token,
      owner: creator?.id
        ? toUserAvatarUser({
            userId: creator.id,
            name: creator.name,
            email: creator.email,
            image: creator.image,
          })
        : null,
    };
    (isWatcherToken({ registeredWatcher, scopes: token.scopes })
      ? watcherTokens
      : appTokens
    ).push(row);
  }

  return (
    <TokensView
      appTokens={appTokens}
      isAdmin={isAdmin}
      watcherTokens={watcherTokens}
    />
  );
}
