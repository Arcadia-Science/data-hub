"use client";

import {
  FEEDBACK_DESCRIPTION_MAX,
  FEEDBACK_DETAIL_MAX,
  FEEDBACK_KIND_LABELS,
  FEEDBACK_TITLE_MAX,
  type FeedbackKind,
  FeedbackRequestError,
  feedbackContentSchema,
  feedbackDescriptionSchema,
  feedbackKindSchema,
  feedbackTitleSchema,
} from "@arcadiascience/app-feedback-toolkit/client";
import { useForm } from "@tanstack/react-form";
import { Loader2 } from "lucide-react";
import { type ComponentProps, useState } from "react";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { feedbackClient } from "@/lib/feedback-client";

const EMPTY_REPORT = {
  kind: "bug" as FeedbackKind,
  title: "",
  description: "",
  attemptedAction: "",
  toolName: "",
  errorMessage: "",
};

// The fields that can be wrong, in the order they appear.
const CHECKED_FIELDS = ["title", "description"] as const;

function fieldId(name: keyof typeof EMPTY_REPORT): string {
  return `feedback-${name}`;
}

/**
 * The form's state. It is separate from the fields so the window can keep it
 * while the fields are unmounted.
 */
export function useSendFeedbackForm(
  onSent: (result: { duplicate: boolean }) => void
) {
  const [submitError, setSubmitError] = useState<string | null>(null);
  const form = useForm({
    defaultValues: EMPTY_REPORT,
    onSubmitInvalid: ({ formApi }) => {
      const invalid = CHECKED_FIELDS.find(
        (name) => (formApi.getFieldMeta(name)?.errors.length ?? 0) > 0
      );
      if (invalid) {
        document.getElementById(fieldId(invalid))?.focus();
      }
    },
    onSubmit: async ({ formApi, value }) => {
      setSubmitError(null);
      const content = feedbackContentSchema.safeParse(value);
      if (!content.success) {
        setSubmitError(
          content.error.issues[0]?.message ?? "Check the form and try again."
        );
        return;
      }
      const report = content.data;
      try {
        const { duplicate } = await feedbackClient.send({
          kind: report.kind,
          title: report.title,
          description: report.description,
          attempted_action: report.attemptedAction,
          tool_name: report.toolName,
          error_message: report.errorMessage,
          page_url: window.location.href.slice(0, FEEDBACK_DETAIL_MAX),
        });
        formApi.reset();
        onSent({ duplicate });
      } catch (error) {
        setSubmitError(
          error instanceof FeedbackRequestError
            ? error.message
            : "Couldn't send feedback. Check your connection and try again."
        );
      }
    },
  });
  return { form, submitError };
}

type SendFeedbackFormApi = ReturnType<typeof useSendFeedbackForm>["form"];

function firstMessage(result: {
  error?: { issues: { message: string }[] };
}): string | undefined {
  return result.error?.issues[0]?.message;
}

