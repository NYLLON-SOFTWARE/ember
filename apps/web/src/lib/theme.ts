import { useLayoutEffect } from "react";
import { EARLIER_WORKSPACE_THEME, isThemeName, type Account, type Me, type ThemeName } from "@ember/protocol";

// The theme the page shows, which `<html data-theme>` carries for themes.css, all but Basic, which has
// none. This browser keeps the last one it showed, which index.html's script shows before the page knows
// who's signed in, with the colors the browser draws around the page in it.

const KEY = "ember:theme";

/** What each theme is called in the pickers. */
export const THEME_LABELS: Record<ThemeName, string> = {
  basic: "Basic",
  ember: "Ember",
  lagoon: "Lagoon",
  lilac: "Lilac",
  moss: "Moss",
  aurora: "Aurora",
  graphite: "Graphite",
  "deep-sea": "Deep Sea",
  dusk: "Dusk",
  neon: "Neon",
  sand: "Sand",
};

/**
 * The color the browser draws around the page in each theme, light and dark: the frame's under the top
 * bar, as themes.css has it in `--theme-solid`, or Basic's page.
 */
export const BROWSER_COLORS: Record<ThemeName, readonly [light: string, dark: string]> = {
  basic: ["#ffffff", "#171717"],
  ember: ["#ffe6dc", "#351519"],
  lagoon: ["#d9f0f6", "#0c2433"],
  lilac: ["#ebe4ff", "#221c3f"],
  moss: ["#e4ecdc", "#1a231c"],
  aurora: ["#0d1428", "#0d1428"],
  graphite: ["#ebebee", "#212225"],
  "deep-sea": ["#1c2a55", "#101b38"],
  dusk: ["#dcd6e6", "#272644"],
  neon: ["#9a3dc4", "#3a1248"],
  sand: ["#efe5d4", "#221b15"],
};

/**
 * The workspace's theme, which everyone sees until they choose their own: Basic where an older Worker
 * tells of the workspace, as while Ember updates, and says nothing of themes.
 */
export const themeOf = (account: Account): ThemeName => (isThemeName(account.theme) ? account.theme : EARLIER_WORKSPACE_THEME);

/** The theme someone sees: the one they chose, or the workspace's. */
export const shownTheme = (me: Me | null, account: Account): ThemeName => (me && isThemeName(me.theme) ? me.theme : themeOf(account));

/** `me`, having chosen `theme`, or the workspace's for null, which leaves it out. */
export function withTheme(me: Me, theme: ThemeName | null): Me {
  const { theme: _, ...rest } = me;
  return theme ? { ...rest, theme } : rest;
}

/** The theme the page shows, as `<html>` carries it. */
const pageTheme = (): ThemeName => {
  const { theme } = document.documentElement.dataset;
  return isThemeName(theme) ? theme : "basic";
};

/** Colors the browser around the page as the theme the page shows has it, in the appearance it's in. */
export function paintBrowser(): void {
  const [light, dark] = BROWSER_COLORS[pageTheme()];
  const color = document.documentElement.classList.contains("dark") ? dark : light;
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) meta.content = color;
}

/** Shows the page in `theme`, and keeps it for this browser's next page to show from the start. */
export function showTheme(theme: ThemeName): void {
  const html = document.documentElement;
  if (theme === "basic") delete html.dataset.theme;
  else html.dataset.theme = theme;
  paintBrowser();
  try {
    localStorage.setItem(KEY, JSON.stringify({ theme, colors: BROWSER_COLORS[theme] }));
  } catch {
    // Storage can be unavailable; the next page shows Basic until it knows whose theme to show.
  }
}

/** Shows the page in `theme` once it's known, and in each it changes to. */
export function useTheme(theme: ThemeName | undefined): void {
  useLayoutEffect(() => {
    if (theme) showTheme(theme);
  }, [theme]);
}
