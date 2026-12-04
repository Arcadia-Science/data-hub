import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Every `/api/v1` handler goes through `withApiRoute`
// (`web/lib/api/route-handler.ts`), which gives it the database time budget
// and turns "the database is unavailable, nothing was stored" into a 503. This
// fails when a route exports a handler any other way. A route that needs no
// database goes in EXEMPT, with the reason.
const V1_DIR = path.resolve(import.meta.dirname, "../../app/api/v1");

const METHODS = "GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS";
// Each line that declares and exports a handler, in any form. Every one must
// be exactly `export const GET = withApiRoute(`.
const DECLARED = new RegExp(
  `^export\\s+(?:async\\s+)?(?:const|let|var|function\\*?|class)\\s+(?:${METHODS})\\b.*$`,
  "gm"
);
const WRAPPED = new RegExp(`^export const (?:${METHODS}) = withApiRoute\\(`);
// Ways to export a handler without declaring it under its own name.
const INDIRECT = [
  new RegExp(`^export\\s*\\{[^}]*\\b(?:${METHODS})\\b`, "m"),
  /^export\s+(?:const|let|var)\s*[{[]/m,
  /^export\s*\*/m,
];

// Paths relative to `web/app/api/v1`.
const EXEMPT: Record<string, string> = {
  [path.join("openapi.json", "route.ts")]:
    "Serves the OpenAPI document built at build time; it never touches the database.",
};

const ROUTES = (readdirSync(V1_DIR, { recursive: true }) as string[])
  .filter((file) => path.basename(file) === "route.ts")
  .sort();

describe("/api/v1 route handlers", () => {
  it("finds the routes", () => {
    expect(ROUTES.length).toBeGreaterThanOrEqual(73);
    expect(ROUTES).toContain(path.join("instruments", "route.ts"));
    expect(ROUTES).toContain(path.join("feedback", "route.ts"));
  });

  it.each(ROUTES.filter((file) => !(file in EXEMPT)))(
    "%s wraps every handler in withApiRoute",
    (file) => {
      const source = readFileSync(path.join(V1_DIR, file), "utf8");
      const declared = source.match(DECLARED) ?? [];

      expect(declared.length).toBeGreaterThan(0);
      for (const line of declared) {
        expect(line).toMatch(WRAPPED);
      }
      for (const pattern of INDIRECT) {
        expect(source).not.toMatch(pattern);
      }
    }
  );

  it("exempts only routes that still exist", () => {
    for (const file of Object.keys(EXEMPT)) {
      expect(ROUTES).toContain(file);
    }
  });
});
