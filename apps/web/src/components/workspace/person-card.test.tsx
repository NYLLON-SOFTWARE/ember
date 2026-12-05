import type { DirectoryUser, DirectRoom, Me, Message, Room, User } from "@ember/protocol";
import type { LiveHuddle } from "@ember/protocol/huddles";
import { bodyFromPlainText } from "@ember/richtext/dom";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountContext, useAccount } from "@/hooks/use-account";
import { BlockingContext } from "@/hooks/use-blocking";
import { ActivePeople, PeopleContext } from "@/hooks/use-directory";
import { navigate } from "@/hooks/use-route";
import { adminsOnlyAsk } from "@/lib/agents";
import { showHuddle, type JoinedHuddle } from "@/lib/huddle-store";
import { activeStore } from "@/lib/presence";
import { HuddlesContext } from "./huddle-button";
import { MessageItem } from "./message-item";
import { CLOSE_AFTER_MS, OPEN_AFTER_MS, PersonCardProvider } from "./person-card";

const ada: DirectoryUser = { id: "adalovelace00001", name: "Ada Lovelace", bio: "Wrote the first program", role: "member", status: "active", avatarUrl: "/users/a/avatar?v=1" };
const grace: DirectoryUser = { id: "gracehopper00002", name: "Grace Hopper", bio: "Wrote the first compiler", role: "administrator", status: "active", avatarUrl: "/users/g/avatar?v=1" };
const recap: DirectoryUser = { id: "recapbot00000003", name: "Recap", bio: null, role: "bot", status: "active", avatarUrl: "/users/r/avatar?v=1", agent: true };
const asAda: Me = { id: ada.id, name: ada.name, administrator: false };

/** Grace's avatar in a message, named with her name and bio. */
const GRACE_AVATAR = "Grace Hopper – Wrote the first compiler";
const MENTION = `<action-text-attachment content-type="application/vnd.campfire.mention" sgid="${grace.id}"></action-text-attachment>`;

const message = (creator: User, overrides: Partial<Message> = {}): Message => ({
  id: `m-${creator.id}`,
  clientMessageId: `c-${creator.id}`,
  roomId: "general",
  creator,
  body: bodyFromPlainText("Hello"),
  plainText: "Hello",
  mentions: [],
  createdAt: "2026-12-05T10:00:00.000Z",
  updatedAt: "2026-12-05T10:00:00.000Z",
  editedAt: null,
  boosts: [],
  ...overrides,
});

/** The workspace with huddles on or off, as Admin's Huddles tab leaves them. */
function Huddles({ on, children }: { on: boolean; children: ReactNode }) {
  return <AccountContext value={{ ...useAccount(), huddles: on }}>{children}</AccountContext>;
}

interface Setup {
  me?: Me;
  people?: DirectoryUser[];
  /** Who wrote the messages shown, one each. */
  authors?: User[];
  messages?: Message[];
  huddlesOn?: boolean;
  live?: Record<string, LiveHuddle>;
  rooms?: Room[];
  blocked?: string[];
  active?: string[];
}

/** Messages in the workspace's cards, read by Ada unless `me` says who, with Grace active and huddles on unless said. */
function cards({ me = asAda, people = [ada, grace, recap], authors = [grace], messages, huddlesOn = true, live = {}, rooms = [], blocked = [], active = [grace.id] }: Setup = {}) {
  const onMessage = vi.fn(async () => true);
  const onHuddle = vi.fn();
  const heard = activeStore();
  heard.hear({ type: "presence", active, away: [] }, true);
  const actions = { boost: vi.fn(), unboost: vi.fn(), edit: vi.fn(), remove: vi.fn(), click: vi.fn() };
  const editors = { open: vi.fn(), close: vi.fn(), returnFocus: vi.fn(), attach: vi.fn(), reply: vi.fn() };
  render(
    <PeopleContext value={new Map(people.map((person) => [person.id, person]))}>
      <ActivePeople value={heard}>
        <Huddles on={huddlesOn}>
          <HuddlesContext value={{ live, preview: vi.fn() }}>
            <BlockingContext value={{ blocked: new Set(blocked), setBlocked: vi.fn() }}>
              <PersonCardProvider me={me} rooms={rooms} onMessage={onMessage} onHuddle={onHuddle}>
                {(messages ?? authors.map((author) => message(author))).map((shown) => (
                  <MessageItem key={shown.id} message={shown} me={me} threaded={false} editing={false} actions={actions} editors={editors} />
                ))}
              </PersonCardProvider>
            </BlockingContext>
          </HuddlesContext>
        </Huddles>
      </ActivePeople>
    </PeopleContext>,
  );
  return { onMessage, onHuddle };
}

