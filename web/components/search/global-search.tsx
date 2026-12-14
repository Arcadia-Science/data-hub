"use client";

import { Command as CommandPrimitive } from "cmdk";
import {
  Clock,
  ExternalLink,
  Loader2,
  SearchIcon,
  SearchX,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import {
  SearchCommentRow,
  SearchFileRow,
  SearchInstrumentRow,
  SearchNotebookRow,
  SearchRunRow,
  SearchUserRow,
} from "@/components/search/search-result-item";
import { useRecentSearches } from "@/components/search/use-recent-searches";
import { Button } from "@/components/ui/button";
import {
  CommandGroup,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import type {
  GlobalSearchResult,
  SearchCommentResult,
  SearchFileResult,
  SearchInstrumentResult,
  SearchNotebookResult,
  SearchRunResult,
  SearchScope,
  SearchUserResult,
} from "@/lib/api/search";
import { runCommentHref } from "@/lib/comment-hash";
import { applySamePageCommentHash } from "@/lib/comment-hash-nav";
import { isPlainLeftClick } from "@/lib/plain-click";
import { ALL_TAB_PER_GROUP, MIN_QUERY_LENGTH } from "@/lib/search-constants";
import { cn } from "@/lib/utils";

const DEBOUNCE_MS = 200;

const SCOPE_TABS: { id: SearchScope; label: string }[] = [
  { id: "all", label: "All" },
  { id: "runs", label: "Runs" },
  { id: "lab_notebooks", label: "Lab Notebooks" },
  { id: "files", label: "Files" },
  { id: "instruments", label: "Instruments" },
  { id: "users", label: "Users" },
  { id: "comments", label: "Comments" },
];

const EMPTY_RESULT: GlobalSearchResult = {
  runs: [],
  lab_notebooks: [],
  files: [],
  instruments: [],
  users: [],
  comments: [],
  counts: {
    runs: 0,
    lab_notebooks: 0,
    files: 0,
    instruments: 0,
    users: 0,
    comments: 0,
    total: 0,
  },
};

function runHref(run: SearchRunResult): string {
  return `/instruments/${run.instrumentId}/runs/${encodeURIComponent(run.runId)}`;
}

function notebookHref(notebook: SearchNotebookResult): string {
  return `/lab-notebooks/${encodeURIComponent(notebook.id)}`;
}

// Files have no standalone page, so deep-link to the parent run and pre-fill
// the run-detail files search (which already filters + highlights that table).
function fileHref(file: SearchFileResult): string {
  return `/instruments/${file.instrumentId}/runs/${encodeURIComponent(
    file.runId
  )}?files_search=${encodeURIComponent(file.filename)}`;
}

function instrumentHref(instrument: SearchInstrumentResult): string {
  return `/instruments/${instrument.id}`;
}

function userHref(user: SearchUserResult): string {
  return `/users/${user.id}`;
}

function commentHref(comment: SearchCommentResult): string {
  return runCommentHref(comment.instrumentId, comment.runId, comment.id);
}

// A result is a real link so Cmd/Ctrl-click and middle-click open it in a new
// tab, and the browser's link menu works. The link fills the item, apart from
// an optional `action` after it, and keyboard focus stays on the search
// input, so the link is not a tab stop.
function ResultItem({
  href,
  value,
  onNavigate,
  onOpenInNewTab,
  action,
  children,
}: {
  href: string;
  value: string;
  onNavigate: (href: string) => void;
  onOpenInNewTab: () => void;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <CommandItem
      className="p-0"
      onSelect={() => onNavigate(href)}
      value={value}
    >
      <a
        className="flex min-w-0 flex-1 items-center gap-2.5 px-2 py-2"
        href={href}
        onClick={(event) => {
          if (isPlainLeftClick(event)) {
            // cmdk's own item click handler runs `onSelect`, which navigates
            // inside the app and closes the dialog.
            event.preventDefault();
            return;
          }
          // Keep the dialog open while the browser opens the new tab.
          onOpenInNewTab();
          event.stopPropagation();
        }}
        tabIndex={-1}
      >
        {children}
      </a>
      {action}
    </CommandItem>
  );
}

// Opens the notebook's own page, such as its Notion page, in a new tab. It
// sits beside the row's link rather than inside it, because a link can't hold
// another link.
function NotebookPageLink({
  notebook,
  onOpen,
}: {
  notebook: SearchNotebookResult;
  onOpen: () => void;
}) {
  return (
    <Button
      asChild
      className="mr-1 text-muted-foreground hover:bg-background dark:hover:bg-background"
      size="icon-sm"
      variant="ghost"
    >
      <a
        aria-label={`Open ${notebook.name} in a new tab`}
        href={notebook.url}
        onClick={(event) => {
          // Without this, cmdk also selects the row, which opens the
          // notebook in Data Hub and closes the dialog.
          event.stopPropagation();
          onOpen();
        }}
        onKeyDown={(event) => {
          // cmdk handles Enter anywhere in the palette by selecting the
          // highlighted row and cancelling the key, so the link would never
          // open.
          if (event.key === "Enter") {
            event.stopPropagation();
          }
        }}
        rel="noopener noreferrer"
        target="_blank"
      >
        <ExternalLink aria-hidden="true" className="size-3.5" />
      </a>
    </Button>
  );
}

// A group's heading, with "See all" on the All tab when the group may have
// more results than it shows. cmdk hides headings from screen readers, and
// the scope tabs above do the same job from the keyboard, so the button is
// for the mouse and never takes focus from the search box.
function GroupHeading({
  title,
  onSeeAll,
}: {
  title: string;
  onSeeAll?: () => void;
}) {
  if (!onSeeAll) {
    return title;
  }
  return (
    <span className="flex items-center justify-between">
      {title}
      <button
        className="text-foreground/70 transition-colors hover:text-foreground"
        onClick={onSeeAll}
        onMouseDown={(event) => event.preventDefault()}
        tabIndex={-1}
        type="button"
      >
        See all
      </button>
    </span>
  );
}

function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
      {children}
    </kbd>
  );
}

