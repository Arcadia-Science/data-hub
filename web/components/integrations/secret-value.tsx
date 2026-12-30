import { Badge } from "@/components/ui/badge";
import type { SecretFieldStatus } from "@/lib/integrations/field-status";

/** Whether a secret is saved, and where from. The secret itself never shows. */
export function SecretValue({ status }: { status: SecretFieldStatus }) {
  if (status.source === "database") {
    return <Badge variant="success">Saved</Badge>;
  }
  if (status.source === "environment") {
    return <Badge variant="secondary">Set on server</Badge>;
  }
  if (status.source === "unreadable") {
    return <Badge variant="destructive">Can’t read saved value</Badge>;
  }
  return <span className="text-muted-foreground">Not set</span>;
}
