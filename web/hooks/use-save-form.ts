import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

// Hidden inputs hold values for the form, and read-only ones are there to copy
// from, so neither can be what an error is about.
const FIRST_FIELD =
  "input:not([type=hidden], [readonly]), textarea, select, [role=combobox]";

/**
 * The state of a small form with its own Save. `onSave` gets the form's data
 * and resolves to an error to show, or to null when the values saved. After an
 * error, focus goes back to the first field so it can be fixed.
 *
 * Put `fieldsRef` on a `fieldset` around the fields, and disable it while
 * `saving`.
 */
export function useSaveForm(onSave: (data: FormData) => Promise<ReactNode>) {
  const [error, setError] = useState<ReactNode>(null);
  const [saving, setSaving] = useState(false);
  const errorId = useId();
  const fieldsRef = useRef<HTMLFieldSetElement>(null);

  // The fields are disabled while saving, which drops focus to the page.
  useEffect(() => {
    if (!error) {
      return;
    }
    const field =
      fieldsRef.current?.querySelector<HTMLInputElement>(FIRST_FIELD);
    field?.focus();
    field?.select?.();
  }, [error]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      setError(await onSave(new FormData(event.currentTarget)));
    } finally {
      setSaving(false);
    }
  }

  return {
    clearError: () => setError(null),
    error,
    errorId,
    fieldsRef,
    handleSubmit,
    saving,
  };
}
