"use client";

import {
  FEEDBACK_KIND_LABELS,
  type FeedbackKind,
  feedbackKindSchema,
  type LinearOptionsJson,
} from "@arcadiascience/app-feedback-toolkit/client";
import { useEffect, useState } from "react";
import { LinearDot } from "@/components/feedback/feedback-badges";
import {
  toFailure,
  useLinearSettings,
} from "@/components/integrations/linear/linear-settings-context";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { feedbackClient } from "@/lib/feedback-client";
import type {
  LinearChoice,
  LinearDestination,
  LinearLabelChoices,
} from "@/lib/integrations/linear-setup";

// Radix doesn't allow an empty string as an item's value.
const NO_CHOICE = "none";

const NO_LABELS: LinearLabelChoices = {
  bug: null,
  feature_request: null,
  other: null,
};

// Completes "Linear label for …" in each label picker's name.
const KIND_PHRASE: Record<FeedbackKind, string> = {
  bug: "bug reports",
  feature_request: "feature requests",
  other: "other reports",
};

/**
 * The teams, and one team's projects and labels, as Linear has them now. The
 * teams stay while another team's lists load.
 */
function useLinearOptions(teamId: string | null) {
  const [attempt, setAttempt] = useState(0);
  const [teams, setTeams] = useState<LinearOptionsJson["teams"] | null>(null);
  const [answer, setAnswer] = useState<{
    error: string | null;
    labels: LinearOptionsJson["labels"];
    projects: LinearOptionsJson["projects"];
    request: string;
  } | null>(null);
  const request = `${teamId ?? ""}:${attempt}`;

  useEffect(() => {
    let current = true;
    feedbackClient.linear.listOptions(teamId).then(
      (options) => {
        if (current) {
          setTeams(options.teams);
          setAnswer({
            error: null,
            labels: options.labels,
            projects: options.projects,
            request,
          });
        }
      },
      (error: unknown) => {
        if (current) {
          setAnswer({
            error: toFailure(error).message,
            labels: null,
            projects: null,
            request,
          });
        }
      }
    );
    return () => {
      current = false;
    };
  }, [request, teamId]);

  const loaded = answer?.request === request ? answer : null;
  return {
    error: loaded?.error ?? null,
    labels: loaded?.labels ?? [],
    loading: loaded === null,
    projects: loaded?.projects ?? [],
    retry: () => setAttempt((count) => count + 1),
    teams: teams ?? [],
  };
}

/**
 * The team, project, and labels for new reports. They are one form because the
 * project and labels belong to the team. The form around them calls
 * `saveDestination`, which reads the hidden input.
 */
