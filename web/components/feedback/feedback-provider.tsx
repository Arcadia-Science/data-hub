"use client";

import dynamic from "next/dynamic";
import { createContext, type ReactNode, use, useState } from "react";
import { toast } from "sonner";
import { LoadErrorBoundary } from "@/components/load-error-boundary";
import { preloader } from "@/lib/preload";

const loadDialog = () => import("@/components/feedback/send-feedback-dialog");

// The form brings its own form library, which most page loads never need.
const SendFeedbackDialog = dynamic(
  () => loadDialog().then((module) => module.SendFeedbackDialog),
  { ssr: false }
);

interface FeedbackContextValue {
  /** Opens the Send feedback window. */
  open: () => void;
  /** Starts loading the window before it is asked for, such as on hover. */
  preload: () => void;
}

const FeedbackContext = createContext<FeedbackContextValue | null>(null);

export function useFeedback(): FeedbackContextValue {
  const value = use(FeedbackContext);
  if (!value) {
    throw new Error("useFeedback must be used inside FeedbackProvider");
  }
  return value;
}

const preload = preloader(loadDialog);

/**
 * Owns the Send feedback window for the whole signed-in shell. The account menu
 * can't hold it, because a menu item is gone once the menu closes.
 */
export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  // Stays true after the first open. The window then keeps a half-written
  // report while it is closed.
  const [mounted, setMounted] = useState(false);

  function openDialog() {
    setMounted(true);
    setOpen(true);
  }

  // Without the boundary below, a failed download would replace the whole app
  // with an error page. Unmounting lets the next click show the message again.
  function handleLoadError() {
    setMounted(false);
    setOpen(false);
    toast.error(
      "Couldn’t load the feedback form. Reload the page to try again."
    );
  }

  return (
    <FeedbackContext value={{ open: openDialog, preload }}>
      {children}
      {mounted ? (
        <LoadErrorBoundary fallback={null} onError={handleLoadError}>
          <SendFeedbackDialog onOpenChange={setOpen} open={open} />
        </LoadErrorBoundary>
      ) : null}
    </FeedbackContext>
  );
}
