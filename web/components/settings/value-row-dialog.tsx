"use client";

import { Loader2 } from "lucide-react";
import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";

/**
 * The small form behind a `ValueRow`'s button. It edits one value and has its
 * own Save, so nothing else on the page waits on it.
 *
 * The fields are plain uncontrolled inputs. The dialog's content unmounts when
 * it closes, so every open starts from the saved value again. `onSave` gets
 * the form's data and resolves to an error message to show, or to null when
 * the value saved, which closes the dialog. Focus then returns to the button.
 * After an error, focus goes back to the first field so it can be fixed.
 */
export function ValueRowDialog({
  id,
  triggerLabel,
  accessibleLabel,
  disabledReason,
  title,
  description,
  children,
  extraAction,
  onSave,
}: {
  /** The button's id, so another part of the page can move focus to it. */
  id?: string;
  /** The button's text, such as "Replace". */
  triggerLabel: string;
  /** The button's full name for screen readers, such as "Replace bot token". */
  accessibleLabel: string;
  /** When set, the button can't be used and says this instead. */
  disabledReason?: ReactNode;
  title: string;
  description?: ReactNode;
  children: ReactNode;
  /**
   * A second way out on the left of the footer, such as removing the saved
   * value. It gets a function that closes the dialog.
   */
  extraAction?: (close: () => void) => ReactNode;
  onSave: (data: FormData) => Promise<string | null>;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const errorId = useId();
  const fieldsRef = useRef<HTMLFieldSetElement>(null);

  // The fields are disabled while saving, which drops focus to the page.
  useEffect(() => {
    if (!error) {
      return;
    }
    const field = fieldsRef.current?.querySelector<HTMLInputElement>(
      "input:not([type=hidden]), textarea, select, [role=combobox]"
    );
    field?.focus();
    field?.select?.();
  }, [error]);

  if (disabledReason) {
    return (
      <DisabledReasonButton
        aria-label={accessibleLabel}
        id={id}
        reason={disabledReason}
        size="sm"
        variant="outline"
      >
        {triggerLabel}
      </DisabledReasonButton>
    );
  }

  function handleOpenChange(next: boolean) {
    if (saving) {
      return;
    }
    setError(null);
    setOpen(next);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const message = await onSave(new FormData(event.currentTarget));
      if (message) {
        setError(message);
        return;
      }
      setOpen(false);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog onOpenChange={handleOpenChange} open={open}>
      <DialogTrigger asChild>
        <Button
          aria-label={accessibleLabel}
          id={id}
          size="sm"
          type="button"
          variant="outline"
        >
          {triggerLabel}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <form className="flex flex-col gap-4" onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {description ? (
              <DialogDescription>{description}</DialogDescription>
            ) : null}
          </DialogHeader>
          <fieldset
            aria-describedby={error ? errorId : undefined}
            className="flex flex-col gap-2"
            disabled={saving}
            ref={fieldsRef}
          >
            {children}
          </fieldset>
          {error ? (
            <p className="text-destructive text-sm" id={errorId} role="alert">
              {error}
            </p>
          ) : null}
          <DialogFooter className="sm:justify-between">
            <div>{extraAction?.(() => setOpen(false))}</div>
            <div className="flex flex-col-reverse gap-2 sm:flex-row">
              <DialogClose asChild>
                <Button disabled={saving} type="button" variant="outline">
                  Cancel
                </Button>
              </DialogClose>
              <Button disabled={saving} type="submit">
                {saving ? (
                  <Loader2
                    className="animate-spin motion-reduce:animate-none"
                    data-icon="inline-start"
                  />
                ) : null}
                Save
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
