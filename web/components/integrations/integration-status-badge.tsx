import { Badge } from "@/components/ui/badge";
import {
  INTEGRATION_STATUS_LABEL,
  type IntegrationStatus,
} from "@/lib/integrations/status";

const VARIANT = {
  connected: "success",
  "needs-attention": "warning",
  "not-set-up": "secondary",
} as const satisfies Record<IntegrationStatus, string>;

export function IntegrationStatusBadge({
  status,
}: {
  status: IntegrationStatus;
}) {
  return (
    <Badge variant={VARIANT[status]}>{INTEGRATION_STATUS_LABEL[status]}</Badge>
  );
}
