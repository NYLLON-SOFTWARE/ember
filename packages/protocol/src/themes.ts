// Themes, which color the frame around the page, the top bar, the rail and the sidebar, with a gradient,
// and set the page on it. Everyone sees the workspace's theme, which an administrator chooses in Custom
// styles, until they choose their own on their profile, which holds wherever they're signed in.

/**
 * Every theme, as the pickers offer them: Basic, as Ember looked before it had themes, white with gray
 * sidebars, then the ten with gradients.
 */
export const THEME_NAMES = ["basic", "ember", "lagoon", "lilac", "moss", "aurora", "graphite", "deep-sea", "dusk", "neon", "sand"] as const;

export type ThemeName = (typeof THEME_NAMES)[number];

export const isThemeName = (value: unknown): value is ThemeName => typeof value === "string" && (THEME_NAMES as readonly string[]).includes(value);

/** The theme of a workspace set up since Ember had themes, until an administrator chooses another. */
export const NEW_WORKSPACE_THEME: ThemeName = "ember";

/** The theme of a workspace set up before Ember had themes, which looks as it did then, until an administrator chooses another. */
export const EARLIER_WORKSPACE_THEME: ThemeName = "basic";

/**
 * What `PUT /api/users/me/theme` takes, and answers: the theme someone chose on their profile, or null to
 * see the workspace's.
 */
export interface ThemeChoice {
  theme: ThemeName | null;
}

/** Why a theme is refused: it's none of Ember's. */
export const THEME_REFUSED = "Theme must be one of Ember's themes";

/** Parses an untrusted choice of theme, `{ theme }`. Returns why it's refused instead. */
export function parseThemeChoice(data: unknown): ThemeChoice | string {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return "Expected a JSON object";
  const { theme } = data as Record<string, unknown>;
  return theme === null || isThemeName(theme) ? { theme } : THEME_REFUSED;
}
