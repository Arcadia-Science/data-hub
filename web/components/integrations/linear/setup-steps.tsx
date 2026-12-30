"use client";

// The first-time setup: four steps in one card. A finished step shrinks to one
// line, and only the current one shows its instructions and form.

import { Check, ChevronRight, Loader2, TriangleAlert } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  CLIENT_CREDENTIALS_OFF,
  ConnectError,
  ConnectFields,
  ConnectInstructions,
} from "@/components/integrations/linear/connect-fields";
import { DestinationFields } from "@/components/integrations/linear/destination-fields";
import { CopyValue } from "@/components/integrations/linear/in-linear";
import { useLinearSettings } from "@/components/integrations/linear/linear-settings-context";
import {
  LastUpdate,
  RefusedUpdatesAlert,
  SigningSecretField,
  WebhookInstructions,
} from "@/components/integrations/linear/status-updates";
import {
  TEST_REPORT_SUMMARY,
  TestReport,
} from "@/components/integrations/linear/test-report";
import { SettingsCard } from "@/components/settings/settings-section";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { useViewerTimeZone } from "@/components/viewer-time-zone-provider";
import { useSaveForm } from "@/hooks/use-save-form";
import { formatDateTimeCompact } from "@/lib/date";
import {
  isLinearStepDone,
  LINEAR_STEPS,
  type LinearSettingsData,
  type LinearStep,
  nextOpenLinearStep,
} from "@/lib/integrations/linear-setup";
import { cn } from "@/lib/utils";

const STEP_TEXT: Record<LinearStep, { description: string; title: string }> = {
  connect: {
    title: "Connect your Linear app",
    description: "Data Hub signs in to Linear as an app to file reports.",
  },
  destination: {
    title: "Choose where reports go",
    description: "Pick the team, project, and labels for new reports.",
  },
  updates: {
    title: "Get status updates from Linear",
    description: "When an issue closes, Data Hub tells the person who sent it.",
  },
  test: { title: "Send a test report", description: TEST_REPORT_SUMMARY },
};

const STEP_BODY: Record<LinearStep, () => ReactNode> = {
  connect: ConnectStep,
  destination: DestinationStep,
  updates: UpdatesStep,
  test: TestStep,
};

/** What a finished step's one line says. */
function doneDetail(
  step: LinearStep,
  settings: LinearSettingsData,
  timeZone: string
): string {
  if (step === "connect") {
    return `Connected to ${settings.workspaceName ?? "Linear"}.`;
  }
  if (step === "destination") {
    const project = settings.project
      ? `, ${settings.project.name} project`
      : "";
    return `${settings.team?.name} team${project}. Feedback is on.`;
  }
  if (settings.connection === "needs_attention") {
    return "Not working. Data Hub is rejecting Linear’s updates.";
  }
  return settings.lastWebhookAt
    ? `Working. Linear’s last update arrived ${formatDateTimeCompact(new Date(settings.lastWebhookAt), timeZone)}.`
    : "Waiting for an update from Linear.";
}

export function SetupSteps({ current }: { current: LinearStep }) {
  const { goTo, settings } = useLinearSettings();
  const timeZone = useViewerTimeZone();
  return (
    <StepList>
      {LINEAR_STEPS.map((step, index) => {
        const { description, title } = STEP_TEXT[step];
        if (step === current) {
          const Body = STEP_BODY[step];
          return (
            <CurrentStep
              description={description}
              key={step}
              number={index + 1}
              title={title}
            >
              <Body />
            </CurrentStep>
          );
        }
        if (isLinearStepDone(settings, step)) {
          return (
            <StepRow
              action={
                <Button
                  onClick={() => goTo(step)}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  Change
                  <span className="sr-only">: {title}</span>
                </Button>
              }
              description={doneDetail(step, settings, timeZone)}
              key={step}
              marker={<Check aria-hidden="true" className="size-3.5" />}
              state="done"
              title={title}
            />
          );
        }
        return (
          <StepRow
            description={description}
            key={step}
            marker={index + 1}
            state="next"
            title={title}
          />
        );
      })}
    </StepList>
  );
}

