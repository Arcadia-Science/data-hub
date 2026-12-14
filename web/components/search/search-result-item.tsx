"use client";

import {
  Activity,
  Cpu,
  File as FileIcon,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  type LucideIcon,
  MessageSquare,
  NotebookText,
} from "lucide-react";
import { InstrumentBadgePill } from "@/components/instruments/instrument-badge";
import { Highlight } from "@/components/search/highlight";
import { MiddleTruncatedName } from "@/components/search/middle-truncated-name";
import { UserAvatar } from "@/components/user-avatar";
import { type Actor, actorDisplayName } from "@/lib/api/actor";
import type {
  SearchCommentResult,
  SearchFileResult,
  SearchInstrumentResult,
  SearchNotebookResult,
  SearchRunResult,
  SearchUserResult,
} from "@/lib/api/search";
import { toUserAvatarUser } from "@/lib/avatar-color";
import { instrumentBadgeState } from "@/lib/instruments/connection";
import { formatRelativeTime } from "@/lib/utils";

const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "tif",
  "tiff",
  "bmp",
  "nd2",
]);
const SPREADSHEET_EXTENSIONS = new Set(["csv", "tsv", "xls", "xlsx"]);
const TEXT_EXTENSIONS = new Set([
  "txt",
  "md",
  "json",
  "xml",
  "log",
  "yaml",
  "yml",
]);

// Maps a filename to a type-appropriate glyph, falling back to a generic file
// icon for unmapped extensions.
function iconForFilename(filename: string): LucideIcon {
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  if (IMAGE_EXTENSIONS.has(ext)) {
    return ImageIcon;
  }
  if (SPREADSHEET_EXTENSIONS.has(ext)) {
    return FileSpreadsheet;
  }
  if (TEXT_EXTENSIONS.has(ext)) {
    return FileText;
  }
  return FileIcon;
}

function ResultRowIcon({ icon: Icon }: { icon: LucideIcon }) {
  return <Icon className="size-4 shrink-0 text-muted-foreground" />;
}

// One line per result: a leading glyph or avatar, the name, and one gray
// detail on the right. `leading` is a slot so user rows can pass an avatar
// without a boolean mode on the shell. The detail never takes more than 40%
// of the row, so the name keeps most of it.
function ResultRowShell({
  leading,
  children,
  detail,
}: {
  leading: React.ReactNode;
  children: React.ReactNode;
  detail?: React.ReactNode;
}) {
  return (
    <>
      {leading}
      {children}
      {detail === null || detail === undefined ? null : (
        <span className="ml-auto flex max-w-[40%] shrink-0 items-center gap-2 pl-2 text-[13px] text-muted-foreground">
          {detail}
        </span>
      )}
    </>
  );
}

function ResultName({ text, query }: { text: string; query: string }) {
  return (
    <span className="min-w-0 flex-1 truncate font-medium">
      <Highlight query={query} text={text} />
    </span>
  );
}

function DetailText({ children }: { children: React.ReactNode }) {
  return <span className="min-w-0 truncate">{children}</span>;
}

export function SearchRunRow({
  result,
  query,
}: {
  result: SearchRunResult;
  query: string;
}) {
  return (
    <ResultRowShell
      detail={
        <DetailText>
          <Highlight query={query} text={result.instrumentName} />
        </DetailText>
      }
      leading={<ResultRowIcon icon={Activity} />}
    >
      <MiddleTruncatedName
        className="font-medium text-[13px]"
        query={query}
        text={result.runId}
      />
    </ResultRowShell>
  );
}

export function SearchNotebookRow({
  result,
  query,
}: {
  result: SearchNotebookResult;
  query: string;
}) {
  return (
    <ResultRowShell
      detail={
        <DetailText>
          {result.runCount} {result.runCount === 1 ? "run" : "runs"}
        </DetailText>
      }
      leading={<ResultRowIcon icon={NotebookText} />}
    >
      <ResultName query={query} text={result.name} />
    </ResultRowShell>
  );
}

export function SearchFileRow({
  result,
  query,
}: {
  result: SearchFileResult;
  query: string;
}) {
  return (
    <ResultRowShell
      detail={<DetailText>{result.instrumentName}</DetailText>}
      leading={<ResultRowIcon icon={iconForFilename(result.filename)} />}
    >
      <MiddleTruncatedName
        className="font-medium text-[13px]"
        query={query}
        text={result.filename}
      />
    </ResultRowShell>
  );
}

export function SearchInstrumentRow({
  result,
  query,
}: {
  result: SearchInstrumentResult;
  query: string;
}) {
  return (
    <ResultRowShell
      detail={
        <>
          {/* A pattern match leaves nothing to mark in the name, so the
              pattern shows why the instrument matched. */}
          {result.matchReason === "pattern" && result.matchedPattern ? (
            <DetailText>
              Matches{" "}
              <span className="font-mono">
                <Highlight query={query} text={result.matchedPattern} />
              </span>
            </DetailText>
          ) : null}
          {/* The instruments table's badge, as a pill: the whole row is
              already a link, and a second one inside it would nest one `<a>`
              in another. */}
          <InstrumentBadgePill
            className="shrink-0"
            state={instrumentBadgeState(result.status, result.connection)}
          />
        </>
      }
      leading={<ResultRowIcon icon={Cpu} />}
    >
      <ResultName query={query} text={result.displayName} />
    </ResultRowShell>
  );
}

export function SearchUserRow({
  result,
  query,
}: {
  result: SearchUserResult;
  query: string;
}) {
  const avatarUser = toUserAvatarUser({
    userId: result.id,
    name: result.name,
    email: result.email,
    image: result.image,
  });
  return (
    <ResultRowShell
      detail={
        result.email && result.name ? (
          <DetailText>
            <Highlight query={query} text={result.email} />
          </DetailText>
        ) : null
      }
      leading={<UserAvatar size="sm" user={avatarUser} />}
    >
      <ResultName query={query} text={avatarUser.displayName} />
    </ResultRowShell>
  );
}

// Rebuilds the comment's author from the flat user and token fields. A
// comment with neither (its author was deleted) shows as "Unknown".
function commentAuthor(result: SearchCommentResult): Actor | null {
  if (result.userId) {
    return {
      kind: "user",
      user: toUserAvatarUser({ userId: result.userId, name: result.userName }),
    };
  }
  return result.token ? { kind: "token", token: result.token } : null;
}

export function SearchCommentRow({
  result,
  query,
}: {
  result: SearchCommentResult;
  query: string;
}) {
  const author = commentAuthor(result);
  return (
    <ResultRowShell
      detail={
        <DetailText>
          {author ? actorDisplayName(author) : "Unknown"} ·{" "}
          {formatRelativeTime(result.createdAt)}
        </DetailText>
      }
      leading={<ResultRowIcon icon={MessageSquare} />}
    >
      <ResultName query={query} text={result.bodyPreview} />
    </ResultRowShell>
  );
}
