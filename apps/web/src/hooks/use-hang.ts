import { useSyncExternalStore } from "react";
import type { HangPerson } from "@ember/protocol/hangs";
import { isSpeaking, joinedHang, shownReactions, watchHang, watchReactions, watchSpeaking } from "@/lib/hang-store";

/** The hang this tab is in, as it changes, or null while it's in none. */
export const useHang = () => useSyncExternalStore(watchHang, joinedHang);

/** Whether someone in the hang this tab is in is speaking, as that changes. Nobody muted is, whatever was heard of them as they muted. */
export const useIsSpeaking = ({ user, muted }: HangPerson) => useSyncExternalStore(watchSpeaking, () => isSpeaking(user.id)) && !muted;

/** The reactions that show in the hang this tab is in, as they come and go. */
export const useReactions = () => useSyncExternalStore(watchReactions, shownReactions);
