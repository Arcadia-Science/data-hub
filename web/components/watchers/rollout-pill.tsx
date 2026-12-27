import { Badge } from "@/components/ui/badge";
import type { RolloutPill as RolloutPillState } from "@/lib/watchers/roster";

const TONE_VARIANT = {
  current: "success",
  behind: "warning",
} as const satisfies Record<RolloutPillState["tone"], string>;

/** How many active watchers run the latest version, in green or amber. */
export function RolloutPill({ pill }: { pill: RolloutPillState }) {
  return <Badge variant={TONE_VARIANT[pill.tone]}>{pill.text}</Badge>;
}
