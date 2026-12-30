"use client";

import {
  type FeedbackCreatedJson,
  FeedbackRequestError,
  type LinearTestReportJson,
} from "@arcadiascience/app-feedback-toolkit/client";
import { Check, Circle, Loader2 } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { LinearLinkButton } from "@/components/integrations/linear/in-linear";
import { useLinearSettings } from "@/components/integrations/linear/linear-settings-context";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useVisibleInterval } from "@/hooks/use-visible-interval";
import { feedbackClient } from "@/lib/feedback-client";
import { withoutAppLabels } from "@/lib/feedback-report";
import { cn } from "@/lib/utils";

const POLL_MS = 2000;
// How long to wait for Linear's update once the issue has closed.
const WAIT_MS = 60_000;

export const TEST_REPORT_SUMMARY =
  "Check the whole path, from a new report to the message its sender gets.";

/** The finished page's button, with the test in a window of its own. */
export function TestReportDialog() {
  const { refreshAndGoTo } = useLinearSettings();
  const [open, setOpen] = useState(false);

  function handleOpenChange(next: boolean) {
    setOpen(next);
    if (!next) {
      // The test may have brought a newer update from Linear.
      refreshAndGoTo("finished");
    }
  }

  return (
    <Dialog onOpenChange={handleOpenChange} open={open}>
      <DialogTrigger asChild>
        <Button size="sm" type="button" variant="outline">
          Send test report
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[calc(100svh-2rem)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Send a test report</DialogTitle>
          <DialogDescription>{TEST_REPORT_SUMMARY}</DialogDescription>
        </DialogHeader>
        <TestReport
          leaveLabel="Close"
          onLeave={() => handleOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}

/**
 * Files a report as the admin and follows it until its closing update has come
 * back from Linear and the admin has been told. It files nothing until the
 * admin chooses to.
 */
export function TestReport({
  leaveLabel,
  onLeave,
}: {
  /** The button that gives up on the test. It says "Done" after the test. */
  leaveLabel: string;
  onLeave: () => void;
}) {
  const { settings } = useLinearSettings();
  const [sent, setSent] = useState<FeedbackCreatedJson["feedback"] | null>(
    null
  );
  const [progress, setProgress] = useState<LinearTestReportJson | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checkFailed, setCheckFailed] = useState(false);
  const [sending, setSending] = useState(false);
  // When the wait for the closing update started. Null until the issue closes.
  const [waitingSince, setWaitingSince] = useState<number | null>(null);
  const [gaveUp, setGaveUp] = useState(false);
  const stagesRef = useRef<HTMLOListElement>(null);

  // Data Hub records what it did once Linear's closing update arrives, so any
  // outcome ends the test. Only "delivered" means the admin was told.
  const finished = Boolean(progress?.notification);
  const updateReceived = progress?.update_received === true;
  const leaveText = finished ? "Done" : leaveLabel;

  async function send() {
    if (sending) {
      return;
    }
    setSending(true);
    setError(null);
    try {
      const { feedback } = await feedbackClient.linear.sendTestReport();
      setSent(feedback);
    } catch (cause) {
      setError(
        cause instanceof FeedbackRequestError
          ? cause.message
          : "Couldn't send the test report. Check your connection and try again."
      );
    } finally {
      setSending(false);
    }
  }

  useVisibleInterval(
    sent !== null && !finished && !gaveUp,
    POLL_MS,
    async () => {
      if (!sent) {
        return;
      }
      try {
        const next = await feedbackClient.linear.getTestReport(sent.id);
        setProgress(next);
        setCheckFailed(false);
        if (next.closed) {
          setWaitingSince((since) => since ?? Date.now());
        }
      } catch {
        setCheckFailed(true);
      }
    }
  );

  useEffect(() => {
    if (waitingSince === null || updateReceived || finished) {
      return;
    }
    const timer = window.setTimeout(() => setGaveUp(true), WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [waitingSince, updateReceived, finished]);

  // The button that sent the report is gone now, so focus moves to what it
  // started.
  useEffect(() => {
    if (sent) {
      stagesRef.current?.focus();
    }
  }, [sent]);

  return (
    <div className="flex flex-col gap-4 text-sm">
      <p className="text-pretty">
        Data Hub files a report as you. When you close it in Linear, Data Hub
        tells you, the same way it tells anyone who sends feedback.
      </p>
      {settings.webhookSecret.set ? null : (
        <p className="text-pretty text-muted-foreground">
          Status updates aren’t set up, so Data Hub won’t hear when the issue
          closes. Set the signing secret first to test the whole path.
        </p>
      )}
      <div aria-live="polite" className="flex flex-col gap-4 empty:hidden">
        {error ? <p className="text-destructive">{error}</p> : null}
        {sent ? (
          <ol
            aria-label="Test progress"
            className="flex flex-col gap-3.5 outline-none"
            ref={stagesRef}
            tabIndex={-1}
          >
            <SentStage report={sent} />
            <ClosedStage progress={progress} report={sent} />
            <NotifiedStage progress={progress} />
          </ol>
        ) : null}
        {checkFailed && !finished ? (
          <p className="text-muted-foreground">
            Couldn’t check the test. Trying again…
          </p>
        ) : null}
        {gaveUp && progress && !updateReceived ? (
          <MissingUpdate
            onRetry={() => {
              setGaveUp(false);
              setWaitingSince(Date.now());
              // This button goes away, so focus moves back to the stages.
              stagesRef.current?.focus();
            }}
            progress={progress}
          />
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        {sent ? null : (
          <Button aria-disabled={sending} onClick={send} type="button">
            {sending ? (
              <Loader2
                className="animate-spin motion-reduce:animate-none"
                data-icon="inline-start"
              />
            ) : null}
            {sending
              ? "Sending the test report…"
              : error
                ? "Try again"
                : "Send test report"}
          </Button>
        )}
        <Button
          onClick={onLeave}
          type="button"
          variant={finished ? "default" : "ghost"}
        >
          {leaveText}
        </Button>
      </div>
    </div>
  );
}

function SentStage({ report }: { report: FeedbackCreatedJson["feedback"] }) {
  const { identifier, labels, team_name, url } = report.linear_issue;
  const [label] = withoutAppLabels(labels);
  return (
    <Stage state="done">
      <p>
        <strong>Report sent.</strong> Linear created {identifier} in {team_name}
        {label ? `, with the ${label.name} label` : ""}.
      </p>
      <LinearLinkButton href={url}>Open {identifier}</LinearLinkButton>
    </Stage>
  );
}

function ClosedStage({
  progress,
  report,
}: {
  progress: LinearTestReportJson | null;
  report: FeedbackCreatedJson["feedback"];
}) {
  const { identifier } = report.linear_issue;
  if (progress?.closed) {
    return (
      <Stage state="done">
        <p>
          {identifier} is {progress.state_name}.
        </p>
      </Stage>
    );
  }
  return (
    <Stage state="active">
      <p>
        <strong>Waiting for {identifier} to close.</strong> In Linear, move it
        to Done.
      </p>
    </Stage>
  );
}

function NotifiedStage({
  progress,
}: {
  progress: LinearTestReportJson | null;
}) {
  switch (progress?.notification?.outcome) {
    case "delivered":
      return (
        <Stage state="done">
          <p>You got a Data Hub notification.</p>
        </Stage>
      );
    case "disabled":
      return (
        <Stage state="done">
          <p>
            The update arrived, but your notifications for feedback are off.
          </p>
          <Link
            className="underline underline-offset-2 hover:no-underline"
            href="/settings/notifications"
            prefetch={false}
          >
            Open Notifications
          </Link>
        </Stage>
      );
    case "none":
      return (
        <Stage state="done">
          <p>The update arrived, but Data Hub sent no notification for it.</p>
        </Stage>
      );
    default:
      return (
        <Stage state={progress?.closed ? "active" : "pending"}>
          <p>You get a Data Hub notification that says Resolved (Done).</p>
        </Stage>
      );
  }
}

function MissingUpdate({
  onRetry,
  progress,
}: {
  onRetry: () => void;
  progress: LinearTestReportJson;
}) {
  const count = progress.webhook_rejections;
  const refused =
    count > 0
      ? ` Data Hub rejected Linear’s last ${count === 1 ? "update" : `${count} updates`}${
          progress.last_webhook_rejection_reason === "signature"
            ? " because the signing secret doesn’t match"
            : ""
        }.`
      : "";
  return (
    <div className="flex flex-col items-start gap-2">
      <p className="text-pretty">
        {progress.identifier} closed, but no update has arrived.{refused} Linear
        may have turned the webhook off after repeated failures. Check the
        webhook’s signing secret.
      </p>
      <Button onClick={onRetry} size="sm" type="button" variant="outline">
        Check again
      </Button>
    </div>
  );
}

const STAGE_LABEL = {
  active: "In progress: ",
  done: "Done: ",
  pending: "Not started: ",
} as const;

function Stage({
  children,
  state,
}: {
  children: ReactNode;
  state: keyof typeof STAGE_LABEL;
}) {
  return (
    <li
      className={cn(
        "grid grid-cols-[1.25rem_minmax(0,1fr)] gap-2.5",
        state === "pending" && "text-muted-foreground"
      )}
    >
      <span aria-hidden="true" className="flex h-5 items-center justify-center">
        {state === "done" ? (
          <Check className="size-4 text-green-600 dark:text-green-400" />
        ) : null}
        {state === "active" ? (
          <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
        ) : null}
        {state === "pending" ? <Circle className="size-4" /> : null}
      </span>
      <div className="flex flex-col items-start gap-1.5">
        <span className="sr-only">{STAGE_LABEL[state]}</span>
        {children}
      </div>
    </li>
  );
}
