import {
  FeedbackPriority,
  LinearDot,
} from "@/components/feedback/feedback-badges";
import { RowLink } from "@/components/row-link";
import {
  SettingsCard,
  SettingsTable,
} from "@/components/settings/settings-section";
import { Timestamp } from "@/components/timestamp";
import { Skeleton } from "@/components/ui/skeleton";
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { UserAvatar } from "@/components/user-avatar";
import { toUserAvatarUser } from "@/lib/avatar-color";
import { formatDateCompact, formatDateTime } from "@/lib/date";
import {
  type FeedbackReport,
  feedbackRowId,
  withoutAppLabels,
} from "@/lib/feedback-report";

export type FeedbackTableRow = Pick<
  FeedbackReport,
  | "assignee"
  | "createdAt"
  | "id"
  | "identifier"
  | "labels"
  | "priority"
  | "priorityLabel"
  | "reporterName"
  | "stateColor"
  | "stateName"
  | "title"
> & { href: string; stateId: string };

export interface FeedbackTableGroup {
  color: string;
  count: number;
  name: string;
  stateId: string;
}

const COLUMN_COUNT = 7;

// Seven columns share an 880 px page, so cells are padded less than in other
// settings tables, and every column but the title is only as wide as it needs.
// The title gets the rest. Below the minimum width the card scrolls sideways.
const TABLE_CLASS =
  "min-w-184 table-fixed [&_td]:px-2 [&_th]:px-2 [&_tr>*:first-child]:pl-4 [&_tr>*:last-child]:pr-4";

function FeedbackTableHeadings() {
  return (
    <TableRow className="hover:bg-transparent">
      <TableHead className="w-22" scope="col">
        ID
      </TableHead>
      <TableHead scope="col">Title</TableHead>
      <TableHead className="w-30" scope="col">
        Label
      </TableHead>
      <TableHead className="w-20" scope="col">
        Priority
      </TableHead>
      <TableHead className="w-30" scope="col">
        Reporter
      </TableHead>
      <TableHead className="w-18" scope="col">
        Assignee
      </TableHead>
      <TableHead className="w-26 text-right" scope="col">
        Sent
      </TableHead>
    </TableRow>
  );
}

/**
 * Every report on one page of the list, under a heading for each Linear status.
 * The rows arrive sorted by status, so each status has one run of rows.
 */
export function FeedbackTable({
  groups,
  rows,
  selectedId,
  timeZone,
}: {
  groups: FeedbackTableGroup[];
  rows: FeedbackTableRow[];
  /** The report that is open in the window. */
  selectedId: string | null;
  timeZone: string;
}) {
  return (
    <SettingsCard>
      <SettingsTable className={TABLE_CLASS}>
        <TableHeader>
          <FeedbackTableHeadings />
        </TableHeader>
        {groupRows(rows, groups).map((group) => (
          <TableBody className="border-b last:border-b-0" key={group.stateId}>
            <TableRow className="bg-muted/40 hover:bg-muted/40">
              <th className="py-1.5!" colSpan={COLUMN_COUNT} scope="rowgroup">
                <span className="inline-flex items-center gap-2 font-medium">
                  <LinearDot color={group.color} />
                  {group.name}
                  <span className="font-normal text-muted-foreground tabular-nums">
                    {group.count}
                  </span>
                </span>
              </th>
            </TableRow>
            {group.rows.map((row) => (
              <FeedbackRow
                key={row.id}
                row={row}
                selected={row.id === selectedId}
                timeZone={timeZone}
              />
            ))}
          </TableBody>
        ))}
      </SettingsTable>
    </SettingsCard>
  );
}

function groupRows(rows: FeedbackTableRow[], groups: FeedbackTableGroup[]) {
  const rowsByState = Map.groupBy(rows, (row) => row.stateId);
  return [...rowsByState].map(([stateId, stateRows]) => {
    // The list counts a status across every page. Without that count, such as
    // when an issue moved while the page loaded, the rows here are what we know.
    const group = groups.find((candidate) => candidate.stateId === stateId);
    return {
      color: group?.color ?? stateRows[0].stateColor,
      count: group?.count ?? stateRows.length,
      name: group?.name ?? stateRows[0].stateName,
      rows: stateRows,
      stateId,
    };
  });
}

function FeedbackRow({
  row,
  selected,
  timeZone,
}: {
  row: FeedbackTableRow;
  selected: boolean;
  timeZone: string;
}) {
  const createdAt = new Date(row.createdAt);
  return (
    <TableRow
      className="relative"
      data-state={selected ? "selected" : undefined}
    >
      <TableCell className="truncate font-mono text-muted-foreground text-xs">
        {row.identifier}
      </TableCell>
      <th scope="row">
        <RowLink
          aria-current={selected ? "true" : undefined}
          className="block truncate font-medium text-sm"
          href={row.href}
          id={feedbackRowId(row.id)}
          prefetch={false}
          scroll={false}
        >
          {row.title}
        </RowLink>
      </th>
      <TableCell>
        <RowLabels labels={row.labels} />
      </TableCell>
      <TableCell>
        <FeedbackPriority
          empty={<Dash label="No priority" />}
          label={row.priorityLabel}
          priority={row.priority}
        />
      </TableCell>
      <TableCell className="truncate">{row.reporterName}</TableCell>
      <TableCell>
        <Assignee assignee={row.assignee} />
      </TableCell>
      <TableCell className="text-right text-muted-foreground">
        <Timestamp
          dateTime={row.createdAt}
          full={formatDateTime(createdAt, timeZone)}
          label={formatDateCompact(createdAt, timeZone)}
        />
      </TableCell>
    </TableRow>
  );
}

function RowLabels({ labels }: { labels: FeedbackTableRow["labels"] }) {
  const [first, ...others] = withoutAppLabels(labels);
  if (!first) {
    return <Dash label="No label" />;
  }
  return (
    <span className="flex items-center gap-1.5">
      <LinearDot color={first.color} />
      <span className="truncate">{first.name}</span>
      {others.length > 0 ? (
        <span className="text-muted-foreground text-xs">+{others.length}</span>
      ) : null}
    </span>
  );
}

function Assignee({ assignee }: { assignee: FeedbackTableRow["assignee"] }) {
  if (!assignee) {
    return <Dash label="Unassigned" />;
  }
  return (
    <>
      <UserAvatar
        aria-hidden="true"
        size="sm"
        user={toUserAvatarUser({
          userId: assignee.userId,
          name: assignee.name,
          image: assignee.avatarUrl,
        })}
      />
      <span className="sr-only">{assignee.name}</span>
    </>
  );
}

function Dash({ label }: { label: string }) {
  return (
    <>
      <span aria-hidden="true" className="text-muted-foreground">
        —
      </span>
      <span className="sr-only">{label}</span>
    </>
  );
}

export function FeedbackTableSkeleton() {
  return (
    <SettingsCard aria-label="Loading feedback" role="status">
      <SettingsTable className={TABLE_CLASS}>
        <TableHeader>
          <FeedbackTableHeadings />
        </TableHeader>
        <TableBody>
          {Array.from({ length: 5 }).map((_, row) => (
            <TableRow key={row}>
              {Array.from({ length: COLUMN_COUNT }).map((__, cell) => (
                <TableCell key={cell}>
                  <Skeleton className="h-5 w-full max-w-60" />
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </SettingsTable>
    </SettingsCard>
  );
}
