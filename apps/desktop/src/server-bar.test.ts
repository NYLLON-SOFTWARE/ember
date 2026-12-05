import { describe, expect, it } from "vitest";
import { serverBarOf } from "./server-bar.ts";

const SITE = "https://chat.example.com";

describe("serverBarOf", () => {
  it("names the site's host on its pages for someone signed out", () => {
    for (const path of ["/session/new", "/passwords/new", "/join", "/join/x7Kp2", "/join/invitation#token=abc", "/join/email", "/session/new?return_to=%2Frooms%2F1"]) {
      expect(serverBarOf(`${SITE}${path}`, SITE), path).toBe("chat.example.com");
    }
    expect(serverBarOf("http://127.0.0.1:8787/session/new", "http://127.0.0.1:8787")).toBe("127.0.0.1:8787");
  });

  it("names nothing on its other pages: its workspace, its setup, and a sign-in link's", () => {
    for (const path of ["/", "/rooms/1", "/first_run", "/session/transfers", "/session/new/more", "/join/x7Kp2/more", "/joined"]) {
      expect(serverBarOf(`${SITE}${path}`, SITE), path).toBeNull();
    }
  });

  it("names nothing on a page elsewhere, as at a Memberful site or single sign-on provider the window passes through", () => {
    expect(serverBarOf("https://fernwood.memberful.com/session/new", SITE)).toBeNull();
    expect(serverBarOf("http://chat.example.com/session/new", SITE)).toBeNull();
    expect(serverBarOf("ember-app://pages/unreachable.html", SITE)).toBeNull();
    expect(serverBarOf("", SITE)).toBeNull();
  });
});
