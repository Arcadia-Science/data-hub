"use client";

import type { LINEAR_CLIENT_CREDENTIALS_OFF } from "@arcadiascience/app-feedback-toolkit/server";
import { CircleAlert } from "lucide-react";
import {
  CopyValue,
  InLinearInstructions,
  LINEAR_APPS_URL,
  LINEAR_NEW_APP_URL,
  LinearLinkButton,
} from "@/components/integrations/linear/in-linear";
import {
  type SaveFailure,
  useLinearSettings,
} from "@/components/integrations/linear/linear-settings-context";
import { SecretInput } from "@/components/integrations/secret-input";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { FEEDBACK_APP } from "@/lib/feedback-app";

// The package exports this code only from its server entry, so only the type
// can come from there.
export const CLIENT_CREDENTIALS_OFF: typeof LINEAR_CLIENT_CREDENTIALS_OFF =
  "LINEAR_CLIENT_CREDENTIALS_OFF";

export function ConnectInstructions() {
  const { settings } = useLinearSettings();
  return (
    <InLinearInstructions href={LINEAR_NEW_APP_URL}>
      <li>
        Go to <strong>Settings → API → OAuth applications</strong> and create a
        new application.
      </li>
      <li>
        Name it <strong>{FEEDBACK_APP.appName}</strong>. Linear shows this name
        on every issue it files.
      </li>
      <li>
        Linear asks for a callback URL. Data Hub doesn’t use one, so paste this:
        <CopyValue label="Callback URL" value={settings.appUrl} />
      </li>
      <li>
        Turn on <strong>Client credentials</strong>.
      </li>
      <li>
        Save, then copy the <strong>client ID</strong> and{" "}
        <strong>client secret</strong>.
      </li>
    </InLinearInstructions>
  );
}

/** The client ID and secret. The form around them calls `connect`. */
export function ConnectFields() {
  const { settings } = useLinearSettings();
  return (
    <div className="flex flex-col gap-4">
      <Field>
        <FieldLabel htmlFor="linear-client-id">Client ID</FieldLabel>
        <Input
          autoComplete="off"
          className="font-mono"
          defaultValue={settings.clientId ?? ""}
          id="linear-client-id"
          name="client_id"
          placeholder="Paste the client ID…"
          spellCheck={false}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor="linear-client-secret">Client secret</FieldLabel>
        <SecretInput
          id="linear-client-secret"
          name="client_secret"
          placeholder="Paste the client secret…"
        />
      </Field>
    </div>
  );
}

/** Why Linear turned the credentials down, and what to do about it. */
export function ConnectError({ failure }: { failure: SaveFailure }) {
  if (failure.code !== CLIENT_CREDENTIALS_OFF) {
    return failure.message;
  }
  // The form announces its errors, so this doesn't announce itself again.
  return (
    <Alert role="group" variant="destructive">
      <CircleAlert aria-hidden="true" />
      <AlertTitle>Client credentials are off for this app</AlertTitle>
      <AlertDescription className="flex flex-col items-start gap-3">
        <p>
          Linear lets Data Hub sign in as the app only after you turn them on.
          In Linear, open the app, turn on Client credentials, and then choose
          Connect again.
        </p>
        <LinearLinkButton href={LINEAR_APPS_URL}>
          Open the app in Linear
        </LinearLinkButton>
      </AlertDescription>
    </Alert>
  );
}
