import type { DirectoryUser, Room, User } from "@ember/protocol";
import type { HangPerson } from "@ember/protocol/hangs";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountContext, useAccount } from "@/hooks/use-account";
import { PeopleContext } from "@/hooks/use-directory";
import { NO_REACTIONS } from "@/lib/hang-reactions";
import { showHang, showReactions, showSpeaking, type JoinedHang } from "@/lib/hang-store";
import { HangBar } from "./hang-bar";

const ada: User = { id: "ada", name: "Ada Lovelace" };
const sam: User = { id: "sam", name: "Sam Rivera" };
const priya: User = { id: "priya", name: "Priya Patel" };
const general: Room = { id: "general", name: "general", kind: "open", icon: null };
const inHang = (user: User, muted = false): HangPerson => ({ user, muted, audio: true, video: false, screen: false });
const hang = (changes: Partial<JoinedHang> = {}): JoinedHang => ({
  roomId: "general",
  connected: true,
  you: ada,
  people: [inHang(sam), inHang(ada)],
  muted: false,
  sticker: null,
  unstable: false,
  microphone: true,
  microphoneId: "",
  speakerId: "",
  camera: null,
  watched: new Map(),
  screen: null,
  screens: new Map(),
  open: false,
  thread: true,
  ...changes,
});
/** A camera that's on, as much of one as the bar reads, and a screen that's shared. */
const CAMERA = {} as MediaStream;
const SCREEN = {} as MediaStream;

/** The bar of the hang this tab is in, with what the hang's controls were asked. */
function renderBar(joined: JoinedHang = hang(), room: Room | null = general) {
  const controls = { leave: vi.fn(), setMuted: vi.fn(), setCamera: vi.fn(), setScreen: vi.fn(), setOpen: vi.fn(), setThread: vi.fn(), setDevice: vi.fn(), setCameraSize: vi.fn(), switchCamera: vi.fn(), invite: vi.fn(), setSticker: vi.fn(), react: vi.fn() };
  act(() => showHang(joined, controls));
  const user = userEvent.setup();
  const view = render(<HangBar hang={joined} room={room} meId="ada" />);
  return { ...controls, user, ...view };
}

/** A workspace whose administrator has cameras off in hangs. */
function CamerasOff({ children }: { children: ReactNode }) {
  return <AccountContext value={{ ...useAccount(), huddleCameras: false }}>{children}</AccountContext>;
}

/** And one whose administrator has screen sharing off. */
function ScreensOff({ children }: { children: ReactNode }) {
  return <AccountContext value={{ ...useAccount(), huddleScreens: false }}>{children}</AccountContext>;
}

/** Has the browser be one that can share a screen, which jsdom's isn't, as a phone's isn't. */
function browserSharesScreens() {
  Object.defineProperty(navigator, "mediaDevices", { value: { getDisplayMedia: vi.fn() }, configurable: true });
}

const bar = () => screen.getByRole("region");
const state = () => bar().querySelector("[aria-live]");

afterEach(() => {
  act(() => showHang(null));
  act(() => showSpeaking(new Set()));
  act(() => showReactions(NO_REACTIONS));
  history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "mediaDevices");
});

