"use client";

// The sections of Settings → Integrations → Slack. Each value row opens a
// small dialog that saves that one value, so nothing on the page waits for a
// Save button. The page is a server component that loads the settings and
// passes them in.

import { Loader2, TriangleAlert } from "lucide-react";
import { useRouter } from "next/navigation";
import { type MouseEvent, useRef, useState } from "react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { SecretInput } from "@/components/integrations/secret-input";
import {
  SettingsCard,
  SettingsCardFooter,
  SettingsSection,
} from "@/components/settings/settings-section";
import { DangerRow, ValueRow } from "@/components/settings/value-row";
import { ValueRowDialog } from "@/components/settings/value-row-dialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { useViewerTimeZone } from "@/components/viewer-time-zone-provider";
import { formatDateTime } from "@/lib/date";
import type {
  PlainFieldStatus,
  SecretFieldStatus,
} from "@/lib/integrations/field-status";
import type { LastUpdated } from "@/lib/integrations/last-updated";
import type { SlackAppConfigPutBody } from "@/lib/slack/app-config";
import { slackWebhookUrlSchema } from "@/lib/slack/webhook-url";
import { formatRelativeTime } from "@/lib/utils";

const SLACK_APP_URL = "/api/v1/settings/integrations/slack";
const SLACK_CHANNEL_URL = "/api/v1/settings/slack-channel";
const WEBHOOK_HELP_URL =
  "https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/";

const WEBHOOK_BUTTON_ID = "slack-webhook-button";

type SlackField = keyof SlackAppConfigPutBody;

function buttonId(field: SlackField): string {
  return `slack-${field}-button`;
}
type SlackPatch = Partial<Record<SlackField, string | null>>;

/** Sends one change. Resolves to an error message, or null when it saved. */
async function put(url: string, body: unknown): Promise<string | null> {
  try {
    const res = await fetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.ok) {
      return null;
    }
    const payload = (await res.json().catch(() => null)) as {
      error?: { message?: string };
    } | null;
    // Validation messages start with the field's name, as in
    // "bot_token: …". The dialog already says which field it is.
    return (
      payload?.error?.message?.replace(/^[a-z_]+: /, "") ??
      "Couldn't save. Try again."
    );
  } catch {
    return "Couldn't save. Check your connection and try again.";
  }
}

/** Saves, then says so and reloads the page's data. */
function useSave() {
  const router = useRouter();
  return async (
    url: string,
    body: unknown,
    success: string
  ): Promise<string | null> => {
    const error = await put(url, body);
    if (error) {
      return error;
    }
    toast.success(success);
    router.refresh();
    return null;
  };
}

function lower(label: string): string {
  return label.charAt(0).toLowerCase() + label.slice(1);
}

function saved(status: SecretFieldStatus): boolean {
  return status.source === "database" || status.source === "unreadable";
}

