import { LinearSetupSection } from "@arcadiascience/app-feedback-toolkit/next";
import type { Metadata } from "next/types";
import { Suspense } from "react";
import { SignInRequired } from "@/components/auth/sign-in-required";
import { AdminsOnly } from "@/components/settings/admins-only";
import { SettingsPageContent } from "@/components/settings/settings-page-content";
import { SettingsBreadcrumb } from "@/components/settings/settings-page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { auth } from "@/lib/auth";
import { feedback } from "@/lib/feedback";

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

  return (
    <SettingsPageContent>
      <div className="flex flex-col gap-3">
        <SettingsBreadcrumb
          parent={{ href: "/settings/integrations", label: "Integrations" }}
          title="Linear"
        />
        {/* The package shows its own "Linear" title, as an h2, with the
            connection status beside it. */}
        <h1 className="sr-only">Linear</h1>
        <Suspense fallback={<Skeleton className="h-48 w-full rounded-xl" />}>
          <LinearSetupSection
            feedback={feedback}
            webhookPath="/api/v1/integrations/linear/webhook"
          />
        </Suspense>
      </div>
    </SettingsPageContent>
  );
}
