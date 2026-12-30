"use client";

// The Linear settings the page loaded, where the admin is in the setup, and
// every change they can make. The steps and the dialogs share these, so each
// change is written once. After a change the page loads its data again.

import {
  FeedbackRequestError,
  type LinearConfigPutBody,
} from "@arcadiascience/app-feedback-toolkit/client";
import { useRouter } from "next/navigation";
import {
  createContext,
  type ReactNode,
  use,
  useState,
  useTransition,
} from "react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { useVisibleInterval } from "@/hooks/use-visible-interval";
import { feedbackClient } from "@/lib/feedback-client";
import {
  firstLinearView,
  type LinearChoice,
  type LinearDestination,
  type LinearSettingsData,
  type LinearStep,
  type LinearView,
  linearView,
} from "@/lib/integrations/linear-setup";

const UPDATE_POLL_MS = 3000;

export interface SaveFailure {
  /** The route's code, such as LINEAR_CLIENT_CREDENTIALS_OFF. */
  code: string | null;
  message: string;
}

interface LinearSettingsContextValue {
  /** Saves the client ID and secret. Resolves to null when Linear accepts them. */
  connect: (data: FormData) => Promise<SaveFailure | null>;
  disconnect: () => Promise<boolean>;
  goTo: (view: LinearView) => void;
  /** True while a saved change or a move is still loading. */
  isMoving: boolean;
  /**
   * True once the admin has done something on the page. A step takes focus only
   * then, because moving focus on page load would scroll the page.
   */
  moved: boolean;
  /** Loads the page's data again, then shows `view`. */
  refreshAndGoTo: (view: LinearView) => void;
  /** Saves the team, project, and labels. Resolves to an error message, or null. */
  saveDestination: (data: FormData) => Promise<string | null>;
  /** Saves the webhook's signing secret. Resolves to an error message, or null. */
  saveSigningSecret: (data: FormData) => Promise<string | null>;
  settings: LinearSettingsData;
  view: LinearView;
}

const LinearSettingsContext = createContext<LinearSettingsContextValue | null>(
  null
);

export function useLinearSettings(): LinearSettingsContextValue {
  const value = use(LinearSettingsContext);
  if (!value) {
    throw new Error(
      "useLinearSettings must be used inside LinearSettingsProvider"
    );
  }
  return value;
}

/** What to tell the admin when a request to a Linear route fails. */
export function toFailure(error: unknown): SaveFailure {
  if (error instanceof FeedbackRequestError) {
    // Validation messages start with the field's name, as in "team: …".
    const message = error.message.replace(/^[a-z_.]+: /, "");
    return { code: error.code, message };
  }
  return {
    code: null,
    message: "Couldn't reach Data Hub. Check your connection and try again.",
  };
}

// The name of the workspace that new credentials belong to, when it isn't the
// one that is connected. The route refuses those until the admin confirms.
function otherWorkspaceName(error: unknown): string | null {
  if (!(error instanceof FeedbackRequestError && error.code === "CONFLICT")) {
    return null;
  }
  const name = error.details?.workspace_name;
  return typeof name === "string" ? name : null;
}

function textField(data: FormData, name: string): string {
  return String(data.get(name) ?? "").trim();
}

// The lists from Linear carry more, such as a label's color, which isn't saved.
function savedFields(choice: LinearChoice | null) {
  return (
    choice && {
      id: choice.id,
      name: choice.name,
      key: choice.key,
      url: choice.url,
    }
  );
}

