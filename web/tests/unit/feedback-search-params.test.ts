import { createLoader, createSerializer } from "nuqs/server";
import { describe, expect, it } from "vitest";
import { feedbackSearchParams } from "@/lib/search-params";

const load = createLoader(feedbackSearchParams);

describe("feedbackSearchParams", () => {
  it("starts on the first page of open reports, with no report open", () => {
    expect(load("")).toEqual({ item: null, page: 1, status: "open" });
  });

  it("reads the tabs of older links as Closed", () => {
    for (const status of ["closed", "resolved", "declined"]) {
      expect(load(`?status=${status}`).status).toBe("closed");
    }
    expect(load("?status=anything").status).toBe("open");
  });

  it("never reads a page before the first", () => {
    for (const page of ["0", "-3", "abc", ""]) {
      expect(load(`?page=${page}`).page).toBe(1);
    }
    expect(load("?page=4").page).toBe(4);
  });

  it("leaves the defaults out of a link", () => {
    const serialize = createSerializer(feedbackSearchParams);
    expect(
      serialize("/settings/feedback", { item: "a", page: 1, status: "open" })
    ).toBe("/settings/feedback?item=a");
    expect(
      serialize("/settings/feedback", { item: "a", page: 2, status: "closed" })
    ).toBe("/settings/feedback?status=closed&page=2&item=a");
  });
});
