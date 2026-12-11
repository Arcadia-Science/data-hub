import { firstMatch } from "@/lib/search-match";

const ELLIPSIS = "…";

// When the cut moves to show a match, it keeps at least this many characters
// at the start and at the end, so neither end becomes unreadable.
const MIN_END_CHARS = 6;

// The share of the kept characters that goes to the start. The end gets more,
// because names in a series usually differ at the end.
const START_SHARE = 0.4;

/**
 * Shortens `text` to `maxChars` characters by cutting out the middle, so the
 * start and the end both stay. Runs in a series often share a long prefix and
 * differ only at the end, so cutting the end off makes them look the same.
 *
 * When `query` matches text that the cut would hide, the cut moves to show
 * it: the start grows to reach a match near the start, the end grows to reach
 * a match near the end, and a match deep in the middle is shown between two
 * ellipses.
 */
export function middleTruncate(
  text: string,
  maxChars: number,
  query = ""
): string {
  if (text.length <= maxChars) {
    return text;
  }
  const keep = maxChars - ELLIPSIS.length;
  if (keep < 2) {
    // Too narrow to keep both ends. The caller's own overflow clips it.
    return text;
  }

  let head = Math.floor(keep * START_SHARE);
  let tail = keep - head;
  const match = keep >= 2 * MIN_END_CHARS ? firstMatch(text, query) : null;
  const matchHidden =
    match !== null && match.end > head && match.start < text.length - tail;

  if (match && matchHidden) {
    if (match.end <= keep - MIN_END_CHARS) {
      head = match.end;
      tail = keep - head;
    } else if (text.length - match.start <= keep - MIN_END_CHARS) {
      tail = text.length - match.start;
      head = keep - tail;
    } else {
      const around = maxChars - 2 * ELLIPSIS.length - (match.end - match.start);
      if (around >= 2 * MIN_END_CHARS) {
        const start = Math.floor(around * START_SHARE);
        return (
          text.slice(0, start) +
          ELLIPSIS +
          text.slice(match.start, match.end) +
          ELLIPSIS +
          text.slice(text.length - (around - start))
        );
      }
      // The match is too long to fit between the two ends, so keep the ends.
    }
  }

  return text.slice(0, head) + ELLIPSIS + text.slice(text.length - tail);
}
