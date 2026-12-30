"use client";

import { useState } from "react";
import {
  SendFeedbackForm,
  useSendFeedbackForm,
} from "@/components/feedback/send-feedback-form";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { FEEDBACK_APP } from "@/lib/feedback-app";

// The window opens from the account menu. Its menu item is gone by the time the
// window closes, so focus goes to the account button. On a phone that button
// is gone too if the sidebar has closed, so focus goes to the button that opens
// the sidebar.
function focusAccountMenu(event: Event) {
  const target =
    document.querySelector<HTMLElement>("[data-account-menu]") ??
    document.querySelector<HTMLElement>("[data-sidebar=trigger]");
  if (target) {
    // Skips Radix's own handler, which would focus a missing trigger.
    event.preventDefault();
    target.focus();
  }
}

/**
 * The window behind Feedback in the account menu. The form's values live here
 * and not in the window's content, which unmounts on close, so a half-written
 * report is still there when the window opens again.
 */
export function SendFeedbackDialog({
  onOpenChange,
  open,
}: {
  onOpenChange: (open: boolean) => void;
  open: boolean;
}) {
  const [sent, setSent] = useState<{ duplicate: boolean } | null>(null);
  const { form, submitError } = useSendFeedbackForm(setSent);

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent
        className="max-h-[90svh] overflow-y-auto sm:max-w-lg"
        onCloseAutoFocus={(event) => {
          // Runs once the window has faded out, so the message doesn't turn
          // back into an empty form while it is still visible.
          setSent(null);
          focusAccountMenu(event);
        }}
      >
        {sent ? (
          <DialogHeader>
            <DialogTitle>Feedback sent</DialogTitle>
            <DialogDescription>
              {sent.duplicate
                ? "You already sent a report with this title, and it is still open. We kept that one."
                : "Workspace admins can see this report. You’ll get a notification when someone resolves or declines it."}
            </DialogDescription>
          </DialogHeader>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Send feedback</DialogTitle>
              <DialogDescription>
                Report a bug or request about {FEEDBACK_APP.appName}. Problems
                with a specific run belong in a comment on that run.
              </DialogDescription>
            </DialogHeader>
            <SendFeedbackForm form={form} submitError={submitError} />
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
