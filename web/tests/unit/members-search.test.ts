import { describe, expect, it } from "vitest";
import { matchesMemberSearch } from "@/lib/members-search";

const alice = { name: "Alice Zimmerman", email: "alice@example.com" };

describe("matchesMemberSearch", () => {
  it("matches everyone when the search is empty", () => {
    expect(matchesMemberSearch(alice, "")).toBe(true);
    expect(matchesMemberSearch(alice, "   ")).toBe(true);
  });

  it("matches part of the name or the email, ignoring case", () => {
    expect(matchesMemberSearch(alice, "zimm")).toBe(true);
    expect(matchesMemberSearch(alice, "ALICE@")).toBe(true);
    expect(matchesMemberSearch(alice, "bob")).toBe(false);
  });

  it("needs every word, in any order", () => {
    expect(matchesMemberSearch(alice, "zimmerman alice")).toBe(true);
    expect(matchesMemberSearch(alice, "alice young")).toBe(false);
  });

  it("matches a member with no name by email", () => {
    expect(
      matchesMemberSearch({ name: null, email: "carol@example.com" }, "carol")
    ).toBe(true);
  });
});
