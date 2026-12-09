import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountSettings, WorkspaceSettings } from "@ember/protocol";
import { HANGS_FORBIDDEN, type HangVideoQuality } from "@ember/protocol/hangs";
import { AccountContext, useAccount } from "@/hooks/use-account";
import { ApiError } from "@/lib/api";
import {
  CAMERAS_EXPLAINED,
  CONFIRM_STOP_HANGS,
  CONFIRM_STOP_RELAY,
  HangRelay,
  HANGS_EXPLAINED,
  HangsSettings,
  HangSwitches,
  HangVideo,
  RELAY_EXPLAINED,
  RELAY_TITLE,
  SCREENS_EXPLAINED,
  VIDEO_EXPLAINED,
} from "./hangs-settings";

const APP_ID = "2a95132c15732412d22c1476fa83f27a";

/** Answers turning hangs off as the server would, or as `stopped` says. */
function serve(stopped: () => Response | Promise<Response> = () => Response.json({ huddles: null })) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (`${init?.method} ${String(input)}` === "DELETE /api/account/huddles") return stopped();
    throw new Error(`Unexpected request for ${init?.method} ${String(input)}`);
  });
}

/** A response the test lets through when it says, with `answer` letting it through. */
function held(response: () => Response) {
  let answer = () => {};
  const answered = new Promise<Response>((resolve) => (answer = () => resolve(response())));
  return { answered: () => answered, answer: () => act(async () => answer()) };
}

/** The card, for a workspace whose hangs are as `hangs` says. */
function showCard(hangs: WorkspaceSettings["huddles"]) {
  const callbacks = { onSetUp: vi.fn(), onStopped: vi.fn(), onFailed: vi.fn() };
  render(<HangsSettings hangs={hangs} {...callbacks} />);
  return { ...callbacks, user: userEvent.setup() };
}

const card = () => screen.getByRole("region", { name: "Audio and video chat" });
const hangsSwitch = () => within(card()).getByRole("switch", { name: "Audio and video chat" });

afterEach(() => vi.restoreAllMocks());

describe("Set up hangs", () => {
  it("says what hangs are while its switch is off, which turning on opens Set up hangs", async () => {
    serve();
    const { user, onSetUp } = showCard(null);
    expect(card()).toHaveTextContent(HANGS_EXPLAINED);
    expect(HANGS_EXPLAINED).toMatch(/^Hangs let people in a room talk to each other live\./);
    // Named as the project's owner worded what hangs are for.
    expect(within(card()).getByRole("heading", { level: 2, name: "Audio and video chat" })).toBeVisible();
    expect(hangsSwitch()).not.toBeChecked();
    expect(hangsSwitch()).toHaveAccessibleDescription(HANGS_EXPLAINED);
    expect(within(card()).queryAllByRole("button")).toEqual([]);
    await user.click(hangsSwitch());
    expect(onSetUp).toHaveBeenCalledOnce();
    // It stays off until the app's keys are given.
    expect(hangsSwitch()).not.toBeChecked();
  });

  it("names the SFU app hangs run through, its switch on, with Change keys", async () => {
    serve();
    const { user, onSetUp } = showCard({ appId: APP_ID, relayKeyId: null });
    const description = `Hangs run through the Realtime SFU app ${APP_ID} in your Cloudflare account.`;
    expect(card()).toHaveTextContent(description);
    expect(hangsSwitch()).toBeChecked();
    expect(hangsSwitch()).toBeEnabled();
    expect(hangsSwitch()).toHaveAccessibleDescription(description);
    expect(within(card()).getAllByRole("button").map((button) => button.textContent)).toEqual(["Change keys"]);
    await user.click(screen.getByRole("button", { name: "Change keys" }));
    expect(onSetUp).toHaveBeenCalledOnce();
  });

  it("forgets the app's keys once the administrator confirms turning its switch off", async () => {
    const answer = held(() => Response.json({ huddles: null }));
    const fetch = serve(answer.answered);
    const sure = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    const { user, onStopped } = showCard({ appId: APP_ID, relayKeyId: null });
    await user.click(hangsSwitch());
    expect(sure).toHaveBeenCalledWith(CONFIRM_STOP_HANGS);
    expect(fetch).not.toHaveBeenCalled();
    expect(hangsSwitch()).toBeChecked();

    await user.click(hangsSwitch());
    expect(fetch).toHaveBeenCalledWith("/api/account/huddles", expect.objectContaining({ method: "DELETE" }));
    expect(hangsSwitch()).not.toBeChecked();
    expect(hangsSwitch()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Change keys" })).toBeDisabled();
    await answer.answer();
    expect(onStopped).toHaveBeenCalledOnce();
    expect(hangsSwitch()).toBeEnabled();
  });

  it("leaves turning it off that failed to the page's alerts, its switch back on", async () => {
    serve(() => Response.json({ error: HANGS_FORBIDDEN }, { status: 403 }));
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { user, onStopped, onFailed } = showCard({ appId: APP_ID, relayKeyId: null });
    await user.click(hangsSwitch());
    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(new ApiError(403, HANGS_FORBIDDEN)));
    expect(onStopped).not.toHaveBeenCalled();
    expect(hangsSwitch()).toBeChecked();
    expect(hangsSwitch()).toBeEnabled();
  });
});

