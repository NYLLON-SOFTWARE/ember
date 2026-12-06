import { useId } from "react";
import type { User, UserId } from "@ember/protocol";
import { FIELD_INPUT } from "@/components/field";
import { NavArrowDown } from "@/components/icons/iconoir";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { UserAvatar } from "./user-avatar";

/** The menu's value for nobody, which no agent's id can be. */
const NOBODY = "";

/**
 * What the field says while nobody's in the room's conversation, while there's nobody to pick, and what
 * the agent in it does there.
 */
export const NOBODY_LISTENS = "Pick an AI agent to read every message in this room and join in when it can help.";
export const NOBODY_TO_PICK = "Put @ember, or an AI agent anyone can ask, in this room to pick one.";
export const listensIn = (name: string) => `${name} reads every message in this room and joins in when it can help.`;
export const cantListenIn = (name: string) => `${name} can't join in right now. It joins in again once it's in this room and anyone can ask it.`;

export interface ListenerFieldProps {
  /** The AI agents that can be in the room's conversation, by name, or null for someone who can't pick one, who only reads who's in it. */
  listeners: User[] | null;
  /** The agent in it, or null for nobody. */
  value: User | null;
  /** Whether `value` is the agent picked that can't be in it now, as when it's left the room, which joins in again once it can. */
  unavailable?: boolean;
  onChange: (value: UserId | null) => void;
  disabled: boolean;
}

/**
 * AI in the conversation, on a room's settings: for an administrator while Ember AI is on, a menu of
 * Nobody and each AI agent that can be in the room's conversation, with its picture, @ember among them,
 * and for anyone else, the agent in it, while there's one; under either, what it does there, or that the
 * one picked can't join in now.
 */
export function ListenerField({ listeners, value, unavailable = false, onChange, disabled }: ListenerFieldProps) {
  const labelId = useId();
  const noteId = useId();
  const picked = (
    <>
      {value && <UserAvatar user={value} className="size-5 shrink-0" />}
      <span className={cn("min-w-0 flex-1 truncate", !value && "text-muted-foreground")}>{value?.name ?? "Nobody"}</span>
    </>
  );
  return (
    <div className="my-4 flex min-w-0 flex-col gap-[7px] text-start">
      <span id={labelId} className="text-[13px] font-[550]">
        AI in the conversation
      </span>
      {listeners ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              disabled={disabled}
              aria-labelledby={labelId}
              aria-describedby={noteId}
              className={cn(FIELD_INPUT, "flex w-full cursor-pointer items-center gap-2.5 border text-start disabled:cursor-default data-[state=open]:border-muted-foreground")}
            >
              {picked}
              <NavArrowDown className="size-[18px] shrink-0 text-muted-foreground" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-(--radix-dropdown-menu-trigger-width) p-1.5">
            <DropdownMenuRadioGroup value={value?.id ?? NOBODY} onValueChange={(id) => onChange(id === NOBODY ? null : id)}>
              <DropdownMenuRadioItem value={NOBODY} className="min-h-9 text-sm touch:min-h-11">
                Nobody
              </DropdownMenuRadioItem>
              {listeners.map((listener) => (
                <DropdownMenuRadioItem key={listener.id} value={listener.id} className="min-h-9 gap-2.5 text-sm touch:min-h-11">
                  <UserAvatar user={listener} className="size-5 shrink-0" />
                  <span className="min-w-0 truncate">{listener.name}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <div role="group" aria-labelledby={labelId} aria-describedby={noteId} className={cn(FIELD_INPUT, "flex w-full items-center gap-2.5 border bg-surface")}>
          {picked}
        </div>
      )}
      <p id={noteId} className="mt-1 text-xs text-muted-foreground">
        {value ? (unavailable ? cantListenIn : listensIn)(value.name) : listeners?.length === 0 ? NOBODY_TO_PICK : NOBODY_LISTENS}
      </p>
    </div>
  );
}