export function GlobalSearch({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const { recent, add: addRecent } = useRecentSearches();
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<SearchScope>("all");
  const [result, setResult] = useState<GlobalSearchResult>(EMPTY_RESULT);
  const [loading, setLoading] = useState(false);

  const trimmed = query.trim();
  const isSearchable = trimmed.length >= MIN_QUERY_LENGTH;

  // Reset transient state whenever the modal closes so the next open starts
  // clean (empty query, "All" tab, recent-searches view).
  useEffect(() => {
    if (!open) {
      setQuery("");
      setScope("all");
      setResult(EMPTY_RESULT);
      setLoading(false);
    }
  }, [open]);

  // Debounced, race-safe fetch. An AbortController cancels the in-flight
  // request when the query/scope changes so stale responses can't overwrite
  // fresher ones.
  useEffect(() => {
    if (!(open && isSearchable)) {
      setResult(EMPTY_RESULT);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q: trimmed, scope });
        const res = await fetch(`/api/v1/search?${params}`, {
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`Search failed: ${res.status}`);
        }
        const data = (await res.json()) as GlobalSearchResult;
        setResult(data);
      } catch (err) {
        if (!(err instanceof DOMException && err.name === "AbortError")) {
          setResult(EMPTY_RESULT);
        }
      } finally {
        // Only the latest (non-aborted) request clears the spinner.
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    }, DEBOUNCE_MS);

    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [open, trimmed, isSearchable, scope]);

  const navigate = useCallback(
    (href: string) => {
      addRecent(trimmed);
      onOpenChange(false);

      if (applySamePageCommentHash(href)) {
        return;
      }

      router.push(href);
    },
    [addRecent, trimmed, onOpenChange, router]
  );

  // Opening a result in a new tab is still a search worth remembering.
  const rememberSearch = useCallback(
    () => addRecent(trimmed),
    [addRecent, trimmed]
  );

  const showRecent = !isSearchable;
  const hasResults = result.counts.total > 0;

  // On the All tab, a group that fills its few slots may have more, so its
  // heading offers to open the group's own tab.
  const heading = (title: string, group: Exclude<SearchScope, "all">) => (
    <GroupHeading
      onSeeAll={
        scope === "all" && result[group].length >= ALL_TAB_PER_GROUP
          ? () => setScope(group)
          : undefined
      }
      title={title}
    />
  );

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent
        className="top-[12%] w-full translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-[600px]"
        showCloseButton={false}
      >
        <DialogTitle className="sr-only">Search Data Hub</DialogTitle>
        <DialogDescription className="sr-only">
          Search across runs, lab notebooks, files, instruments, users, and
          comments, or paste a lab notebook link.
        </DialogDescription>

        <CommandPrimitive
          className="flex w-full min-w-0 max-w-full flex-col overflow-hidden"
          label="Search runs, lab notebooks, files, instruments, users, or comments"
          loop
          shouldFilter={false}
        >
          <div className="flex items-center gap-2 border-b px-4">
            {loading ? (
              <Loader2
                aria-hidden="true"
                className="size-5 shrink-0 animate-spin text-muted-foreground"
              />
            ) : (
              <SearchIcon
                aria-hidden="true"
                className="size-5 shrink-0 text-muted-foreground"
              />
            )}
            {/* Radix Dialog moves focus to the first focusable element (this
                input) on open, so no explicit autoFocus is needed. */}
            <CommandPrimitive.Input
              className="flex h-12 w-full bg-transparent text-base outline-none placeholder:text-muted-foreground"
              onValueChange={setQuery}
              placeholder="Search or paste a lab notebook link…"
              value={query}
            />
            <Kbd>esc</Kbd>
          </div>

          <div className="flex items-center gap-0.5 overflow-x-auto border-b px-2 py-2">
            {SCOPE_TABS.map((tab) => (
              <button
                className={cn(
                  "shrink-0 rounded-md px-2.5 py-1 font-medium text-sm transition-colors",
                  scope === tab.id
                    ? "bg-primary/10 text-primary"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground"
                )}
                key={tab.id}
                onClick={() => setScope(tab.id)}
                type="button"
              >
                {tab.label}
              </button>
            ))}
          </div>

          {/* Screen readers hear how a search went. The results show it to
              everyone else. */}
          <div aria-live="polite" className="sr-only">
            {isSearchable && loading ? "Searching…" : null}
            {isSearchable && !loading
              ? `${result.counts.total} ${
                  result.counts.total === 1 ? "result" : "results"
                } for "${trimmed}"`
              : null}
          </div>

          <CommandList className="max-h-[456px] min-w-0 px-2 pt-1 pb-2">
            {showRecent ? (
              <RecentSearches
                onSelect={(value) => setQuery(value)}
                recent={recent}
              />
            ) : null}

            {isSearchable && !loading && !hasResults ? (
              <NoResults query={trimmed} />
            ) : null}

            {isSearchable && hasResults ? (
              <>
                {result.runs.length > 0 ? (
                  <CommandGroup heading={heading("Runs", "runs")}>
                    {result.runs.map((run) => (
                      <ResultItem
                        href={runHref(run)}
                        key={run.id}
                        onNavigate={navigate}
                        onOpenInNewTab={rememberSearch}
                        value={`run:${run.id}`}
                      >
                        <SearchRunRow query={trimmed} result={run} />
                      </ResultItem>
                    ))}
                  </CommandGroup>
                ) : null}

                {result.lab_notebooks.length > 0 ? (
                  <CommandGroup
                    heading={heading("Lab Notebooks", "lab_notebooks")}
                  >
                    {result.lab_notebooks.map((notebook) => (
                      <ResultItem
                        action={
                          <NotebookPageLink
                            notebook={notebook}
                            onOpen={rememberSearch}
                          />
                        }
                        href={notebookHref(notebook)}
                        key={notebook.id}
                        onNavigate={navigate}
                        onOpenInNewTab={rememberSearch}
                        value={`notebook:${notebook.id}`}
                      >
                        <SearchNotebookRow query={trimmed} result={notebook} />
                      </ResultItem>
                    ))}
                  </CommandGroup>
                ) : null}

                {result.files.length > 0 ? (
                  <CommandGroup heading={heading("Files", "files")}>
                    {result.files.map((file) => (
                      <ResultItem
                        href={fileHref(file)}
                        key={file.id}
                        onNavigate={navigate}
                        onOpenInNewTab={rememberSearch}
                        value={`file:${file.id}`}
                      >
                        <SearchFileRow query={trimmed} result={file} />
                      </ResultItem>
                    ))}
                  </CommandGroup>
                ) : null}

                {result.instruments.length > 0 ? (
                  <CommandGroup heading={heading("Instruments", "instruments")}>
                    {result.instruments.map((instrument) => (
                      <ResultItem
                        href={instrumentHref(instrument)}
                        key={instrument.id}
                        onNavigate={navigate}
                        onOpenInNewTab={rememberSearch}
                        value={`instrument:${instrument.id}`}
                      >
                        <SearchInstrumentRow
                          query={trimmed}
                          result={instrument}
                        />
                      </ResultItem>
                    ))}
                  </CommandGroup>
                ) : null}

                {result.users.length > 0 ? (
                  <CommandGroup heading={heading("Users", "users")}>
                    {result.users.map((user) => (
                      <ResultItem
                        href={userHref(user)}
                        key={user.id}
                        onNavigate={navigate}
                        onOpenInNewTab={rememberSearch}
                        value={`user:${user.id}`}
                      >
                        <SearchUserRow query={trimmed} result={user} />
                      </ResultItem>
                    ))}
                  </CommandGroup>
                ) : null}

                {result.comments.length > 0 ? (
                  <CommandGroup heading={heading("Comments", "comments")}>
                    {result.comments.map((comment) => (
                      <ResultItem
                        href={commentHref(comment)}
                        key={comment.id}
                        onNavigate={navigate}
                        onOpenInNewTab={rememberSearch}
                        value={`comment:${comment.id}`}
                      >
                        <SearchCommentRow query={trimmed} result={comment} />
                      </ResultItem>
                    ))}
                  </CommandGroup>
                ) : null}
              </>
            ) : null}
          </CommandList>
        </CommandPrimitive>
      </DialogContent>
    </Dialog>
  );
}

function RecentSearches({
  recent,
  onSelect,
}: {
  recent: string[];
  onSelect: (value: string) => void;
}) {
  if (recent.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 py-12 text-center">
        <SearchIcon className="size-7 text-muted-foreground" />
        <p className="text-muted-foreground text-sm">
          Search runs, lab notebooks, files, instruments, users, or comments
        </p>
      </div>
    );
  }

  return (
    <CommandGroup heading="Recent searches">
      {recent.map((value) => (
        <CommandItem
          key={value}
          onSelect={() => onSelect(value)}
          // Prefix keeps recent-search values from colliding with result ids.
          value={`recent:${value}`}
        >
          <Clock className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate">{value}</span>
        </CommandItem>
      ))}
    </CommandGroup>
  );
}

function NoResults({ query }: { query: string }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-12 text-center">
      <SearchX className="size-7 text-muted-foreground" />
      <p className="text-muted-foreground text-sm">No results for "{query}"</p>
    </div>
  );
}
