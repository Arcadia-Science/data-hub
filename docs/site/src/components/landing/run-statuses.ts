import { CircleCheck, CircleX, HardDrive, LoaderCircle } from "lucide-react";

/**
 * From `RUN_STATUS_META` in `web/lib/runs/run-status.ts` and in its order, with
 * the tooltips of
 * `web/components/instruments/runs-table/run-status-icon.tsx`. The app has more
 * statuses, which none of the example runs have.
 */
export const STATUSES = {
  failed: {
    className: "text-red-600 dark:text-red-400",
    Icon: CircleX,
    label: "Failed",
    describe: (files: number) => `${plural(files, "file")} failed`,
  },
  processing: {
    className: "text-sky-500 motion-safe:animate-spin",
    Icon: LoaderCircle,
    label: "Processing",
    describe: (files: number) => `${plural(files, "file")} processing`,
  },
  notUploaded: {
    className: "text-muted-foreground",
    Icon: HardDrive,
    label: "Not uploaded",
    describe: (files: number) =>
      `${files} of ${plural(files, "file")} only on the instrument PC`,
  },
  completed: {
    className: "text-green-600 dark:text-green-500",
    Icon: CircleCheck,
    label: "Completed",
    describe: (files: number) =>
      `${plural(files, "file")} processed successfully`,
  },
};

export type RunStatus = keyof typeof STATUSES;

export const RUN_STATUSES = Object.keys(STATUSES) as RunStatus[];

export function plural(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
