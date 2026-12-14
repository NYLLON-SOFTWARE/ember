/**
 * What hangs are called where an administrator turns them on, the Hangs section of community
 * settings and first run's question, in the words of the project's owner (2026-11-12), who chose them
 * from the start, though hangs carry voice alone until they have cameras.
 */
export const HANG_CHAT = "audio and video chat";

/** It again, as a title starts. */
export const HANG_CHAT_TITLE = HANG_CHAT.replace(/^./, (first) => first.toUpperCase());
