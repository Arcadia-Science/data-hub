"use client";

import { useState } from "react";
import { cn } from "@/lib/cn";
import { PersonAvatar } from "./app-parts";
import { alice } from "./people";
import { type Run, tableRuns } from "./runs";

const filters = [
  { name: "All runs", matches: () => true },
  {
    name: "SpectraMax iD5",
    matches: (run: Run) => run.instrument === "SpectraMax iD5",
  },
  {
    name: `Ran by ${alice.name}`,
    matches: (run: Run) => run.ranBy === alice,
  },
  {
    name: "Osmotic stress panel",
    matches: (run: Run) => run.notebook === "Osmotic stress panel",
  },
];

/** Rebuilds `web/components/dashboard/runs-table.tsx`, with fewer columns. */
export function RunsTable() {
  const [selected, setSelected] = useState(0);
  const runs = tableRuns.filter(filters[selected].matches);

  return (
    <div className="app-theme flex min-w-0 flex-col gap-5 rounded-[28px] bg-fd-muted p-7 dark:bg-fd-card">
      <h3 className="font-medium text-[22px] leading-[1.3] tracking-[-0.03em]">
        Instrument runs
      </h3>
      <div className="flex flex-wrap gap-2">
        {filters.map(({ name }, index) => (
          <button
            aria-pressed={index === selected}
            className={cn(
              "min-h-11 cursor-pointer rounded-[10px] border px-4 font-medium text-[14.5px]",
              index === selected
                ? "bg-primary text-primary-foreground"
                : "bg-background dark:bg-muted"
            )}
            key={name}
            onClick={() => setSelected(index)}
            type="button"
          >
            {name}
          </button>
        ))}
      </div>
      <p className="sr-only" role="status">
        Showing {runs.length} of {tableRuns.length} runs
      </p>
      {/* Filtering doesn't move the page, because this box keeps its size. Its
          height fits the header (2.75rem + 1px) and six runs (1.75rem + 27px
          each), and its width fits the longest cells. Both are set inside the
          scrolling box, which leaves room for a scrollbar below them. */}
      <div className="relative scroll-mt-24 overflow-x-auto rounded-xl border bg-background dark:bg-muted">
        <div className="min-h-[calc(13.25rem+163px)]">
          <table className="w-full min-w-[calc(25.6rem+187px)] border-separate border-spacing-0 whitespace-nowrap text-left text-sm [&_td]:border-b [&_td]:px-3 [&_td]:py-[13px] [&_th]:border-b [&_th]:px-3 [&_th]:py-3 [&_th]:font-medium">
            <thead>
              <tr>
                <th className="w-[34%]" scope="col">
                  Instrument
                </th>
                <th className="w-[32%]" scope="col">
                  Run ID
                </th>
                <th className="w-[12%]" scope="col">
                  Ran By
                </th>
                <th className="w-[22%]" scope="col">
                  Lab Notebook
                </th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => (
                <tr className="moving:animate-landing-rise" key={run.id}>
                  <th scope="row">{run.instrument}</th>
                  <td className="font-mono text-[13px]">{run.id}</td>
                  <td>
                    <span aria-hidden="true">
                      <PersonAvatar
                        className="size-7 text-[11px]"
                        person={run.ranBy}
                      />
                    </span>
                    <span className="sr-only">{run.ranBy.name}</span>
                  </td>
                  <td>{run.notebook}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
