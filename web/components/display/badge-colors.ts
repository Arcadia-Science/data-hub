// The badge and status colors that the docs site can use too. Colors that only
// the app needs stay in `lib/instrument-colors.ts` and `lib/ui-classes.ts`.

export const MEASUREMENT_TYPE_COLORS: Record<string, string> = {
  Kinetic: "bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-300",
  Endpoint: "bg-teal-100 text-teal-600 dark:bg-teal-900 dark:text-teal-400",
  Spectrum: "bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300",
  "Well Scan":
    "bg-purple-100 text-purple-700 dark:bg-purple-950 dark:text-purple-300",
};

export const MEASUREMENT_MODE_COLORS: Record<string, string> = {
  Absorbance:
    "bg-orange-100 text-orange-700 dark:bg-orange-950 dark:text-orange-300",
  Fluorescence:
    "bg-green-100 text-green-700 dark:bg-green-950 dark:text-green-300",
  // Violet matches the gel doc's Chemiluminescence badge.
  Luminescence:
    "bg-violet-100 text-violet-700 dark:bg-violet-950 dark:text-violet-300",
};

export const WAVELENGTH_COLOR_CYCLE = [
  "bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-300",
  "bg-teal-100 text-teal-700 dark:bg-teal-950 dark:text-teal-300",
  "bg-indigo-100 text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300",
  "bg-rose-100 text-rose-700 dark:bg-rose-950 dark:text-rose-300",
  "bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300",
  "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300",
  "bg-fuchsia-100 text-fuchsia-700 dark:bg-fuchsia-950 dark:text-fuchsia-300",
  "bg-cyan-100 text-cyan-700 dark:bg-cyan-950 dark:text-cyan-300",
] as const;

/** The type badge of a raw or processed file. */
export const FILE_CATEGORY_COLORS: Record<string, string> = {
  raw: "bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-300",
  processed:
    "bg-purple-100 text-purple-700 dark:bg-purple-950 dark:text-purple-300",
};

/** The icon and text of a file's Completed status, which has no badge fill. */
export const COMPLETED_STATUS_COLORS = "text-green-700 dark:text-green-500";

/**
 * Green status badges, such as Online, Applied, or a watcher event's success.
 * Dark mode uses the 900 fill, which is about as light as the file pattern
 * badge, with near-white text.
 */
export const GREEN_BADGE_COLORS =
  "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-100";

/** Neutral status badges, such as an instrument that is Connecting. */
export const SLATE_BADGE_COLORS =
  "bg-slate-100 text-slate-700 dark:bg-slate-950 dark:text-slate-300";

/** The Pending badge of an instrument an admin has not confirmed yet. */
export const PENDING_BADGE_COLORS =
  "bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300";

/**
 * The gray of the file pattern badges. Small labels such as "Deleted" and the
 * Add filter count use it too, so they read as the same kind of badge.
 */
export const CODE_BADGE_COLORS =
  "bg-slate-200 text-slate-800 dark:bg-slate-700 dark:text-slate-100";