export function DestinationFields() {
  const { settings } = useLinearSettings();
  const [team, setTeam] = useState(settings.team);
  const [project, setProject] = useState(settings.project);
  const [labels, setLabels] = useState(settings.labels);
  const options = useLinearOptions(team?.id ?? null);
  const teamChanged = Boolean(
    settings.team && team && team.id !== settings.team.id
  );
  const teamListsDisabled = options.loading || team === null;

  function changeTeam(next: LinearChoice | null) {
    if (next?.id !== team?.id) {
      // Going back to the saved team brings its saved choices back.
      const isSaved = next !== null && next.id === settings.team?.id;
      setProject(isSaved ? settings.project : null);
      setLabels(isSaved ? settings.labels : NO_LABELS);
    }
    setTeam(next);
  }

  return (
    <div className="flex flex-col gap-5">
      <input
        name="destination"
        type="hidden"
        value={JSON.stringify({
          labels,
          project,
          team,
        } satisfies LinearDestination)}
      />
      <Field>
        <FieldLabel htmlFor="linear-team">Team</FieldLabel>
        <ChoiceSelect
          emptyLabel="No team"
          id="linear-team"
          loading={options.loading && options.teams.length === 0}
          onChange={changeTeam}
          options={options.teams}
          value={team}
        />
        <FieldDescription>
          Only public teams are listed. Linear doesn’t show private teams to
          apps.
        </FieldDescription>
      </Field>
      {teamChanged ? (
        <Alert
          className="border-amber-200 bg-amber-50 dark:border-amber-900 dark:bg-amber-950"
          role="status"
        >
          <AlertDescription className="text-amber-950 dark:text-amber-100">
            Changing the team clears the project and labels. The Linear webhook
            only sends updates for its own team, so status updates wait until
            the webhook points at {team?.name}.
          </AlertDescription>
        </Alert>
      ) : null}
      <Field>
        <FieldLabel htmlFor="linear-project">
          Project <Optional />
        </FieldLabel>
        <ChoiceSelect
          disabled={teamListsDisabled}
          emptyLabel="No project"
          id="linear-project"
          onChange={setProject}
          options={options.projects}
          value={project}
        />
      </Field>
      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className="mb-1 font-medium text-sm">
          Labels <Optional />
        </legend>
        <p className="text-muted-foreground text-sm">
          Linear adds the matching label to each kind of report.
        </p>
        <div className="flex flex-col gap-2">
          {feedbackKindSchema.options.map((kind) => (
            <div
              className="grid grid-cols-[8rem_minmax(0,1fr)] items-center gap-3"
              key={kind}
            >
              <span className="text-sm">{FEEDBACK_KIND_LABELS[kind]}</span>
              <ChoiceSelect
                ariaLabel={`Linear label for ${KIND_PHRASE[kind]}`}
                disabled={teamListsDisabled}
                emptyLabel="No label"
                onChange={(choice) => setLabels({ ...labels, [kind]: choice })}
                options={options.labels}
                value={labels[kind]}
              />
            </div>
          ))}
        </div>
      </fieldset>
      <div aria-live="polite" className="text-sm empty:hidden">
        {options.loading ? (
          <p className="text-muted-foreground">Loading from Linear…</p>
        ) : null}
        {options.error ? (
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-destructive">{options.error}</p>
            <Button
              onClick={options.retry}
              size="sm"
              type="button"
              variant="outline"
            >
              Try again
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function Optional() {
  return (
    <span className="font-normal text-muted-foreground text-xs">Optional</span>
  );
}

type ListedChoice = LinearChoice & { color?: string };

function ChoiceSelect({
  ariaLabel,
  disabled = false,
  emptyLabel,
  id,
  loading = false,
  onChange,
  options,
  value,
}: {
  /** The picker's name, when no visible label points at it. */
  ariaLabel?: string;
  disabled?: boolean;
  emptyLabel: string;
  id?: string;
  /** Says so in the list, for a picker that opens before its options arrive. */
  loading?: boolean;
  onChange: (choice: LinearChoice | null) => void;
  options: ListedChoice[];
  value: LinearChoice | null;
}) {
  // The saved choice stays in the list while Linear's options load, and also
  // when Linear no longer has it.
  const choices: ListedChoice[] =
    value && !options.some((option) => option.id === value.id)
      ? [value, ...options]
      : options;

  function handleValueChange(selected: string) {
    const choice = choices.find((option) => option.id === selected);
    // Radix reports "" when a value changes before its item is in the list.
    if (choice || selected === NO_CHOICE) {
      onChange(choice ?? null);
    }
  }

  return (
    <Select
      disabled={disabled}
      onValueChange={handleValueChange}
      value={value?.id ?? NO_CHOICE}
    >
      <SelectTrigger aria-label={ariaLabel} className="w-full" id={id}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={NO_CHOICE}>{emptyLabel}</SelectItem>
        {choices.map((choice) => (
          <SelectItem key={choice.id} value={choice.id}>
            {choice.color ? <LinearDot color={choice.color} /> : null}
            {choice.name}
          </SelectItem>
        ))}
        {loading ? (
          <SelectItem disabled value="loading">
            Loading from Linear…
          </SelectItem>
        ) : null}
      </SelectContent>
    </Select>
  );
}