describe("Hangs' relay", () => {
  /** A TURN key's ID, as the card names the key the relay goes by. */
  const KEY_ID = "5b1e9a0c7d3f4e2a8b6c1d0e9f7a3b5c";
  /** Hangs as they are once the relay is taken away. */
  const unrelayed = { appId: APP_ID, relayKeyId: null };

  /** Answers taking the relay away as the server would, or as `stopped` says. */
  function serveRelay(stopped: () => Response | Promise<Response> = () => Response.json({ huddles: unrelayed })) {
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (`${init?.method} ${String(input)}` === "DELETE /api/account/huddles/relay") return stopped();
      throw new Error(`Unexpected request for ${init?.method} ${String(input)}`);
    });
  }

  /** The relay's card, for a workspace whose relay goes by the TURN key `relayKeyId`, if it has one. */
  function showRelay(relayKeyId: string | null) {
    const callbacks = { onSetUp: vi.fn(), onStopped: vi.fn(), onFailed: vi.fn() };
    render(<HangRelay relayKeyId={relayKeyId} {...callbacks} />);
    return { ...callbacks, user: userEvent.setup() };
  }

  const relayCard = () => screen.getByRole("region", { name: RELAY_TITLE });
  const relaySwitch = () => within(relayCard()).getByRole("switch", { name: RELAY_TITLE });
  const named = `People whose network blocks hangs connect through Cloudflare's TURN service, by the TURN key ${KEY_ID} in your Cloudflare account.`;

  it("says what a relay is for while its switch is off, which turning on opens Set up the relay", async () => {
    serveRelay();
    const { user, onSetUp } = showRelay(null);
    expect(RELAY_TITLE).toBe("Relay for strict networks");
    expect(relayCard()).toHaveTextContent(RELAY_EXPLAINED);
    expect(RELAY_EXPLAINED).toMatch(/^Some networks, like an office's or a hotel's, block the way hangs connect\./);
    expect(within(relayCard()).getByRole("heading", { level: 2, name: RELAY_TITLE })).toBeVisible();
    expect(relaySwitch()).not.toBeChecked();
    expect(relaySwitch()).toHaveAccessibleDescription(RELAY_EXPLAINED);
    expect(within(relayCard()).queryAllByRole("button")).toEqual([]);
    await user.click(relaySwitch());
    expect(onSetUp).toHaveBeenCalledOnce();
    // It stays off until the TURN key is given.
    expect(relaySwitch()).not.toBeChecked();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("names the TURN key the relay goes by, its switch on, with Change key", async () => {
    serveRelay();
    const { user, onSetUp } = showRelay(KEY_ID);
    expect(relayCard()).toHaveTextContent(named);
    expect(relayCard()).not.toHaveTextContent(RELAY_EXPLAINED);
    expect(relaySwitch()).toBeChecked();
    expect(relaySwitch()).toBeEnabled();
    expect(relaySwitch()).toHaveAccessibleDescription(named);
    expect(within(relayCard()).getAllByRole("button").map((button) => button.textContent)).toEqual(["Change key"]);
    await user.click(screen.getByRole("button", { name: "Change key" }));
    expect(onSetUp).toHaveBeenCalledOnce();
  });

  it("forgets the TURN key once the administrator confirms turning its switch off, and shows hangs as they are then", async () => {
    const answer = held(() => Response.json({ huddles: unrelayed }));
    const fetch = serveRelay(answer.answered);
    const sure = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    const { user, onStopped, onSetUp } = showRelay(KEY_ID);
    await user.click(relaySwitch());
    expect(sure).toHaveBeenCalledWith(CONFIRM_STOP_RELAY);
    expect(fetch).not.toHaveBeenCalled();
    expect(relaySwitch()).toBeChecked();

    await user.click(relaySwitch());
    expect(fetch).toHaveBeenCalledWith("/api/account/huddles/relay", expect.objectContaining({ method: "DELETE" }));
    expect(relaySwitch()).not.toBeChecked();
    expect(relaySwitch()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Change key" })).toBeDisabled();
    await answer.answer();
    expect(onStopped).toHaveBeenCalledExactlyOnceWith(unrelayed);
    expect(relaySwitch()).toBeEnabled();
    expect(onSetUp).not.toHaveBeenCalled();
  });

  it("shows hangs off where they were turned off while the relay was being taken away", async () => {
    serveRelay(() => Response.json({ huddles: null }));
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { user, onStopped } = showRelay(KEY_ID);
    await user.click(relaySwitch());
    await waitFor(() => expect(onStopped).toHaveBeenCalledExactlyOnceWith(null));
  });

  it("leaves taking it away that failed to the page's alerts, its switch back on", async () => {
    serveRelay(() => Response.json({ error: HANGS_FORBIDDEN }, { status: 403 }));
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { user, onStopped, onFailed } = showRelay(KEY_ID);
    await user.click(relaySwitch());
    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(new ApiError(403, HANGS_FORBIDDEN)));
    expect(onStopped).not.toHaveBeenCalled();
    expect(relaySwitch()).toBeChecked();
    expect(relaySwitch()).toBeEnabled();
  });
});

