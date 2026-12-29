import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The docs site is a separate app that links to this folder, so its files can
// import only React and each other. `@/` points to a different folder in each
// app, and a package installed in `web/` can be missing from the docs site.
const DISPLAY_DIR = path.resolve(
  import.meta.dirname,
  "../../components/display"
);

const DISPLAY_FILES = (
  readdirSync(DISPLAY_DIR, { recursive: true }) as string[]
)
  .filter((file) => /\.tsx?$/.test(file))
  .sort();

// Matches `from "x"`, `import "x"`, `import("x")` and `require("x")`.
const IMPORT = /\b(?:from|import|require)\s*\(?\s*["']([^"']+)["']/g;

describe("files in web/components/display", () => {
  it("covers the shared components", () => {
    expect(DISPLAY_FILES).toContain("plate-map.tsx");
    expect(DISPLAY_FILES).toContain("qpcr-melting-sparkline.tsx");
  });

  it.each(DISPLAY_FILES)("%s imports only React and its siblings", (file) => {
    const source = readFileSync(path.join(DISPLAY_DIR, file), "utf8");
    const others = [...source.matchAll(IMPORT)]
      .map((match) => match[1] ?? "")
      .filter((name) => name !== "react" && !/^\.\/[^/]+$/.test(name));
    expect(others).toEqual([]);
  });
});