const card = () => screen.queryByRole("dialog");
const openCard = () => screen.getByRole("dialog");
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const avatarOf = (name: string) => screen.getAllByRole("link", { name })[0]!;
/** The author's name in the first message, which links to their page. */
const authorName = () => within(screen.getAllByRole("heading", { level: 3 })[0]!).getAllByRole("link")[0]!;

const mouse = { pointerType: "mouse" };
const hover = (element: Element) => fireEvent.pointerEnter(element, mouse);
const unhover = (element: Element, to: Element = document.body) => fireEvent.pointerLeave(element, { ...mouse, relatedTarget: to });
/** Presses `element` and lets go, as a finger or a mouse does, which Radix closes a popover on once its click comes. */
function press(element: Element, pointerType: "touch" | "mouse") {
  fireEvent.pointerDown(element, { pointerType, button: 0 });
  fireEvent.pointerUp(element, { pointerType, button: 0 });
  fireEvent.click(element);
}
const tap = (element: Element) => press(element, "touch");

/** Opens Grace's card from her avatar, as a mouse resting on it does, and lets it hear presses outside it, as it does a moment after it opens. */
async function openFromAvatar() {
  hover(avatarOf(GRACE_AVATAR));
  await wait(OPEN_AFTER_MS);
  await wait(0);
  return openCard();
}

/** The huddle this tab is in, in room `roomId`. */
const inHuddle = (roomId: string): JoinedHuddle => ({
  roomId,
  connected: true,
  you: { id: ada.id, name: ada.name },
  people: [],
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
});
/** What the tab's huddle is asked to do, `leave` among it. */
const controlsWith = (leave = vi.fn()) => ({ leave, setMuted: vi.fn(), setCamera: vi.fn(), setScreen: vi.fn(), setOpen: vi.fn(), setThread: vi.fn(), setDevice: vi.fn(), setCameraSize: vi.fn(), switchCamera: vi.fn(), invite: vi.fn(), setSticker: vi.fn(), react: vi.fn() });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  act(() => showHuddle(null));
  vi.useRealTimers();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

