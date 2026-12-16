import { describe, expect, it } from "vitest";
import { titleBarOf } from "./title-bar.ts";

const SITE = "https://chat.example.com";

describe("titleBarOf", () => {
  it("draws a handle on the site's own pages, whose top bar the window's buttons sit in", () => {
    for (const path of ["/", "/rooms/1", "/session/new"]) expect(titleBarOf(`${SITE}${path}`, SITE), path).toBe("handle");
  });

  it("draws a bar on a page elsewhere, as at a Memberful site or single sign-on provider the window passes through, or the app's own", () => {
    expect(titleBarOf("https://fernwood.memberful.com/session/new", SITE)).toBe("bar");
    expect(titleBarOf("http://chat.example.com/", SITE)).toBe("bar");
    expect(titleBarOf("ember-app://pages/unreachable.html", SITE)).toBe("bar");
    expect(titleBarOf("", SITE)).toBe("bar");
  });
});
