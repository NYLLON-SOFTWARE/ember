import { useEffect, useRef, useState } from "react";
import type { HangsSettings } from "@ember/protocol";
import { Xmark } from "@/components/icons/iconoir";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { Actions } from "./assistant-setup";
import { HangsSteps, useHangsKeys } from "./hangs-steps";
import { DIALOG, DIALOG_BACKDROP, DIALOG_CLOSE, DIALOG_TITLE } from "./unsaved-changes";

// Set up hangs, for administrators: the dialog that the Hangs section's switch opens, around the two
// steps that give Ember the keys of a Realtime SFU app (`HangsSteps`), which hangs run through, and
// then that hangs are on. Styled as Set up Turnstile is.

/** What the dialog says first, of what hangs run through and who pays for it. */
export const SETUP_EXPLAINED = "Hangs run through Cloudflare's Realtime SFU. It's free up to a monthly allowance, then billed to your Cloudflare account.";

/** And once the keys are kept. */
export const HANGS_ON = "Cloudflare started a session with the app's keys, so hangs can run through it. Anyone can start one with the headphones at the top of a room.";

interface Props {
  hangs: HangsSettings | null;
  /** The Cloudflare account Ember is deployed to, whose SFU apps the dashboard opens at, if the deploy gave it. */
  deployedAccountId: string | null;
  /** Shows hangs as they're saved. */
  onSaved: (hangs: HangsSettings) => void;
  onClose: () => void;
  /** Says why saving failed, when it isn't the keys' or Cloudflare's doing, as the workspace's alerts do. */
  onFailed: (error: unknown) => void;
}

/** Set up hangs: an SFU app's ID and secret, which are saved once Cloudflare has started a session with them. */
export function HangsSetup({ hangs, deployedAccountId, onSaved, onClose, onFailed }: Props) {
  const [done, setDone] = useState(false);
  const keys = useHangsKeys({
    hangs,
    onSaved: (saved) => {
      onSaved(saved);
      setDone(true);
    },
    onFailed,
  });
  // Checking the keys with Cloudflare holds the dialog open until it's answered.
  const { saving } = keys;
  const title = useRef<HTMLHeadingElement>(null);

  // What it says once the keys are kept starts at its title, so that it's read first.
  useEffect(() => {
    if (done) title.current?.focus();
  }, [done]);

  return (
    <Dialog open onOpenChange={(open) => open || saving || onClose()}>
      <DialogContent
        showCloseButton={false}
        aria-busy={saving || undefined}
        overlayClassName={DIALOG_BACKDROP}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          title.current?.focus();
        }}
        // The keys typed aren't lost to a click beside it.
        onInteractOutside={(event) => event.preventDefault()}
        className={cn(DIALOG, "w-[480px]")}
      >
        <button type="button" aria-label="Close" disabled={saving} onClick={onClose} className={DIALOG_CLOSE}>
          <Xmark className="size-[18px]" />
        </button>
        <DialogTitle ref={title} tabIndex={-1} className={cn(DIALOG_TITLE, "pe-10 outline-none")}>
          {done ? "Hangs are on" : "Set up hangs"}
        </DialogTitle>
        {done ? (
          <>
            <DialogDescription className="mb-4 leading-[1.65]">{HANGS_ON}</DialogDescription>
            <Actions back={null} next={onClose} nextLabel="Done" />
          </>
        ) : (
          <form onSubmit={keys.save}>
            <DialogDescription className="mb-6 leading-[1.65]">{SETUP_EXPLAINED}</DialogDescription>
            <HangsSteps keys={keys} deployedAccountId={deployedAccountId} changing={hangs !== null} />
            <Actions back={onClose} backLabel="Cancel" next={null} nextLabel={saving ? "Checking…" : "Save"} disabled={!keys.typed} saving={saving} />
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
