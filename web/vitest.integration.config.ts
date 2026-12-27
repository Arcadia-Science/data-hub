import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/integration/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // Files run one at a time: they share one database, which every test
    // truncates, and the stubs that global setup starts.
    fileParallelism: false,
    // Files also share one module cache, so the app's modules load once for
    // the run instead of once per file. A `vi.mock` would then reach every
    // file that runs after it, so this suite mocks no modules
    // (tests/unit/integration-module-mocks.test.ts checks). Spies are
    // restored after each file.
    isolate: false,
    globalSetup: "tests/integration/global-setup.ts",
  },
  resolve: {
    alias: { "@": path.resolve(import.meta.dirname, ".") },
  },
});