describe("The hang bar", () => {
  it("names the hang's room and who's in it, on a button that opens the hang", async () => {
    const { setOpen, user } = renderBar();
    expect(bar()).toHaveAccessibleName("Hang in general");
    expect(state()).toHaveTextContent("Sam and you are in the hang");
    const name = screen.getByRole("button", { name: "Hang in general Sam and you are in the hang" });
    expect(name).toHaveAttribute("title", "Open hang");
    await user.click(name);
    expect(setOpen).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("opens the hang from the button before Leave, too, which phones leave out", async () => {
    const { setOpen, user } = renderBar();
    const open = screen.getByRole("button", { name: "Open hang" });
    expect(open).toHaveClass("max-md:hidden");
    expect(screen.getAllByRole("button").at(-2)).toBe(open);
    await user.click(open);
    expect(setOpen).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("takes the focus when nothing has it, as when the button that minimized the hang went with it", () => {
    renderBar();
    expect(screen.getByRole("button", { name: /^Hang in general/ })).toHaveFocus();
  });

  it("leaves the focus with whatever has it", () => {
    const composer = document.body.appendChild(document.createElement("textarea"));
    composer.focus();
    renderBar();
    expect(composer).toHaveFocus();
    composer.remove();
  });

  it("says when nobody else is in it, and counts past three others", () => {
    const { rerender } = renderBar(hang({ people: [inHang(ada)] }));
    expect(state()).toHaveTextContent("Just you in the hang");
    const crowd = Array.from({ length: 5 }, (_, index) => inHang({ id: `u${index}`, name: `Person${index} Smith` }));
    rerender(<HangBar hang={hang({ people: [...crowd, inHang(ada)] })} room={general} meId="ada" />);
    expect(state()).toHaveTextContent("Person0, Person1, Person2, and 2 others are in the hang");
  });

  it("says who shares a screen in place of who's in it, since only the hang opened shows one", () => {
    const sharing = (...users: User[]) => [...users.map((user) => ({ ...inHang(user), screen: true })), inHang(ada)];
    const { rerender } = renderBar(hang({ people: sharing(sam) }));
    expect(state()).toHaveTextContent("Sam is sharing a screen");
    expect(screen.getByRole("button", { name: "Hang in general Sam is sharing a screen" })).toHaveAttribute("title", "Open hang");
    rerender(<HangBar hang={hang({ people: sharing(sam, priya) })} room={general} meId="ada" />);
    expect(state()).toHaveTextContent("Sam and Priya are sharing screens");
    // Your own is shared from when the browser shares it, whatever the room has said of it yet.
    rerender(<HangBar hang={hang({ screen: SCREEN })} room={general} meId="ada" />);
    expect(state()).toHaveTextContent("You're sharing your screen");
    rerender(<HangBar hang={hang({ screen: SCREEN, people: [{ ...inHang(ada), screen: true }, ...sharing(sam)] })} room={general} meId="ada" />);
    expect(state()).toHaveTextContent("Sam and you are sharing screens");
    rerender(<HangBar hang={hang({ connected: false, people: sharing(sam) })} room={general} meId="ada" />);
    expect(state()).toHaveTextContent("Reconnecting…");
  });

  it("says that it's connecting until the room lets the tab in, and reconnecting while its connection is down", () => {
    const { rerender } = renderBar(hang({ connected: false, you: null, people: [] }));
    expect(state()).toHaveTextContent("Connecting…");
    rerender(<HangBar hang={hang({ connected: false })} room={general} meId="ada" />);
    expect(state()).toHaveTextContent("Reconnecting…");
    expect(state()).toHaveAttribute("aria-live", "polite");
  });

  it("says that the tab's connection is unstable in place of who's in it or shares a screen, after the mark the others see on its person's tile", () => {
    const { rerender } = renderBar(hang({ unstable: true, people: [{ ...inHang(sam), screen: true }, inHang(ada)] }));
    expect(state()).toHaveTextContent(/^Your connection is unstable$/);
    expect(state()!.querySelector("svg")).toHaveClass("iconoir-wifi-warning", "text-caution");
    expect(screen.getByRole("button", { name: "Hang in general Your connection is unstable" })).toHaveAttribute("title", "Open hang");
    // Reconnecting says more.
    rerender(<HangBar hang={hang({ unstable: true, connected: false })} room={general} meId="ada" />);
    expect(state()).toHaveTextContent(/^Reconnecting…$/);
    rerender(<HangBar hang={hang()} room={general} meId="ada" />);
    expect(state()).toHaveTextContent(/^Sam and you are in the hang$/);
  });

  it("is just Hang once its room isn't among this person's", () => {
    renderBar(hang(), null);
    expect(bar()).toHaveAccessibleName("Hang");
  });

  it("names a DM's by who it's with", () => {
    renderBar(hang(), { id: "direct-1", kind: "direct", members: [ada, priya], activeAt: "2026-11-10T09:00:00.000Z" });
    expect(bar()).toHaveAccessibleName("Hang with Priya Patel");
  });

  it("shows the first four faces, named as the directory has them now", () => {
    const renamed: DirectoryUser = { id: "sam", name: "Samuel Rivera", bio: null, role: "member", status: "active", avatarUrl: "/users/sam/avatar" };
    const crowd = Array.from({ length: 4 }, (_, index) => inHang({ id: `u${index}`, name: `Person ${index}` }));
    act(() => showHang(null));
    render(
      <PeopleContext value={new Map([[renamed.id, renamed]])}>
        <HangBar hang={hang({ people: [inHang(sam), ...crowd, inHang(ada)] })} room={general} meId="ada" />
      </PeopleContext>,
    );
    const faces = screen.getByTitle("Samuel Rivera, Person 0, Person 1, Person 2, Person 3, Ada Lovelace");
    expect(faces.querySelectorAll("img")).toHaveLength(4);
    expect(faces).toHaveAttribute("aria-hidden", "true");
    expect(state()).toHaveTextContent("Samuel, Person, Person, and 2 others are in the hang");
  });

  it("rings the face of whoever is speaking in green, over the faces beside it, but nobody's who is muted", () => {
    renderBar(hang({ people: [inHang(sam), inHang(priya, true), inHang(ada)] }));
    const faces = () => [...screen.getByTitle("Sam Rivera, Priya Patel, Ada Lovelace").querySelectorAll("img")];
    for (const face of faces()) expect(face).toHaveClass("ring-2", "ring-background");

    act(() => showSpeaking(new Set(["sam", "priya"])));
    const [first, second, third] = faces();
    expect(first).toHaveClass("relative", "ring-2", "ring-positive");
    expect(first).not.toHaveClass("ring-background");
    // Whatever was heard of Priya as she muted.
    expect(second).toHaveClass("ring-background");
    expect(third).toHaveClass("ring-background");
    // Its line says who's in the hang still, and not who speaks, which would be read out each time.
    expect(state()).toHaveTextContent("Sam, Priya, and you are in the hang");

    act(() => showSpeaking(new Set(["ada"])));
    expect(faces().map((face) => face.classList.contains("ring-positive"))).toEqual([false, false, true]);
  });

  it("has no arrows beside its buttons, which choose among devices and stickers only in the hang opened", () => {
    renderBar();
    expect(screen.queryByRole("button", { name: "Microphone and speaker" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Camera" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Stickers" })).not.toBeInTheDocument();
    for (const name of ["Mute microphone", "Turn on camera", "Raise hand"]) expect(screen.getByRole("button", { name })).not.toHaveClass("md:rounded-r-none");
  });

  it("says nothing of the stickers and reactions of the people in it, which show only in the hang opened", () => {
    renderBar(hang({ people: [{ ...inHang(sam), sticker: "brb" }, inHang(ada)] }));
    act(() => showReactions({ rising: [{ nth: 1, userId: "sam", emoji: "🎉" }], runs: [{ emoji: "🎉", first: "sam", more: 0 }] }));
    expect(bar()).not.toHaveTextContent("🎉");
    expect(screen.queryByRole("list", { name: "Reactions" })).not.toBeInTheDocument();
    expect(bar()).not.toHaveTextContent("☕");
    expect(screen.queryByTitle("Be right back")).not.toBeInTheDocument();
    expect(state()).toHaveTextContent("Sam and you are in the hang");
    // Nor has it React, which opens them.
    expect(screen.queryByRole("button", { name: "React" })).not.toBeInTheDocument();
  });
});

describe("The hang bar's microphone", () => {
  it("mutes the microphone, filled in ink while it's on", async () => {
    const { setMuted, user } = renderBar();
    const mute = screen.getByRole("button", { name: "Mute microphone" });
    expect(mute).toHaveClass("bg-foreground", "text-background");
    await user.click(mute);
    expect(setMuted).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("unmutes it once it's muted", async () => {
    const { setMuted, user } = renderBar(hang({ muted: true }));
    const unmute = screen.getByRole("button", { name: "Unmute microphone" });
    expect(unmute).toHaveClass("bg-hover");
    await user.click(unmute);
    expect(setMuted).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("has nothing to switch for someone listening only", () => {
    renderBar(hang({ muted: true, microphone: false }));
    expect(screen.getByRole("button", { name: "No microphone" })).toBeDisabled();
  });

  it("names what it does and the keys that do it in a tooltip, and the keys for screen readers", async () => {
    vi.stubGlobal("navigator", { ...navigator, platform: "MacIntel" });
    const { user } = renderBar();
    const mute = screen.getByRole("button", { name: "Mute microphone" });
    expect(mute).toHaveAttribute("aria-keyshortcuts", "Meta+Shift+Space");
    await user.hover(mute);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Mute microphone⌘⇧Space");
  });
});

describe("The hang bar's camera", () => {
  it("turns the camera on, which phones leave to the hang opened", async () => {
    const { setCamera, user } = renderBar();
    const camera = screen.getByRole("button", { name: "Turn on camera" });
    expect(camera).toHaveClass("bg-hover", "max-md:hidden");
    expect(camera).toHaveAttribute("title", "Turn on camera");
    await user.click(camera);
    expect(setCamera).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("turns it off once it's on, filled in ink until then", async () => {
    const { setCamera, user } = renderBar(hang({ camera: CAMERA }));
    const camera = screen.getByRole("button", { name: "Turn off camera" });
    expect(camera).toHaveClass("bg-foreground", "text-background");
    await user.click(camera);
    expect(setCamera).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("has no camera button while an administrator has cameras off, but to turn off a camera that's on still", async () => {
    const { setCamera, user, rerender } = renderBar();
    rerender(
      <CamerasOff>
        <HangBar hang={hang()} room={general} meId="ada" />
      </CamerasOff>,
    );
    expect(screen.queryByRole("button", { name: /camera/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mute microphone" })).toBeInTheDocument();
    rerender(
      <CamerasOff>
        <HangBar hang={hang({ camera: CAMERA })} room={general} meId="ada" />
      </CamerasOff>,
    );
    await user.click(screen.getByRole("button", { name: "Turn off camera" }));
    expect(setCamera).toHaveBeenCalledExactlyOnceWith(false);
  });
});

describe("The hang bar's screen", () => {
  it("shares the screen in a browser that can share one, which phones leave out", async () => {
    browserSharesScreens();
    const { setScreen, user } = renderBar();
    const share = screen.getByRole("button", { name: "Share screen" });
    expect(share).toHaveClass("bg-hover", "max-md:hidden");
    expect(share).toHaveAttribute("title", "Share screen");
    await user.click(share);
    expect(setScreen).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("stops sharing it once it's shared, filled in ink until then", async () => {
    const { setScreen, user } = renderBar(hang({ screen: SCREEN }));
    const stop = screen.getByRole("button", { name: "Stop sharing screen" });
    expect(stop).toHaveClass("bg-foreground", "text-background");
    await user.click(stop);
    expect(setScreen).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("has no button for it in a browser that can't share a screen, nor while an administrator has screen sharing off, but to stop one that's shared still", async () => {
    const { setScreen, user, rerender } = renderBar();
    expect(screen.queryByRole("button", { name: /screen/ })).not.toBeInTheDocument();
    browserSharesScreens();
    rerender(
      <ScreensOff>
        <HangBar hang={hang()} room={general} meId="ada" />
      </ScreensOff>,
    );
    expect(screen.queryByRole("button", { name: /screen/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Turn on camera" })).toBeInTheDocument();
    rerender(
      <ScreensOff>
        <HangBar hang={hang({ screen: SCREEN })} room={general} meId="ada" />
      </ScreensOff>,
    );
    await user.click(screen.getByRole("button", { name: "Stop sharing screen" }));
    expect(setScreen).toHaveBeenCalledExactlyOnceWith(false);
  });
});

describe("The hang bar's raised hand", () => {
  it("raises the hand of the tab's person, from a button after the screen's and before the one that opens the hang, which phones leave to the hang opened", async () => {
    browserSharesScreens();
    const { setSticker, user } = renderBar();
    const raise = screen.getByRole("button", { name: "Raise hand" });
    expect(raise).toHaveClass("bg-hover", "max-md:hidden");
    expect(raise).toHaveAttribute("title", "Raise hand");
    expect(raise).toHaveTextContent(/^✋$/);
    const names = screen.getAllByRole("button").map((button) => button.getAttribute("aria-label") ?? button.textContent);
    expect(names.slice(names.indexOf("Share screen"))).toEqual(["Share screen", "Raise hand", "Open hang", "Leave"]);
    await user.click(raise);
    expect(setSticker).toHaveBeenCalledExactlyOnceWith("hand");
  });

  it("lowers it once it's raised, filled in ink until then, and takes off another sticker they show, which it draws meanwhile", async () => {
    const { setSticker, user, rerender } = renderBar(hang({ sticker: "hand" }));
    const lower = screen.getByRole("button", { name: "Lower hand" });
    expect(lower).toHaveClass("bg-foreground", "text-background");
    expect(lower).toHaveAttribute("title", "Lower hand");
    expect(lower).toHaveTextContent(/^✋$/);
    await user.click(lower);
    expect(setSticker).toHaveBeenCalledExactlyOnceWith(null);

    rerender(<HangBar hang={hang({ sticker: "done" })} room={general} meId="ada" />);
    const remove = screen.getByRole("button", { name: "Remove sticker" });
    expect(remove).toBe(lower);
    expect(remove).toHaveClass("bg-foreground", "text-background");
    expect(remove).toHaveAttribute("title", "Remove sticker");
    expect(remove).toHaveTextContent(/^✅$/);
    await user.click(remove);
    expect(setSticker.mock.calls).toEqual([[null], [null]]);
  });
});

describe("Leaving a hang from its bar", () => {
  it("leaves on Leave, the last of its buttons", async () => {
    const { leave, user } = renderBar();
    const buttons = screen.getAllByRole("button");
    expect(buttons.at(-1)).toHaveAccessibleName("Leave");
    await user.click(buttons.at(-1)!);
    expect(leave).toHaveBeenCalledTimes(1);
  });
});
