import { type SyntheticEvent, useState } from "react";
import { inkOfImage, type LogoInk } from "@/lib/logo-ink";

/** What turns each ink to the other shade in the theme it would disappear into. */
const FLIPS: Record<LogoInk, string> = {
  dark: "dark:invert",
  light: "invert dark:invert-0",
};

/**
 * Keeps a logo drawn in one ink on transparency readable in both themes: `onLoad`, on the logo's
 * `<img>`, reads its ink, and `className` then inverts it in the theme of its own shade. The filter
 * covers the whole `<img>`, so its border and background belong on an element around it.
 */
export function useLogoInk(src: string): { onLoad: (event: SyntheticEvent<HTMLImageElement>) => void; className: string | undefined } {
  const [read, setRead] = useState<{ src: string; ink: LogoInk | null } | null>(null);
  const ink = read && read.src === src ? read.ink : null;
  return {
    onLoad: (event) => setRead({ src, ink: inkOfImage(event.currentTarget) }),
    className: ink ? FLIPS[ink] : undefined,
  };
}
