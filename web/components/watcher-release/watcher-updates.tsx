"use client";

import { useRouter } from "next/navigation";
import { useId, useRef, useState } from "react";
import { toast } from "sonner";
import {
  SettingsCard,
  SettingsCardFooter,
} from "@/components/settings/settings-section";
import { ValueRow } from "@/components/settings/value-row";
import { ValueRowDialog } from "@/components/settings/value-row-dialog";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useViewerTimeZone } from "@/components/viewer-time-zone-provider";
import { VersionField } from "@/components/watcher-release/version-field";
import { VERSION_MESSAGE, VERSION_REGEX } from "@/lib/api/watcher-versions";
import { formatDateTime } from "@/lib/date";
import type { WatcherVersionOption } from "@/lib/pypi";
import { formatRelativeTime } from "@/lib/utils";

/** The saved release settings. A version is null when it isn't set. */
export interface WatcherRelease {
  latestVersion: string | null;
  mandatory: boolean;
  minSupportedVersion: string | null;
}

interface LastChanged {
  at: string;
  /** Who saved last: their name, or their email when they have no name. */
  by: string | null;
}

type VersionKey = "latestVersion" | "minSupportedVersion";

// The route replaces all three settings at once, so every save sends the
// other two as they are.
async function putRelease(release: WatcherRelease): Promise<string | null> {
  try {
    const res = await fetch("/api/v1/settings/watcher-release", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        latest_version: release.latestVersion,
        min_supported_version: release.minSupportedVersion,
        mandatory: release.mandatory,
      }),
    });
    if (res.ok) {
      return null;
    }
    const body = await res.json().catch(() => null);
    return body?.error?.message ?? "Couldn’t save. Try again.";
  } catch {
    return "Couldn’t reach Data Hub. Try again.";
  }
}

/**
 * The Updates card on Settings › Watchers: the version watchers update to,
 * the oldest version that may still check in, and whether updates skip the
 * idle check. Each version opens a small form with its own Save, and the
 * switch saves the moment it's flipped.
 */
export function WatcherUpdates({
  availableVersions,
  lastChanged,
  pypiReachable,
  release,
}: {
  availableVersions: WatcherVersionOption[];
  lastChanged: LastChanged | null;
  pypiReachable: boolean;
  release: WatcherRelease;
}) {
  const router = useRouter();
  const timeZone = useViewerTimeZone();
  const switchId = useId();
  const descriptionId = useId();

  // The switch moves at once and moves back if the save fails. It follows the
  // saved value again whenever the page refreshes with a new one.
  const [mandatory, setMandatory] = useState(release.mandatory);
  const [savedMandatory, setSavedMandatory] = useState(release.mandatory);
  if (release.mandatory !== savedMandatory) {
    setSavedMandatory(release.mandatory);
    setMandatory(release.mandatory);
  }
  const flipping = useRef(false);

  async function flipMandatory(on: boolean) {
    // Each save sends the whole release, so one flip at a time keeps a slow
    // save from undoing a later one.
    if (flipping.current) {
      return;
    }
    flipping.current = true;
    setMandatory(on);
    try {
      const error = await putRelease({ ...release, mandatory: on });
      if (error) {
        setMandatory(!on);
        toast.error("Couldn’t save Mandatory update", { description: error });
        return;
      }
      toast.success(
        on ? "Mandatory update turned on" : "Mandatory update turned off"
      );
      router.refresh();
    } finally {
      flipping.current = false;
    }
  }

  async function saveVersion(
    key: VersionKey,
    label: string,
    data: FormData
  ): Promise<string | null> {
    const raw = data.get("version");
    const version = typeof raw === "string" ? raw.trim() : "";
    if (version && !VERSION_REGEX.test(version)) {
      return VERSION_MESSAGE;
    }
    const error = await putRelease({
      ...release,
      mandatory,
      [key]: version || null,
    });
    if (error) {
      return error;
    }
    toast.success(`${label} saved`);
    router.refresh();
    return null;
  }

  return (
    <SettingsCard className="divide-y">
      <VersionRow
        availableVersions={availableVersions}
        hint="Installed when a watcher is idle"
        label="Latest version"
        noneLabel="None — pause updates"
        onSave={(data) => saveVersion("latestVersion", "Latest version", data)}
        placeholder="e.g. 1.4.8"
        pypiReachable={pypiReachable}
        unsetHint="Updates are paused"
        value={release.latestVersion}
        whatItDoes="Watchers update to this version when they’re idle. Leave it blank to pause updates."
      />
      <VersionRow
        availableVersions={availableVersions}
        hint="Older watchers must update first"
        label="Minimum version"
        noneLabel="None — no minimum"
        onSave={(data) =>
          saveVersion("minSupportedVersion", "Minimum version", data)
        }
        placeholder="e.g. 1.4.0"
        pypiReachable={pypiReachable}
        unsetHint="Any version can check in"
        value={release.minSupportedVersion}
        whatItDoes="Older watchers can’t check in until they update. Leave it blank for no minimum."
      />
      <div className="flex items-center justify-between gap-4 px-5 py-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <Label className="font-normal text-sm" htmlFor={switchId}>
            Mandatory update
          </Label>
          <p className="text-[13px] text-muted-foreground" id={descriptionId}>
            {release.latestVersion
              ? "Installs right away, even mid-acquisition. Only for security fixes or breaking changes."
              : "Has no effect until you set a latest version."}
          </p>
        </div>
        <Switch
          aria-describedby={descriptionId}
          checked={mandatory}
          id={switchId}
          onCheckedChange={flipMandatory}
        />
      </div>
      <SettingsCardFooter>
        {lastChanged ? (
          <span suppressHydrationWarning>
            Last changed{" "}
            <span title={formatDateTime(new Date(lastChanged.at), timeZone)}>
              {formatRelativeTime(lastChanged.at)}
            </span>
            {lastChanged.by ? ` by ${lastChanged.by}` : null}
          </span>
        ) : (
          "Not set up yet. Watchers don’t update themselves until you set a latest version."
        )}
      </SettingsCardFooter>
    </SettingsCard>
  );
}

