import {
  SettingsCard,
  SettingsTable,
} from "@/components/settings/settings-section";
import {
  SettingsTabsList,
  SettingsTabsTrigger,
} from "@/components/settings/settings-tabs";
import {
  TokensTableColumns,
  TokensTableHeadings,
} from "@/components/tokens/tokens-table";
import { Skeleton } from "@/components/ui/skeleton";
import {
  TableBody,
  TableCell,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs } from "@/components/ui/tabs";

/**
 * The access tokens view while it loads: the tab labels without counts, and
 * the table's columns, so nothing shifts when the tokens arrive.
 */
export function TokensTableSkeleton({
  withAdmin = false,
}: {
  withAdmin?: boolean;
}) {
  return (
    <Tabs aria-busy="true" className="gap-4" value="apps">
      <SettingsTabsList aria-hidden="true">
        <SettingsTabsTrigger disabled tabIndex={-1} value="apps">
          Apps and scripts
        </SettingsTabsTrigger>
        <SettingsTabsTrigger disabled tabIndex={-1} value="watchers">
          Instrument watchers
        </SettingsTabsTrigger>
      </SettingsTabsList>
      <SettingsCard aria-label="Loading access tokens" role="status">
        <SettingsTable className="min-w-180 table-fixed">
          <TokensTableColumns isAdmin={withAdmin} />
          <TableHeader>
            <TokensTableHeadings isAdmin={withAdmin} />
          </TableHeader>
          <TableBody>
            {Array.from({ length: 4 }).map((_, i) => (
              <TableRow key={i}>
                <TableCell>
                  <Skeleton className="mb-1.5 h-4 w-32 max-w-full" />
                  <Skeleton className="h-3 w-16" />
                </TableCell>
                <TableCell>
                  <Skeleton className="h-5 w-28 max-w-full" />
                </TableCell>
                <TableCell>
                  <Skeleton className="h-4 w-20 max-w-full" />
                </TableCell>
                <TableCell>
                  <Skeleton className="h-4 w-16 max-w-full" />
                </TableCell>
                <TableCell>
                  <Skeleton className="size-6 rounded-full" />
                </TableCell>
                {withAdmin ? (
                  <TableCell>
                    <Skeleton className="ml-auto size-7 rounded-md" />
                  </TableCell>
                ) : null}
              </TableRow>
            ))}
          </TableBody>
        </SettingsTable>
      </SettingsCard>
    </Tabs>
  );
}
