import Link from "next/link";
import { IntegrationStatusBadge } from "@/components/integrations/integration-status-badge";
import { Button } from "@/components/ui/button";
import type { IntegrationStatus } from "@/lib/integrations/status";

/**
 * One service on Settings → Integrations: a letter tile, the name and its
 * status, one line on what it does, and a link to its own settings page.
 */
export function IntegrationRow({
  name,
  description,
  status,
  href,
}: {
  name: string;
  description: string;
  status: IntegrationStatus;
  href: string;
}) {
  return (
    <div className="flex items-center gap-4 px-5 py-4">
      <span
        aria-hidden="true"
        className="flex size-10 shrink-0 items-center justify-center rounded-[10px] bg-muted font-semibold text-base"
      >
        {name.charAt(0)}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="font-medium text-sm">{name}</span>
          <IntegrationStatusBadge status={status} />
        </div>
        <p className="text-[13px] text-muted-foreground">{description}</p>
      </div>
      <Button asChild size="sm" variant="outline">
        <Link aria-label={`Configure ${name}`} href={href} prefetch={false}>
          Configure
        </Link>
      </Button>
    </div>
  );
}
