import { after } from "next/server";
import type { Metadata } from "next/types";
import { Suspense } from "react";
import { SignInRequired } from "@/components/auth/sign-in-required";
import {
  LinearSettings,
  LinearSettingsHeader,
} from "@/components/integrations/linear/linear-settings";
import { AdminsOnly } from "@/components/settings/admins-only";
import { SettingsPageContent } from "@/components/settings/settings-page-content";
import { Skeleton } from "@/components/ui/skeleton";
import { appOrigin } from "@/lib/app-origin";
import { auth } from "@/lib/auth";
import { feedback, viewerById } from "@/lib/feedback";
import { toLinearSettingsData } from "@/lib/integrations/linear-setup";

const description =
  "Send feedback from Data Hub to Linear, and get each report's status back.";

export const metadata: Metadata = {
  title: "Linear",
  description,
  openGraph: { title: "Linear", description },
  twitter: { title: "Linear", description },
};

export default async function LinearSettingsPage() {
  const session = await auth();
  if (!session?.user) {
    return <SignInRequired>Sign in to manage integrations.</SignInRequired>;
  }

  if (!session.user.isAdmin) {
    return <AdminsOnly>manage integrations</AdminsOnly>;
  }

  // An older setup can lack the workspace name, team key, or project link. This
  // fills them in after the page is sent, so a slow Linear never holds it up.
  // They show on the next load.
  after(() => feedback.backfillLinearSetup());

  return (
    <SettingsPageContent>
      <Suspense fallback={<LinearSettingsSkeleton />}>
        <LoadedLinearSettings userId={session.user.id} />
      </Suspense>
    </SettingsPageContent>
  );
}

async function LoadedLinearSettings({ userId }: { userId: string }) {
  const result = await feedback.linear.getSetup(await viewerById(userId));
  if (!result.ok) {
    // The package read the role from the database, and this person was an admin
    // only in their session.
    return <AdminsOnly>manage integrations</AdminsOnly>;
  }
  return (
    <LinearSettings
      settings={toLinearSettingsData(result.setup, {
        label: feedback.appLabel,
        url: appOrigin(),
      })}
    />
  );
}

function LinearSettingsSkeleton() {
  return (
    <>
      <LinearSettingsHeader />
      <div
        aria-busy="true"
        aria-label="Loading Linear settings"
        className="flex flex-col gap-8"
        role="status"
      >
        <Skeleton className="h-60 w-full rounded-xl" />
        <Skeleton className="h-32 w-full rounded-xl" />
      </div>
    </>
  );
}
