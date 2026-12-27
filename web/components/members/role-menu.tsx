"use client";

import { ChevronDown } from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

type Role = "admin" | "member";

const ROLE_LABEL: Record<Role, string> = { admin: "Admin", member: "Member" };

/**
 * A member's role as a button that opens a menu of roles. Picking the other
 * role asks first, then saves it. Admins can't change their own role, and the
 * server rejects it too, so their own button says why instead.
 */
export function RoleMenu({
  displayName,
  isAdmin,
  isSelf,
  userId,
}: {
  /** The member's name, for the button's label and the messages. */
  displayName: string;
  /** The saved role, from the latest server render. */
  isAdmin: boolean;
  /** The row is the signed-in admin's own. */
  isSelf: boolean;
  userId: string;
}) {
  const router = useRouter();
  const role: Role = isAdmin ? "admin" : "member";
  const [menuOpen, setMenuOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // The role asked for, held until it's confirmed. It stays set while the
  // dialog fades out, so the dialog's text doesn't change as it closes.
  const [requested, setRequested] = useState<Role>(role);
  const [confirming, setConfirming] = useState(false);

  const label = `Role for ${displayName}: ${ROLE_LABEL[role]}`;
  const buttonContent = (
    <>
      {ROLE_LABEL[role]}
      <ChevronDown data-icon="inline-end" />
    </>
  );

  if (isSelf) {
    return (
      <DisabledReasonButton
        aria-label={label}
        reason="You can't change your own role. Ask another admin."
        size="sm"
        variant="outline"
      >
        {buttonContent}
      </DisabledReasonButton>
    );
  }

  async function applyRole(next: Role): Promise<boolean> {
    try {
      const res = await fetch(`/api/v1/users/${encodeURIComponent(userId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ is_admin: next === "admin" }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        toast.error(
          body?.error?.message ??
            "Couldn't change the member's role. Try again."
        );
        return false;
      }
    } catch {
      toast.error(
        "Couldn't change the member's role. Check your connection and try again."
      );
      return false;
    }
    toast.success(
      next === "admin"
        ? `${displayName} is now an admin`
        : `${displayName} is no longer an admin`
    );
    router.refresh();
    return true;
  }

  const makingAdmin = requested === "admin";

  return (
    <>
      <DropdownMenu onOpenChange={setMenuOpen} open={menuOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            aria-label={label}
            ref={triggerRef}
            size="sm"
            type="button"
            variant="outline"
          >
            {buttonContent}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-36">
          <DropdownMenuRadioGroup
            onValueChange={(next) => {
              if (next === role) {
                return;
              }
              setMenuOpen(false);
              setRequested(next as Role);
              setConfirming(true);
            }}
            value={role}
          >
            <DropdownMenuRadioItem value="admin">Admin</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="member">Member</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <ConfirmDialog
        confirmLabel={makingAdmin ? "Make admin" : "Remove admin access"}
        description={
          makingAdmin
            ? "Admins can create and revoke access tokens, change other members' roles, manage integrations, and update instruments."
            : `${displayName} will no longer be able to create or revoke access tokens, change roles, or manage integrations.`
        }
        onConfirm={() => applyRole(requested)}
        onOpenChange={setConfirming}
        open={confirming}
        returnFocusRef={triggerRef}
        title={
          makingAdmin
            ? `Make ${displayName} an admin?`
            : `Remove admin access for ${displayName}?`
        }
        variant={makingAdmin ? "default" : "destructive"}
      />
    </>
  );
}
