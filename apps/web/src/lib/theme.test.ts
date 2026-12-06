import { readFileSync } from "node:fs";
import { THEME_NAMES, type Account, type Me, type ThemeName, type UserId } from "@ember/protocol";
import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { setPrefersDark } from "@/test-media";
import INDEX_HTML from "../../index.html?raw";
import { applyAppearance } from "./appearance";
import { BROWSER_COLORS, paintBrowser, shownTheme, showTheme, THEME_LABELS, themeOf, useTheme, withTheme } from "./theme";

const html = document.documentElement;
const ada: Me = { id: "u1" as UserId, name: "Ada Lovelace", administrator: false };
/** A workspace with `theme`, as far as themes go. */
const workspace = (theme: unknown) => ({ theme }) as Account;
const browserColors = () => [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')].map((meta) => meta.content);

// Read as it is, which importing it wouldn't be, since Vitest leaves stylesheets out.
const THEMES_CSS = readFileSync(`${import.meta.dirname}/../themes.css`, "utf8");

/** What index.html's script does before the page paints. */
const runIndexScript = () => new Function(/<script>([\s\S]*?)<\/script>/.exec(INDEX_HTML)![1]!)();

/** The value themes.css gives `property` in the rule for `selector`, or undefined where that rule leaves it out. */
function cssValue(selector: string, property: string): string | undefined {
  const start = THEMES_CSS.indexOf(`${selector},`);
  if (start < 0) return undefined;
  const rule = THEMES_CSS.slice(start, THEMES_CSS.indexOf("}", start));
  return new RegExp(`${property}:\\s*([^;]+);`).exec(rule)?.[1]?.trim();
}

afterEach(() => {
  document.head.innerHTML = "";
});

describe("The theme the page shows", () => {
  it("is on <html> for every theme but Basic, which looks as Ember did before it had themes", () => {
    showTheme("lagoon");
    expect(html.dataset.theme).toBe("lagoon");
    showTheme("basic");
    expect(html).not.toHaveAttribute("data-theme");
  });

  it("is kept for this browser's next page, with the colors around the page in it", () => {
    showTheme("dusk");
    expect(JSON.parse(localStorage.getItem("ember:theme")!)).toEqual({ theme: "dusk", colors: ["#dcd6e6", "#272644"] });
    showTheme("basic");
    expect(JSON.parse(localStorage.getItem("ember:theme")!)).toEqual({ theme: "basic", colors: ["#ffffff", "#171717"] });
  });

  it("colors the browser around the page as the theme has it, light or dark", () => {
    document.head.innerHTML = `<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#000000" media="(prefers-color-scheme: dark)">`;
    showTheme("neon");
    expect(browserColors()).toEqual(["#9a3dc4", "#9a3dc4"]);
    applyAppearance("dark");
    expect(browserColors()).toEqual(["#3a1248", "#3a1248"]);
    showTheme("basic");
    expect(browserColors()).toEqual(["#171717", "#171717"]);
    applyAppearance("light");
    paintBrowser();
    expect(browserColors()).toEqual(["#ffffff", "#ffffff"]);
  });

  it("follows what it's given once it's known", () => {
    const { rerender } = renderHook(({ theme }: { theme: ThemeName | undefined }) => useTheme(theme), { initialProps: { theme: undefined as ThemeName | undefined } });
    // Until then, it's what index.html's script showed.
    html.dataset.theme = "moss";
    rerender({ theme: undefined });
    expect(html.dataset.theme).toBe("moss");
    rerender({ theme: "graphite" });
    expect(html.dataset.theme).toBe("graphite");
    rerender({ theme: "basic" });
    expect(html).not.toHaveAttribute("data-theme");
  });

  it("is someone's own, or else the workspace's, Ember where an older Worker says nothing of themes", () => {
    expect(shownTheme({ ...ada, theme: "sand" }, workspace("ember"))).toBe("sand");
    expect(shownTheme(ada, workspace("ember"))).toBe("ember");
    expect(shownTheme(null, workspace("aurora"))).toBe("aurora");
    expect(themeOf(workspace(undefined))).toBe("ember");
    expect(shownTheme({ ...ada, theme: "midnight" as ThemeName }, workspace("lilac"))).toBe("lilac");
  });

  it("is left out of who someone is while they see the workspace's", () => {
    expect(withTheme(ada, "deep-sea")).toEqual({ ...ada, theme: "deep-sea" });
    expect(withTheme({ ...ada, theme: "deep-sea" }, null)).toEqual(ada);
    expect(withTheme({ ...ada, theme: "deep-sea" }, null)).not.toHaveProperty("theme");
  });

  it("has a name in the pickers, and colors around the page as themes.css has its frame, for every theme", () => {
    expect(Object.keys(THEME_LABELS)).toEqual([...THEME_NAMES]);
    expect(Object.keys(BROWSER_COLORS)).toEqual([...THEME_NAMES]);
    for (const theme of THEME_NAMES.filter((each) => each !== "basic")) {
      const light = cssValue(`:root[data-theme="${theme}"]`, "--theme-solid");
      const dark = cssValue(`:root.dark[data-theme="${theme}"]`, "--theme-solid") ?? light;
      expect(BROWSER_COLORS[theme], theme).toEqual([light, dark]);
    }
  });
});

describe("index.html's script", () => {
  it("shows the theme this browser last showed before the page paints, with the colors around the page in it", () => {
    document.head.innerHTML = `<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#000000" media="(prefers-color-scheme: dark)">`;
    showTheme("ember");
    html.removeAttribute("data-theme");
    runIndexScript();
    expect(html.dataset.theme).toBe("ember");
    expect(browserColors()).toEqual(["#ffe6dc", "#ffe6dc"]);

    setPrefersDark(true);
    runIndexScript();
    expect(browserColors()).toEqual(["#351519", "#351519"]);
  });

  it("shows Basic for Basic, for none kept, and for one this Ember hasn't", () => {
    for (const kept of [JSON.stringify({ theme: "basic", colors: BROWSER_COLORS.basic }), null, "not JSON", JSON.stringify({ theme: "midnight", colors: ["#000000", "#000000"] })]) {
      if (kept === null) localStorage.removeItem("ember:theme");
      else localStorage.setItem("ember:theme", kept);
      runIndexScript();
      expect(html, String(kept)).not.toHaveAttribute("data-theme");
    }
  });

  it("knows every theme but Basic", () => {
    const listed = /var themes = (\[[^\]]*\]);/.exec(INDEX_HTML)![1]!;
    expect(JSON.parse(listed)).toEqual(THEME_NAMES.filter((theme) => theme !== "basic"));
  });
});
