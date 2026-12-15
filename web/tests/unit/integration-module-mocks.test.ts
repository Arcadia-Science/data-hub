import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The integration suite turns off `isolate` (vitest.integration.config.ts), so
// its files share one module cache and Vitest does not undo a module mock when
// a file ends. A `vi.mock` in one file would reach every file that runs after
// it. This fails when an integration file mocks a module.
const INTEGRATION_DIR = path.resolve(import.meta.dirname, "../integration");

const INTEGRATION_FILES = (
  readdirSync(INTEGRATION_DIR, { recursive: true }) as string[]
)
  .filter((file) => file.endsWith(".ts"))
  .sort();

const MODULE_MOCK = /\bvi\s*\.\s*(mock|doMock)\s*\(/;

describe("integration test files", () => {
  it("covers the integration suite", () => {
    expect(INTEGRATION_FILES.length).toBeGreaterThanOrEqual(60);
    expect(INTEGRATION_FILES).toContain("reprocess-queue.test.ts");
  });

  it("mock no modules", () => {
    const mocking = INTEGRATION_FILES.filter((file) =>
      MODULE_MOCK.test(readFileSync(path.join(INTEGRATION_DIR, file), "utf8"))
    );
    expect(mocking).toEqual([]);
  });
});
