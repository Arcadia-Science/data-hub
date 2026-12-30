"use client";

import { useQueryStates } from "nuqs";
import type { ReactNode } from "react";
import { FeedbackTableSkeleton } from "@/components/feedback/feedback-table";
import {
  SettingsTabsList,
  SettingsTabsTrigger,
  TabCount,
} from "@/components/settings/settings-tabs";
import {
  TablePendingBoundary,
  TablePendingProvider,
  useTablePending,
} from "@/components/table-pending";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import {
  FEEDBACK_TABS,
  type FeedbackTab,
  feedbackSearchParams,
} from "@/lib/search-params";

const TAB_LABEL: Record<FeedbackTab, string> = {
  open: "Open",
  closed: "Closed",
};

/**
 * The Open and Closed tabs around the table of reports. The server renders the
 * table for the tab in the URL, so the old one stays, dimmed, until the new one
 * arrives.
 */
export function FeedbackView({
  children,
  counts,
}: {
  children: ReactNode;
  counts: Record<FeedbackTab, number>;
}) {
  return (
    <TablePendingProvider>
      <FeedbackTabs counts={counts}>{children}</FeedbackTabs>
    </TablePendingProvider>
  );
}

function FeedbackTabs({
  children,
  counts,
}: {
  children: ReactNode;
  counts: Record<FeedbackTab, number>;
}) {
  const { startTransition } = useTablePending();
  const [{ status }, setFilters] = useQueryStates(feedbackSearchParams, {
    history: "push",
    shallow: false,
    startTransition,
  });

  return (
    <Tabs
      className="gap-4"
      onValueChange={(value) =>
        setFilters({ status: value as FeedbackTab, page: null })
      }
      value={status}
    >
      <SettingsTabsList aria-label="Filter feedback">
        {FEEDBACK_TABS.map((tab) => (
          <SettingsTabsTrigger key={tab} value={tab}>
            {TAB_LABEL[tab]} <TabCount count={counts[tab]} />
          </SettingsTabsTrigger>
        ))}
      </SettingsTabsList>
      {FEEDBACK_TABS.map((tab) => (
        <TabsContent key={tab} value={tab}>
          <TablePendingBoundary>{children}</TablePendingBoundary>
        </TabsContent>
      ))}
    </Tabs>
  );
}

/**
 * The page while the reports load: the tab labels without counts, and the
 * table's columns, so nothing shifts when the list arrives.
 */
export function FeedbackViewSkeleton({ status }: { status: FeedbackTab }) {
  return (
    <Tabs aria-busy="true" className="gap-4" value={status}>
      <SettingsTabsList aria-hidden="true">
        {FEEDBACK_TABS.map((tab) => (
          <SettingsTabsTrigger disabled key={tab} tabIndex={-1} value={tab}>
            {TAB_LABEL[tab]}
          </SettingsTabsTrigger>
        ))}
      </SettingsTabsList>
      <FeedbackTableSkeleton />
    </Tabs>
  );
}
