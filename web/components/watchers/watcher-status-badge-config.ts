import {
  Clock,
  FileWarning,
  FolderX,
  type LucideIcon,
  Power,
  Radio,
  SlidersHorizontal,
  Unplug,
  WifiOff,
} from "lucide-react";
import {
  type EffectiveStatus,
  isNoSettingsReason,
  isSettingsUnavailableReason,
} from "@/lib/api/watcher-status";
import { GREEN_BADGE_COLORS, RED_BADGE_COLORS } from "@/lib/ui-classes";

/**
 * Every status the watcher badge can render: the per-watcher state on the
 * watchers table and the watcher page's header, and `deregistered` for a past
 * watcher. The instrument's own badge, for scientists, is `InstrumentBadge`.
 *
 * `watching` reads "Online" and `stale` reads "Unresponsive", since the badge
 * knows why a watcher is silent.
 */
export type WatcherBadgeStatus = EffectiveStatus | "deregistered";

/**
 * What the watcher badge looks like and says, kept apart from the component so
 * a test can read it without rendering.
 */
export interface WatcherBadgeLook {
  className: string;
  Icon: LucideIcon;
  label: string;
}

// The badge's default variant sets a blue fill for dark mode, and `bg-muted`
// alone doesn't replace that one, so the dark fill is set here as well. It is
// the neutral dark fill of the instrument badge's Restarting and Connecting.
const MUTED_FILLED_CLASSNAME =
  "bg-muted text-muted-foreground dark:bg-slate-950 dark:text-slate-300";

const WARNING_CLASSNAME =
  "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300";

const MUTED_NEUTRAL_CLASSNAME =
  "bg-slate-100 text-slate-700 dark:bg-slate-950 dark:text-slate-300";

const STATUS_LOOKS: Record<WatcherBadgeStatus, WatcherBadgeLook> = {
  deregistered: {
    label: "Deregistered",
    Icon: Unplug,
    className: MUTED_NEUTRAL_CLASSNAME,
  },
  watching: { label: "Online", Icon: Radio, className: GREEN_BADGE_COLORS },
  stale: {
    label: "Unresponsive",
    Icon: WifiOff,
    className: RED_BADGE_COLORS,
  },
  // Distinct from `stale`: someone (or the host) shut the watcher down
  // gracefully, so it's expected to be silent and shouldn't read as an alarm.
  // A stop for a restart turns `stale` if the watcher isn't back in time, and
  // its tooltip says when.
  stopped: { label: "Stopped", Icon: Power, className: MUTED_FILLED_CLASSNAME },
  // Running and heartbeating, but the watch folder is missing, so nothing is
  // being watched. The watcher keeps checking for the folder and for config
  // changes from Data Hub. A watcher that waits because it has no settings, or
  // couldn't load them, reads `NO_SETTINGS_LOOK` or `SETTINGS_UNAVAILABLE_LOOK`
  // instead.
  waiting: {
    label: "Waiting: folder not found",
    Icon: FolderX,
    className: WARNING_CLASSNAME,
  },
  // Registered but hasn't sent its first heartbeat yet. It turns `stale` if
  // none arrives in time (see `FIRST_CHECK_IN_GRACE_MS`).
  registered: {
    label: "Registered",
    Icon: Clock,
    className: MUTED_NEUTRAL_CLASSNAME,
  },
};

// Running and heartbeating, but with no settings on the PC or in Data Hub
// (watcher 1.5.0 and later), so there is no folder to watch. Only a revision
// sent with `data-hub-watcher config edit` on the PC ends the wait.
const NO_SETTINGS_LOOK: WatcherBadgeLook = {
  label: "Waiting: no settings",
  Icon: SlidersHorizontal,
  className: WARNING_CLASSNAME,
};

// Running and heartbeating, but it couldn't load the settings it has on the PC
// or in Data Hub (watcher 1.5.0 and later). It tries again at each heartbeat.
const SETTINGS_UNAVAILABLE_LOOK: WatcherBadgeLook = {
  label: "Waiting: settings not loaded",
  Icon: FileWarning,
  className: WARNING_CLASSNAME,
};

/** The badge for *status*, and for a `waiting` watcher its *reason*. */
export function watcherBadgeLook(
  status: WatcherBadgeStatus,
  reason: string | null | undefined
): WatcherBadgeLook {
  if (status === "waiting" && isNoSettingsReason(reason)) {
    return NO_SETTINGS_LOOK;
  }
  if (status === "waiting" && isSettingsUnavailableReason(reason)) {
    return SETTINGS_UNAVAILABLE_LOOK;
  }
  return STATUS_LOOKS[status];
}

/** A piece of a tooltip sentence. `code` is a command. */
export type WaitingTooltipPart = string | { code: string };

export interface WaitingTooltip {
  /** The watcher's own words for the problem, or null when it gave none. */
  detail: string | null;
  sentence: WaitingTooltipPart[];
}

/**
 * The tooltip of a `waiting` badge. A watcher with no settings sends the code
 * `no_settings`, and one that couldn't load them `settings_unavailable`, which
 * the tooltip turns into what to do. Any other reason is the watcher's own
 * words about its folder, shown above the sentence.
 */
export function waitingTooltip(
  reason: string | null | undefined
): WaitingTooltip {
  if (isNoSettingsReason(reason)) {
    return {
      detail: null,
      sentence: [
        "The watcher is running but has no settings yet. Run ",
        { code: "data-hub-watcher config edit" },
        " on the instrument PC to set them.",
      ],
    };
  }
  if (isSettingsUnavailableReason(reason)) {
    return {
      detail: null,
      sentence: [
        "The watcher is running but couldn't load its settings. It tries again at each check-in. If this lasts, see the watcher's log on the instrument PC.",
      ],
    };
  }
  return {
    detail: reason ? reason : null,
    sentence: [
      "The watcher is running but can't find its watch folder. Fix the folder on the PC, or change it on the watcher's Settings tab.",
    ],
  };
}
