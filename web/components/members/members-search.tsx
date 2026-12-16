"use client";

import { Search } from "lucide-react";
import { parseAsString, useQueryState } from "nuqs";
import { Input } from "@/components/ui/input";

/**
 * The members search in the URL (`?q=`), shared by the search box in the page
 * header and the list below it. Typing replaces the history entry, so Back
 * leaves the page instead of undoing each keystroke.
 */
export function useMembersSearch() {
  return useQueryState(
    "q",
    parseAsString.withDefault("").withOptions({ throttleMs: 300 })
  );
}

/** The search box in the Members page header. */
export function MembersSearch() {
  const [search, setSearch] = useMembersSearch();
  return (
    <div className="relative w-70 max-w-full">
      <Search
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        aria-label="Search members"
        className="pl-9"
        onChange={(event) => setSearch(event.target.value)}
        placeholder="Search by name or email"
        type="search"
        value={search}
      />
    </div>
  );
}