function VersionRow({
  availableVersions,
  hint,
  label,
  noneLabel,
  onSave,
  placeholder,
  pypiReachable,
  unsetHint,
  value,
  whatItDoes,
}: {
  availableVersions: WatcherVersionOption[];
  /** The grey line after a set version. */
  hint: string;
  label: string;
  noneLabel: string;
  onSave: (data: FormData) => Promise<string | null>;
  placeholder: string;
  pypiReachable: boolean;
  /** The grey line when no version is set. */
  unsetHint: string;
  value: string | null;
  /** The form's description: what the version does, and what blank means. */
  whatItDoes: string;
}) {
  const verb = value ? "Change" : "Set";
  return (
    <ValueRow
      action={
        <ValueRowDialog
          accessibleLabel={`${verb} ${label.toLowerCase()}`}
          description={whatItDoes}
          onSave={onSave}
          title={`${verb} ${label.toLowerCase()}`}
          triggerLabel={verb}
        >
          <VersionInput
            availableVersions={availableVersions}
            initial={value ?? ""}
            label={label}
            noneLabel={noneLabel}
            placeholder={placeholder}
            pypiReachable={pypiReachable}
          />
        </ValueRowDialog>
      }
      label={label}
    >
      {value ? (
        <>
          <span className="font-mono">{value}</span>
          <span className="text-[13px] text-muted-foreground">{hint}</span>
        </>
      ) : (
        <>
          <span className="text-muted-foreground">Not set</span>
          <span className="text-[13px] text-muted-foreground">{unsetHint}</span>
        </>
      )}
    </ValueRow>
  );
}

// The version list from PyPI, or a text field when PyPI can't be reached. The
// hidden input hands the choice to the dialog's form. The dialog unmounts its
// fields when it closes, so each open starts from the saved version.
function VersionInput({
  availableVersions,
  initial,
  label,
  noneLabel,
  placeholder,
  pypiReachable,
}: {
  availableVersions: WatcherVersionOption[];
  initial: string;
  label: string;
  noneLabel: string;
  placeholder: string;
  pypiReachable: boolean;
}) {
  const [value, setValue] = useState(initial);
  const id = useId();
  return (
    <>
      <input name="version" type="hidden" value={value} />
      <VersionField
        availableVersions={availableVersions}
        id={id}
        label={label}
        noneLabel={noneLabel}
        onChange={setValue}
        placeholder={placeholder}
        pypiReachable={pypiReachable}
        value={value}
      />
    </>
  );
}