export function SendFeedbackForm({
  form,
  submitError,
}: {
  form: SendFeedbackFormApi;
  submitError: string | null;
}) {
  return (
    <form
      className="flex flex-col gap-6"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        form.handleSubmit();
      }}
    >
      <div className="flex flex-col gap-4">
        <form.Field name="kind">
          {(field) => (
            <Field>
              <FieldLabel htmlFor={fieldId("kind")}>Type</FieldLabel>
              <Select
                name="kind"
                onValueChange={(value) =>
                  field.handleChange(feedbackKindSchema.parse(value))
                }
                value={field.state.value}
              >
                <SelectTrigger className="w-full" id={fieldId("kind")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {feedbackKindSchema.options.map((kind) => (
                    <SelectItem key={kind} value={kind}>
                      {FEEDBACK_KIND_LABELS[kind]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          )}
        </form.Field>

        <form.Field
          name="title"
          validators={{
            onSubmit: ({ value }) =>
              firstMessage(feedbackTitleSchema.safeParse(value)),
          }}
        >
          {(field) => (
            <TextField
              component={Input}
              error={field.state.meta.errors[0]}
              id={fieldId("title")}
              label="Title"
              maxLength={FEEDBACK_TITLE_MAX}
              name="title"
              onBlur={field.handleBlur}
              onValueChange={field.handleChange}
              placeholder="A short summary of the problem or idea"
              value={field.state.value}
            />
          )}
        </form.Field>

        <form.Field
          name="description"
          validators={{
            onSubmit: ({ value }) =>
              firstMessage(feedbackDescriptionSchema.safeParse(value)),
          }}
        >
          {(field) => (
            <TextField
              className="min-h-28"
              component={Textarea}
              error={field.state.meta.errors[0]}
              id={fieldId("description")}
              label="Description"
              maxLength={FEEDBACK_DESCRIPTION_MAX}
              name="description"
              onBlur={field.handleBlur}
              onValueChange={field.handleChange}
              placeholder="What you expected, and what happened instead…"
              value={field.state.value}
            />
          )}
        </form.Field>

        <Accordion collapsible type="single">
          {/* The content clips what it holds. The wider item leaves room for
              the fields' focus rings, and `px-1` lines them up again. */}
          <AccordionItem className="-mx-1" value="details">
            <AccordionTrigger className="cursor-pointer items-center px-1 py-2.5">
              More details (optional)
            </AccordionTrigger>
            <AccordionContent className="flex flex-col gap-4 px-1 pt-2">
              <form.Field name="attemptedAction">
                {(field) => (
                  <TextField
                    component={Textarea}
                    id={fieldId("attemptedAction")}
                    label="Trying to do"
                    maxLength={FEEDBACK_DETAIL_MAX}
                    name="attemptedAction"
                    onValueChange={field.handleChange}
                    placeholder="What you were trying to do…"
                    value={field.state.value}
                  />
                )}
              </form.Field>
              <form.Field name="toolName">
                {(field) => (
                  <TextField
                    component={Input}
                    id={fieldId("toolName")}
                    label="Tool"
                    maxLength={FEEDBACK_DETAIL_MAX}
                    name="toolName"
                    onValueChange={field.handleChange}
                    placeholder="The tool involved, if there was one…"
                    spellCheck={false}
                    translate="no"
                    value={field.state.value}
                  />
                )}
              </form.Field>
              <form.Field name="errorMessage">
                {(field) => (
                  <TextField
                    component={Textarea}
                    id={fieldId("errorMessage")}
                    label="Error message"
                    maxLength={FEEDBACK_DETAIL_MAX}
                    name="errorMessage"
                    onValueChange={field.handleChange}
                    placeholder="The error text, if you saw one…"
                    spellCheck={false}
                    translate="no"
                    value={field.state.value}
                  />
                )}
              </form.Field>
            </AccordionContent>
          </AccordionItem>
        </Accordion>

        {submitError ? <FieldError>{submitError}</FieldError> : null}
      </div>
      <DialogFooter>
        <form.Subscribe selector={(state) => state.isSubmitting}>
          {(isSubmitting) => (
            <Button disabled={isSubmitting} type="submit">
              {isSubmitting ? (
                <Loader2
                  className="animate-spin motion-reduce:animate-none"
                  data-icon="inline-start"
                />
              ) : null}
              {isSubmitting ? "Sending…" : "Send feedback"}
            </Button>
          )}
        </form.Subscribe>
      </DialogFooter>
    </form>
  );
}

/** A labelled text field, drawn as an `Input` or a `Textarea`. */
function TextField({
  component: Control,
  error,
  id,
  label,
  onValueChange,
  ...props
}: {
  component: typeof Input | typeof Textarea;
  error?: string;
  id: string;
  label: string;
  onValueChange: (value: string) => void;
} & Pick<
  ComponentProps<"input">,
  | "className"
  | "maxLength"
  | "name"
  | "placeholder"
  | "spellCheck"
  | "translate"
  | "value"
> & { onBlur?: () => void }) {
  const errorId = `${id}-error`;
  return (
    <Field data-invalid={error ? true : undefined}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Control
        {...props}
        aria-describedby={error ? errorId : undefined}
        aria-invalid={error ? true : undefined}
        autoComplete="off"
        id={id}
        onChange={(
          event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>
        ) => onValueChange(event.target.value)}
      />
      {error ? <FieldError id={errorId}>{error}</FieldError> : null}
    </Field>
  );
}