describe("Opening someone's card", () => {
  it("opens a moment after a mouse rests on an author's avatar, not at once, and closes a moment after it leaves", async () => {
    cards();
    hover(avatarOf(GRACE_AVATAR));
    await wait(OPEN_AFTER_MS - 1);
    expect(card()).toBeNull();
    await wait(1);
    expect(openCard()).toHaveAccessibleName("Grace Hopper");

    unhover(avatarOf(GRACE_AVATAR));
    await wait(CLOSE_AFTER_MS - 1);
    expect(card()).not.toBeNull();
    await wait(1);
    expect(card()).toBeNull();
  });

  it("opens from the author's name too, and not for a mouse that only passes over either", async () => {
    cards();
    hover(authorName());
    await wait(OPEN_AFTER_MS / 2);
    unhover(authorName());
    await wait(OPEN_AFTER_MS);
    expect(card()).toBeNull();

    hover(authorName());
    await wait(OPEN_AFTER_MS);
    expect(openCard()).toHaveAccessibleName("Grace Hopper");
  });

  it("stays while the mouse is on it, or goes from the avatar to the name, and closes once it leaves them all", async () => {
    cards();
    const shown = await openFromAvatar();
    unhover(avatarOf(GRACE_AVATAR), shown);
    hover(shown);
    await wait(CLOSE_AFTER_MS * 2);
    expect(card()).toBe(shown);

    unhover(shown, authorName());
    hover(authorName());
    await wait(CLOSE_AFTER_MS * 2);
    expect(card()).toBe(shown);

    unhover(authorName());
    await wait(CLOSE_AFTER_MS);
    expect(card()).toBeNull();
  });

  it("opens someone else's card once the mouse rests on them, but not on its way across them to the card open", async () => {
    cards({ authors: [grace, ada] });
    const shown = await openFromAvatar();
    // On its way to Grace's card, the mouse crosses Ada's avatar.
    unhover(avatarOf(GRACE_AVATAR));
    hover(avatarOf("Ada Lovelace – Wrote the first program"));
    unhover(avatarOf("Ada Lovelace – Wrote the first program"), shown);
    hover(shown);
    await wait(OPEN_AFTER_MS * 2);
    expect(openCard()).toHaveAccessibleName("Grace Hopper");

    unhover(shown);
    hover(avatarOf("Ada Lovelace – Wrote the first program"));
    await wait(OPEN_AFTER_MS);
    expect(openCard()).toHaveAccessibleName("Ada Lovelace");
  });

  it("opens from a mention, its name as well as its avatar, which takes the mouse from one to the other without starting again", async () => {
    cards({ authors: [ada], messages: [message(ada, { body: `<p>Thanks ${MENTION}!</p>`, plainText: "Thanks @Grace Hopper!", mentions: [grace] })] });
    const mentioned = screen.getByRole("paragraph").querySelector("span")!;
    const avatar = within(mentioned).getByRole("link", { name: GRACE_AVATAR });
    // The mouse comes onto the mention's avatar, then its name.
    hover(avatar);
    await wait(OPEN_AFTER_MS - 100);
    unhover(avatar, mentioned);
    await wait(100);
    expect(openCard()).toHaveAccessibleName("Grace Hopper");
    unhover(mentioned);
    await wait(CLOSE_AFTER_MS);
    expect(card()).toBeNull();

    hover(mentioned);
    await wait(OPEN_AFTER_MS);
    expect(openCard()).toHaveAccessibleName("Grace Hopper");
  });

  it("names the avatars that open cards with the person's name and bio, rather than titling them, as the card shows the bio", () => {
    cards();
    expect(avatarOf(GRACE_AVATAR)).not.toHaveAttribute("title");
    expect(avatarOf(GRACE_AVATAR)).toHaveAttribute("aria-label", GRACE_AVATAR);
  });
});

