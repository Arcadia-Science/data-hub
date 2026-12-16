"use client";

import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { VersionCombobox } from "@/components/watcher-release/version-combobox";
import type { WatcherVersionOption } from "@/lib/pypi";

interface VersionFieldProps {
  availableVersions: WatcherVersionOption[];
  id: string;
  label: string;
  noneLabel: string;
  onChange: (value: string) => void;
  placeholder: string;
  pypiReachable: boolean;
  value: string;
}

/**
 * The field for the latest or minimum version: a list of the versions on
 * PyPI, or a text field when PyPI can't be reached.
 */
export function VersionField({
  availableVersions,
  id,
  label,
  noneLabel,
  onChange,
  placeholder,
  pypiReachable,
  value,
}: VersionFieldProps) {
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      {pypiReachable ? (
        <VersionCombobox
          id={id}
          noneLabel={noneLabel}
          onChange={onChange}
          placeholder="Select a version…"
          value={value}
          versions={availableVersions}
        />
      ) : (
        <>
          <Input
            autoComplete="off"
            className="font-mono"
            id={id}
            onChange={(e) => onChange(e.target.value)}
            placeholder={placeholder}
            spellCheck={false}
            value={value}
          />
          <FieldDescription>
            PyPI is unreachable, so versions must be entered manually.
          </FieldDescription>
        </>
      )}
    </Field>
  );
}
