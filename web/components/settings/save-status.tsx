"use client";

import { Check, Loader2 } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";

type SaveState = "idle" | "saving" | "saved";

// How long "Saved just now" stays before it goes back to "All changes saved".
const JUST_NOW_MS = 60_000;

const LABEL: Record<SaveState, string> = {
  idle: "All changes saved",
  saving: "Saving…",
  saved: "Saved just now",
};

interface SaveStatusContextValue {
  state: SaveState;
  track: (save: () => Promise<boolean>) => Promise<boolean>;
}

const SaveStatusContext = createContext<SaveStatusContextValue | null>(null);

/**
 * Shares one save status between a settings page's header and the switches
 * below it, which save the moment they're flipped. Wrap the whole page, so the
 * header can show the status before the switches stream in.
 */
export function SaveStatusProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState(0);
  const [savedRecently, setSavedRecently] = useState(false);

  const track = useCallback(async (save: () => Promise<boolean>) => {
    setPending((count) => count + 1);
    try {
      const saved = await save();
      if (saved) {
        setSavedRecently(true);
      }
      return saved;
    } finally {
      setPending((count) => count - 1);
    }
  }, []);

  const state: SaveState =
    pending > 0 ? "saving" : savedRecently ? "saved" : "idle";

  useEffect(() => {
    if (state !== "saved") {
      return;
    }
    const timer = setTimeout(() => setSavedRecently(false), JUST_NOW_MS);
    return () => clearTimeout(timer);
  }, [state]);

  const value = useMemo(() => ({ state, track }), [state, track]);
  return (
    <SaveStatusContext.Provider value={value}>
      {children}
    </SaveStatusContext.Provider>
  );
}

function useSaveStatusContext(): SaveStatusContextValue {
  const context = useContext(SaveStatusContext);
  if (!context) {
    throw new Error("Wrap the settings page in a SaveStatusProvider");
  }
  return context;
}

/**
 * Runs a save and reports it in the page's save status. The save resolves to
 * `true` when it worked. When it fails, the caller puts its control back and
 * says why, and the status stays as it was.
 */
export function useTrackSave(): SaveStatusContextValue["track"] {
  return useSaveStatusContext().track;
}

/** "All changes saved", "Saving…" or "Saved just now", for the page header. */
export function SaveStatus() {
  const { state } = useSaveStatusContext();
  return (
    <span
      className="inline-flex items-center gap-1.5 text-[13px] text-muted-foreground"
      role="status"
    >
      {state === "saving" ? (
        <Loader2 aria-hidden className="size-3.5 animate-spin" />
      ) : (
        <Check
          aria-hidden
          className="size-3.5 text-green-600 dark:text-green-400"
        />
      )}
      {LABEL[state]}
    </span>
  );
}
