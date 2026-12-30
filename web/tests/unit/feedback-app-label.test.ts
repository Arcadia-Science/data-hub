import { afterEach, describe, expect, it, vi } from "vitest";
import { feedback } from "@/lib/feedback";

describe("the Linear label on new reports", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("names the app in production", () => {
    vi.stubEnv("VERCEL_ENV", "production");
    expect(feedback.appLabel).toBe("app:data-hub");
  });

  // Staging is a custom environment, where Vercel sets "preview".
  it.each(["preview", "development", undefined])(
    "is left out when VERCEL_ENV is %s",
    (environment) => {
      vi.stubEnv("VERCEL_ENV", environment);
      expect(feedback.appLabel).toBeNull();
    }
  );
});
