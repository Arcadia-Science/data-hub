"use client";

import { Loader2, TriangleAlert } from "lucide-react";
import {
  CopyValue,
  InLinearInstructions,
  LINEAR_WEBHOOKS_URL,
} from "@/components/integrations/linear/in-linear";
import { useLinearSettings } from "@/components/integrations/linear/linear-settings-context";
import { SecretInput } from "@/components/integrations/secret-input";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { useViewerTimeZone } from "@/components/viewer-time-zone-provider";
import { formatDateTimeCompact } from "@/lib/date";

export function WebhookInstructions() {
  const { settings } = useLinearSettings();
  return (
    <InLinearInstructions href={LINEAR_WEBHOOKS_URL}>
      <li>
        Go to <strong>Settings → API</strong> and choose{" "}
        <strong>New webhook</strong>.
      </li>
      <li>
        Paste this URL:
        <CopyValue label="Webhook URL" value={settings.webhookUrl} />
      </li>
      <li>
        For <strong>Team</strong>, choose{" "}
        <strong>{settings.team?.name ?? "the team that gets reports"}</strong>,
        the team that gets reports. Under events, turn on{" "}
        <strong>Issues</strong> only.
      </li>
      <li>
        Save the webhook, then copy its <strong>signing secret</strong>.
      </li>
    </InLinearInstructions>
  );
}

/** The webhook's signing secret. The form around it calls `saveSigningSecret`. */
export function SigningSecretField({ autoFocus }: { autoFocus?: boolean }) {
  return (
    <Field>
      <FieldLabel htmlFor="linear-signing-secret">Signing secret</FieldLabel>
      <SecretInput
        autoFocus={autoFocus}
        id="linear-signing-secret"
        name="signing_secret"
        placeholder="Paste the signing secret…"
      />
      <FieldDescription>
        Data Hub uses it to check that updates really come from Linear.
      </FieldDescription>
    </Field>
  );
}

/** Whether Linear's updates are arriving, in one line. */
export function LastUpdate() {
  const { settings } = useLinearSettings();
  const timeZone = useViewerTimeZone();
  if (settings.lastWebhookAt) {
    return formatDateTimeCompact(new Date(settings.lastWebhookAt), timeZone);
  }
  if (!settings.webhookSecret.set) {
    return <span className="text-muted-foreground">None yet</span>;
  }
  return (
    <>
      <Loader2
        aria-hidden="true"
        className="size-4 animate-spin text-muted-foreground motion-reduce:animate-none"
      />
      Waiting for an update from Linear
      <span className="basis-full text-[13px] text-muted-foreground">
        Any change to an issue in {settings.team?.name ?? "the team"} sends one,
        including a test report.
      </span>
    </>
  );
}

/** Says why Linear's updates aren't getting through, or shows nothing. */
export function RefusedUpdatesAlert() {
  const { settings } = useLinearSettings();
  if (settings.connection !== "needs_attention") {
    return null;
  }
  const count = settings.webhookRejections;
  return (
    <Alert>
      <TriangleAlert aria-hidden="true" />
      <AlertTitle>Not working</AlertTitle>
      <AlertDescription>
        <p>
          Data Hub rejected Linear’s last{" "}
          {count === 1 ? "update" : `${count} updates`}
          {settings.lastWebhookRejectionReason === "signature"
            ? " because the signing secret doesn’t match"
            : ""}
          . Reporters won’t hear when their issues close until this is fixed.
          Linear may have turned the webhook off after repeated failures.
        </p>
        <p>
          Paste the signing secret again from the webhook’s page in Linear, and
          check that the webhook is on.{" "}
          <a
            href={LINEAR_WEBHOOKS_URL}
            rel="noopener noreferrer"
            target="_blank"
          >
            Open webhooks in Linear
          </a>
        </p>
      </AlertDescription>
    </Alert>
  );
}
