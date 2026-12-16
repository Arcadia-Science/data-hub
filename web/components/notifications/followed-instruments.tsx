"use client";

import { Plus, X } from "lucide-react";
import { type Ref, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { useTrackSave } from "@/components/settings/save-status";
import { SettingsCard } from "@/components/settings/settings-section";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";

export interface FollowableInstrument {
  displayName: string;
  /** The viewer follows it: they hear about its new runs and outages. */
  enabled: boolean;
  instrumentId: string;
}

/**
 * The instruments the viewer follows, as chips, and a picker to follow
 * another. Following saves at once through the same per-instrument switch
 * the instrument pages use.
 */
export function FollowedInstruments({
  initialInstruments,
}: {
  initialInstruments: FollowableInstrument[];
}) {
  const [instruments, setInstruments] = useState(initialInstruments);
  const track = useTrackSave();
  const addButtonRef = useRef<HTMLButtonElement>(null);
  // Removing a chip takes its button away, so focus moves to "Add
  // instrument" once the list has re-rendered.
  const [focusAddRequest, setFocusAddRequest] = useState(0);
  useEffect(() => {
    if (focusAddRequest > 0) {
      addButtonRef.current?.focus();
    }
  }, [focusAddRequest]);

  const followed = instruments.filter((instrument) => instrument.enabled);
  const notFollowed = instruments.filter((instrument) => !instrument.enabled);

  function setFollowing(instrument: FollowableInstrument, enabled: boolean) {
    const { instrumentId, displayName } = instrument;
    // Sets the instrument's `enabled` when it is still `from`.
    const move = (from: boolean, to: boolean) =>
      setInstruments((current) =>
        current.map((row) =>
          row.instrumentId === instrumentId && row.enabled === from
            ? { ...row, enabled: to }
            : row
        )
      );
    move(!enabled, enabled);
    track(async () => {
      try {
        const res = await fetch(
          `/api/v1/settings/notifications/instruments/${encodeURIComponent(instrumentId)}`,
          {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled }),
          }
        );
        if (res.ok) {
          return true;
        }
      } catch {
        // Handled below, like a failed response.
      }
      // Put it back, unless a later change already moved it.
      move(enabled, !enabled);
      toast.error(
        enabled
          ? `Couldn't follow ${displayName}. Try again.`
          : `Couldn't stop following ${displayName}. Try again.`
      );
      return false;
    });
  }

  return (
    <SettingsCard className="flex flex-wrap items-center gap-2 px-5 py-4">
      {followed.length === 0 ? (
        <p className="mr-2 text-muted-foreground">
          You don&apos;t follow any instruments yet.
        </p>
      ) : (
        <ul aria-label="Instruments you follow" className="contents">
          {followed.map((instrument) => (
            <li
              className="inline-flex items-center rounded-lg bg-muted pl-2.5 text-[13px]"
              key={instrument.instrumentId}
            >
              {instrument.displayName}
              <Button
                aria-label={`Stop following ${instrument.displayName}`}
                className="text-muted-foreground"
                onClick={() => {
                  setFollowing(instrument, false);
                  setFocusAddRequest((count) => count + 1);
                }}
                size="icon-sm"
                type="button"
                variant="ghost"
              >
                <X />
              </Button>
            </li>
          ))}
        </ul>
      )}
      {notFollowed.length === 0 ? (
        <DisabledReasonButton
          reason="You follow every instrument."
          ref={addButtonRef}
          size="sm"
          variant="outline"
        >
          <Plus data-icon="inline-start" />
          Add instrument
        </DisabledReasonButton>
      ) : (
        <AddInstrumentButton
          instruments={notFollowed}
          onSelect={(instrument) => setFollowing(instrument, true)}
          triggerRef={addButtonRef}
        />
      )}
    </SettingsCard>
  );
}

function AddInstrumentButton({
  instruments,
  onSelect,
  triggerRef,
}: {
  instruments: FollowableInstrument[];
  onSelect: (instrument: FollowableInstrument) => void;
  triggerRef: Ref<HTMLButtonElement>;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover onOpenChange={setOpen} open={open}>
      <PopoverTrigger asChild>
        <Button ref={triggerRef} size="sm" type="button" variant="outline">
          <Plus data-icon="inline-start" />
          Add instrument
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-0">
        <Command>
          <CommandInput placeholder="Search instruments…" />
          <CommandList>
            <CommandEmpty>No instruments found.</CommandEmpty>
            <CommandGroup>
              {instruments.map((instrument) => (
                <CommandItem
                  key={instrument.instrumentId}
                  onSelect={() => {
                    onSelect(instrument);
                    setOpen(false);
                  }}
                  // Unique, so two instruments with one name stay apart.
                  value={`${instrument.displayName} ${instrument.instrumentId}`}
                >
                  {instrument.displayName}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
