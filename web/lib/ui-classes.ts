// Class names shared by components that must look alike. They live in a plain
// module, not a "use client" one, so server components can import them as
// strings.

/**
 * Pads a table's first and last columns so text lines up with the table's
 * footer instead of touching its border. Pass it as the `Table` className.
 */
export const TABLE_EDGE_PADDING =
  "[&_td:first-child]:pl-4 [&_td:last-child]:pr-4 [&_th:first-child]:pl-4 [&_th:last-child]:pr-4";

// biome-ignore lint/performance/noBarrelFile: the docs site can import these colors only from the shared folder.
export {
  CODE_BADGE_COLORS,
  GREEN_BADGE_COLORS,
  PENDING_BADGE_COLORS,
  SLATE_BADGE_COLORS,
} from "@/components/display/badge-colors";

/**
 * Red status badges, such as Offline, Rejected, or a watcher event's error.
 * They pair with `GREEN_BADGE_COLORS`: dark mode uses the 900 fill with
 * near-white text.
 */
export const RED_BADGE_COLORS =
  "bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-100";

/** Amber status badges, such as a watcher rollout that is behind. */
export const AMBER_BADGE_COLORS =
  "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300";
