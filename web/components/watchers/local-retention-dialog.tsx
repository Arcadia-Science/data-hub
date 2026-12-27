"use client";

import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import {
  type FormEvent,
  type Ref,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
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
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldLegend,
  FieldSet,
  FieldTitle,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Skeleton } from "@/components/ui/skeleton";
import { apiErrorMessage } from "@/lib/api/errors";
import {
  RETENTION_DAYS_RANGE,
  RETENTION_MODES,
  type RetentionMode,
} from "@/lib/api/local-deletion/policy-transitions";
import { WATCHER_FEATURES } from "@/lib/api/watcher-compat";
import {
  describeRetention,
  RETENTION_MODE_LABELS,
} from "@/lib/watchers/local-retention";
import {
  DAYS_ERROR,
  describePreview,
  initialRetentionForm,
  isSameRetention,
  parseRetentionDays,
  RETENTION_MODE_DESCRIPTIONS,
  type RetentionForm,
  type RetentionPreview,
  readSaveFailure,
  type SavedRetention,
  type SaveFailure,
  submitStep,
} from "@/lib/watchers/retention-form";

// Wait this long after the last keystroke in the days field before counting.
const PREVIEW_DEBOUNCE_MS = 400;

const retentionPath = (instrumentId: string) =>
  `/api/v1/instruments/${encodeURIComponent(instrumentId)}/local-retention`;

export type RetentionPreviewState =
  | { status: "loading" }
  | { message: string; status: "error" }
  | { preview: RetentionPreview; status: "ready" };

/**
 * What `delete` would do right away with this number of days. Null days load
 * nothing. An answer for other days than the ones asked for reads as loading,
 * so the counts on screen always belong to the number in the field.
 */
function useRetentionPreview(
  instrumentId: string,
  days: number | null
): RetentionPreviewState {
  const [answer, setAnswer] = useState<{
    days: number;
    state: RetentionPreviewState;
  } | null>(null);

  useEffect(() => {
    if (days === null) {
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      let state: RetentionPreviewState = {
        message: "Couldn't count what is due.",
        status: "error",
      };
      try {
        const res = await fetch(
          `${retentionPath(instrumentId)}/preview?days=${days}`,
          { signal: controller.signal }
        );
        const body = await res.json().catch(() => null);
        state =
          res.ok && body
            ? { preview: body as RetentionPreview, status: "ready" }
            : {
                message: apiErrorMessage(body, state.message),
                status: "error",
              };
      } catch {
        // Offline, or cancelled because the days changed.
      }
      if (!controller.signal.aborted) {
        setAnswer({ days, state });
      }
    }, PREVIEW_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [instrumentId, days]);

  return answer?.days === days ? answer.state : { status: "loading" };
}

/** Saves the setting. Resolves to why it wasn't saved, or to null when it was. */
async function putRetention(
  instrumentId: string,
  setting: { days?: number; mode: RetentionMode }
): Promise<SaveFailure | null> {
  try {
    const res = await fetch(retentionPath(instrumentId), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(setting),
    });
    if (res.ok) {
      return null;
    }
    return readSaveFailure(await res.json().catch(() => null));
  } catch {
    return {
      isPageStale: false,
      message: "Couldn't reach Data Hub. Try again.",
    };
  }
}

