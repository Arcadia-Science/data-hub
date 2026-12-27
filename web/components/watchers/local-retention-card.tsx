import { CircleArrowUp, FlaskConical, Undo2 } from "lucide-react";
import type { ReactNode } from "react";
import { RelativeTime } from "@/components/dashboard/relative-time";
import { ActorLabel } from "@/components/token-actor";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { LocalRetentionDialog } from "@/components/watchers/local-retention-dialog";
import { SettingRow } from "@/components/watchers/setting-row";
import { WatcherNotice } from "@/components/watchers/watcher-notice";
import type {
  RetentionOverview,
  RetentionTotals,
} from "@/lib/api/local-deletion/overview";
import { WATCHER_FEATURES } from "@/lib/api/watcher-compat";
import { isAtLeast } from "@/lib/api/watcher-versions";
import { formatBytes } from "@/lib/utils";
import {
  countOf,
  describeRetention,
  type NotDeletedReason,
  summarizeNotDeleted,
} from "@/lib/watchers/local-retention";

type ReasonCounts = Partial<Record<NotDeletedReason, number>>;

/** "12 files: 8 open in another program, 4 marked read-only", or "0 files". */
function filesByReason(counts: ReasonCounts): string {
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  const files = countOf(total, "file");
  return total === 0 ? files : `${files}: ${summarizeNotDeleted(counts)}`;
}

/**
 * The totals since the setting last changed. In a dry run they say what would
 * have happened. Null for `keptNow` leaves that row out.
 */
function RetentionTotalsRows({
  isDryRun,
  keptNow,
  totals,
}: {
  isDryRun: boolean;
  keptNow: ReasonCounts | null;
  totals: RetentionTotals;
}) {
  const { not_found: notFound, ...wouldKeep } = totals.notDeleted;
  const deleted = countOf(totals.deleted, "file");
  const size = formatBytes(totals.bytes);
  return (
    <>
      <SettingRow label={isDryRun ? "Would delete" : "Deleted"}>
        {totals.deleted === 0
          ? deleted
          : isDryRun
            ? `${deleted}, which would free ${size}`
            : `${deleted}, ${size} freed`}
      </SettingRow>
      {isDryRun ? (
        <SettingRow label="Would keep">{filesByReason(wouldKeep)}</SettingRow>
      ) : null}
      {keptNow ? (
        <SettingRow label="Kept on the PC now">
          {filesByReason(keptNow)}
        </SettingRow>
      ) : null}
      <SettingRow label="Not found">{countOf(notFound, "file")}</SettingRow>
    </>
  );
}

/** When the setting last changed, and who changed it. */
function LastChange({ overview }: { overview: RetentionOverview }) {
  const { changedBy, policy, steppedDown } = overview;
  if (policy.updatedAt === null) {
    return null;
  }
  let author: ReactNode = null;
  if (steppedDown) {
    author = "by Data Hub";
  } else if (changedBy) {
    author = (
      <>
        by <ActorLabel actor={changedBy} nameClassName="font-normal" />
      </>
    );
  }
  return (
    <SettingRow label="Last changed">
      <span className="inline-flex flex-wrap items-center gap-x-1.5">
        <RelativeTime date={policy.updatedAt.toISOString()} />
        {author}
      </span>
    </SettingRow>
  );
}

/**
 * The card on the watcher's Settings tab that says whether the watcher deletes
 * uploaded files from the instrument PC, and what it has done so far. Admins can
 * change it. The setting belongs to the instrument, so show the card only for
 * the instrument's current watcher.
 */
export function LocalRetentionCard({
  instrumentId,
  isAdmin,
  overview,
  watcherVersion,
}: {
  instrumentId: string;
  isAdmin: boolean;
  overview: RetentionOverview;
  watcherVersion: string | null;
}) {
  const { keptNow, policy, steppedDown, totals, watcherDryRunReason } =
    overview;
  const watcherCanDelete = isAtLeast(
    watcherVersion,
    WATCHER_FEATURES.localDeletion
  );
  const isDryRun = policy.mode === "dry_run" || watcherDryRunReason !== null;
  // A dry run keeps nothing, but files kept before it are still on the PC.
  const showsKeptNow = !isDryRun || Object.keys(keptNow).length > 0;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Delete from the instrument PC</CardTitle>
        <CardDescription>
          Once a run has been quiet for a set number of days, the watcher can
          delete its uploaded files from the PC. The copies in Data Hub stay.
        </CardDescription>
        {isAdmin ? (
          <CardAction>
            <LocalRetentionDialog
              instrumentId={instrumentId}
              saved={{ days: policy.days, mode: policy.mode }}
              watcherCanDelete={watcherCanDelete}
            />
          </CardAction>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {watcherCanDelete ? null : (
          <WatcherNotice
            icon={CircleArrowUp}
            title={
              watcherVersion
                ? "Update the watcher first"
                : "Waiting for the watcher's version"
            }
          >
            Deleting files needs watcher {WATCHER_FEATURES.localDeletion} or
            later.{" "}
            {watcherVersion
              ? `This one runs ${watcherVersion}.`
              : "This one hasn't reported its version yet."}
          </WatcherNotice>
        )}
        {watcherDryRunReason === "environment" ? (
          <WatcherNotice
            icon={FlaskConical}
            title="This watcher isn't on production, so it only does dry runs."
          />
        ) : null}
        {steppedDown ? (
          <WatcherNotice
            icon={Undo2}
            title="Switched to Dry run"
            tone="warning"
          >
            This was set to Delete when a new watcher registered. An admin can
            switch it back after checking the dry run.
          </WatcherNotice>
        ) : null}
        <dl className="flex flex-col">
          <SettingRow label="Mode">
            {describeRetention(policy.mode, policy.days)}
          </SettingRow>
          <LastChange overview={overview} />
          {policy.mode === "off" ? null : (
            <RetentionTotalsRows
              isDryRun={isDryRun}
              keptNow={showsKeptNow ? keptNow : null}
              totals={isDryRun ? totals.dryRun : totals.real}
            />
          )}
        </dl>
        {policy.mode === "off" ? null : (
          <p className="text-muted-foreground text-xs">
            Counted since the setting last changed
            {showsKeptNow ? ", except the files kept on the PC now." : "."}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
