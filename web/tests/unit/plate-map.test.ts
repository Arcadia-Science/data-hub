import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PlateMap } from "@/components/display/plate-map";
import {
  heatmapColor,
  plasmaColor,
} from "@/components/display/plate-map-values";
import { PlateMapWell } from "@/components/display/plate-map-well";
import { PlateMapGrid } from "@/components/runs/plate-map-grid";
import { TooltipProvider } from "@/components/ui/tooltip";

describe("plasmaColor", () => {
  it("runs from indigo to yellow and blends between the stops", () => {
    expect(plasmaColor(0)).toBe("rgb(13,8,135)");
    expect(plasmaColor(4 / 9)).toBe("rgb(189,55,134)");
    expect(plasmaColor(0.5)).toBe("rgb(203,71,121)");
    expect(plasmaColor(1)).toBe("rgb(240,249,33)");
  });

  it("holds the end colors outside 0 to 1", () => {
    expect(plasmaColor(-0.2)).toBe(plasmaColor(0));
    expect(plasmaColor(1.2)).toBe(plasmaColor(1));
  });
});

describe("heatmapColor", () => {
  it("places the value on the scale and keeps its text readable", () => {
    expect(heatmapColor(2, 2, 4)).toEqual([plasmaColor(0), "#fff"]);
    expect(heatmapColor(4, 2, 4)).toEqual([plasmaColor(1), "hsl(330 30% 15%)"]);
  });

  it("gives a plate of equal values the middle color", () => {
    expect(heatmapColor(3, 3, 3)).toEqual(["rgb(189,55,134)", "#fff"]);
  });
});

/** The opening tag of the well at `cell`, such as "0-2" for A3. */
function wellTag(html: string, cell: string): string {
  return (
    html.match(new RegExp(`<div[^>]*data-cell="${cell}"[^>]*>`))?.[0] ?? ""
  );
}

function render(range?: { max: number; min: number }): string {
  return renderToStaticMarkup(
    createElement(PlateMap, {
      cols: 12,
      range,
      renderWell: ({ col, row }) =>
        createElement(PlateMapWell, {
          background: plasmaColor((row * 12 + col) / 95),
          col,
          row,
        }),
      rows: 8,
    })
  );
}

describe("PlateMap", () => {
  // The run page's arrow keys look wells up by `data-cell`.
  it("marks each well with its row and column, in reading order", () => {
    const cells = [...render().matchAll(/data-cell="(\d+-\d+)"/g)].map(
      (match) => match[1]
    );
    expect(cells).toHaveLength(96);
    expect(cells.slice(0, 2)).toEqual(["0-0", "0-1"]);
    expect(cells.at(-1)).toBe("7-11");
  });

  it("places each well after the labels and fills it", () => {
    expect(wellTag(render(), "7-11")).toContain(
      'style="grid-row:9;grid-column:13;background-color:rgb(240,249,33)"'
    );
  });

  it("labels rows A to H and columns 1 to 12", () => {
    const labels = [...render().matchAll(/>([A-H]|\d+)<\/div>/g)].map(
      (match) => match[1]
    );
    expect(labels.join(" ")).toBe("1 2 3 4 5 6 7 8 9 10 11 12 A B C D E F G H");
  });

  it("draws the color bar only when it has a range to label", () => {
    expect(render({ max: 1.234_56, min: 0.5 })).toMatch(
      />1\.235<.*linear-gradient.*>0\.5</
    );
    expect(render()).not.toContain("linear-gradient");
  });
});

describe("PlateMapGrid", () => {
  const data = [
    { value: 0.5, well: "A1" },
    { value: null, well: "A2" },
    { value: "OVRFLW", well: "A3" },
  ];
  const renderGrid = (heatmap: boolean) =>
    renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(PlateMapGrid, { data, heatmap })
      )
    );

  it("colors only the wells that hold a number", () => {
    const html = renderGrid(true);
    expect(wellTag(html, "0-0")).toContain("background-color:rgb(189,55,134)");
    expect(wellTag(html, "0-1")).toContain("border-transparent");
    expect(wellTag(html, "0-2")).toContain("bg-muted/50");
    expect(html.match(/background-color/g)).toHaveLength(1);
  });

  it("draws no colors and no color bar when the heatmap is off", () => {
    const html = renderGrid(false);
    expect(wellTag(html, "0-0")).toContain("bg-muted/50");
    expect(html).not.toMatch(/background-color|linear-gradient/);
  });
});