export function LinearSettingsProvider({
  children,
  settings,
}: {
  children: ReactNode;
  settings: LinearSettingsData;
}) {
  const router = useRouter();
  const [chosen, setChosen] = useState(() => firstLinearView(settings));
  const [moved, setMoved] = useState(false);
  const [isMoving, startMoving] = useTransition();
  const [workspaceQuestion, setWorkspaceQuestion] = useState<{
    answer: (connect: boolean) => void;
    name: string;
  } | null>(null);
  const [askingWorkspace, setAskingWorkspace] = useState(false);
  const view = linearView(settings, chosen);

  // Linear's first update can arrive at any time after the webhook is added.
  const waitingForUpdate =
    settings.webhookSecret.set &&
    settings.connection === "connected" &&
    settings.lastWebhookAt === null;
  useVisibleInterval(waitingForUpdate, UPDATE_POLL_MS, async () => {
    try {
      const setup = await feedbackClient.linear.getSetup();
      if (setup.last_webhook_at || setup.webhook_rejections > 0) {
        router.refresh();
      }
    } catch {
      // The next tick asks again.
    }
  });

  function goTo(next: LinearView) {
    setMoved(true);
    setChosen(next);
  }

  // One transition, so the new view and the data it needs appear together.
  function refreshAndGoTo(next: LinearView) {
    setMoved(true);
    startMoving(() => {
      router.refresh();
      setChosen(next);
    });
  }

  // During the setup, saving moves on to the next step. On the finished page it
  // stays put and says that it worked.
  function afterSave(nextStep: LinearStep, message: string) {
    if (view === "finished") {
      toast.success(message);
      refreshAndGoTo("finished");
      return;
    }
    refreshAndGoTo(nextStep);
  }

  function confirmWorkspace(name: string): Promise<boolean> {
    return new Promise((resolve) => {
      setWorkspaceQuestion({ answer: resolve, name });
      setAskingWorkspace(true);
    });
  }

  async function connect(data: FormData): Promise<SaveFailure | null> {
    const credentials = {
      client_id: textField(data, "client_id"),
      client_secret: textField(data, "client_secret"),
    };
    if (!(credentials.client_id && credentials.client_secret)) {
      return { code: null, message: "Enter the client ID and client secret." };
    }
    try {
      await feedbackClient.linear.connect(credentials);
    } catch (error) {
      const workspace = otherWorkspaceName(error);
      if (workspace === null) {
        return toFailure(error);
      }
      if (!(await confirmWorkspace(workspace))) {
        return {
          code: null,
          message: `These credentials belong to ${workspace}, a different Linear workspace. Nothing was changed.`,
        };
      }
      try {
        await feedbackClient.linear.connect({
          ...credentials,
          confirm_workspace_change: true,
        });
      } catch (retryError) {
        return toFailure(retryError);
      }
    }
    afterSave("destination", "Linear credentials saved");
    return null;
  }

  async function save(body: LinearConfigPutBody): Promise<string | null> {
    try {
      await feedbackClient.linear.save(body);
      return null;
    } catch (error) {
      return toFailure(error).message;
    }
  }

  async function saveDestination(data: FormData): Promise<string | null> {
    // `DestinationFields` keeps its choices in one hidden input.
    const { labels, project, team } = JSON.parse(
      textField(data, "destination")
    ) as LinearDestination;
    if (!team) {
      return "Choose a team.";
    }
    const error = await save({
      team: savedFields(team),
      project: savedFields(project),
      labels: {
        bug: savedFields(labels.bug),
        feature_request: savedFields(labels.feature_request),
        other: savedFields(labels.other),
      },
    });
    if (!error) {
      afterSave("updates", "Saved where reports go");
    }
    return error;
  }

  async function saveSigningSecret(data: FormData): Promise<string | null> {
    const secret = textField(data, "signing_secret");
    if (!secret) {
      return "Paste the signing secret.";
    }
    const error = await save({ webhook_secret: secret });
    if (!error) {
      afterSave("updates", "Signing secret saved");
    }
    return error;
  }

  async function disconnect(): Promise<boolean> {
    try {
      await feedbackClient.linear.disconnect();
    } catch (error) {
      toast.error(toFailure(error).message);
      return false;
    }
    toast.success("Linear disconnected");
    refreshAndGoTo("connect");
    return true;
  }

  return (
    <LinearSettingsContext
      value={{
        connect,
        disconnect,
        goTo,
        isMoving,
        moved,
        refreshAndGoTo,
        saveDestination,
        saveSigningSecret,
        settings,
        view,
      }}
    >
      {children}
      <ConfirmDialog
        confirmLabel="Connect and clear setup"
        description="These credentials belong to a different Linear workspace. Connecting clears the team, project, labels, and signing secret. Issues already in Linear stay there."
        onConfirm={() => {
          workspaceQuestion?.answer(true);
          return Promise.resolve(true);
        }}
        onOpenChange={(open) => {
          setAskingWorkspace(open);
          if (!open) {
            // Does nothing after a yes, because a promise settles once.
            workspaceQuestion?.answer(false);
          }
        }}
        open={askingWorkspace}
        title={`Connect to ${workspaceQuestion?.name ?? "Linear"}?`}
      />
    </LinearSettingsContext>
  );
}