/** The mode, and the days for a mode that needs them. */
export function RetentionFields({
  daysRef,
  form,
  onChange,
  watcherCanDelete,
}: {
  daysRef?: Ref<HTMLInputElement>;
  form: RetentionForm;
  onChange: (form: RetentionForm) => void;
  /** False for a watcher before 1.6.0, which can only be switched off. */
  watcherCanDelete: boolean;
}) {
  const id = useId();
  const canChoose = (mode: RetentionMode) => mode === "off" || watcherCanDelete;
  const hasDaysError = parseRetentionDays(form.days) === null;

  return (
    <>
      <FieldSet className="gap-3">
        <FieldLegend variant="label">Mode</FieldLegend>
        {watcherCanDelete ? null : (
          <FieldDescription id={`${id}-blocked`}>
            Dry run and Delete need watcher {WATCHER_FEATURES.localDeletion} or
            later. Update the watcher first.
          </FieldDescription>
        )}
        <RadioGroup
          aria-label="Mode"
          className="gap-2"
          onValueChange={(value) => {
            const mode = RETENTION_MODES.find((name) => name === value);
            if (mode && canChoose(mode)) {
              onChange({ ...form, mode });
            }
          }}
          value={form.mode}
        >
          {RETENTION_MODES.map((mode) => (
            <FieldLabel htmlFor={`${id}-${mode}`} key={mode}>
              <Field
                data-disabled={canChoose(mode) ? undefined : true}
                orientation="horizontal"
              >
                <FieldContent>
                  <FieldTitle>{RETENTION_MODE_LABELS[mode]}</FieldTitle>
                  <FieldDescription>
                    {RETENTION_MODE_DESCRIPTIONS[mode]}
                  </FieldDescription>
                </FieldContent>
                {/* `aria-disabled`, not `disabled`, so the keyboard still
                    reaches it and hears why it can't be chosen. */}
                <RadioGroupItem
                  aria-describedby={
                    canChoose(mode) ? undefined : `${id}-blocked`
                  }
                  aria-disabled={canChoose(mode) ? undefined : true}
                  className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                  id={`${id}-${mode}`}
                  value={mode}
                />
              </Field>
            </FieldLabel>
          ))}
        </RadioGroup>
      </FieldSet>
      {form.mode === "off" || !watcherCanDelete ? null : (
        <Field data-invalid={hasDaysError}>
          <FieldLabel htmlFor={`${id}-days`}>
            Days after the run&apos;s last activity
          </FieldLabel>
          <Input
            aria-describedby={
              hasDaysError
                ? `${id}-days-error ${id}-days-hint`
                : `${id}-days-hint`
            }
            aria-invalid={hasDaysError}
            id={`${id}-days`}
            inputMode="numeric"
            max={RETENTION_DAYS_RANGE.max}
            min={RETENTION_DAYS_RANGE.min}
            onChange={(event) =>
              onChange({ ...form, days: event.target.value })
            }
            ref={daysRef}
            step={1}
            type="number"
            value={form.days}
          />
          {hasDaysError ? (
            <FieldError id={`${id}-days-error`}>{DAYS_ERROR}</FieldError>
          ) : null}
          <FieldDescription id={`${id}-days-hint`}>
            A new file or a late upload starts the count again.
          </FieldDescription>
        </Field>
      )}
    </>
  );
}

/** The counts under the fields. Screen readers hear them when they change. */
export function RetentionPreviewPanel({
  state,
}: {
  state: RetentionPreviewState;
}) {
  return (
    <div
      className="flex flex-col gap-1.5 rounded-lg border bg-muted/40 px-4 py-3 text-sm"
      role="status"
    >
      <PreviewContent state={state} />
    </div>
  );
}

