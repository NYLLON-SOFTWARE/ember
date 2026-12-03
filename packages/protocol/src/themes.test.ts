import { describe, expect, it } from "vitest";
import { parseAccountChanges } from "./index";
import { EARLIER_WORKSPACE_THEME, isThemeName, NEW_WORKSPACE_THEME, parseThemeChoice, THEME_NAMES, THEME_REFUSED } from "./themes";

describe("Themes", () => {
  it("offers Basic first, then the ten themes, each once", () => {
    expect(THEME_NAMES[0]).toBe("basic");
    expect(THEME_NAMES).toHaveLength(11);
    expect(new Set(THEME_NAMES).size).toBe(THEME_NAMES.length);
  });

  it("gives a new workspace Ember, and keeps one set up before themes as it looked, Basic", () => {
    expect(NEW_WORKSPACE_THEME).toBe("ember");
    expect(EARLIER_WORKSPACE_THEME).toBe("basic");
  });

  it("knows only its own themes' names", () => {
    expect(THEME_NAMES.every(isThemeName)).toBe(true);
    for (const name of ["", "Ember", "deep sea", "toString", null, 7, ["ember"]]) expect(isThemeName(name)).toBe(false);
  });

  it("takes someone's choice of theme, or null to see the workspace's", () => {
    expect(parseThemeChoice({ theme: "lagoon" })).toEqual({ theme: "lagoon" });
    expect(parseThemeChoice({ theme: null })).toEqual({ theme: null });
  });

  it.each([
    ["a theme Ember hasn't", { theme: "sepia" }, THEME_REFUSED],
    ["no theme at all", {}, THEME_REFUSED],
    ["a theme's name in capitals", { theme: "Neon" }, THEME_REFUSED],
    ["a list", [{ theme: "neon" }], "Expected a JSON object"],
    ["nothing", null, "Expected a JSON object"],
  ])("refuses %s", (_, body, error) => {
    expect(parseThemeChoice(body)).toBe(error);
  });

  it("takes the workspace's theme among its changes, and refuses one Ember hasn't", () => {
    expect(parseAccountChanges({ theme: "sand" })).toEqual({ theme: "sand" });
    expect(parseAccountChanges({ name: "Ember", theme: "basic" })).toEqual({ name: "Ember", theme: "basic" });
    expect(parseAccountChanges({ theme: null })).toBe(THEME_REFUSED);
    expect(parseAccountChanges({ theme: "sepia" })).toBe(THEME_REFUSED);
  });
});
