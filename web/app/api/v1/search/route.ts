import type { NextRequest } from "next/server";
import {
  searchResultBucket,
  surfaceEvent,
  trackEvent,
} from "@/lib/analytics/track";
import { authorize } from "@/lib/api/auth";
import { withApiRoute } from "@/lib/api/route-handler";
import { globalSearch, type SearchScope } from "@/lib/api/search";

// ---------------------------------------------------------------------------
// GET /api/v1/search?q=…&scope=all|runs|lab_notebooks|files|instruments|users|comments
//
// Cross-entity global search powering the ⌘K palette. Returns grouped,
// relevance-ordered matches over runs, lab notebooks, files, instruments,
// users, and comments. A pasted notebook link returns only that page's
// notebook. There is no row-level scoping in Data Hub, so any caller with
// `runs:read` sees the same set the rest of the app exposes — including
// workspace member names and emails under the Users scope (intentional;
// mirrors the members directory / attributor picker).
// ---------------------------------------------------------------------------

const VALID_SCOPES: ReadonlySet<SearchScope> = new Set([
  "all",
  "runs",
  "lab_notebooks",
  "files",
  "instruments",
  "users",
  "comments",
]);

function parseScope(raw: string | null): SearchScope {
  return raw && VALID_SCOPES.has(raw as SearchScope)
    ? (raw as SearchScope)
    : "all";
}

export const GET = withApiRoute(async (request: NextRequest) => {
  const authResult = await authorize(request, "runs:read");
  if (authResult instanceof Response) {
    return authResult;
  }

  const { searchParams } = request.nextUrl;
  const query = searchParams.get("q") ?? "";
  const scope = parseScope(searchParams.get("scope"));

  // The builder itself returns an empty result below the minimum length, so
  // the guard here just avoids the DB round-trip for 0–1 char queries.
  const result = await globalSearch({ query, scope });

  trackEvent("search_performed", {
    ...surfaceEvent(authResult),
    scope,
    result_bucket: searchResultBucket(result.counts.total),
  });

  return Response.json(result);
});
