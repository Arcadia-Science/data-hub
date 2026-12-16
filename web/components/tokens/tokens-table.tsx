"use client";

import { SettingsTable } from "@/components/settings/settings-section";
import { TokenActions } from "@/components/tokens/token-actions";
import { TokenScopeBadges } from "@/components/tokens/token-scope-badges";
import { Badge } from "@/components/ui/badge";
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UnknownUserAvatar, UserAvatarLink } from "@/components/user-avatar";
import type { UserAvatarUser } from "@/lib/avatar-color";
import { tokenExpiry } from "@/lib/token-expiry";
import { formatRelativeTime } from "@/lib/utils";

/** One active token, as the access tokens table shows it. */
export interface TokenRow {
  expiresAt: Date | null;
  id: string;
  lastUsedAt: Date | null;
  name: string;
  /** Who created it. Null when their account was deleted, or for old tokens. */
  owner: UserAvatarUser | null;
  scopes: string[];
  tokenPrefix: string;
}

// Column widths from the design, so both tabs line up.
const COLUMN_WIDTHS = ["29%", "24%", "19%", "14%", "8%", "6%"] as const;

export function TokensTable({
  isAdmin,
  tokens,
}: {
  isAdmin: boolean;
  tokens: TokenRow[];
}) {
  const now = new Date();
  return (
    <SettingsTable className="min-w-180 table-fixed">
      <TokensTableColumns isAdmin={isAdmin} />
      <TableHeader>
        <TokensTableHeadings isAdmin={isAdmin} />
      </TableHeader>
      <TableBody>
        {tokens.map((token) => (
          <TableRow key={token.id}>
            <th scope="row">
              <span
                className="block truncate font-medium text-sm"
                title={token.name}
              >
                {token.name}
              </span>
              <span className="block font-mono text-muted-foreground text-xs">
                {token.tokenPrefix}…
              </span>
            </th>
            <TableCell>
              <TokenScopeBadges scopes={token.scopes} />
            </TableCell>
            <TableCell
              className="text-muted-foreground"
              suppressHydrationWarning
            >
              {token.lastUsedAt
                ? formatRelativeTime(token.lastUsedAt)
                : "Never"}
            </TableCell>
            <TableCell suppressHydrationWarning>
              <ExpiresValue expiresAt={token.expiresAt} now={now} />
            </TableCell>
            <TableCell>
              <TokenOwner owner={token.owner} />
            </TableCell>
            {isAdmin ? (
              <TableCell className="text-right">
                <TokenActions tokenId={token.id} tokenName={token.name} />
              </TableCell>
            ) : null}
          </TableRow>
        ))}
      </TableBody>
    </SettingsTable>
  );
}

/** The table's `colgroup`, shared with its loading skeleton. */
export function TokensTableColumns({ isAdmin }: { isAdmin: boolean }) {
  const widths = isAdmin ? COLUMN_WIDTHS : COLUMN_WIDTHS.slice(0, -1);
  return (
    <colgroup>
      {widths.map((width) => (
        <col key={width} style={{ width }} />
      ))}
    </colgroup>
  );
}

/** The table's heading row, shared with its loading skeleton. */
export function TokensTableHeadings({ isAdmin }: { isAdmin: boolean }) {
  return (
    <TableRow className="hover:bg-transparent">
      <TableHead scope="col">Name</TableHead>
      <TableHead scope="col">Scopes</TableHead>
      <TableHead scope="col">Last used</TableHead>
      <TableHead scope="col">Expires</TableHead>
      <TableHead scope="col">Owner</TableHead>
      {isAdmin ? (
        <TableHead scope="col">
          <span className="sr-only">Actions</span>
        </TableHead>
      ) : null}
    </TableRow>
  );
}

function ExpiresValue({
  expiresAt,
  now,
}: {
  expiresAt: Date | null;
  now: Date;
}) {
  if (!expiresAt) {
    return <span className="text-muted-foreground">Never</span>;
  }
  const status = tokenExpiry(expiresAt, now);
  if (status === "expired") {
    return <Badge variant="destructive">Expired</Badge>;
  }
  if (status === "soon") {
    return <Badge variant="warning">{formatRelativeTime(expiresAt)}</Badge>;
  }
  return (
    <span className="text-muted-foreground">
      {formatRelativeTime(expiresAt)}
    </span>
  );
}

// The owner's avatar alone, with their name in a tooltip. The avatar links to
// their runs, so keyboard users can reach the tooltip too.
function TokenOwner({ owner }: { owner: UserAvatarUser | null }) {
  if (!owner) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span aria-label="Unknown owner" className="inline-flex" role="img">
            <UnknownUserAvatar />
          </span>
        </TooltipTrigger>
        <TooltipContent side="top">Unknown owner</TooltipContent>
      </Tooltip>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <UserAvatarLink user={owner} />
      </TooltipTrigger>
      <TooltipContent side="top">{owner.displayName}</TooltipContent>
    </Tooltip>
  );
}
