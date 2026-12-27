"use client";

import { Fragment } from "react";
import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useViewerTimeZone } from "@/components/viewer-time-zone-provider";
import {
  type WatcherBadgeStatus,
  waitingTooltip,
  watcherBadgeLook,
} from "@/components/watchers/watcher-status-badge-config";
import {
  AUTO_UPDATE_STATUS_REASON,
  isRestartStopReason,
  type RestartStopReason,
  SYSTEM_SHUTDOWN_STATUS_REASON,
  UPLOAD_REQUEST_REVERT_GRACE_MS,
} from "@/lib/api/watcher-status";
import { formatTime } from "@/lib/date";
import { cn, formatRelativeTime } from "@/lib/utils";

// Statuses where the watcher *should* be reporting but isn't, so the tooltip
// explains the check-in delay. Excludes `stopped` (intentional) and
// `registered` (no heartbeat history yet). A `stopped` badge gets a tooltip
// only for a stop after which the watcher is expected back (see
// `RESTART_STOP_REASONS`). That tooltip says when the watcher starts to read
// as unresponsive, and it is built separately below.
const TOOLTIP_STATUSES = new Set<WatcherBadgeStatus>(["stale"]);

const RESTART_STOP_LEAD: Record<RestartStopReason, string> = {
  [SYSTEM_SHUTDOWN_STATUS_REASON]: "Stopped for a Windows restart or shutdown.",
  [AUTO_UPDATE_STATUS_REASON]: "Stopped to install an automatic update.",
};

export function WatcherStatusBadge({
  status,
  lastOnlineAt,
  reason,
  className,
}: {
  status: WatcherBadgeStatus;
  /**
   * Why a `waiting` watcher is waiting, or why a `stopped` watcher stopped
   * for a restart. It picks the badge of a watcher that waits because it has
   * no settings or couldn't load them, and the tooltip.
   */
  reason?: string | null;
  /**
   * Most recent watcher heartbeat. When the badge is in an "unexpected
   * silence" state (`stale`), the tooltip leads with it so users can tell at
   * a glance how long the watcher has been silent, and without it the tooltip
   * says the watcher never checked in. For a watcher that stopped for a
   * restart, it sets the time the tooltip gives for when the watcher starts to
   * read as unresponsive.
   */
  lastOnlineAt?: Date | null;
  className?: string;
}) {
  const timeZone = useViewerTimeZone();
  const {
    label,
    Icon,
    className: variantClassName,
  } = watcherBadgeLook(status, reason);

  const badge = (
    <Badge className={cn(variantClassName, className)}>
      <Icon />
      {label}
    </Badge>
  );

  if (status === "waiting") {
    const { detail, sentence } = waitingTooltip(reason);
    return (
      <Tooltip>
        <TooltipTrigger asChild>{badge}</TooltipTrigger>
        <TooltipContent className="flex max-w-80 flex-col items-start gap-0.5">
          {detail ? <p className="break-all font-medium">{detail}</p> : null}
          <p>
            {sentence.map((part, index) =>
              typeof part === "string" ? (
                <Fragment key={index}>{part}</Fragment>
              ) : (
                <code className="font-mono" key={index}>
                  {part.code}
                </code>
              )
            )}
          </p>
        </TooltipContent>
      </Tooltip>
    );
  }

  if (status === "stopped" && isRestartStopReason(reason) && lastOnlineAt) {
    const unresponsiveAt = new Date(
      lastOnlineAt.getTime() + UPLOAD_REQUEST_REVERT_GRACE_MS
    );
    return (
      <Tooltip>
        <TooltipTrigger asChild>{badge}</TooltipTrigger>
        <TooltipContent className="max-w-80">
          {RESTART_STOP_LEAD[reason]} Shows as Unresponsive if it isn&apos;t
          back by {formatTime(unresponsiveAt, timeZone)}.
        </TooltipContent>
      </Tooltip>
    );
  }

  if (!TOOLTIP_STATUSES.has(status)) {
    return badge;
  }

  // Only a `registered` watcher past its time limit reads `stale` without ever
  // having sent a heartbeat.
  if (!lastOnlineAt) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>{badge}</TooltipTrigger>
        <TooltipContent className="flex max-w-80 flex-col items-start gap-0.5">
          <p className="font-medium">Never checked in</p>
          <p>
            The watcher was set up but hasn&apos;t sent its first check-in.
            Start the watcher service on the PC and check that it can reach Data
            Hub.
          </p>
        </TooltipContent>
      </Tooltip>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>{badge}</TooltipTrigger>
      <TooltipContent className="flex flex-col items-start gap-0.5">
        <p className="font-medium">
          Last online {formatRelativeTime(lastOnlineAt)}
        </p>
        <p>
          The watcher checks in with Data Hub once a minute. If it was just
          restarted, it can take up to a minute to show as online. Refresh the
          page to see the latest status.
        </p>
      </TooltipContent>
    </Tooltip>
  );
}