describe("Taps and clicks", () => {
  it("opens at once on a tap, in place of following the link, moving focus into it, and closes on a second tap there", async () => {
    cards();
    // Held, as the page under a tapped card is hidden from screen readers.
    const avatar = avatarOf(GRACE_AVATAR);
    tap(avatar);
    expect(location.pathname).toBe("/");
    expect(openCard()).toHaveAccessibleName("Grace Hopper");
    await wait(0);
    expect(within(openCard()).getByRole("button", { name: "Message Grace Hopper" })).toHaveFocus();
    // A tapped card stays once a mouse would have closed it.
    await wait(CLOSE_AFTER_MS * 2);
    expect(card()).not.toBeNull();

    tap(avatar);
    expect(card()).toBeNull();
    await wait(0);
    expect(avatar).toHaveFocus();
  });

  it("opens on a tap of the author's name, or of a mention", async () => {
    cards({ authors: [ada], messages: [message(ada, { body: `<p>Thanks ${MENTION}!</p>`, plainText: "Thanks @Grace Hopper!", mentions: [grace] })] });
    const [name, mentioned] = [authorName(), within(screen.getByRole("article")).getByText("Grace Hopper")];
    tap(name);
    expect(openCard()).toHaveAccessibleName("Ada Lovelace");
    await wait(0);
    tap(name);
    expect(card()).toBeNull();
    tap(mentioned);
    expect(openCard()).toHaveAccessibleName("Grace Hopper");
    expect(location.pathname).toBe("/");
  });

  it("gives focus back to a mention's avatar once the card a tap opened from the mention closes, as the mention can't take it", async () => {
    cards({ authors: [ada], messages: [message(ada, { body: `<p>Thanks ${MENTION}!</p>`, plainText: "Thanks @Grace Hopper!", mentions: [grace] })] });
    const [mentioned, avatar] = [within(screen.getByRole("article")).getByText("Grace Hopper"), avatarOf(GRACE_AVATAR)];
    tap(mentioned);
    await wait(0);
    expect(within(openCard()).getByRole("button", { name: "Message Grace Hopper" })).toHaveFocus();

    tap(mentioned);
    expect(card()).toBeNull();
    await wait(0);
    expect(avatar).toHaveFocus();
  });

  it("is modal once tapped open, so a tap outside it only closes it, as a dialog's does, where a mouse's leaves the page as it was", async () => {
    cards();
    await openFromAvatar();
    expect(document.body.style.pointerEvents).toBe("");
    expect(screen.getByRole("article")).toBeVisible();
    act(() => openCard().ownerDocument.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(card()).toBeNull();

    tap(avatarOf(GRACE_AVATAR));
    expect(document.body.style.pointerEvents).toBe("none");
    // The page under it is hidden from screen readers too.
    expect(screen.queryByRole("article")).toBeNull();
    await wait(0);
    // A tap outside it lands on what covers the page around it, as a dialog's backdrop.
    tap(document.querySelector('[data-slot="person-card-backdrop"]')!);
    expect(card()).toBeNull();
    expect(document.body.style.pointerEvents).toBe("");
    expect(document.querySelector('[data-slot="person-card-backdrop"]')).toBeNull();
  });

  it("follows the avatar or the name to the person's page on a click, closing the card, and doesn't open it after", async () => {
    cards();
    await openFromAvatar();
    fireEvent.pointerDown(authorName(), { ...mouse, button: 0 });
    fireEvent.click(authorName());
    expect(location.pathname).toBe(`/users/${grace.id}`);
    expect(card()).toBeNull();

    navigate("/");
    hover(avatarOf(GRACE_AVATAR));
    fireEvent.pointerDown(avatarOf(GRACE_AVATAR), { ...mouse, button: 0 });
    fireEvent.click(avatarOf(GRACE_AVATAR));
    await wait(OPEN_AFTER_MS);
    expect(location.pathname).toBe(`/users/${grace.id}`);
    expect(card()).toBeNull();
  });

  it("follows the link on the click after a touch that turned into a scroll, or on a key's, rather than taking either for a tap", () => {
    cards();
    const [name, avatar] = [authorName(), avatarOf(GRACE_AVATAR)];
    fireEvent.pointerDown(name, { pointerType: "touch", button: 0 });
    fireEvent.pointerCancel(name, { pointerType: "touch" });
    fireEvent.click(name);
    expect(location.pathname).toBe(`/users/${grace.id}`);
    expect(card()).toBeNull();

    navigate("/");
    // A finger that slid off before it let go, which clicks nothing either, then Enter.
    fireEvent.pointerDown(avatar, { pointerType: "touch", button: 0 });
    fireEvent.keyDown(avatar, { key: "Enter" });
    fireEvent.click(avatar);
    expect(location.pathname).toBe(`/users/${grace.id}`);
    expect(card()).toBeNull();
  });

  it("stays once pressed in, as its Huddle menu is opened, until Escape or a press outside closes it", async () => {
    cards();
    const shown = await openFromAvatar();
    fireEvent.pointerDown(shown, { ...mouse, button: 0 });
    unhover(shown);
    await wait(CLOSE_AFTER_MS * 2);
    expect(card()).toBe(shown);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(card()).toBeNull();

    await openFromAvatar();
    press(document.body, "mouse");
    expect(card()).toBeNull();
  });

  it("closes as the page changes", async () => {
    cards();
    await openFromAvatar();
    act(() => navigate("/rooms/elsewhere"));
    expect(card()).toBeNull();
  });

  it("closes once what it opened from is scrolled out of sight, or taken away, and stops watching it", async () => {
    const observers: Sight[] = [];
    /** An IntersectionObserver whose reports the test makes. */
    class Sight {
      readonly targets: Element[] = [];
      readonly disconnect = vi.fn();
      readonly report: IntersectionObserverCallback;
      constructor(report: IntersectionObserverCallback) {
        this.report = report;
        observers.push(this);
      }
      observe(target: Element) {
        this.targets.push(target);
      }
      unobserve() {}
      takeRecords() {
        return [];
      }
    }
    vi.stubGlobal("IntersectionObserver", Sight);
    cards();
    const avatar = avatarOf(GRACE_AVATAR);
    await openFromAvatar();
    const sight = observers.find((observer) => observer.targets.includes(avatar))!;
    const seen = (isIntersecting: boolean) => act(() => sight.report([{ target: avatar, isIntersecting } as unknown as IntersectionObserverEntry], sight as unknown as IntersectionObserver));

    seen(true);
    expect(card()).not.toBeNull();
    seen(false);
    expect(card()).toBeNull();
    expect(sight.disconnect).toHaveBeenCalled();
  });
});

describe("What a card shows", () => {
  it("shows the person's avatar and name linking to their page, their presence, role and bio, and Message and Huddle, with no VIP, nor the workspace's name", async () => {
    cards();
    const shown = await openFromAvatar();
    expect(within(shown).queryByText("Ember")).toBeNull();
    // Nor a website, as Grace has none.
    expect(within(shown).getAllByRole("link").map((link) => link.textContent)).toEqual(["Grace Hopper"]);
    expect(within(shown).getByRole("link", { name: "Grace Hopper" })).toHaveAttribute("href", `/users/${grace.id}`);
    // The avatar links there too, past screen readers and Tab, which the name takes.
    expect(shown.querySelector('a[aria-hidden="true"][tabindex="-1"] img')).toHaveAttribute("src", grace.avatarUrl);
    expect(within(shown).getByRole("img", { name: "Active" })).toBeVisible();
    expect(within(shown).getByText("Administrator")).toBeVisible();
    expect(within(shown).getByText("Wrote the first compiler")).toBeVisible();
    expect(within(shown).getAllByRole("button").map((button) => button.textContent)).toEqual(["Message", "Huddle"]);
    expect(within(shown).getByRole("button", { name: "Huddle with Grace Hopper" })).toHaveAttribute("aria-haspopup", "menu");
  });

  it("shows their website under their bio, without its scheme, opening it in a new tab", async () => {
    cards({ people: [ada, { ...grace, website: "https://grace.example/navy" }, recap] });
    const shown = await openFromAvatar();
    const website = within(shown).getByRole("link", { name: "grace.example/navy" });
    expect(website).toHaveAttribute("href", "https://grace.example/navy");
    expect(website).toHaveAttribute("target", "_blank");
    expect(website).toHaveAttribute("rel", "noopener");
    expect(within(shown).getByText("Wrote the first compiler").compareDocumentPosition(website)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("says someone's away, or has paused their notifications, and nothing of a bot's presence", async () => {
    const until = new Date(Date.now() + 3_600_000).toISOString();
    cards({ people: [ada, { ...grace, pausedUntil: until }, recap], authors: [grace, recap], active: [] });
    const shown = await openFromAvatar();
    expect(within(shown).getByRole("img", { name: "Away, notifications paused" })).toBeVisible();
    unhover(avatarOf(GRACE_AVATAR));
    hover(avatarOf("Recap"));
    await wait(OPEN_AFTER_MS);
    expect(openCard()).toHaveAccessibleName("Recap");
    expect(within(openCard()).getByText("Agent")).toBeVisible();
    expect(within(openCard()).queryByRole("img")).toBeNull();
  });

  it("says (you) on your own card, which offers Edit profile in place of Message and Huddle", async () => {
    cards({ me: { ...asAda, id: grace.id, name: grace.name } });
    const shown = await openFromAvatar();
    expect(within(shown).getByText("(you)")).toBeVisible();
    expect(within(shown).queryByRole("button")).toBeNull();
    expect(within(shown).getByRole("link", { name: "Edit profile" })).toHaveAttribute("href", "/users/me/profile");
  });

  it("leaves Huddle out while huddles are off", async () => {
    cards({ huddlesOn: false });
    const shown = await openFromAvatar();
    expect(within(shown).getAllByRole("button").map((button) => button.textContent)).toEqual(["Message"]);
  });

  it("leaves Huddle out for a bot, which Message writes to", async () => {
    cards({ authors: [recap] });
    hover(avatarOf("Recap"));
    await wait(OPEN_AFTER_MS);
    expect(within(openCard()).getAllByRole("button").map((button) => button.textContent)).toEqual(["Message"]);
  });

  it.each<[string, Setup, string]>([
    ["someone removed", { people: [ada, { ...grace, status: "deactivated" }, recap] }, "No longer on this account"],
    ["someone suspended, to anyone but administrators", { people: [ada, { ...grace, status: "suspended" }, recap] }, "No longer on this account"],
    ["someone suspended, to administrators", { me: { ...asAda, administrator: true }, people: [ada, { ...grace, status: "suspended" }, recap] }, "Their Memberful membership has lapsed, so they can’t sign in"],
    ["someone banned", { people: [ada, { ...grace, status: "banned" }, recap] }, "Banned"],
  ])("offers no Message or Huddle for %s, saying why", async (_, setup, why) => {
    cards(setup);
    const shown = await openFromAvatar();
    expect(within(shown).getByText(why)).toBeVisible();
    expect(within(shown).queryByRole("button")).toBeNull();
  });

  it("offers no Message or Huddle for someone you've blocked, saying why, from a mention of them, as their own messages are folded away", async () => {
    cards({ authors: [ada], messages: [message(ada, { body: `<p>Thanks ${MENTION}!</p>`, plainText: "Thanks @Grace Hopper!", mentions: [grace] })], blocked: [grace.id] });
    hover(avatarOf(GRACE_AVATAR));
    await wait(OPEN_AFTER_MS);
    expect(within(openCard()).getByText("You’ve blocked them")).toBeVisible();
    expect(within(openCard()).queryByRole("button")).toBeNull();
  });

  it("says only administrators can ask an AI agent kept for them, to anyone else", async () => {
    cards({ people: [ada, grace, { ...recap, adminsOnly: true }], authors: [recap] });
    hover(avatarOf("Recap"));
    await wait(OPEN_AFTER_MS);
    expect(within(openCard()).getByText(adminsOnlyAsk("Recap"))).toBeVisible();
    expect(within(openCard()).queryByRole("button")).toBeNull();
  });
});

describe("Message and Huddle", () => {
  it("starts the DM with Message, closing the card", async () => {
    const { onMessage } = cards();
    const shown = await openFromAvatar();
    fireEvent.click(within(shown).getByRole("button", { name: "Message Grace Hopper" }));
    expect(card()).toBeNull();
    await act(() => Promise.resolve());
    expect(onMessage).toHaveBeenCalledWith(grace);
  });

  const direct: DirectRoom = { id: "dm", kind: "direct", members: [ada, grace], activeAt: "2026-12-05T09:00:00.000Z" };
  const openHuddleMenu = (shown: HTMLElement) => fireEvent.pointerDown(within(shown).getByRole("button", { name: "Huddle with Grace Hopper" }), { ...mouse, button: 0 });

  it("starts the huddle in the DM with them from Huddle's menu, closing the card", async () => {
    const { onHuddle } = cards({ rooms: [direct] });
    openHuddleMenu(await openFromAvatar());
    fireEvent.click(screen.getByRole("menuitem", { name: "Start huddle" }));
    expect(onHuddle).toHaveBeenCalledWith(grace);
    expect(card()).toBeNull();
  });

  it("joins the huddle going on in the DM with them", async () => {
    cards({ rooms: [direct], live: { dm: { startedAt: "2026-12-05T09:30:00.000Z", userIds: [grace.id] } } });
    openHuddleMenu(await openFromAvatar());
    expect(screen.getByRole("menuitem", { name: "Join huddle" })).toBeVisible();
  });

  it("leaves the huddle in the DM with them once this tab is in it, as the DM's headphones do, closing the card", async () => {
    const { onHuddle } = cards({ rooms: [direct], live: { dm: { startedAt: "2026-12-05T09:30:00.000Z", userIds: [ada.id, grace.id] } } });
    const leave = vi.fn();
    act(() => showHuddle(inHuddle(direct.id), controlsWith(leave)));
    openHuddleMenu(await openFromAvatar());
    fireEvent.click(screen.getByRole("menuitem", { name: "Leave huddle" }));
    expect(leave).toHaveBeenCalledTimes(1);
    expect(onHuddle).not.toHaveBeenCalled();
    expect(card()).toBeNull();
  });

  it("starts or joins the one in the DM with them while this tab is in another room's", async () => {
    cards({ rooms: [direct] });
    act(() => showHuddle(inHuddle("general"), controlsWith()));
    openHuddleMenu(await openFromAvatar());
    expect(screen.getByRole("menuitem", { name: "Start huddle" })).toBeVisible();
  });
});
