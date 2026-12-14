// Escapes regex metacharacters so the query is matched literally — a filename
// query like `.*jpg` must match those characters, not act as a wildcard.
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Where the query first appears in the text, ignoring case, the same way
// `Highlight` finds what to mark. Null for a blank query or no match.
export function firstMatch(
  text: string,
  query: string
): { start: number; end: number } | null {
  const trimmed = query.trim();
  if (!trimmed) {
    return null;
  }
  const match = new RegExp(escapeRegExp(trimmed), "i").exec(text);
  return match
    ? { start: match.index, end: match.index + match[0].length }
    : null;
}
