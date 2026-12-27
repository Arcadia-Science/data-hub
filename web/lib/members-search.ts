/**
 * Whether a member matches the search on Settings → Members: every word of
 * the search appears in their name or email, ignoring case. An empty search
 * matches everyone.
 */
export function matchesMemberSearch(
  member: { email: string | null; name: string | null },
  search: string
): boolean {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const haystack = `${member.name ?? ""} ${member.email ?? ""}`.toLowerCase();
  return words.every((word) => haystack.includes(word));
}
