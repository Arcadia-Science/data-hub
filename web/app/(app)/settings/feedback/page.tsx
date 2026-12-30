import { FEEDBACK_PAGE_SIZE } from "@arcadiascience/app-feedback-toolkit/client";
import { ExternalLink } from "lucide-react";
import Link from "next/link";
import { after } from "next/server";
import type { Metadata } from "next/types";
import { createSerializer, type inferParserType } from "nuqs/server";
import { Suspense } from "react";
import { SignInRequired } from "@/components/auth/sign-in-required";
import { FeedbackReportDialog } from "@/components/feedback/feedback-report-dialog";
import { FeedbackTable } from "@/components/feedback/feedback-table";
import {
  FeedbackView,
  FeedbackViewSkeleton,
} from "@/components/feedback/feedback-view";
import { PaginationNav } from "@/components/pagination-nav";
import { AdminsOnly } from "@/components/settings/admins-only";
import { SettingsPageContent } from "@/components/settings/settings-page-content";
import { SettingsPageHeader } from "@/components/settings/settings-page-header";
import { SettingsCard } from "@/components/settings/settings-section";
import { Button } from "@/components/ui/button";
import { auth } from "@/lib/auth";
import { feedback, viewerById } from "@/lib/feedback";
import { toFeedbackReport } from "@/lib/feedback-report";
import { feedbackParamsCache, feedbackSearchParams } from "@/lib/search-params";
import { getViewerTimeZone } from "@/lib/viewer-timezone";

const description = "Review bugs and requests sent about Data Hub.";

export const metadata: Metadata = {
  title: "Feedback",
  description,
  openGraph: { title: "Feedback", description },
  twitter: { title: "Feedback", description },
};

const serializeFilters = createSerializer(feedbackSearchParams);

export default async function FeedbackSettingsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await auth();
  if (!session?.user) {
    return <SignInRequired>Sign in to review feedback.</SignInRequired>;
  }

  // Read from the database, because a session can still say "admin" for a few
  // minutes after a demotion, and reports carry other people's details.
  const viewer = await viewerById(session.user.id);
  if (!viewer?.isAdmin) {
    return <AdminsOnly>review feedback</AdminsOnly>;
  }

  // An older setup can lack the team key or project link that "View in Linear"
  // needs. This fills them in after the page is sent, so a slow Linear never
  // holds it up.
  after(() => feedback.backfillLinearSetup());

  const filters = feedbackParamsCache.parse(await searchParams);

  return (
    <SettingsPageContent>
      <SettingsPageHeader
        description="Bugs and requests about Data Hub, sent from the app or an agent. Each one is an issue in Linear."
        title="Feedback"
      >
        <Suspense fallback={null}>
          <ViewInLinear viewer={viewer} />
        </Suspense>
      </SettingsPageHeader>
      <Suspense fallback={<FeedbackViewSkeleton status={filters.status} />}>
        <FeedbackSection filters={filters} viewerId={viewer.id} />
      </Suspense>
    </SettingsPageContent>
  );
}

async function ViewInLinear({
  viewer,
}: {
  viewer: Awaited<ReturnType<typeof viewerById>>;
}) {
  const result = await feedback.linear.getSetup(viewer);
  if (!(result.ok && result.setup.viewUrl)) {
    return null;
  }
  return (
    <Button asChild size="sm" variant="outline">
      <a href={result.setup.viewUrl} rel="noopener noreferrer" target="_blank">
        View in Linear
        <ExternalLink aria-hidden="true" data-icon="inline-end" />
      </a>
    </Button>
  );
}

/** The list and the open report. The page has checked that this is an admin. */
async function FeedbackSection({
  filters,
  viewerId,
}: {
  filters: inferParserType<typeof feedbackSearchParams>;
  viewerId: string;
}) {
  const { item: selectedId, page, status } = filters;
  const viewer = { viewerId, isAdmin: true };
  const [list, detail, timeZone] = await Promise.all([
    feedback.listFeedback({
      ...viewer,
      status,
      limit: FEEDBACK_PAGE_SIZE,
      offset: (page - 1) * FEEDBACK_PAGE_SIZE,
    }),
    selectedId ? feedback.getFeedbackForViewer(selectedId, viewer) : null,
    getViewerTimeZone(),
  ]);

  if (!list.ok) {
    return (
      <SettingsCard className="px-5 py-10 text-center text-muted-foreground">
        {list.message}{" "}
        <Link
          className="text-foreground underline underline-offset-2 hover:no-underline"
          href="/settings/integrations/linear"
          prefetch={false}
        >
          Open Integrations
        </Link>
      </SettingsCard>
    );
  }

  return (
    <>
      <FeedbackView counts={list.counts}>
        {list.items.length === 0 ? (
          <SettingsCard className="flex flex-col gap-1 px-5 py-10 text-center">
            <p className="font-medium">
              {list.total === 0
                ? `No ${status} feedback`
                : "No reports on this page"}
            </p>
            <p className="text-muted-foreground">
              Reports sent from the app or an agent show up here.
            </p>
          </SettingsCard>
        ) : (
          <FeedbackTable
            groups={list.groups}
            rows={list.items.map((item) => ({
              ...toFeedbackReport(item),
              href: serializeFilters("/settings/feedback", {
                status,
                page,
                item: item.id,
              }),
              stateId: item.linearIssue.stateId,
            }))}
            selectedId={selectedId}
            timeZone={timeZone}
          />
        )}
        <PaginationNav
          page={page}
          pageParam="page"
          totalPages={Math.ceil(list.total / FEEDBACK_PAGE_SIZE)}
        />
      </FeedbackView>
      <FeedbackReportDialog
        listedIds={list.items.map((item) => item.id)}
        report={
          detail?.ok && detail.item ? toFeedbackReport(detail.item) : null
        }
        scope={list.total > list.items.length ? "on this page" : status}
      />
    </>
  );
}
