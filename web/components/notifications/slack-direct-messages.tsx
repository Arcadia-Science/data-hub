"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { SettingsCard } from "@/components/settings/settings-section";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

/** The viewer's own Slack connection, which Slack direct messages need. */
export type SlackDmStatus = "connected" | "not_connected" | "revoked";

const CONNECT_HREF = "/api/v1/settings/slack/connect";

const BADGE = {
  connected: { label: "Connected", variant: "success" },
  not_connected: { label: "Not connected", variant: "secondary" },
  revoked: { label: "Reconnect needed", variant: "warning" },
} as const satisfies Record<
  SlackDmStatus,
  { label: string; variant: "success" | "secondary" | "warning" }
>;

/**
 * The viewer's own Slack connection, which carries the Slack column of the
 * events table: a status badge and one button to connect, reconnect or
 * disconnect.
 */
export function SlackDirectMessages({
  status,
  slackTeamName,
}: {
  status: SlackDmStatus;
  slackTeamName: string | null;
}) {
  const badge = BADGE[status];
  return (
    <SettingsCard className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 px-5 py-3.5">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="flex flex-wrap items-center gap-2.5">
          Direct messages
          <Badge variant={badge.variant}>{badge.label}</Badge>
        </span>
        <p className="text-pretty text-muted-foreground">
          {status === "connected"
            ? `The Data Hub app messages you${slackTeamName ? ` in ${slackTeamName}` : ""}.`
            : status === "revoked"
              ? "The Slack connection stopped working. Reconnect to get messages again."
              : "Connect Slack to get the events you pick as direct messages."}
        </p>
      </div>
      {status === "connected" ? (
        <DisconnectSlackButton />
      ) : (
        <Button asChild size="sm" variant="outline">
          <a href={CONNECT_HREF}>
            {status === "revoked" ? "Reconnect" : "Connect Slack"}
          </a>
        </Button>
      )}
    </SettingsCard>
  );
}

function DisconnectSlackButton() {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);

  async function disconnect(): Promise<boolean> {
    try {
      const res = await fetch("/api/v1/settings/slack/disconnect", {
        method: "POST",
      });
      if (!res.ok) {
        toast.error("Couldn't disconnect Slack. Try again.");
        return false;
      }
    } catch {
      toast.error(
        "Couldn't disconnect Slack. Check your connection and try again."
      );
      return false;
    }
    toast.success("Slack disconnected");
    router.refresh();
    return true;
  }

  return (
    <>
      <Button
        onClick={() => setConfirming(true)}
        size="sm"
        type="button"
        variant="outline"
      >
        Disconnect
      </Button>
      <ConfirmDialog
        confirmLabel="Disconnect Slack"
        description="Data Hub will stop sending you Slack direct messages. You can connect Slack again from this page."
        onConfirm={disconnect}
        onOpenChange={setConfirming}
        open={confirming}
        title="Disconnect Slack?"
        variant="destructive"
      />
    </>
  );
}
