"use client";

import { Loader2 } from "lucide-react";
import { type ReactNode, useState } from "react";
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
import { useSaveForm } from "@/hooks/use-save-form";
import { cn } from "@/lib/utils";

const SIZE_CLASS = {
  default: "sm:max-w-md",
  wide: "sm:max-w-xl",
} as const;

/**
 * The small form behind a `ValueRow`'s button. It edits one value and has its
 * own Save, so nothing else on the page waits on it.
 *
 * The fields are plain uncontrolled inputs. The dialog's content unmounts when
 * it closes, so every open starts from the saved value again. `onSave` gets
 * the form's data and resolves to an error to show, or to null when the value
 * saved, which closes the dialog. Focus then returns to the button. After an
 * error, focus goes back to the first field so it can be fixed.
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
  saveLabel = "Save",
  size = "default",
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
  /** The save button's text, when "Save" doesn't say what happens. */
  saveLabel?: string;
  /** `wide` leaves room for instructions above the fields. */
  size?: keyof typeof SIZE_CLASS;
  onSave: (data: FormData) => Promise<ReactNode>;
}) {
  const [open, setOpen] = useState(false);
  const { clearError, error, errorId, fieldsRef, handleSubmit, saving } =
    useSaveForm(async (data) => {
      const failure = await onSave(data);
      if (!failure) {
        setOpen(false);
      }
      return failure;
    });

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
    clearError();
    setOpen(next);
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
      <DialogContent
        className={cn(
          "max-h-[calc(100svh-2rem)] overflow-y-auto",
          SIZE_CLASS[size]
        )}
      >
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
            <div className="text-destructive text-sm" id={errorId} role="alert">
              {error}
            </div>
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
                {saveLabel}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
