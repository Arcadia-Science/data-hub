import { describe, expect, it } from "vitest";
import { middleTruncate } from "@/lib/middle-truncate";
import { firstMatch } from "@/lib/search-match";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz";

describe("middleTruncate", () => {
  it("leaves a name that fits alone", () => {
    expect(middleTruncate(ALPHABET, 26)).toBe(ALPHABET);
  });

  it("cuts from the middle, keeping the start and the end", () => {
    expect(middleTruncate(ALPHABET, 11)).toBe("abcd…uvwxyz");
  });

  it("keeps names in a series apart when only their ends differ", () => {
    const prefix =
      "20261112_saransh_growthcurvemethod_SCD-Leu_Binders_480s_shake_between_reads_";
    const final = middleTruncate(`${prefix}final`, 40);
    const midway = middleTruncate(`${prefix}midway2`, 40);

    expect(final).toHaveLength(40);
    expect(final.endsWith("final")).toBe(true);
    expect(midway.endsWith("midway2")).toBe(true);
    expect(final).not.toBe(midway);
  });

  it("keeps files in a series apart around a match in the middle", () => {
    const prefix =
      "20261112_saransh_growthcurvemethod_SCD-Leu_Binders_480s_shake_between_reads_";
    const final = middleTruncate(
      `${prefix}final_raw_well_data.csv`,
      43,
      "binders"
    );
    const midway = middleTruncate(
      `${prefix}midway2_raw_well_data.csv`,
      43,
      "binders"
    );

    expect(final).toContain("…Binders…");
    expect(final).not.toBe(midway);
  });

  it("grows the start to show a match near the start", () => {
    expect(middleTruncate(ALPHABET, 21, "lmn")).toBe("abcdefghijklmn…uvwxyz");
  });

  it("grows the end to show a match near the end", () => {
    expect(middleTruncate(ALPHABET, 21, "nop")).toBe("abcdefg…nopqrstuvwxyz");
  });

  it("shows a match deep in the middle between two ellipses", () => {
    const text = `${"p".repeat(30)}needle${"s".repeat(30)}`;
    expect(middleTruncate(text, 26, "NEEDLE")).toBe(
      "ppppppp…needle…sssssssssss"
    );
  });

  it("keeps both ends when the match is too long to fit between them", () => {
    const text = `${"p".repeat(30)}needle${"s".repeat(30)}`;
    expect(middleTruncate(text, 20, "ppneedless")).toBe("ppppppp…ssssssssssss");
  });

  it("leaves a match that's already showing where it is", () => {
    expect(middleTruncate(ALPHABET, 11, "bcd")).toBe("abcd…uvwxyz");
    expect(middleTruncate(ALPHABET, 11, "xyz")).toBe("abcd…uvwxyz");
  });

  it("returns the name whole when there's no room to keep both ends", () => {
    expect(middleTruncate(ALPHABET, 2)).toBe(ALPHABET);
  });
});

describe("firstMatch", () => {
  it("finds the first match regardless of case", () => {
    expect(firstMatch("OD595_flat_od595", "od595")).toEqual({
      start: 0,
      end: 5,
    });
  });

  it("matches regex metacharacters literally", () => {
    expect(firstMatch("abcjpg a.*jpg", ".*jpg")).toEqual({ start: 8, end: 13 });
  });

  it("finds nothing for a blank query", () => {
    expect(firstMatch("plain", "  ")).toBeNull();
  });
});
