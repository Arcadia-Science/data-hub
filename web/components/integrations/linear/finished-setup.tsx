"use client";

// The page once Linear is set up: a row for each saved value, with a small
// dialog behind each button.

import {
  FEEDBACK_KIND_LABELS,
  feedbackKindSchema,
} from "@arcadiascience/app-feedback-toolkit/client";
import { useEffect, useRef, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { CopyButton } from "@/components/copy-button";
import { LastChangedFooter } from "@/components/integrations/last-changed-footer";
import {
  ConnectError,
  ConnectFields,
} from "@/components/integrations/linear/connect-fields";
import { DestinationFields } from "@/components/integrations/linear/destination-fields";
import { LINEAR_WEBHOOKS_URL } from "@/components/integrations/linear/in-linear";
import { useLinearSettings } from "@/components/integrations/linear/linear-settings-context";
import {
  LastUpdate,
  RefusedUpdatesAlert,
  SigningSecretField,
  WebhookInstructions,
} from "@/components/integrations/linear/status-updates";
import { SecretValue } from "@/components/integrations/secret-value";
import {
  SettingsCard,
  SettingsSection,
} from "@/components/settings/settings-section";
import { DangerRow, ValueRow } from "@/components/settings/value-row";
import { ValueRowDialog } from "@/components/settings/value-row-dialog";
import { Button } from "@/components/ui/button";

export function FinishedSetup() {
  const { moved } = useLinearSettings();
  const containerRef = useRef<HTMLDivElement>(null);
  // Read once, when this opens. The last step is gone when the admin arrives
  // here from it, so focus moves to what replaced it.
  const [focusOnOpen] = useState(moved);
  useEffect(() => {
    if (focusOnOpen) {
      containerRef.current?.focus();
    }
  }, [focusOnOpen]);

  return (
    <div
      aria-label="Linear settings"
      className="flex flex-col gap-8 outline-none"
      ref={containerRef}
      role="group"
      tabIndex={-1}
    >
      <LinearAppSection />
      <DestinationSection />
      <StatusUpdatesSection />
      <DangerZone />
    </div>
  );
}

function LinearAppSection() {
  const { connect, settings } = useLinearSettings();
  const unreadable = settings.clientSecret.source === "unreadable";
  return (
    <SettingsSection title="Linear app">
      <SettingsCard className="divide-y">
        <ValueRow
          action={
            <ValueRowDialog
              accessibleLabel="Replace credentials"
              description={
                unreadable
                  ? "Data Hub can’t read the saved client secret, so paste it again. Data Hub checks these with Linear before it saves them."
                  : "Both are on the app’s page in Linear, under Settings → API → OAuth applications. Data Hub checks them with Linear before it saves them."
              }
              onSave={async (data) => {
                const failure = await connect(data);
                return failure ? <ConnectError failure={failure} /> : null;
              }}
              saveLabel="Connect"
              title="Replace the credentials"
              triggerLabel="Replace credentials"
            >
              <ConnectFields />
            </ValueRowDialog>
          }
          label="Workspace"
        >
          {settings.workspaceName ?? "Linear"}
        </ValueRow>
        <ValueRow label="Client ID">
          {settings.clientId ? (
            <code className="break-all font-mono text-[13px]">
              {settings.clientId}
            </code>
          ) : (
            <span className="text-muted-foreground">Not set</span>
          )}
        </ValueRow>
        {unreadable ? (
          <ValueRow label="Client secret">
            <SecretValue status={settings.clientSecret} />
          </ValueRow>
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

function DestinationSection() {
  const { saveDestination, settings } = useLinearSettings();
  const labels = feedbackKindSchema.options.flatMap((kind) => {
    const label = settings.labels[kind];
    return label ? [{ kind, name: label.name }] : [];
  });
  return (
    <SettingsSection title="Where reports go">
      <SettingsCard className="divide-y">
        <ValueRow
          action={
            <ValueRowDialog
              accessibleLabel="Change team, project, and labels"
              description="New reports become issues here. Issues already in Linear stay where they are."
              onSave={saveDestination}
              size="wide"
              title="Change where reports go"
              triggerLabel="Change"
            >
              <DestinationFields />
            </ValueRowDialog>
          }
          label="Team"
        >
          {settings.team?.name}
        </ValueRow>
        <ValueRow label="Project">
          {settings.project?.name ?? (
            <span className="text-muted-foreground">None</span>
          )}
        </ValueRow>
        <ValueRow label="Labels">
          {labels.length > 0 ? (
            <ul className="flex flex-col gap-1">
              {labels.map(({ kind, name }) => (
                <li key={kind}>
                  <span className="text-muted-foreground">
                    {FEEDBACK_KIND_LABELS[kind]}:
                  </span>{" "}
                  {name}
                </li>
              ))}
            </ul>
          ) : (
            <span className="text-muted-foreground">None</span>
          )}
        </ValueRow>
        <ValueRow label="App label">
          {settings.appLabel ? (
            <code className="font-mono text-[13px]" translate="no">
              {settings.appLabel}
            </code>
          ) : (
            <span className="text-muted-foreground">None</span>
          )}
          <span className="basis-full text-[13px] text-muted-foreground">
            {settings.appLabel
              ? "New reports get this Linear label and wait in the software factory’s Inbox until a person starts them."
              : "Only production adds it."}
          </span>
        </ValueRow>
      </SettingsCard>
    </SettingsSection>
  );
}

function StatusUpdatesSection() {
  const { saveSigningSecret, settings } = useLinearSettings();
  const replacing = settings.webhookSecret.source !== null;
  const verb = replacing ? "Replace" : "Set";
  return (
    <SettingsSection
      description="When an issue closes, Data Hub tells the person who sent it."
      title="Status updates"
    >
      <RefusedUpdatesAlert />
      <SettingsCard className="divide-y">
        <ValueRow label="Last update">
          <span className="contents" role="status">
            <LastUpdate />
          </span>
        </ValueRow>
        <ValueRow
          action={
            <CopyButton
              label="Copy webhook URL"
              size="icon-sm"
              value={settings.webhookUrl}
            />
          }
          label="Webhook URL"
        >
          <code className="break-all font-mono text-[13px]">
            {settings.webhookUrl}
          </code>
        </ValueRow>
        <ValueRow
          action={
            <ValueRowDialog
              accessibleLabel={`${verb} signing secret`}
              description={
                replacing ? (
                  <>
                    Copy it from the webhook’s page in{" "}
                    <a
                      href={LINEAR_WEBHOOKS_URL}
                      rel="noopener noreferrer"
                      target="_blank"
                    >
                      Linear’s API settings
                    </a>
                    .
                  </>
                ) : (
                  "Add a webhook in Linear first, then paste its signing secret here."
                )
              }
              onSave={saveSigningSecret}
              size={replacing ? "default" : "wide"}
              title={`${verb} the signing secret`}
              triggerLabel={verb}
            >
              {replacing ? null : <WebhookInstructions />}
              <SigningSecretField />
            </ValueRowDialog>
          }
          label="Signing secret"
        >
          <SecretValue status={settings.webhookSecret} />
        </ValueRow>
        <LastChangedFooter lastUpdated={settings.lastUpdated} />
      </SettingsCard>
    </SettingsSection>
  );
}

function DangerZone() {
  const { disconnect } = useLinearSettings();
  const [confirming, setConfirming] = useState(false);
  return (
    <SettingsSection title="Danger zone">
      <SettingsCard variant="danger">
        <DangerRow
          action={
            <Button
              aria-label="Disconnect Linear"
              onClick={() => setConfirming(true)}
              size="sm"
              type="button"
              variant="destructiveOutline"
            >
              Disconnect
            </Button>
          }
          description="Feedback turns off. Issues already in Linear stay there."
          title="Disconnect Linear"
        />
      </SettingsCard>
      <ConfirmDialog
        confirmLabel="Disconnect"
        description="Feedback turns off. Issues already in Linear stay there."
        onConfirm={disconnect}
        onOpenChange={setConfirming}
        open={confirming}
        title="Disconnect Linear?"
        variant="destructive"
      />
    </SettingsSection>
  );
}
