import type { DirectoryUser, LiveHang, User } from "@ember/protocol";
import { act, render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PeopleContext } from "@/hooks/use-directory";
import { showHang, type JoinedHang } from "@/lib/hang-store";
import { HangButton, HangsContext, joinsNoHang, useJoinsNoHang } from "./hang-button";

const hangOf = (...userIds: string[]): LiveHang => ({ startedAt: "2026-11-10T09:00:00.000Z", userIds });
/** The hang this tab is in, in room `roomId`. */
const joined = (roomId: string): JoinedHang => ({ roomId, connected: true, you: { id: "ada", name: "Ada" }, people: [], muted: false, sticker: null, unstable: false, microphone: true, microphoneId: "", speakerId: "", camera: null, watched: new Map(), screen: null, screens: new Map(), open: false, thread: true });
/** What the tab's hang is asked to do, `leave` among it. */
const controlsWith = (leave = vi.fn()) => ({ leave, setMuted: vi.fn(), setCamera: vi.fn(), setScreen: vi.fn(), setOpen: vi.fn(), setThread: vi.fn(), setDevice: vi.fn(), setCameraSize: vi.fn(), switchCamera: vi.fn(), invite: vi.fn(), setSticker: vi.fn(), react: vi.fn() });

/** The keyboard of a device whose `navigator.platform` is `platform`. */
const on = (platform: string) => vi.stubGlobal("navigator", { ...navigator, platform, clipboard: navigator.clipboard });

function renderButton(live: Record<string, LiveHang> = {}) {
  const preview = vi.fn();
  const user = userEvent.setup();
  render(
    <HangsContext value={{ live, preview }}>
      <HangButton roomId="general" />
    </HangsContext>,
  );
  return { preview, user };
}