describe.each([
  { title: "Cameras", other: "Screen sharing", setting: "huddleCameras", explained: CAMERAS_EXPLAINED, says: "People can turn their camera on in a hang." },
  { title: "Screen sharing", other: "Cameras", setting: "huddleScreens", explained: SCREENS_EXPLAINED, says: "People can share their screen in a hang, from a computer." },
] as const)("$title in hangs", ({ title, other, setting, explained, says }) => {
  /** The workspace as it is where people may do that in hangs, or may not. */
  function Workspace({ on, children }: { on: boolean; children: ReactNode }) {
    return <AccountContext value={{ ...useAccount(), [setting]: on }}>{children}</AccountContext>;
  }

  /** The card of what people may do in a hang, for a workspace where this is as `on` says, with what its switches saved and the calls that settle each save. */
  function showSwitches(on = true) {
    const settled: Array<() => void> = [];
    const saveSwitch = vi.fn((_: AccountSettings, done: () => void) => void settled.push(done));
    const card = (shown: boolean) => (
      <Workspace on={shown}>
        <HangSwitches saveSwitch={saveSwitch} />
      </Workspace>
    );
    const { rerender } = render(card(on));
    return { saveSwitch, settled, user: userEvent.setup(), show: (shown: boolean) => rerender(card(shown)) };
  }

  const row = () => screen.getByRole("region", { name: title });
  const itsSwitch = () => within(row()).getByRole("switch", { name: title });
  const theOther = () => screen.getByRole("switch", { name: other });

  it("says what its switch lets people do, which is on until an administrator turns it off", () => {
    showSwitches();
    expect(within(row()).getByRole("heading", { level: 2, name: title })).toBeVisible();
    expect(row()).toHaveTextContent(explained);
    expect(explained).toBe(says);
    expect(itsSwitch()).toBeChecked();
    expect(itsSwitch()).toHaveAccessibleDescription(explained);
  });

  it("saves its switch at once, staying where it was moved to until that's saved, and moved no further meanwhile, which leaves the other switch be", async () => {
    const { saveSwitch, settled, user, show } = showSwitches();
    await user.click(itsSwitch());
    expect(saveSwitch.mock.calls.map(([settings]) => settings)).toEqual([{ [setting]: false }]);
    expect(itsSwitch()).not.toBeChecked();
    expect(theOther()).toBeChecked();
    await user.click(itsSwitch());
    expect(saveSwitch).toHaveBeenCalledOnce();
    expect(itsSwitch()).not.toBeChecked();

    // Saved, it's as the workspace says, which by then says it's off.
    show(false);
    act(() => settled[0]!());
    expect(itsSwitch()).not.toBeChecked();
    await user.click(itsSwitch());
    expect(saveSwitch.mock.calls.map(([settings]) => settings)).toEqual([{ [setting]: false }, { [setting]: true }]);
    expect(itsSwitch()).toBeChecked();
    expect(theOther()).toBeChecked();
  });

  it("goes back to where it was when saving it fails", async () => {
    const { settled, user } = showSwitches();
    await user.click(itsSwitch());
    expect(itsSwitch()).not.toBeChecked();
    // The page's alerts say why, and the workspace still says it's on.
    act(() => settled[0]!());
    expect(itsSwitch()).toBeChecked();
  });
});