export function SlackAppCredentials({
  botToken,
  clientId,
  clientSecret,
  teamId,
  secretsKeyOk,
}: {
  botToken: SecretFieldStatus;
  clientId: PlainFieldStatus;
  clientSecret: SecretFieldStatus;
  teamId: PlainFieldStatus;
  secretsKeyOk: boolean;
}) {
  return (
    <SettingsSection title="App credentials">
      {secretsKeyOk ? null : (
        <Alert>
          <TriangleAlert aria-hidden="true" />
          <AlertTitle>Data Hub can’t save secrets yet</AlertTitle>
          <AlertDescription>
            <p>
              Set{" "}
              <span className="font-mono" translate="no">
                INTEGRATION_SECRETS_KEY
              </span>{" "}
              on this deployment and redeploy. Until then, the bot token and
              client secret can only come from the server.
            </p>
          </AlertDescription>
        </Alert>
      )}
      <SettingsCard className="divide-y">
        <SecretRow
          envName="SLACK_BOT_TOKEN"
          field="bot_token"
          help="The Bot User OAuth Token, from Install App in your Slack app. It starts with xoxb-."
          label="Bot token"
          placeholder="xoxb-…"
          prefix="xoxb-"
          secretsKeyOk={secretsKeyOk}
          status={botToken}
        />
        <PlainRow
          emptyText="Not set"
          envName="SLACK_CLIENT_ID"
          field="client_id"
          help="From Basic Information, under App Credentials, in your Slack app."
          label="Client ID"
          required
          status={clientId}
        />
        <SecretRow
          envName="SLACK_CLIENT_SECRET"
          field="client_secret"
          help="From Basic Information, under App Credentials, in your Slack app."
          label="Client secret"
          placeholder="Paste the client secret…"
          secretsKeyOk={secretsKeyOk}
          status={clientSecret}
        />
        <PlainRow
          emptyText="Any workspace"
          envName="SLACK_TEAM_ID"
          field="team_id"
          help="Only people in this Slack workspace can connect Slack. The ID starts with T, and it’s the part after /client/ in the workspace’s app.slack.com address."
          label="Allowed workspace"
          status={teamId}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

function SecretValue({ status }: { status: SecretFieldStatus }) {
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

function SecretRow({
  envName,
  field,
  help,
  label,
  placeholder,
  prefix,
  secretsKeyOk,
  status,
}: {
  envName: string;
  field: SlackField;
  help: string;
  label: string;
  placeholder: string;
  /** What every valid value starts with, checked before sending. */
  prefix?: string;
  secretsKeyOk: boolean;
  status: SecretFieldStatus;
}) {
  const save = useSave();
  let verb = "Set";
  if (saved(status)) {
    verb = "Replace";
  } else if (status.source === "environment") {
    verb = "Override";
  }
  const inputId = `slack-${field}`;
  const unreadable =
    status.source === "unreadable"
      ? " Data Hub can’t read the saved value, so paste it again."
      : "";

  return (
    <ValueRow
      action={
        <ValueRowDialog
          accessibleLabel={`${verb} ${lower(label)}`}
          description={`${help}${unreadable}`}
          disabledReason={
            secretsKeyOk
              ? undefined
              : "Data Hub can’t save secrets until INTEGRATION_SECRETS_KEY is set on the server."
          }
          extraAction={
            saved(status)
              ? (close) => (
                  <RemoveSavedValueButton
                    onRemove={async () => {
                      const error = await save(
                        SLACK_APP_URL,
                        { [field]: null } satisfies SlackPatch,
                        `Removed the saved ${lower(label)}`
                      );
                      if (error) {
                        toast.error(error);
                        return;
                      }
                      close();
                    }}
                  />
                )
              : undefined
          }
          id={buttonId(field)}
          onSave={(data) => {
            const value = String(data.get("value") ?? "").trim();
            if (!value) {
              return Promise.resolve(`Enter a ${lower(label)}.`);
            }
            if (prefix && !value.startsWith(prefix)) {
              return Promise.resolve(`${label}s start with ${prefix}`);
            }
            return save(
              SLACK_APP_URL,
              { [field]: value } satisfies SlackPatch,
              `${label} saved`
            );
          }}
          title={`${verb} the ${lower(label)}`}
          triggerLabel={verb}
        >
          <Field>
            <FieldLabel htmlFor={inputId}>{label}</FieldLabel>
            <SecretInput
              autoFocus
              id={inputId}
              name="value"
              placeholder={placeholder}
            />
            <FieldDescription>
              A value saved here is used instead of{" "}
              <span className="font-mono" translate="no">
                {envName}
              </span>{" "}
              on the server.
            </FieldDescription>
          </Field>
        </ValueRowDialog>
      }
      label={label}
    >
      <SecretValue status={status} />
    </ValueRow>
  );
}

function PlainRow({
  emptyText,
  envName,
  field,
  help,
  label,
  required = false,
  status,
}: {
  emptyText: string;
  envName: string;
  field: SlackField;
  help: string;
  label: string;
  /** Without it, saving an empty value just leaves things as they are. */
  required?: boolean;
  status: PlainFieldStatus;
}) {
  const save = useSave();
  let verb = "Set";
  if (status.source === "environment") {
    verb = "Override";
  } else if (status.source === "database") {
    verb = "Change";
  }
  const savedValue = status.source === "database" ? status.value : null;
  const inputId = `slack-${field}`;

  return (
    <ValueRow
      action={
        <ValueRowDialog
          accessibleLabel={`${verb} ${lower(label)}`}
          description={help}
          id={buttonId(field)}
          onSave={(data) => {
            const value = String(data.get("value") ?? "").trim();
            if (value === (savedValue ?? "")) {
              return Promise.resolve(null);
            }
            if (!value) {
              if (savedValue) {
                return save(
                  SLACK_APP_URL,
                  { [field]: null } satisfies SlackPatch,
                  `Removed the saved ${lower(label)}`
                );
              }
              return Promise.resolve(
                required ? `Enter a ${lower(label)}.` : null
              );
            }
            return save(
              SLACK_APP_URL,
              { [field]: value } satisfies SlackPatch,
              `${label} saved`
            );
          }}
          title={`${verb} the ${lower(label)}`}
          triggerLabel={verb}
        >
          <Field>
            <FieldLabel htmlFor={inputId}>{label}</FieldLabel>
            <Input
              autoComplete="off"
              autoFocus
              className="font-mono"
              defaultValue={savedValue ?? ""}
              id={inputId}
              name="value"
              spellCheck={false}
            />
            <FieldDescription>
              {savedValue ? "Leave it empty to remove the saved value. " : ""}A
              value saved here is used instead of{" "}
              <span className="font-mono" translate="no">
                {envName}
              </span>{" "}
              on the server.
            </FieldDescription>
          </Field>
        </ValueRowDialog>
      }
      label={label}
    >
      {status.value ? (
        <code className="break-all font-mono text-[13px]">{status.value}</code>
      ) : (
        <span className="text-muted-foreground">{emptyText}</span>
      )}
      {status.source === "environment" ? (
        <Badge variant="secondary">Set on server</Badge>
      ) : null}
    </ValueRow>
  );
}

function RemoveSavedValueButton({
  onRemove,
}: {
  onRemove: () => Promise<void>;
}) {
  const [removing, setRemoving] = useState(false);
  return (
    <Button
      disabled={removing}
      onClick={async () => {
        setRemoving(true);
        try {
          await onRemove();
        } finally {
          setRemoving(false);
        }
      }}
      type="button"
      variant="destructiveOutline"
    >
      {removing ? (
        <Loader2
          className="animate-spin motion-reduce:animate-none"
          data-icon="inline-start"
        />
      ) : null}
      Remove saved value
    </Button>
  );
}

export function SlackChannelPosts({
  configured,
  lastUpdated,
}: {
  configured: boolean;
  lastUpdated: LastUpdated | null;
}) {
  const save = useSave();
  const timeZone = useViewerTimeZone();
  const verb = configured ? "Replace" : "Set";
  const changedBy = lastUpdated?.byName ?? lastUpdated?.byEmail;

  return (
    <SettingsSection
      description="Posts every new instrument run to one team channel. Personal messages are set by each person under Notifications."
      title="Channel posts"
    >
      <SettingsCard className="divide-y">
        <ValueRow
          action={
            <ValueRowDialog
              accessibleLabel={`${verb} webhook`}
              description={
                <>
                  <a
                    className="text-foreground underline underline-offset-2 hover:no-underline"
                    href={WEBHOOK_HELP_URL}
                    rel="noopener noreferrer"
                    target="_blank"
                  >
                    Create an incoming webhook
                  </a>{" "}
                  for the channel in your Slack app, then paste its URL.
                </>
              }
              id={WEBHOOK_BUTTON_ID}
              onSave={(data) => {
                const parsed = slackWebhookUrlSchema.safeParse(
                  String(data.get("value") ?? "")
                );
                if (!parsed.success) {
                  return Promise.resolve(
                    parsed.error.issues[0]?.message ?? "Enter a webhook URL."
                  );
                }
                return save(
                  SLACK_CHANNEL_URL,
                  { webhook_url: parsed.data },
                  "Channel webhook saved"
                );
              }}
              title={`${verb} the channel webhook`}
              triggerLabel={verb}
            >
              <Field>
                <FieldLabel htmlFor="slack-channel-webhook">
                  Webhook URL
                </FieldLabel>
                <SecretInput
                  autoFocus
                  id="slack-channel-webhook"
                  name="value"
                  placeholder="https://hooks.slack.com/services/…"
                />
              </Field>
            </ValueRowDialog>
          }
          label="Webhook"
        >
          {configured ? (
            <Badge variant="success">Saved</Badge>
          ) : (
            <span className="text-muted-foreground">Not set</span>
          )}
        </ValueRow>
        {lastUpdated ? (
          <SettingsCardFooter suppressHydrationWarning>
            Last changed{" "}
            <span title={formatDateTime(new Date(lastUpdated.at), timeZone)}>
              {formatRelativeTime(lastUpdated.at)}
            </span>
            {changedBy ? ` by ${changedBy}` : null}
          </SettingsCardFooter>
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

/**
 * Actions that stop something working. Each row shows only when there's
 * something to remove, and the section is left out when neither applies.
 */
export function SlackDangerZone({
  channelConfigured,
  credentialsSaved,
}: {
  channelConfigured: boolean;
  credentialsSaved: boolean;
}) {
  const save = useSave();
  const [confirming, setConfirming] = useState<
    "webhook" | "credentials" | null
  >(null);
  // Where focus goes when a dialog closes: the button that opened it, or,
  // once the action worked and that button is gone, the row that changed.
  const returnFocusRef = useRef<HTMLElement | null>(null);

  function ask(kind: "webhook" | "credentials") {
    return (event: MouseEvent<HTMLButtonElement>) => {
      returnFocusRef.current = event.currentTarget;
      setConfirming(kind);
    };
  }

  async function confirm(
    url: string,
    body: unknown,
    success: string,
    nextFocusId: string
  ): Promise<boolean> {
    const error = await save(url, body, success);
    if (error) {
      toast.error(error);
      return false;
    }
    returnFocusRef.current = document.getElementById(nextFocusId);
    return true;
  }

  return (
    <>
      {channelConfigured || credentialsSaved ? (
        <SettingsSection title="Danger zone">
          <SettingsCard variant="danger">
            {channelConfigured ? (
              <DangerRow
                action={
                  <Button
                    onClick={ask("webhook")}
                    size="sm"
                    type="button"
                    variant="destructiveOutline"
                  >
                    Remove webhook
                  </Button>
                }
                description="Removes the webhook. New runs are no longer posted to the channel."
                title="Stop channel posts"
              />
            ) : null}
            {credentialsSaved ? (
              <DangerRow
                action={
                  <Button
                    aria-label="Clear saved credentials"
                    onClick={ask("credentials")}
                    size="sm"
                    type="button"
                    variant="destructiveOutline"
                  >
                    Clear
                  </Button>
                }
                description="Data Hub goes back to the Slack values set on the server."
                title="Clear saved credentials"
              />
            ) : null}
          </SettingsCard>
        </SettingsSection>
      ) : null}
      {/* Outside the section, which is gone once its last row is. */}
      <ConfirmDialog
        confirmLabel="Remove webhook"
        description="Data Hub stops posting new runs to the channel and deletes the saved webhook URL. To post again, set a webhook."
        onConfirm={() =>
          confirm(
            SLACK_CHANNEL_URL,
            { webhook_url: null },
            "Channel webhook removed",
            WEBHOOK_BUTTON_ID
          )
        }
        onOpenChange={(open) => setConfirming(open ? "webhook" : null)}
        open={confirming === "webhook"}
        returnFocusRef={returnFocusRef}
        title="Stop posting new runs to Slack?"
        variant="destructive"
      />
      <ConfirmDialog
        confirmLabel="Clear credentials"
        description="Data Hub deletes the bot token, client ID, client secret and workspace saved here, and uses the values set on the server instead. If the server has none, direct messages and Connect Slack stop working."
        onConfirm={() =>
          confirm(
            SLACK_APP_URL,
            {
              bot_token: null,
              client_id: null,
              client_secret: null,
              team_id: null,
            } satisfies SlackPatch,
            "Saved Slack credentials cleared",
            buttonId("bot_token")
          )
        }
        onOpenChange={(open) => setConfirming(open ? "credentials" : null)}
        open={confirming === "credentials"}
        returnFocusRef={returnFocusRef}
        title="Clear the saved Slack credentials?"
        variant="destructive"
      />
    </>
  );
}
