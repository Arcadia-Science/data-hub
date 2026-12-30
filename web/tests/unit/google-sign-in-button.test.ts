import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const search = vi.hoisted(() => ({ value: "" }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(search.value),
}));

import { GoogleSignInButton } from "@/components/auth/google-sign-in-button";

function render(query: string): string {
  search.value = query;
  return renderToStaticMarkup(
    createElement(GoogleSignInButton, { signInAction: () => Promise.resolve() })
  );
}

const CHOOSE_ACCOUNT_INPUT = /<input[^>]*name="prompt"[^>]*>/;

describe("GoogleSignInButton", () => {
  it("asks Google which account to use after a refusal", () => {
    const [input] = render("error=account_not_allowed").match(
      CHOOSE_ACCOUNT_INPUT
    ) ?? [""];
    expect(input).toContain('value="select_account"');
  });

  it("lets Google decide on a first attempt and after other errors", () => {
    for (const query of ["", "error=access_denied"]) {
      expect(render(query)).not.toMatch(CHOOSE_ACCOUNT_INPUT);
    }
  });
});