describe("Video quality in hangs", () => {
  /** The workspace as it is where hangs send video at `quality`. */
  function Workspace({ quality, children }: { quality: HangVideoQuality; children: ReactNode }) {
    return <AccountContext value={{ ...useAccount(), huddleVideo: quality }}>{children}</AccountContext>;
  }

  /** The card, for a workspace whose hangs send video at `quality`, with what it saved and the calls that settle each save. */
  function showQualities(quality: HangVideoQuality = "hd") {
    const settled: Array<() => void> = [];
    const save = vi.fn((_: HangVideoQuality, done: () => void) => void settled.push(done));
    const card = (shown: HangVideoQuality) => (
      <Workspace quality={shown}>
        <HangVideo save={save} />
      </Workspace>
    );
    const { rerender } = render(card(quality));
    return { save, settled, user: userEvent.setup(), show: (shown: HangVideoQuality) => rerender(card(shown)) };
  }

  const videoCard = () => screen.getByRole("region", { name: "Video quality" });
  const qualities = () => within(screen.getByRole("group", { name: "Video quality" })).getAllByRole("radio");
  const quality = (name: string) => screen.getByRole("radio", { name });
  const saved = (save: ReturnType<typeof showQualities>["save"]) => save.mock.calls.map(([chosen]) => chosen);

  it("offers Standard, HD and Full HD, each with what it sends, the workspace's checked", () => {
    showQualities();
    expect(within(videoCard()).getByRole("heading", { level: 2, name: "Video quality" })).toBeVisible();
    expect(screen.getByRole("group", { name: "Video quality" })).toHaveAccessibleDescription(VIDEO_EXPLAINED);
    expect(VIDEO_EXPLAINED).toBe(
      "How sharp cameras and shared screens look in hangs. Sharper video sends more data, which Cloudflare's Realtime SFU charges for past 1,000 GB a month. Safari and Firefox send cameras at Standard. A change applies to cameras and screens turned on after it.",
    );
    expect(qualities()).toEqual([quality("Standard"), quality("HD"), quality("Full HD")]);
    expect(qualities().map((radio) => radio.getAttribute("value"))).toEqual(["standard", "hd", "full-hd"]);
    expect(quality("Standard")).toHaveAccessibleDescription("Cameras at up to 360p and screens at up to 1080p. Five people on camera for an hour are sent up to about 5 GB.");
    expect(quality("HD")).toHaveAccessibleDescription("Cameras at up to 720p and screens at up to 1440p. Five people on camera for an hour are sent up to about 14 GB.");
    expect(quality("Full HD")).toHaveAccessibleDescription("Cameras at up to 1080p and screens at up to 1440p. Five people on camera for an hour are sent up to about 27 GB.");
    expect(qualities().filter((radio) => (radio as HTMLInputElement).checked)).toEqual([quality("HD")]);
  });

  it("saves the quality chosen at once, checked until that's saved, with none other chosen meanwhile", async () => {
    const { save, settled, user, show } = showQualities();
    await user.click(quality("Full HD"));
    expect(saved(save)).toEqual(["full-hd"]);
    expect(quality("Full HD")).toBeChecked();
    for (const radio of qualities()) expect(radio).toBeDisabled();

    // Saved, it's as the workspace says, which by then says Full HD.
    show("full-hd");
    act(() => settled[0]!());
    expect(quality("Full HD")).toBeChecked();
    for (const radio of qualities()) expect(radio).toBeEnabled();
    await user.click(quality("Standard"));
    expect(saved(save)).toEqual(["full-hd", "standard"]);
    expect(quality("Standard")).toBeChecked();
  });

  it("goes back to the workspace's when saving it fails", async () => {
    const { settled, user } = showQualities("standard");
    await user.click(quality("HD"));
    expect(quality("HD")).toBeChecked();
    // The page's alerts say why, and the workspace still says Standard.
    act(() => settled[0]!());
    expect(quality("Standard")).toBeChecked();
  });

  it("has HD checked under a workspace that says nothing of video quality, as one told of by an older Worker does", () => {
    function Unsaid({ children }: { children: ReactNode }) {
      return <AccountContext value={{ ...useAccount(), huddleVideo: undefined as unknown as HangVideoQuality }}>{children}</AccountContext>;
    }
    render(
      <Unsaid>
        <HangVideo save={vi.fn()} />
      </Unsaid>,
    );
    expect(quality("HD")).toBeChecked();
  });
});