/** Setup can't start until a developer sets the key that encrypts secrets. */
export function BlockedSetup() {
  const { settings } = useLinearSettings();
  return (
    <>
      <Alert>
        <TriangleAlert aria-hidden="true" />
        <AlertTitle>Data Hub can’t store Linear secrets yet</AlertTitle>
        <AlertDescription>
          <p className="mb-0!">
            This deployment has no usable{" "}
            <span className="font-mono" translate="no">
              {settings.secretsKeyName}
            </span>
            , which Data Hub needs to encrypt the client secret. Ask a developer
            to add it in Vercel and redeploy. This command makes one:
          </p>
          <CopyValue
            label="Command that makes the key"
            value="openssl rand -hex 32"
          />
        </AlertDescription>
      </Alert>
      <StepList>
        {LINEAR_STEPS.map((step, index) => (
          <StepRow
            description={
              step === "connect"
                ? "Opens once the key is set."
                : STEP_TEXT[step].description
            }
            key={step}
            marker={index + 1}
            state="next"
            title={STEP_TEXT[step].title}
          />
        ))}
      </StepList>
    </>
  );
}

function StepList({ children }: { children: ReactNode }) {
  return (
    <SettingsCard>
      <ol aria-label="Linear setup" className="divide-y">
        {children}
      </ol>
    </SettingsCard>
  );
}

const STEP_GRID = "grid grid-cols-[1.5rem_minmax(0,1fr)_auto] gap-x-4";

const MARKER_CLASS = {
  current: "bg-foreground text-background",
  done: "bg-green-100 text-green-700 dark:bg-green-950 dark:text-green-300",
  next: "text-muted-foreground ring-1 ring-border ring-inset",
} as const;

const STATE_LABEL = {
  current: "Current step: ",
  done: "Done: ",
  next: "Not started: ",
} as const;

type StepState = keyof typeof MARKER_CLASS;

function StepMarker({
  children,
  state,
}: {
  children: ReactNode;
  state: StepState;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-6 items-center justify-center rounded-full font-semibold text-xs",
        MARKER_CLASS[state]
      )}
    >
      {children}
    </span>
  );
}

/** A step that isn't open: finished, or still to come. */
function StepRow({
  action,
  description,
  marker,
  state,
  title,
}: {
  action?: ReactNode;
  description: string;
  marker: ReactNode;
  state: Exclude<StepState, "current">;
  title: string;
}) {
  return (
    <li className={cn("px-5 py-4", STEP_GRID)}>
      <StepMarker state={state}>{marker}</StepMarker>
      <div>
        <h2
          className={cn(
            "font-semibold leading-6",
            state === "next" && "text-muted-foreground"
          )}
        >
          <span className="sr-only">{STATE_LABEL[state]}</span>
          {title}
        </h2>
        <p className="text-pretty text-muted-foreground">{description}</p>
      </div>
      {action}
    </li>
  );
}

function CurrentStep({
  children,
  description,
  number,
  title,
}: {
  children: ReactNode;
  description: string;
  number: number;
  title: string;
}) {
  const { moved } = useLinearSettings();
  const headingRef = useRef<HTMLHeadingElement>(null);
  // Read once, when the step opens. Only a step the admin moved to takes focus.
  const [focusOnOpen] = useState(moved);
  useEffect(() => {
    if (focusOnOpen) {
      headingRef.current?.focus();
    }
  }, [focusOnOpen]);

  return (
    <li aria-current="step" className="px-5 py-5">
      <div className={STEP_GRID}>
        <StepMarker state="current">{number}</StepMarker>
        <div>
          <h2
            className="rounded-sm font-semibold leading-6 outline-none focus-visible:ring-2 focus-visible:ring-ring"
            ref={headingRef}
            tabIndex={-1}
          >
            <span className="sr-only">{STATE_LABEL.current}</span>
            {title}
          </h2>
          <p className="text-pretty text-muted-foreground">{description}</p>
        </div>
      </div>
      <div className="mt-4 flex min-w-0 flex-col gap-5 sm:ml-10">
        {children}
      </div>
    </li>
  );
}

