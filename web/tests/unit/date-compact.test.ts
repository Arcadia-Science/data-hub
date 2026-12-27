import { describe, expect, it } from "vitest";
import { formatDateCompact, formatDateTimeCompact } from "@/lib/date";

// Midday UTC keeps the calendar day the same in every time zone.
describe("formatDateCompact", () => {
  const now = new Date("2026-10-20T12:00:00Z");

  it("leaves out the year for a date in the current year", () => {
    expect(
      formatDateCompact(new Date("2026-10-07T12:00:00Z"), "UTC", now)
    ).toBe("Oct 7");
  });

  it("adds the year for a date in another year", () => {
    expect(
      formatDateCompact(new Date("2025-10-07T12:00:00Z"), "UTC", now)
    ).toBe("Oct 7, 2025");
  });
});

describe("formatDateTimeCompact", () => {
  const now = new Date("2026-10-20T12:00:00Z");
  const format = (iso: string, timeZone = "UTC") =>
    formatDateTimeCompact(new Date(iso), timeZone, now);

  it("leaves out the year for a date in the current year", () => {
    expect(format("2026-12-07T09:05:00Z")).toBe("Dec 7, 9:05 AM");
  });

  it("adds the year for a date in the next one, or an earlier one", () => {
    expect(format("2027-10-07T09:05:00Z")).toBe("Oct 7, 2027 9:05 AM");
    expect(format("2025-10-07T09:05:00Z")).toBe("Oct 7, 2025 9:05 AM");
  });

  it("goes by the year in the viewer's time zone", () => {
    const newYear = "2027-01-01T03:00:00Z";
    expect(format(newYear)).toBe("Jan 1, 2027 3:00 AM");
    expect(format(newYear, "America/New_York")).toBe("Dec 31, 10:00 PM");
  });
});