afterEach(() => {
  act(() => showHang(null));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("The hang button", () => {
  it("starts the room's hang from its preview while nobody is in one", async () => {
    const { preview, user } = renderButton({ other: hangOf("grace") });
    await user.click(screen.getByRole("button", { name: "Start hang" }));
    expect(preview).toHaveBeenCalledExactlyOnceWith("general");
  });

  it("joins the one going on, outlined in green with how many are in it", async () => {
    const { preview, user } = renderButton({ general: hangOf("grace", "linus", "alan") });
    const join = screen.getByRole("button", { name: "Join hang, 3 in it" });
    expect(join.parentElement).toHaveClass("text-positive", "ring-positive");
    await user.click(join);
    expect(preview).toHaveBeenCalledExactlyOnceWith("general");
  });

  it("leaves the hang this tab is in, green all over, without counting who's in it", async () => {
    const leave = vi.fn();
    const { preview, user } = renderButton({ general: hangOf("ada", "grace") });
    act(() => showHang(joined("general"), controlsWith(leave)));
    const button = screen.getByRole("button", { name: "Leave hang" });
    expect(button.parentElement).toHaveClass("bg-positive", "text-white");
    expect(button.parentElement).not.toHaveClass("ring-positive");
    await user.click(button);
    expect(leave).toHaveBeenCalledTimes(1);
    expect(preview).not.toHaveBeenCalled();
  });

  it("starts or joins this room's while the tab is in another room's hang", () => {
    renderButton();
    act(() => showHang(joined("other"), controlsWith()));
    expect(screen.getByRole("button", { name: "Start hang" })).toBeInTheDocument();
  });

  it("follows the hang as people join and leave it, and as the tab does", () => {
    const { rerender } = render(
      <HangsContext value={{ live: {}, preview: vi.fn() }}>
        <HangButton roomId="general" />
      </HangsContext>,
    );
    rerender(
      <HangsContext value={{ live: { general: hangOf("grace") }, preview: vi.fn() }}>
        <HangButton roomId="general" />
      </HangsContext>,
    );
    expect(screen.getByRole("button", { name: "Join hang, 1 in it" })).toBeInTheDocument();
    act(() => showHang(joined("general"), controlsWith()));
    expect(screen.getByRole("button", { name: "Leave hang" })).toBeInTheDocument();
    act(() => showHang(null));
    expect(screen.getByRole("button", { name: "Join hang, 1 in it" })).toBeInTheDocument();
  });

  it("names what it does and the keys that do it in a tooltip, and the keys for screen readers", async () => {
    on("MacIntel");
    const { user } = renderButton();
    const start = screen.getByRole("button", { name: "Start hang" });
    expect(start).toHaveAttribute("aria-keyshortcuts", "Meta+Alt+Shift+H");
    await user.hover(start);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Start hang⌘⌥⇧H");
    await user.unhover(start);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("names the keys as a keyboard that isn't Apple's has them", async () => {
    on("Win32");
    const { user } = renderButton({ general: hangOf("grace") });
    const join = screen.getByRole("button", { name: "Join hang, 1 in it" });
    expect(join).toHaveAttribute("aria-keyshortcuts", "Control+Alt+Shift+H");
    await user.hover(join);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Join hangCtrlAltShiftH");
  });

  it("shows no tooltip as focus reaches it, as when the preview gives focus back", async () => {
    const { user } = renderButton();
    await user.tab();
    expect(screen.getByRole("button", { name: "Start hang" })).toHaveFocus();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });
});

describe("Copy hang link", () => {
  it("copies the room's hang's address from the arrow's menu, and turns green", async () => {
    const { user } = renderButton();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const options = screen.getByRole("button", { name: "Hang options" });
    expect(options).toHaveAttribute("aria-expanded", "false");
    await user.click(options);
    expect(options).toHaveAttribute("aria-expanded", "true");
    const copy = screen.getByRole("button", { name: "Copy hang link" });
    expect(screen.getByRole("dialog", { name: "Hang options" })).toContainElement(copy);
    await user.click(copy);
    expect(writeText).toHaveBeenCalledExactlyOnceWith(`${location.origin}/rooms/general/hang`);
    expect(copy).toHaveClass("text-positive");
  });

  it("shuts its menu on Escape, giving focus back to the arrow", async () => {
    const { user } = renderButton();
    const options = screen.getByRole("button", { name: "Hang options" });
    await user.click(options);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Hang options" })).not.toBeInTheDocument();
    expect(options).toHaveFocus();
  });

  it("leaves its row as it was when the clipboard refuses", async () => {
    const { user } = renderButton();
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("refused"));
    await user.click(screen.getByRole("button", { name: "Hang options" }));
    const copy = screen.getByRole("button", { name: "Copy hang link" });
    await user.click(copy);
    expect(copy).not.toHaveClass("text-positive");
  });
});

describe("Who joins no hang", () => {
  const grace: User = { id: "grace", name: "Grace" };
  /** Grace as the people directory lists her, a member who can sign in, but for `changes`. */
  const listed = (changes: Partial<DirectoryUser> = {}): DirectoryUser => ({ ...grace, bio: null, role: "member", status: "active", avatarUrl: "/users/grace/avatar", ...changes });

  it("is a bot, an AI agent among them, and @ember before the directory lists anyone", () => {
    expect(joinsNoHang(grace, listed({ role: "bot" }))).toBe(true);
    expect(joinsNoHang(grace, listed({ role: "bot", agent: true }))).toBe(true);
    expect(joinsNoHang({ id: "ember", name: "Ember" }, undefined)).toBe(true);
  });

  it("is whoever can no longer sign in: someone deactivated, banned or suspended", () => {
    for (const status of ["deactivated", "banned", "suspended"] as const) expect(joinsNoHang(grace, listed({ status })), status).toBe(true);
  });

  it("is nobody else, as the directory lists them or before it does", () => {
    expect(joinsNoHang(grace, listed())).toBe(false);
    expect(joinsNoHang(grace, listed({ role: "administrator" }))).toBe(false);
    expect(joinsNoHang(grace, undefined)).toBe(false);
  });

  it("goes by the people directory as it lists them now", () => {
    const directory = (people: DirectoryUser[]) => ({ children }: { children: ReactNode }) => <PeopleContext value={new Map(people.map((person) => [person.id, person]))}>{children}</PeopleContext>;
    expect(renderHook(useJoinsNoHang, { wrapper: directory([listed()]) }).result.current(grace)).toBe(false);
    expect(renderHook(useJoinsNoHang, { wrapper: directory([listed({ status: "banned" })]) }).result.current(grace)).toBe(true);
  });
});