/** A step's own form. Saving moves on, so its button waits for the next step. */
function StepForm({
  actions,
  children,
  note,
  onSave,
  saveLabel,
  savingLabel,
}: {
  /** More buttons after the save button. */
  actions?: ReactNode;
  children: ReactNode;
  /** One line after the buttons. */
  note?: string;
  onSave: (data: FormData) => Promise<ReactNode>;
  saveLabel: string;
  savingLabel: string;
}) {
  const { isMoving } = useLinearSettings();
  const { clearError, error, errorId, fieldsRef, handleSubmit, saving } =
    useSaveForm(onSave);
  const busy = saving || isMoving;
  const buttonText = busy ? savingLabel : saveLabel;
  return (
    <form
      className="flex flex-col gap-5"
      noValidate
      onChange={clearError}
      onSubmit={handleSubmit}
    >
      <fieldset
        aria-describedby={error ? errorId : undefined}
        className="min-w-0"
        disabled={busy}
        ref={fieldsRef}
      >
        {children}
      </fieldset>
      {error ? (
        <div className="text-destructive text-sm" id={errorId} role="alert">
          {error}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-3">
        <Button disabled={busy} type="submit">
          {busy ? (
            <Loader2
              className="animate-spin motion-reduce:animate-none"
              data-icon="inline-start"
            />
          ) : null}
          {buttonText}
        </Button>
        {actions}
        {note ? <p className="text-muted-foreground text-sm">{note}</p> : null}
      </div>
    </form>
  );
}

/** Leaves a finished step that was reopened, without changing it. */
function CancelChange({ step }: { step: LinearStep }) {
  const { goTo, settings } = useLinearSettings();
  if (!isLinearStepDone(settings, step)) {
    return null;
  }
  return (
    <Button
      onClick={() => goTo(nextOpenLinearStep(settings))}
      type="button"
      variant="ghost"
    >
      Cancel
    </Button>
  );
}

function ConnectStep() {
  const { connect } = useLinearSettings();
  const [instructionsOpen, setInstructionsOpen] = useState(true);
  const [canCollapse, setCanCollapse] = useState(false);

  return (
    <>
      <Collapsible onOpenChange={setInstructionsOpen} open={instructionsOpen}>
        {canCollapse ? (
          <CollapsibleTrigger asChild>
            <Button
              className="group mb-2"
              size="sm"
              type="button"
              variant="ghost"
            >
              <ChevronRight
                aria-hidden="true"
                className="group-data-[state=open]:rotate-90"
              />
              {instructionsOpen ? "Hide" : "Show"} the steps in Linear
            </Button>
          </CollapsibleTrigger>
        ) : null}
        <CollapsibleContent>
          <ConnectInstructions />
        </CollapsibleContent>
      </Collapsible>
      <StepForm
        actions={<CancelChange step="connect" />}
        note="Data Hub checks these with Linear before it saves them."
        onSave={async (data) => {
          const failure = await connect(data);
          if (failure?.code === CLIENT_CREDENTIALS_OFF) {
            // The error says what to do in Linear, so the steps for making a
            // new app would only get in its way.
            setCanCollapse(true);
            setInstructionsOpen(false);
          }
          return failure ? <ConnectError failure={failure} /> : null;
        }}
        saveLabel="Connect"
        savingLabel="Connecting…"
      >
        <ConnectFields />
      </StepForm>
    </>
  );
}

function DestinationStep() {
  const { saveDestination, settings } = useLinearSettings();
  const firstTime = settings.team === null;
  return (
    <StepForm
      actions={<CancelChange step="destination" />}
      note={
        firstTime
          ? "Everyone sees Feedback in their account menu after you save."
          : undefined
      }
      onSave={saveDestination}
      saveLabel={firstTime ? "Save and turn on feedback" : "Save"}
      savingLabel="Saving…"
    >
      <DestinationFields />
    </StepForm>
  );
}

function UpdatesStep() {
  const { goTo, moved, saveSigningSecret, settings } = useLinearSettings();
  const [replacing, setReplacing] = useState(false);
  const saved = settings.webhookSecret.set;

  if (saved && !replacing) {
    return (
      <>
        <WebhookInstructions />
        <RefusedUpdatesAlert />
        <div
          className="flex flex-wrap items-center gap-2 rounded-lg border px-4 py-3"
          role="status"
        >
          {settings.lastWebhookAt ? "Linear’s last update arrived " : null}
          <LastUpdate />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {/* Takes focus from the form it replaces once the secret is saved. */}
          <Button autoFocus={moved} onClick={() => goTo("test")} type="button">
            Continue
          </Button>
          <Button
            onClick={() => setReplacing(true)}
            type="button"
            variant="ghost"
          >
            Replace signing secret
          </Button>
        </div>
      </>
    );
  }

  return (
    <>
      <WebhookInstructions />
      <StepForm
        actions={
          replacing ? (
            <Button
              onClick={() => setReplacing(false)}
              type="button"
              variant="ghost"
            >
              Cancel
            </Button>
          ) : (
            <Button
              onClick={() => goTo("finished")}
              type="button"
              variant="ghost"
            >
              Skip for now
            </Button>
          )
        }
        onSave={async (data) => {
          const error = await saveSigningSecret(data);
          if (!error) {
            setReplacing(false);
          }
          return error;
        }}
        saveLabel="Save"
        savingLabel="Saving…"
      >
        {/* The button that opened this form is gone, so the field takes focus. */}
        <SigningSecretField autoFocus={replacing} />
      </StepForm>
    </>
  );
}

function TestStep() {
  const { refreshAndGoTo } = useLinearSettings();
  return (
    <TestReport
      leaveLabel="Skip the test"
      onLeave={() => refreshAndGoTo("finished")}
    />
  );
}
