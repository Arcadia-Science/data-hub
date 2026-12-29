import {
  startOfDay,
  startOfMonth,
  startOfWeek,
  subDays,
  subWeeks,
} from "date-fns";
import { formatInTimeZone, fromZonedTime, toZonedTime } from "date-fns-tz";

/** Cookie name for the viewer's IANA timezone (writable from the browser). */
export const TIMEZONE_COOKIE_NAME = "timezone";

/** One year — timezone rarely changes, and we re-sync on mismatch. */
export const TIMEZONE_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

/**
 * IANA timezone of the current runtime (e.g. `"America/New_York"`). In a client
 * component this is the browser's zone on the client but the server's zone
 * (usually UTC) while rendering on the server, so use it only for work that
 * runs after hydration, such as event handlers. Display code should use the
 * viewer's zone from `useViewerTimeZone()` instead.
 */
export function getBrowserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * True when `tz` is a real IANA zone `Intl` accepts. Rejects empty strings and
 * garbage cookie values so we never pass an invalid zone into date-fns-tz.
 */
export function isValidTimeZone(tz: string): boolean {
  if (!tz || tz.length > 64) {
    return false;
  }
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * UTC ISO string for 00:00:00.000 of the calendar day containing `now` in
 * `timeZone`. Inject `now` in tests to pin the clock.
 */
export function startOfTodayISO(
  timeZone: string,
  now: Date = new Date()
): string {
  const dateStr = formatInTimeZone(now, timeZone, "yyyy-MM-dd");
  return fromZonedTime(`${dateStr}T00:00:00.000`, timeZone).toISOString();
}

/**
 * UTC ISO string for 00:00:00.000 of the calendar day before `now` in
 * `timeZone`.
 */
export function startOfYesterdayISO(
  timeZone: string,
  now: Date = new Date()
): string {
  const zoned = toZonedTime(now, timeZone);
  return fromZonedTime(startOfDay(subDays(zoned, 1)), timeZone).toISOString();
}

/**
 * UTC ISO string for Monday 00:00:00.000 of the calendar week containing `now`
 * in `timeZone` (ISO week, Monday start). Inject `now` in tests to pin the clock.
 */
export function startOfWeekISO(
  timeZone: string,
  now: Date = new Date()
): string {
  const zoned = toZonedTime(now, timeZone);
  const weekStart = startOfWeek(zoned, { weekStartsOn: 1 });
  return fromZonedTime(weekStart, timeZone).toISOString();
}

/**
 * UTC ISO string for Monday 00:00:00.000 of the previous calendar week in
 * `timeZone`.
 */
export function startOfLastWeekISO(
  timeZone: string,
  now: Date = new Date()
): string {
  const zoned = toZonedTime(now, timeZone);
  const thisMonday = startOfWeek(zoned, { weekStartsOn: 1 });
  return fromZonedTime(subWeeks(thisMonday, 1), timeZone).toISOString();
}

/**
 * UTC ISO string for Sunday 00:00:00.000 of the previous calendar week in
 * `timeZone`. Pair with `startOfLastWeekISO` as `date_to` when the API
 * advances the end by one day (yielding this Monday exclusive).
 */
export function startOfLastWeekEndDayISO(
  timeZone: string,
  now: Date = new Date()
): string {
  const zoned = toZonedTime(now, timeZone);
  const thisMonday = startOfWeek(zoned, { weekStartsOn: 1 });
  return fromZonedTime(
    startOfDay(subDays(thisMonday, 1)),
    timeZone
  ).toISOString();
}

/**
 * UTC ISO string for 00:00:00.000 on the 1st of the calendar month containing
 * `now` in `timeZone`.
 */
export function startOfMonthISO(
  timeZone: string,
  now: Date = new Date()
): string {
  const zoned = toZonedTime(now, timeZone);
  return fromZonedTime(startOfMonth(zoned), timeZone).toISOString();
}

/**
 * The calendar day `dateStr` (`"yyyy-MM-dd"`) in `timeZone`, from its first
 * moment to the start of the next day. A day still in progress ends at `now`
 * instead, so the window never reaches into the future.
 */
export function dayWindow(
  dateStr: string,
  timeZone: string,
  now: Date = new Date()
): { start: Date; end: Date } {
  const start = fromZonedTime(`${dateStr}T00:00:00.000`, timeZone);
  // Add the day to the date string, not the instant, so a 23 or 25 hour day
  // around a clock change still ends at the next local midnight.
  const next = new Date(`${dateStr}T00:00:00.000Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  const nextDay = next.toISOString().slice(0, 10);
  const endOfDay = fromZonedTime(`${nextDay}T00:00:00.000`, timeZone);
  return { start, end: endOfDay.getTime() > now.getTime() ? now : endOfDay };
}

/** Calendar day of `date` in `timeZone` as `"yyyy-MM-dd"`. */
export function calendarDayKey(date: Date, timeZone: string): string {
  return formatInTimeZone(date, timeZone, "yyyy-MM-dd");
}

/**
 * Section heading for a calendar-day bucket. Today and yesterday stay
 * relative so the newest sections scan quickly; older days use the weekday
 * form (`Tuesday · Sep 16`, uppercased in CSS).
 */
export function formatDayHeading(
  dayKey: string,
  timeZone: string,
  now: Date = new Date(),
  options?: { yearIfNotCurrent?: boolean }
): string {
  if (dayKey === calendarDayKey(now, timeZone)) {
    return "Today";
  }
  if (
    dayKey ===
    calendarDayKey(new Date(startOfYesterdayISO(timeZone, now)), timeZone)
  ) {
    return "Yesterday";
  }
  // Noon on that local day avoids DST start/end edges that midnight can hit.
  const midday = fromZonedTime(`${dayKey}T12:00:00.000`, timeZone);
  const currentYear = calendarDayKey(now, timeZone).slice(0, 4);
  const pattern =
    options?.yearIfNotCurrent && dayKey.slice(0, 4) !== currentYear
      ? "EEEE · MMM d, yyyy"
      : "EEEE · MMM d";
  return formatInTimeZone(midday, timeZone, pattern);
}

// Formatters take the zone explicitly: the runtime zone is UTC on the server
// and local in the browser, so a component rendering on both would mismatch.
// Pass `useViewerTimeZone()` in client code, `getViewerTimeZone()` on the server.

/** Formats a date as a 12-hour time string, e.g. `"2:30 PM"`. */
export function formatTime(date: Date, timeZone: string): string {
  return formatInTimeZone(date, timeZone, "h:mm a");
}

/** Formats a date as `"MMM d, yyyy"`, e.g. `"Jan 5, 2025"`. */
export function formatDate(date: Date, timeZone: string): string {
  return formatInTimeZone(date, timeZone, "MMM d, yyyy");
}

/**
 * Formats a date as `"MMM d"` in the current year and `"MMM d, yyyy"` in any
 * other, e.g. `"Oct 7"`. Inject `now` in tests to pin the clock.
 */
export function formatDateCompact(
  date: Date,
  timeZone: string,
  now: Date = new Date()
): string {
  const sameYear =
    formatInTimeZone(date, timeZone, "yyyy") ===
    formatInTimeZone(now, timeZone, "yyyy");
  return formatInTimeZone(date, timeZone, sameYear ? "MMM d" : "MMM d, yyyy");
}

/** Formats a date as `"d MMMM yyyy"`, e.g. `"12 March 2026"`. */
export function formatDateLong(date: Date, timeZone: string): string {
  return formatInTimeZone(date, timeZone, "d MMMM yyyy");
}

/** Formats a date as `"MMM d, yyyy h:mm a"`, e.g. `"Jan 5, 2025 2:30 PM"`. */
export function formatDateTime(date: Date, timeZone: string): string {
  return formatInTimeZone(date, timeZone, "MMM d, yyyy h:mm a");
}

/** Formats a date as `"MMM d, h:mm a"`, e.g. `"Jun 26, 9:13 AM"`. */
export function formatDateTimeShort(date: Date, timeZone: string): string {
  return formatInTimeZone(date, timeZone, "MMM d, h:mm a");
}

/**
 * `formatDateTimeShort` in the current year and `formatDateTime` in any other,
 * for a date that can be far from today, e.g. `"Jun 26, 9:13 AM"` or
 * `"Jun 26, 2027 9:13 AM"`. Inject `now` in tests to pin the clock.
 */
export function formatDateTimeCompact(
  date: Date,
  timeZone: string,
  now: Date = new Date()
): string {
  const yearOf = (day: Date) => formatInTimeZone(day, timeZone, "yyyy");
  return yearOf(date) === yearOf(now)
    ? formatDateTimeShort(date, timeZone)
    : formatDateTime(date, timeZone);
}

/** Returns the date as a `"yyyy-MM-dd"` string for HTML date inputs. */
export function toDateInputValue(date: Date, timeZone: string): string {
  return formatInTimeZone(date, timeZone, "yyyy-MM-dd");
}

/** Returns today's date as a `"yyyy-MM-dd"` string in `timeZone`. */
export function todayDateString(
  timeZone: string,
  now: Date = new Date()
): string {
  return toDateInputValue(now, timeZone);
}

/**
 * Formats a date range as `"MMM d – MMM d, yyyy"` when both ends share a year,
 * otherwise `"MMM d, yyyy – MMM d, yyyy"`.
 */
export function formatDateRange(
  from: Date,
  to: Date,
  timeZone: string
): string {
  const fromYear = formatInTimeZone(from, timeZone, "yyyy");
  const toYear = formatInTimeZone(to, timeZone, "yyyy");
  if (fromYear === toYear) {
    return `${formatInTimeZone(from, timeZone, "MMM d")} – ${formatInTimeZone(
      to,
      timeZone,
      "MMM d, yyyy"
    )}`;
  }
  return `${formatDate(from, timeZone)} – ${formatDate(to, timeZone)}`;
}