function PreviewContent({ state }: { state: RetentionPreviewState }) {
  if (state.status === "loading") {
    return (
      <>
        <span className="sr-only">Counting what is due…</span>
        <Skeleton aria-hidden className="h-5 w-3/4" />
      </>
    );
  }
  if (state.status === "error") {
    return <p className="text-muted-foreground">{state.message}</p>;
  }
  const { due, staying } = describePreview(state.preview);
  return (
    <>
      <p className="font-medium">{due}</p>
      {staying.length > 0 ? (
        <ul className="flex flex-col gap-1 text-muted-foreground">
          {staying.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

/** What someone agrees to before the mode `delete` is saved. */
export function DeleteWarning({
  days,
  preview,
}: {
  days: number;
  preview: RetentionPreviewState;
}) {
  return (
    <>
      <DialogDescription>
        The watcher will permanently delete uploaded files from the instrument
        PC {days === 1 ? "1 day" : `${days} days`} after the last activity in
        their run. They don&apos;t go to the Recycle Bin and can&apos;t be
        restored on the PC. The copies in Data Hub stay.
      </DialogDescription>
      {preview.status === "ready" ? (
        <p className="font-medium">{describePreview(preview.preview).due}</p>
      ) : null}
    </>
  );
}

/**
 * The Edit button on the "Delete from the instrument PC" card, and the dialog
 * it opens. Saving Delete takes a second step that says what it does. The
 * dialog's content unmounts when it closes, so every open starts from the saved
 * setting.
 */
export function LocalRetentionDialog(props: {
  instrumentId: string;
  saved: SavedRetention;
  watcherCanDelete: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  return (
    <Dialog
      onOpenChange={(next) => {
        if (!saving) {
          setOpen(next);
        }
      }}
      open={open}
    >
      <DialogTrigger asChild>
        {/* The tab has another Edit button, so the name says what this one
            edits. It still starts with the visible label. */}
        <Button
          aria-label="Edit Delete from PC setting"
          size="sm"
          variant="outline"
        >
          Edit
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <RetentionDialogForm
          {...props}
          onClose={() => setOpen(false)}
          onSavingChange={setSaving}
          saving={saving}
        />
      </DialogContent>
    </Dialog>
  );
}

function RetentionDialogForm({
  instrumentId,
  onClose,
  onSavingChange,
  saved,
  saving,
  watcherCanDelete,
}: {
  instrumentId: string;
  onClose: () => void;
  onSavingChange: (saving: boolean) => void;
  saved: SavedRetention;
  saving: boolean;
  watcherCanDelete: boolean;
}) {
  const router = useRouter();
  const [form, setForm] = useState(() =>
    initialRetentionForm(saved, watcherCanDelete)
  );
  const [isConfirming, setIsConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const daysInput = useRef<HTMLInputElement>(null);
  const title = useRef<HTMLHeadingElement>(null);

  const days = parseRetentionDays(form.days);
  const needsDays = form.mode !== "off" && watcherCanDelete;
  const preview = useRetentionPreview(instrumentId, needsDays ? days : null);

  // The buttons do something else after a change of step, so focus goes to the
  // title, which says what the step is.
  function goToStep(confirming: boolean) {
    setError(null);
    setIsConfirming(confirming);
    requestAnimationFrame(() => title.current?.focus());
  }

  async function save() {
    onSavingChange(true);
    setError(null);
    try {
      const failure = await putRetention(instrumentId, {
        mode: form.mode,
        // Off keeps the last number of days.
        ...(form.mode === "off" || days === null ? {} : { days }),
      });
      if (failure) {
        if (failure.isPageStale) {
          // Back to the fields, where the refreshed page offers only what the
          // watcher can do.
          goToStep(false);
          setForm(initialRetentionForm(saved, false));
          router.refresh();
        }
        setError(failure.message);
        return;
      }
      toast.success(`Set to ${describeRetention(form.mode, days)}`);
      onClose();
      router.refresh();
    } finally {
      onSavingChange(false);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const step = submitStep(form, saved, isConfirming);
    if (step === "close") {
      onClose();
      // The page may be out of date, and nothing was sent that would tell.
      router.refresh();
    } else if (step === "fix_days") {
      daysInput.current?.focus();
    } else if (step === "confirm") {
      goToStep(true);
    } else {
      await save();
    }
  }

  return (
    // `noValidate`, so the message under the field shows and not the browser's.
    <form className="flex flex-col gap-5" noValidate onSubmit={handleSubmit}>
      <DialogHeader>
        <DialogTitle className="outline-none" ref={title} tabIndex={-1}>
          {isConfirming
            ? "Permanently delete files from the instrument PC?"
            : "Delete from the instrument PC"}
        </DialogTitle>
        {isConfirming && days !== null ? (
          <DeleteWarning days={days} preview={preview} />
        ) : (
          <DialogDescription>
            A change takes effect before the watcher deletes another file.
          </DialogDescription>
        )}
      </DialogHeader>
      {isConfirming ? null : (
        <>
          <RetentionFields
            daysRef={daysInput}
            form={form}
            onChange={setForm}
            watcherCanDelete={watcherCanDelete}
          />
          {needsDays && days !== null ? (
            <RetentionPreviewPanel state={preview} />
          ) : null}
        </>
      )}
      {error ? (
        <p className="text-destructive text-sm" role="alert">
          {error}
        </p>
      ) : null}
      <DialogFooter>
        {isConfirming ? (
          <Button
            disabled={saving}
            onClick={() => goToStep(false)}
            type="button"
            variant="outline"
          >
            Back
          </Button>
        ) : (
          <DialogClose asChild>
            <Button disabled={saving} type="button" variant="outline">
              Cancel
            </Button>
          </DialogClose>
        )}
        <Button
          disabled={saving}
          type="submit"
          variant={isConfirming ? "destructive" : "default"}
        >
          {saving ? (
            <Loader2
              className="animate-spin motion-reduce:animate-none"
              data-icon="inline-start"
            />
          ) : null}
          {isConfirming
            ? `Set to ${describeRetention("delete", days)}`
            : form.mode === "delete" && !isSameRetention(form, saved)
              ? "Continue"
              : "Save"}
        </Button>
      </DialogFooter>
    </form>
  );
}
