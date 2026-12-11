import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Highlight } from "@/components/search/highlight";

function render(text: string, query: string): string {
  return renderToStaticMarkup(
    createElement(Highlight, { className: "hl", query, text })
  );
}

describe("Highlight", () => {
  it("marks every match regardless of case and keeps the text between", () => {
    expect(render("OD595_flat_od595", "od595")).toBe(
      '<mark class="hl">OD595</mark>_flat_<mark class="hl">od595</mark>'
    );
  });

  it("matches regex metacharacters literally", () => {
    expect(render("a.*jpg and abcjpg", ".*jpg")).toBe(
      'a<mark class="hl">.*jpg</mark> and abcjpg'
    );
  });

  it("marks back-to-back matches separately", () => {
    expect(render("aaaa", "aa")).toBe(
      '<mark class="hl">aa</mark><mark class="hl">aa</mark>'
    );
  });

  it("leaves the text alone for a blank query", () => {
    expect(render("plain", "  ")).toBe("plain");
  });
});
