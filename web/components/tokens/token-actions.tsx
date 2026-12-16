"use client";

import { Ellipsis } from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/** The ⋯ menu on a token's row, for admins: revoke the token. */
export function TokenActions({
  tokenId,
  tokenName,
}: {
  tokenId: string;
  tokenName: string;
}) {
  const router = useRouter();
  const [menuOpen, setMenuOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [revokeOpen, setRevokeOpen] = useState(false);

  async function revoke(): Promise<boolean> {
    try {
      const res = await fetch(`/api/v1/tokens/${encodeURIComponent(tokenId)}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        toast.error("Couldn't revoke the token. Try again.");
        return false;
      }
    } catch {
      toast.error(
        "Couldn't revoke the token. Check your connection and try again."
      );
      return false;
    }
    toast.success(`Revoked “${tokenName}”`);
    router.refresh();
    return true;
  }

  return (
    <>
      <DropdownMenu onOpenChange={setMenuOpen} open={menuOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            aria-label={`Actions for ${tokenName}`}
            className="text-muted-foreground"
            ref={triggerRef}
            size="icon-sm"
            type="button"
            variant="ghost"
          >
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-40">
          <DropdownMenuItem
            onSelect={(event) => {
              // Keep the item from closing the menu itself, then swap the
              // menu for the dialog.
              event.preventDefault();
              setMenuOpen(false);
              setRevokeOpen(true);
            }}
            variant="destructive"
          >
            Revoke…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <ConfirmDialog
        confirmLabel="Revoke token"
        description={
          <>
            Anything that uses{" "}
            <span className="font-medium text-foreground">{tokenName}</span>,
            such as a script or a watcher, loses access right away. You
            can&apos;t undo this.
          </>
        }
        onConfirm={revoke}
        onOpenChange={setRevokeOpen}
        open={revokeOpen}
        returnFocusRef={triggerRef}
        title="Revoke this token?"
        variant="destructive"
      />
    </>
  );
}
