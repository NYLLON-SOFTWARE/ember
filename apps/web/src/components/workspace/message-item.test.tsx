import type { Boost, Card, DirectoryUser, Message, StoredFile, User } from "@ember/protocol";
import { bodyFromPlainText, ROOM_MENTION_CONTENT_TYPE } from "@ember/richtext/dom";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { useMemo, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { FlashProvider } from "@/components/flash";
import { BlockingContext } from "@/hooks/use-blocking";
import { ReportingContext } from "@/hooks/use-reporting";
import { ThreadFollowContext } from "@/hooks/use-thread-follows";
import { DirectoryLoaded, PeopleContext, type People } from "@/hooks/use-directory";
import { HOLD_MS } from "@/hooks/use-hold";
import { RoomsContext, type Rooms } from "@/hooks/use-rooms";
import { timeLabel } from "@/lib/messages";
import type { PendingMessage, PendingUpload } from "@/lib/room-state";
import { BLOCKED_MESSAGE, MessageItem, type ThreadPlace } from "./message-item";

const ada: User = { id: "u1", name: "Ada" };
const grace: User = { id: "u2", name: "Grace" };

/** A message, whose body is its plain text as typed unless given. */
const message = (overrides: Partial<Message> = {}): Message => {
  const plainText = overrides.plainText ?? "Hello";
  return {
    id: "m1",
    clientMessageId: "c1",
    roomId: "general",
    creator: ada,
    body: bodyFromPlainText(plainText),
    plainText,
    mentions: [],
    createdAt: "2026-10-12T10:00:00.000Z",
    updatedAt: "2026-10-12T10:00:00.000Z",
    editedAt: null,
    boosts: [],
    ...overrides,
  };
};

const boost = (id: string, booster: User, content: string): Boost => ({ id, messageId: "m1", booster, content, createdAt: "" });

const report: StoredFile = {
  id: "k1",
  name: "Q3 report.pdf",
  contentType: "application/pdf",
  byteSize: 1234,
  url: "/files/k1/s1/Q3%20report.pdf",
  downloadUrl: "/files/k1/s1/Q3%20report.pdf?disposition=attachment",
};

/** A bot's card, as a Slack-compatible webhook's attachment makes one. */
const deployCard: Card = { source: "attachment", color: "good", parts: [{ kind: "title", text: "Deployed 🚀" }, { kind: "text", html: "<p>web is live</p>" }] };

/** A message with a card and no text, whose plain text is its card's, as the room posts it. */
const cardMessage = (overrides: Partial<Message> = {}) => message({ body: "", plainText: "Deployed 🚀\nweb is live", cards: [deployCard], ...overrides });

/** The line a room shows as Ada joins it, as the room posts it. */
const joinLine = (overrides: Partial<Message> = {}) => message({ clientMessageId: "joined:2026-10-12T10:00:00.000Z", plainText: "joined the room", joined: true, ...overrides });

/** A file message, whose text is empty and whose plain text is its file's name, as the room posts it. */
const fileMessage = (overrides: Partial<Message> = {}) => message({ body: "", plainText: report.name, attachment: report, ...overrides });

/** The rooms Ada and Grace are in: just the one, Otter Pond. */
const OTTER_POND: Rooms = new Map([["otters", { id: "otters", kind: "open", name: "Otter Pond", icon: null }]]);

/** A message mentioning Otter Pond, then a room whoever reads it isn't in. */
const roomsMessage = () => {
  const room = (roomId: string) => `<action-text-attachment content-type="${ROOM_MENTION_CONTENT_TYPE}" sgid="${roomId}"></action-text-attachment>`;
  return message({ body: `<p>See ${room("otters")} and ${room("secret")}</p>`, plainText: "See #Otter Pond and #private room" });
};

/**
 * Renders one message, opening and closing its editor as the room does, seen by `me`, who's an
 * administrator if `administrator`, in the room `roomName` names, if it does, in a thread's panel if
 * `thread` says where, and marked as the open thread's if `open`, who has blocked the people `blocked` names. `sent` is what a reaction, edit or
 * deletion reports: false when there's no connection. `update` hands it a new copy of the message, as the
 * room does when the message changes, `setBlocked` is what Block and Unblock call, `block` has the
 * sidebar hear that the people it names are the ones blocked, and `openReport` is what Report message opens.
 * `me` is in `rooms`, as their sidebar lists them.
 */
function show(
  m: Message | PendingMessage,
  {
    me = ada,
    administrator = false,
    threaded = false,
    sent = true,
    thread = undefined as ThreadPlace | undefined,
    open = false,
    blocked = [] as string[],
    rooms = null as Rooms | null,
    roomName = undefined as string | undefined,
  } = {},
) {
  const actions = { boost: vi.fn(() => sent), unboost: vi.fn(() => sent), edit: vi.fn(() => sent), remove: vi.fn(() => sent), click: vi.fn(() => Promise.resolve(sent)) };
  const setBlocked = vi.fn((_person: User, _blocked: boolean) => Promise.resolve(true));
  const openReport = vi.fn();
  let setEditing: (editing: boolean) => void = () => {};
  let setMessage: (message: Message | PendingMessage) => void = () => {};
  let setBlockedIds: (blocked: string[]) => void = () => {};
  const editors = { open: vi.fn(() => setEditing(true)), close: vi.fn(() => setEditing(false)), returnFocus: vi.fn(), attach: vi.fn(), reply: vi.fn() };
  function Room() {
    const [editing, set] = useState(false);
    const [shown, setShown] = useState(m);
    const [blockedIds, setBlockedNow] = useState(blocked);
    const blocking = useMemo(() => ({ blocked: new Set(blockedIds), setBlocked }), [blockedIds]);
    setBlockedIds = setBlockedNow;
    setEditing = set;
    setMessage = setShown;
    return (
      <FlashProvider workspace>
        <BlockingContext value={blocking}>
          <ReportingContext value={openReport}>
            <RoomsContext value={rooms}>
              <MessageItem message={shown} me={{ ...me, administrator }} threaded={threaded} editing={editing} actions={actions} editors={editors} thread={thread} open={open} roomName={roomName} />
            </RoomsContext>
          </ReportingContext>
        </BlockingContext>
      </FlashProvider>
    );
  }
  const { container } = render(<Room />);
  const update = (next: Message | PendingMessage) => act(() => setMessage(next));
  const block = (blockedNow: string[]) => act(() => setBlockedIds(blockedNow));
  // The message's article, which holds a bot's cards' own.
  return { actions, editors, update, setBlocked, block, openReport, user: userEvent.setup(), article: within(container).getAllByRole("article")[0]! };
}

/** The editor Edit opens, test-setup.ts's stand-in for Lexxy, which shows a message's text. */
const editBox = () => screen.findByRole("textbox", { name: "Edit message" });

/** The Message options button on the message that says `body`. */
const optionsOn = (body: string) => within(screen.getByText(body).closest("article")!).getByRole("button", { name: "Message options" });

/** The open bar of a message's actions. */
const actionBar = () => screen.getByRole("group", { name: "Message actions" });

/** The buttons and links on the open bar, in order. */
const barControls = () => [...actionBar().firstElementChild!.querySelectorAll<HTMLElement>("button, a")];

/** What each of the open bar's buttons and links is called, in order: its label, or a reaction's emoji and name. */
const barNames = () => barControls().map((control) => control.getAttribute("aria-label") ?? control.textContent);

/** The reactions under the one message shown. */
const reactions = () => within(screen.getByRole("list", { name: "Reactions" }));

/** The Custom reaction form's field. */
const customField = () => screen.getByRole("textbox", { name: "Custom reaction" });

/** Presses one of the actions on the message that says `body`, opening them from its Message options. */
async function pressAction(user: UserEvent, name: string, body = "Hello") {
  await user.click(optionsOn(body));
  await user.click(within(actionBar()).getByRole("button", { name }));
}

/** Opens More actions on the message that says `body` as a finger does: the bar from Message options, then the bar's own More actions. */
async function tapMoreActions(user: UserEvent, body = "Hello") {
  await pressAction(user, "More actions", body);
  return screen.getByRole("group", { name: "More actions" });
}

/** Presses one of More actions' items on the message that says `body`, opening them as a finger does. */
async function pressMoreAction(user: UserEvent, name: string, body = "Hello") {
  await user.click(within(await tapMoreActions(user, body)).getByRole("button", { name }));
}

// jsdom lays nothing out, so every box is put 100px down the window, where the bar can open in view.
beforeEach(() => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 200, 40));
});
afterEach(() => vi.restoreAllMocks());
afterEach(() => vi.unstubAllGlobals());

/**
 * Gives the browser `navigator.canShare` and a share sheet that closes without sharing, as closing it does,
 * and `fetch` answering a PDF, until the test ends, answering the share sheet.
 */
function sharing() {
  const share = vi.fn().mockRejectedValue(new DOMException("Closed", "AbortError"));
  Object.defineProperties(navigator, { canShare: { value: () => true, configurable: true }, share: { value: share, configurable: true } });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, blob: async () => new Blob(["%PDF-"], { type: "application/pdf" }) }));
  onTestFinished(() => {
    delete (navigator as Partial<Navigator>).canShare;
    delete (navigator as Partial<Navigator>).share;
  });
  return share;
}

/** What the share sheet `share` last got: its title and text, and its one file's name and type. */
function sharedFile(share: ReturnType<typeof vi.fn>) {
  const [{ files, title, text }] = share.mock.lastCall as [{ files: File[]; title: string; text: string }];
  expect(files).toHaveLength(1);
  return { title, text, name: files[0]!.name, type: files[0]!.type };
}

/** Answers media queries as a page does where a mouse can hover. */
const withMouse = () => {
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: media === "(hover: hover) and (pointer: fine)", media, addEventListener() {}, removeEventListener() {} }));
};

/**
 * Puts the message `article` is in inside the page's main content, which takes focus from the skip link,
 * and answers how to press a button as Safari does: it doesn't focus a button that's clicked or tapped,
 * but what holds it and can take focus, the main content, before the click lands.
 */
function inMainContent(article: HTMLElement) {
  const main = Object.assign(document.createElement("main"), { tabIndex: -1 });
  document.body.append(main);
  main.append(article.closest("body > div")!);
  onTestFinished(() => main.remove());
  return (button: HTMLElement) => {
    act(() => main.focus());
    // The click lands on the button only where it's still there, under the pointer.
    expect(button).toBeVisible();
    fireEvent.click(button);
  };
}

describe("Send a message", () => {
  it("shows the author, the time and the text", () => {
    const { article } = show(message({ plainText: "Line one\nLine two" }));
    expect(within(article).getByText("Ada")).toBeInTheDocument();
    expect(article.querySelector(".message-content")).toContainHTML("<p>Line one<br>Line two</p>");
    expect(article.querySelector("time")).toHaveAttribute("datetime", "2026-10-12T10:00:00.000Z");
  });
});

describe("Image, video and file previews", () => {
  it("shows a file message's file in place of its text: its icon, its name and Download", () => {
    for (const threaded of [false, true]) {
      const { article } = show(fileMessage(), { threaded });
      expect(article.querySelector(".message-content")).not.toBeInTheDocument();
      expect(within(article).getByText("Q3 report.pdf")).toBeInTheDocument();
      // Hidden in Ember added to an iPhone's or iPad's home screen, which can't download.
      const download = within(article).getByRole("link", { name: "Download Q3 report.pdf" });
      expect(download).toHaveAttribute("href", report.downloadUrl);
      expect(download).toHaveAttribute("download", "");
      expect(download).toHaveClass("ios-pwa:hidden");
      cleanup();
    }
  });

  it("shows a picture message's thumbnail and a video message's player in place of its text, and in its editor", async () => {
    const moon: StoredFile = { ...report, name: "moon.jpg", contentType: "image/jpeg", width: 640, height: 480, previewUrl: "/previews/k1/s1/moon.jpg" };
    for (const threaded of [false, true]) {
      const { article } = show(fileMessage({ plainText: moon.name, attachment: moon }), { threaded });
      expect(within(article).getByRole("img", { name: "moon.jpg" })).toHaveAttribute("src", moon.previewUrl);
      expect(within(article).queryByRole("link", { name: "Download moon.jpg" })).not.toBeInTheDocument();
      cleanup();
    }

    const launch: StoredFile = { ...report, name: "launch.mp4", contentType: "video/mp4", width: 1280, height: 720, previewUrl: "/previews/k1/s1/launch.mp4" };
    const { article, user } = show(fileMessage({ plainText: launch.name, attachment: launch }));
    expect(article.querySelector("video")).toHaveAttribute("poster", launch.previewUrl);
    await user.click(within(article).getByRole("button", { name: "Message options" }));
    await user.click(within(actionBar()).getByRole("button", { name: "Edit" }));
    expect(screen.getByRole("button", { name: "Delete message" })).toHaveFocus();
    expect(article.querySelector("video")).toHaveAttribute("src", launch.url);
  });
});

describe("Upload progress", () => {
  /** A file on its way to becoming a message, as its upload's card shows it. */
  const uploading = (upload: Partial<PendingUpload> = {}): PendingMessage => ({
    ...message({ id: "c1", body: "", plainText: "moon.jpg" }),
    pending: true,
    upload: { name: "moon.jpg", size: 2_500_000, percent: 42, ...upload },
  });

  it("shows a file's upload card in place of its text, unfaded and without actions, until the room has posted it", () => {
    for (const threaded of [false, true]) {
      const { article, update } = show(uploading(), { threaded });
      expect(within(article).getByRole("group", { name: "Upload moon.jpg" })).toBeInTheDocument();
      expect(article.querySelector(".message-content")).not.toBeInTheDocument();
      expect(article).not.toHaveClass("opacity-60");
      // Busy, so screen readers don't read out every step it takes.
      expect(article).toHaveAttribute("aria-busy", "true");
      expect(within(article).queryByRole("button", { name: "Message options" })).not.toBeInTheDocument();

      update(fileMessage({ id: "m1" }));
      expect(within(article).queryByRole("group", { name: "Upload moon.jpg" })).not.toBeInTheDocument();
      expect(within(article).getByText("Q3 report.pdf")).toBeInTheDocument();
      expect(article).not.toHaveAttribute("aria-busy");
      cleanup();
    }
  });

  it("stops being busy once its upload fails, so screen readers say why", () => {
    const { article } = show(uploading({ error: "Upload failed. Please attach the file and try again." }));
    expect(article).not.toHaveAttribute("aria-busy");
    expect(within(article).getByRole("alert")).toHaveTextContent("Upload failed. Please attach the file and try again.");
    expect(screen.queryByText("Not sent")).not.toBeInTheDocument();
  });
});

describe("Download and share files", () => {
  it("offers Download among a file message's actions, after Reply in thread", async () => {
    const { user } = show(fileMessage(), { me: grace });
    await user.click(optionsOn("Q3 report.pdf"));
    expect(barNames()).toEqual(["👍Thumbs up", "👏Clapping", "👋Waving hand", "More reactions", "Reply in thread", "Download", "More actions"]);
    const download = within(actionBar()).getByRole("link", { name: "Download" });
    expect(download).toHaveAttribute("href", report.downloadUrl);
    expect(download).toHaveAttribute("download", "");
    expect(download).toHaveClass("ios-pwa:hidden");
  });

  it("shares a file message's file from its actions, titled with its name, and from its card untitled, where the browser can share", async () => {
    const share = sharing();
    const { user, article } = show(fileMessage(), { me: grace });
    await user.click(optionsOn("Q3 report.pdf"));
    expect(barNames()).toContain("Share");
    await user.click(within(actionBar()).getByRole("button", { name: "Share" }));
    await vi.waitFor(() => expect(share).toHaveBeenCalledOnce());
    expect(fetch).toHaveBeenLastCalledWith(report.url);
    expect(sharedFile(share)).toMatchObject({ title: "Q3 report.pdf", text: "", name: expect.stringMatching(/^Ember_[a-z0-9]+\.pdf$/), type: "application/pdf" });

    await user.click(within(article).getByRole("button", { name: "Share Q3 report.pdf" }));
    await vi.waitFor(() => expect(share).toHaveBeenCalledTimes(2));
    expect(fetch).toHaveBeenLastCalledWith(report.downloadUrl);
    expect(sharedFile(share)).toMatchObject({ title: "", text: "" });
  });

  it("offers no Share where the browser can't share", async () => {
    const { user, article } = show(fileMessage(), { me: grace });
    expect(within(article).queryByRole("button", { name: "Share Q3 report.pdf" })).not.toBeInTheDocument();
    await user.click(optionsOn("Q3 report.pdf"));
    expect(within(actionBar()).queryByRole("button", { name: "Share" })).not.toBeInTheDocument();
  });
});

describe("Edit a message", () => {
  it("edits a file message as its file and Delete message alone, which it focuses as it opens, and the room as it would the text", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    const { actions, editors, user, article } = show(fileMessage());
    await pressAction(user, "Edit", "Q3 report.pdf");
    expect(screen.queryByRole("textbox", { name: "Edit message" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save changes" })).not.toBeInTheDocument();
    expect(within(article).getByText("Q3 report.pdf")).toBeInTheDocument();
    expect(within(article).getByRole("link", { name: "Download Q3 report.pdf" })).toBeInTheDocument();

    const remove = screen.getByRole("button", { name: "Delete message" });
    expect(remove).toHaveFocus();
    act(() => remove.blur());
    expect(editors.attach).toHaveBeenLastCalledWith("m1", expect.anything());
    act(() => editors.attach.mock.lastCall![1].focus());
    expect(remove).toHaveFocus();
    await user.click(remove);
    expect(confirm).toHaveBeenCalledWith("Are you sure you want to delete this message?");
    expect(actions.remove).not.toHaveBeenCalled();
    await user.click(remove);
    expect(actions.remove).toHaveBeenCalledWith("m1");
    expect(editors.returnFocus).toHaveBeenCalled();
  });

  it("closes a file message's editor on Escape or Close editor and discard changes", async () => {
    const { editors, user } = show(fileMessage());
    await pressAction(user, "Edit", "Q3 report.pdf");
    await user.click(screen.getByRole("button", { name: "Close editor and discard changes" }));
    expect(editors.close).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Delete message" })).not.toBeInTheDocument();

    await pressAction(user, "Edit", "Q3 report.pdf");
    await user.keyboard("{Escape}");
    expect(editors.close).toHaveBeenCalledTimes(2);
    expect(editors.attach).toHaveBeenLastCalledWith("m1", null);
  });
});

describe("Messages that can't be shown", () => {
  it("shows a message whose text can't be shown as one that failed to load, with nothing to do to it", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { article } = show(message({ body: `${"<b>".repeat(401)}deep`, plainText: "deep" }));
    expect(article).toHaveTextContent(/^Failed to load message content$/);
    expect(within(article).queryByText("Ada")).not.toBeInTheDocument();
    expect(within(article).queryByRole("button")).not.toBeInTheDocument();
    expect(error).toHaveBeenCalledWith("Could not show a message", expect.any(Error));
  });
});

describe("Links in message text", () => {
  it("links the addresses in a message's text", () => {
    const { article } = show(message({ plainText: "Docs at www.example.com, or ask ada@example.com" }));
    expect(within(article).getByRole("link", { name: "www.example.com" })).toHaveAttribute("href", "http://www.example.com");
    expect(within(article).getByRole("link", { name: "ada@example.com" })).toHaveAttribute("href", "mailto:ada@example.com");
  });
});

describe("Emoji-only messages", () => {
  it("shows a message of nothing but emoji large, pending ones included", () => {
    const large = (m: Message | PendingMessage) => show(m).article.querySelector(".message-content")!.classList.contains("text-[2.4em]");
    expect(large(message({ plainText: "😄🤘" }))).toBe(true);
    expect(large({ ...message({ plainText: "😄🤘" }), pending: true })).toBe(true);
    expect(large(message({ plainText: "Haha! 😄🤘" }))).toBe(false);
    expect(large(message({ plainText: "🔥 💯" }))).toBe(false);
  });
});

describe("See your message before it's saved", () => {
  it("shows an unconfirmed message as busy, without actions", () => {
    const { article } = show({ ...message(), pending: true });
    expect(article).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByRole("group", { name: "Message actions" })).not.toBeInTheDocument();
    expect(screen.queryByText("Not sent")).not.toBeInTheDocument();
  });

  it("says when a message couldn't be sent", () => {
    show({ ...message(), pending: true, failed: true });
    expect(screen.getByText("Not sent")).toBeInTheDocument();
  });
});

describe("Group messages by author", () => {
  it("shows a follow-up without repeating the author", () => {
    const { article } = show(message(), { threaded: true });
    expect(within(article).queryByText("Ada")).not.toBeInTheDocument();
    expect(article.querySelector("time")).toBeInTheDocument();
  });
});

describe("Message rows", () => {
  it("heads a message with its author and time, and a follow-up with its time alone", () => {
    const { article } = show(message({ createdAt: "2026-10-12T15:04:00" }));
    const heading = within(article).getByRole("heading", { level: 3 });
    expect(within(heading).getByText("Ada")).toBeInTheDocument();
    expect(within(heading).getByRole("link", { name: "3:04 PM" })).toBeInTheDocument();
    cleanup();

    const followUp = within(show(message({ createdAt: "2026-10-12T15:04:00" }), { threaded: true }).article);
    expect(followUp.getByRole("heading", { level: 3 })).toHaveTextContent(/^3:04 PM$/);
  });

  it("follows @ember's name with a badge saying it's an agent, and nobody else's", () => {
    const { article } = show(message({ creator: { id: "ember", name: "Ember" }, createdAt: "2026-10-12T15:04:00" }));
    const heading = within(article).getByRole("heading", { level: 3 });
    expect(heading).toHaveTextContent(/^Ember Agent3:04 PM$/);
    expect(within(heading).getByText("Agent")).toHaveAttribute("data-slot", "badge");
    // A follow-up's heading holds only its time.
    cleanup();
    expect(within(show(message({ creator: { id: "ember", name: "Ember" } }), { threaded: true }).article).queryByText("Agent")).not.toBeInTheDocument();
    cleanup();
    expect(within(show(message()).article).queryByText("Agent")).not.toBeInTheDocument();
  });

  it("follows the name of every agent the people directory lists with the badge, deleted ones too, and no other bot's", () => {
    const bot = (id: string, name: string, changes: Partial<DirectoryUser> = {}): DirectoryUser => ({ id, name, bio: null, role: "bot", status: "active", avatarUrl: "", ...changes });
    const authors = [bot("u4", "Recap", { agent: true }), bot("u5", "Scout", { agent: true, status: "deactivated" }), bot("u6", "Build Bot")];
    const actions = { boost: vi.fn(), unboost: vi.fn(), edit: vi.fn(), remove: vi.fn(), click: vi.fn() };
    const editors = { open: vi.fn(), close: vi.fn(), returnFocus: vi.fn(), attach: vi.fn(), reply: vi.fn() };
    render(
      <PeopleContext value={new Map(authors.map((author) => [author.id, author]))}>
        {authors.map(({ id, name }) => (
          <MessageItem
            key={id}
            message={message({ id, clientMessageId: id, creator: { id, name }, createdAt: "2026-10-12T15:04:00" })}
            me={{ ...ada, administrator: false }}
            {...{ threaded: false, editing: false, actions, editors }}
          />
        ))}
      </PeopleContext>,
    );
    const headings = screen.getAllByRole("heading", { level: 3 });
    expect(headings.map((heading) => heading.textContent)).toEqual(["Recap Agent3:04 PM", "Scout Agent3:04 PM", "Build Bot3:04 PM"]);
    expect(within(headings[0]!).getByText("Agent")).toHaveAttribute("data-slot", "badge");
  });

  it("links the author's name to their page, named as the people directory lists them, whose card shows their bio in place of a title", () => {
    const listed = (user: User, name: string, bio: string | null) => [user.id, { ...user, name, bio, role: "member", status: "active", avatarUrl: "" }] as const;
    const actions = { boost: vi.fn(), unboost: vi.fn(), edit: vi.fn(), remove: vi.fn(), click: vi.fn() };
    const editors = { open: vi.fn(), close: vi.fn(), returnFocus: vi.fn(), attach: vi.fn(), reply: vi.fn() };
    const by = (creator: User) => message({ id: creator.id, clientMessageId: creator.id, creator });
    render(
      <PeopleContext value={new Map([listed(ada, "Ada King", "Countess of Lovelace"), listed(grace, "Grace Hopper", " ")])}>
        {[ada, grace, { id: "u3", name: "Linus" }].map((creator) => (
          <MessageItem key={creator.id} message={by(creator)} me={{ ...ada, administrator: false }} threaded={false} editing={false} actions={actions} editors={editors} />
        ))}
      </PeopleContext>,
    );
    const names = screen.getAllByRole("heading", { level: 3 }).map((heading) => within(heading).getAllByRole("link")[0]!);
    // Someone the directory doesn't list keeps the name the message was given.
    expect(names.map((name) => name.textContent)).toEqual(["Ada King", "Grace Hopper", "Linus"]);
    expect(names.map((name) => name.getAttribute("href"))).toEqual(["/users/u1", "/users/u2", "/users/u3"]);
    for (const name of names) {
      expect(name).not.toHaveAttribute("title");
      expect(name.parentElement).not.toHaveAttribute("title");
    }
  });
});

describe("Times on follow-up messages", () => {
  it("links each message's time to the message, with its date and time on hover", () => {
    const { article } = show(message({ id: "m 1", createdAt: "2026-10-12T15:04:00" }));
    const time = within(article).getByRole("link", { name: "3:04 PM" });
    expect(time).toHaveAttribute("href", "/rooms/general/@m%201");
    expect(time.querySelector("time")).toHaveAttribute("title", "10/12/26, 3:04 PM");
  });

  it("puts a follow-up's time after its text, and a message's on its way unlinked", () => {
    const { article } = show(message({ createdAt: "2026-10-12T15:04:00" }), { threaded: true });
    const time = within(article).getByRole("link", { name: "3:04 PM" });
    expect(time.compareDocumentPosition(within(article).getByText("Hello"))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(time).toHaveClass("col-start-2", "opacity-0");
    cleanup();

    const pending = show({ ...message({ createdAt: "2026-10-12T15:04:00" }), pending: true });
    expect(within(pending.article).getByText("3:04 PM").closest("a")).toBeNull();
  });
});

describe("Edit a message", () => {
  it("offers Edit on your own messages, and on everyone's to administrators", async () => {
    const { user } = show(message(), { me: grace });
    await user.click(optionsOn("Hello"));
    expect(within(actionBar()).queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
  });

  it("offers Edit before More actions, which holds Delete message, on messages administrators can change on touch screens", async () => {
    const { user } = show(message({ creator: grace }), { administrator: true });
    await user.click(optionsOn("Hello"));
    expect(barNames()).toEqual(["👍Thumbs up", "👏Clapping", "👋Waving hand", "More reactions", "Reply in thread", "Edit", "More actions"]);
    await user.click(within(actionBar()).getByRole("button", { name: "More actions" }));
    const items = within(screen.getByRole("group", { name: "More actions" })).getAllByRole("button").map((item) => item.textContent);
    expect(items).toEqual(["Quote", "Copy text", "Copy link", "Block Grace", "Report message", "Edit message", "Delete message"]);
  });

  it("edits in place of the message, starting from its text, and Ctrl or Cmd+Enter saves", async () => {
    const { actions, editors, user, article } = show(message({ boosts: [boost("b1", grace, "👍")] }));
    await pressAction(user, "Edit");
    expect(editors.open).toHaveBeenCalledWith("m1");
    const editor = await editBox();
    expect(editor).toHaveValue("Hello");
    expect(editor).toHaveFocus();
    // It takes the place of the author, the time and the reactions too.
    expect(within(article).queryByText("Ada")).not.toBeInTheDocument();
    expect(article.querySelector("time")).not.toBeInTheDocument();
    expect(within(article).queryByRole("list", { name: "Reactions" })).not.toBeInTheDocument();
    expect(within(article).queryByRole("button", { name: "Message options" })).not.toBeInTheDocument();

    await user.clear(editor);
    await user.type(editor, "Hello again{Control>}{Enter}{/Control}");
    expect(actions.edit).toHaveBeenCalledWith("m1", "<p>Hello again</p>");
    expect(editors.close).toHaveBeenCalledWith("m1");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();

    await pressAction(user, "Edit");
    await user.type(await editBox(), " there{Meta>}{Enter}{/Meta}");
    expect(actions.edit).toHaveBeenLastCalledWith("m1", "<p>Hello there</p>");
  });

  it("opens the rooms a message mentions as you see them, offering the rooms you're in from #", async () => {
    const { user } = show(roomsMessage(), { rooms: OTTER_POND });
    await pressAction(user, "Edit", "Ada");
    const editor = await editBox();
    expect(editor).toHaveValue("See #Otter Pond and #private room");
    expect(editor).toHaveAttribute("data-rooms", "otters");
  });

  it("starts a new line on Enter, and saves from Save changes too", async () => {
    const { actions, user } = show(message());
    await pressAction(user, "Edit");
    await user.type(await editBox(), "{Enter}again");
    expect(actions.edit).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(actions.edit).toHaveBeenCalledWith("m1", "<p>Hello<br>again</p>");
  });

  it("discards an edit on Escape or Close editor and discard changes, and ignores unchanged or blank edits", async () => {
    const { actions, editors, user } = show(message());
    await pressAction(user, "Edit");
    await user.type(await editBox(), " more{Escape}");
    expect(screen.getByText("Hello")).toBeInTheDocument();
    expect(editors.close).toHaveBeenCalledTimes(1);

    await pressAction(user, "Edit");
    await user.type(await editBox(), " more");
    await user.click(screen.getByRole("button", { name: "Close editor and discard changes" }));
    expect(screen.getByText("Hello")).toBeInTheDocument();

    await pressAction(user, "Edit");
    await user.type(await editBox(), "{Control>}{Enter}{/Control}");
    await pressAction(user, "Edit");
    await user.clear(await editBox());
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(actions.edit).not.toHaveBeenCalled();
  });

  it("marks an edited message, including one grouped under the message before it", () => {
    const edited = message({ updatedAt: "2026-10-12T10:05:00.000Z", editedAt: "2026-10-12T10:05:00.000Z" });
    expect(within(show(edited).article).getByText("(edited)")).toBeInTheDocument();
    // A grouped message has no header to hold the mark, so it ends the message's text.
    expect(within(show(edited, { threaded: true }).article).getByText("(edited)").closest("p")).toHaveTextContent("Hello (edited)");
  });

  it("marks a file message whose file a bot replaced, after the file when it's grouped", () => {
    const replaced = fileMessage({ updatedAt: "2026-10-12T10:05:00.000Z", editedAt: "2026-10-12T10:05:00.000Z" });
    expect(within(show(replaced).article).getByText("(edited)").closest("h3")).not.toBeNull();
    const grouped = show(replaced, { threaded: true }).article;
    expect(within(grouped).getByText("(edited)").previousElementSibling).toHaveTextContent(report.name);
    expect(within(show(fileMessage()).article).queryByText("(edited)")).not.toBeInTheDocument();
  });

  it("keeps the editor and what's written when the edit can't be sent", async () => {
    const { actions, editors, user } = show(message(), { sent: false });
    await pressAction(user, "Edit");
    await user.clear(await editBox());
    await user.type(await editBox(), "hello{Control>}{Enter}{/Control}");
    expect(actions.edit).toHaveBeenCalledWith("m1", "<p>hello</p>");
    expect(await editBox()).toHaveValue("hello");
    expect(editors.close).not.toHaveBeenCalled();
  });

  it("hands the room its open editor, to focus again with what's written as Up Arrow does, until it closes", async () => {
    const { editors, user } = show(message());
    await pressAction(user, "Edit");
    await user.type(await editBox(), " there");
    expect(editors.attach).toHaveBeenLastCalledWith("m1", expect.anything());

    act(() => (document.activeElement as HTMLElement).blur());
    act(() => editors.attach.mock.lastCall![1].focus());
    expect(await editBox()).toHaveFocus();
    expect(await editBox()).toHaveValue("Hello there");

    await user.keyboard("{Escape}");
    expect(editors.attach).toHaveBeenLastCalledWith("m1", null);
  });

  it("shows the message again, not its editor, once nothing can be done to it", () => {
    const props = { message: message(), me: { ...ada, administrator: false }, threaded: false, editors: { open: vi.fn(), close: vi.fn(), returnFocus: vi.fn(), attach: vi.fn(), reply: vi.fn() } };
    render(<MessageItem {...props} editing actions={null} />);
    expect(screen.queryByRole("textbox", { name: "Edit message" })).not.toBeInTheDocument();
    expect(screen.getByText("Hello")).toBeInTheDocument();
  });
});

describe("Message action bar", () => {
  it("opens the actions from Message options, with three quick reactions, More reactions, Reply in thread and More actions", async () => {
    const { user } = show(message(), { me: grace });
    const options = optionsOn("Hello");
    expect(options).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("group", { name: "Message actions" })).not.toBeInTheDocument();

    await user.click(options);
    expect(options).toHaveAttribute("aria-expanded", "true");
    expect(options).toHaveAttribute("aria-controls", actionBar().id);
    expect(barNames()).toEqual(["👍Thumbs up", "👏Clapping", "👋Waving hand", "More reactions", "Reply in thread", "More actions"]);

    await user.click(options);
    expect(options).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("group", { name: "Message actions" })).not.toBeInTheDocument();
  });

  it("closes the actions after a reaction and hands focus to Message options", async () => {
    const { actions, user } = show(message());
    await pressAction(user, "Clapping");
    expect(actions.boost).toHaveBeenCalledWith("m1", "👏");
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "false");
    expect(optionsOn("Hello")).toHaveFocus();
  });

  it("closes the actions on a click anywhere else or as focus leaves them, so only one message has them open", async () => {
    const { user } = show(message());
    show(message({ id: "m2", clientMessageId: "c2", plainText: "there" }), { threaded: true });
    await user.click(optionsOn("Hello"));
    await user.click(screen.getByText("Hello"));
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "false");

    await user.click(optionsOn("Hello"));
    await user.click(optionsOn("there"));
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "false");
    expect(optionsOn("there")).toHaveAttribute("aria-expanded", "true");

    // A keyboard moving on to the other message closes them too.
    act(() => optionsOn("Hello").focus());
    expect(optionsOn("there")).toHaveAttribute("aria-expanded", "false");
  });

  it("opens the tray at its first reaction, and Escape closes it, handing focus to More reactions, then the actions, handing it to Message options", async () => {
    const { user } = show(message());
    await pressAction(user, "More reactions");
    const more = within(actionBar()).getByRole("button", { name: "More reactions" });
    expect(more).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("group", { name: "More reactions" })).toBeVisible();
    expect(within(screen.getByRole("group", { name: "More reactions" })).getByRole("button", { name: "Muscle" })).toHaveFocus();

    await user.keyboard("{Escape}");
    expect(more).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("group", { name: "More reactions" })).not.toBeInTheDocument();
    expect(more).toHaveFocus();

    await user.keyboard("{Escape}");
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "false");
    expect(optionsOn("Hello")).toHaveFocus();
  });

  it("sends a reaction from the tray in Safari, which moves focus to the main content as a button is pressed", async () => {
    withMouse();
    const { actions, article, user } = show(message());
    const pressInSafari = inMainContent(article);
    fireEvent.pointerEnter(article, { pointerType: "mouse" });
    await user.click(within(actionBar()).getByRole("button", { name: "More reactions" }));
    pressInSafari(within(screen.getByRole("group", { name: "More reactions" })).getByRole("button", { name: "Party popper" }));
    expect(actions.boost).toHaveBeenCalledWith("m1", "🎉");
  });

  it("keeps actions the pointer opened as focus moves elsewhere, as when the composer takes it once it's ready", () => {
    withMouse();
    const { article } = show(message());
    render(<input aria-label="Composer" />);
    fireEvent.pointerEnter(article, { pointerType: "mouse" });
    act(() => screen.getByRole("textbox", { name: "Composer" }).focus());
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "true");
  });

  it("closes the actions on Escape from elsewhere, leaving focus where it is", () => {
    withMouse();
    const { article } = show(message());
    render(<input aria-label="Composer" />);
    const composer = screen.getByRole("textbox", { name: "Composer" });
    act(() => composer.focus());
    // Actions that opened as the pointer crossed the message, while you were writing.
    fireEvent.pointerEnter(article, { pointerType: "mouse" });
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(composer, { key: "Escape" });
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "false");
    expect(composer).toHaveFocus();
  });

  it("opens with a mouse as it crosses the message, and closes as it leaves, unless Message options kept it open", () => {
    vi.useFakeTimers();
    withMouse();
    const { article } = show(message());
    const options = optionsOn("Hello");
    fireEvent.pointerEnter(article, { pointerType: "mouse" });
    expect(options).toHaveAttribute("aria-expanded", "true");
    fireEvent.pointerLeave(article, { pointerType: "mouse" });
    // It waits a moment, for the pointer to reach the actions over the message's edge.
    act(() => vi.advanceTimersByTime(170));
    expect(options).toHaveAttribute("aria-expanded", "true");
    fireEvent.pointerEnter(actionBar(), { pointerType: "mouse" });
    act(() => vi.advanceTimersByTime(200));
    expect(options).toHaveAttribute("aria-expanded", "true");
    fireEvent.pointerLeave(actionBar(), { pointerType: "mouse" });
    act(() => vi.advanceTimersByTime(200));
    expect(options).toHaveAttribute("aria-expanded", "false");

    // Message options keeps actions that hovering opened, rather than closing them, as it opens More actions.
    fireEvent.pointerEnter(article, { pointerType: "mouse" });
    fireEvent.click(options);
    fireEvent.pointerLeave(article, { pointerType: "mouse" });
    act(() => vi.advanceTimersByTime(200));
    expect(options).toHaveAttribute("aria-expanded", "true");
    vi.useRealTimers();
  });

  it("opens as the pointer first moves over a message whose editor just shut under it, which it never left", async () => {
    withMouse();
    const { article, user } = show(message());
    await pressAction(user, "Edit");
    await user.click(screen.getByRole("button", { name: "Close editor and discard changes" }));
    const options = optionsOn("Hello");
    expect(options).toHaveAttribute("aria-expanded", "false");
    fireEvent.pointerMove(article, { pointerType: "mouse" });
    expect(options).toHaveAttribute("aria-expanded", "true");

    // After that, only the pointer coming back to the message opens them again.
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.pointerMove(article, { pointerType: "mouse" });
    expect(options).toHaveAttribute("aria-expanded", "false");
    fireEvent.pointerEnter(article, { pointerType: "mouse" });
    expect(options).toHaveAttribute("aria-expanded", "true");
  });

  it("opens only from Message options on a touch screen, or when a finger crosses the message", () => {
    show(message());
    fireEvent.pointerEnter(screen.getByRole("article"), { pointerType: "mouse" });
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "false");
    withMouse();
    fireEvent.pointerEnter(screen.getByRole("article"), { pointerType: "touch" });
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "false");
  });

  it("closes as its message leaves the timeline's sight", async () => {
    const { user } = show(message());
    await user.click(optionsOn("Hello"));
    vi.mocked(Element.prototype.getBoundingClientRect).mockReturnValue(new DOMRect(0, -100, 200, 40));
    fireEvent.scroll(document);
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "false");
  });

  it("has no actions while the message's editor is open", async () => {
    const { user } = show(message());
    await pressAction(user, "Edit");
    expect(screen.queryByRole("button", { name: "Message options" })).not.toBeInTheDocument();
  });

  it("leaves Quote and Copy link to More actions with a mouse", () => {
    withMouse();
    const { article } = show(message(), { me: grace });
    fireEvent.pointerEnter(article, { pointerType: "mouse" });
    expect(barNames()).toEqual(["👍Thumbs up", "👏Clapping", "👋Waving hand", "More reactions", "Reply in thread"]);
  });

  it("names each button in a tooltip the moment the pointer reaches it, and shuts it as the pointer leaves", async () => {
    withMouse();
    const { article, user } = show(message());
    fireEvent.pointerEnter(article, { pointerType: "mouse" });
    const named: (string | null)[] = [];
    for (const control of [...barControls(), optionsOn("Hello")]) {
      await user.hover(control);
      named.push(screen.getByRole("tooltip").textContent);
    }
    expect(named).toEqual(["Thumbs up", "Clapping", "Waving hand", "More reactions", "Reply in thread", "Edit", "More actions"]);
    await user.unhover(optionsOn("Hello"));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    await user.click(within(actionBar()).getByRole("button", { name: "More reactions" }));
    await user.hover(within(screen.getByRole("group", { name: "More reactions" })).getByRole("button", { name: "New boost" }));
    expect(screen.getByRole("tooltip")).toHaveTextContent("New boost");
  });

  it("names nothing as focus reaches a button, so Escape shuts the actions at once", async () => {
    const { user } = show(message());
    await user.click(optionsOn("Hello"));
    await user.keyboard("{Tab}");
    expect(within(actionBar()).getByRole("button", { name: "Thumbs up" })).toHaveFocus();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "false");
  });
});

describe("Press and hold a message", () => {
  const finger = { pointerType: "touch", pointerId: 2, button: 0, clientX: 50, clientY: 120 };

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Holds a finger still on `target` as long as a hold takes, then lifts it. */
  function hold(target: HTMLElement) {
    fireEvent.pointerDown(target, finger);
    act(() => vi.advanceTimersByTime(HOLD_MS));
    fireEvent.pointerUp(target, finger);
  }

  it("opens the bar with More actions under it as a finger holds the message still, as Slack's apps open a message's menu, focusing its first item", () => {
    const { article } = show(message(), { me: grace });
    const text = within(article).getByText("Hello");
    // Where there's no mouse, the text can't be selected, so holding it doesn't select it.
    expect(article).toHaveClass("[@media_not_all_and_(hover:hover)_and_(pointer:fine)]:select-none");
    fireEvent.pointerDown(text, finger);
    // A finger drifts a little as it holds.
    fireEvent.pointerMove(text, { ...finger, clientX: 54, clientY: 124 });
    act(() => vi.advanceTimersByTime(HOLD_MS - 1));
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "false");
    act(() => vi.advanceTimersByTime(1));
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "true");
    expect(barNames()).toEqual(["👍Thumbs up", "👏Clapping", "👋Waving hand", "More reactions", "Reply in thread", "More actions"]);
    expect(within(actionBar()).getByRole("button", { name: "More actions" })).toHaveAttribute("aria-expanded", "true");
    expect(within(screen.getByRole("group", { name: "More actions" })).getByRole("button", { name: "Quote" })).toHaveFocus();
  });

  it("keeps the actions a hold opened as a phone ends it with a click, which a tap after it then shuts", () => {
    show(message());
    const text = screen.getByText("Hello");
    hold(text);
    fireEvent.click(text, { detail: 1 });
    expect(screen.getByRole("group", { name: "More actions" })).toBeVisible();

    fireEvent.pointerDown(text, finger);
    fireEvent.pointerUp(text, finger);
    fireEvent.click(text, { detail: 1 });
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "false");
  });

  it("leaves a tap in the editor to it once Edit opened it from the keyboard after a hold", () => {
    const { editors } = show(message());
    hold(screen.getByText("Hello"));
    // Enter on Edit clicks it with no pointer, as ↑ in the composer opens the editor with none.
    fireEvent.click(within(actionBar()).getByRole("button", { name: "Edit" }));
    const close = screen.getByRole("button", { name: "Close editor and discard changes" });
    fireEvent.pointerDown(close, finger);
    fireEvent.pointerUp(close, finger);
    fireEvent.click(close, { detail: 1 });
    expect(editors.close).toHaveBeenCalledWith("m1");
  });

  it("takes no hold from a finger that moves, as it does to scroll, or lifts, as it does to tap, nor from a mouse", () => {
    show(message());
    const text = screen.getByText("Hello");
    fireEvent.pointerDown(text, finger);
    fireEvent.pointerMove(text, { ...finger, clientY: 140 });
    act(() => vi.advanceTimersByTime(HOLD_MS));
    fireEvent.pointerCancel(text, finger);

    fireEvent.pointerDown(text, finger);
    act(() => vi.advanceTimersByTime(HOLD_MS - 100));
    fireEvent.pointerUp(text, finger);
    act(() => vi.advanceTimersByTime(HOLD_MS));

    hold(text);
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(document.body);
    fireEvent.pointerDown(text, { ...finger, pointerType: "mouse" });
    act(() => vi.advanceTimersByTime(HOLD_MS));
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "false");
  });

  it("leaves a hold on what a finger can press to it, as a reaction shows who added it, and on the open actions", () => {
    const { article } = show(message({ body: '<p>See <a href="https://example.com/">example.com</a></p>', plainText: "See example.com", boosts: [boost("b1", grace, "👍")] }));
    const options = within(article).getByRole("button", { name: "Message options" });
    for (const target of [within(article).getByRole("link", { name: "example.com" }), reactions().getByRole("button"), options]) {
      hold(target);
      fireEvent.click(document.body);
    }
    expect(options).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("group", { name: "More actions" })).not.toBeInTheDocument();

    fireEvent.click(options);
    hold(actionBar().firstElementChild as HTMLElement);
    expect(options).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByRole("group", { name: "More actions" })).not.toBeInTheDocument();
  });

  it("keeps the phone's own menu from a message a finger holds, but not from a mouse's right click", () => {
    show(message());
    const text = screen.getByText("Hello");
    fireEvent.pointerDown(text, finger);
    expect(fireEvent.contextMenu(text)).toBe(false);
    act(() => vi.advanceTimersByTime(HOLD_MS));
    expect(fireEvent.contextMenu(text)).toBe(false);
    fireEvent.pointerUp(text, finger);

    fireEvent.pointerDown(text, { ...finger, pointerType: "mouse", button: 2 });
    expect(fireEvent.contextMenu(text)).toBe(true);
  });
});

describe("Join lines", () => {
  it("says who joined the room, by its name where it's known, in muted type, rather than what the line says", () => {
    const { article } = show(joinLine(), { me: grace, roomName: "general" });
    expect(within(article).getByRole("heading", { level: 3 })).toHaveTextContent("Ada");
    expect(within(article).getByText("joined #general")).toHaveClass("text-message-muted");
    cleanup();

    show(joinLine(), { me: grace });
    expect(screen.getByText("joined the room")).toHaveClass("text-message-muted");
  });

  it("offers reactions, a thread and More actions on the bar, with Copy link but nothing to quote, block or report", async () => {
    const { user } = show(joinLine(), { me: grace });
    await user.click(optionsOn("joined the room"));
    expect(barNames()).toEqual(["👍Thumbs up", "👏Clapping", "👋Waving hand", "More reactions", "Reply in thread", "More actions"]);
    await user.click(within(actionBar()).getByRole("button", { name: "More actions" }));
    expect(within(screen.getByRole("group", { name: "More actions" })).getAllByRole("button").map((item) => item.textContent)).toEqual(["Copy link"]);
  });

  it("opens no editor for its text, only Delete message, as its author's Edit", async () => {
    const { user, article } = show(joinLine());
    await pressAction(user, "Edit", "joined the room");
    expect(screen.queryByRole("textbox", { name: "Edit message" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete message" })).toBeInTheDocument();
    expect(within(article).getByText("joined the room")).toBeInTheDocument();
  });

  it("is shown, not hidden, though its author is blocked, as it's nothing they wrote", () => {
    show(joinLine(), { me: grace, blocked: [ada.id] });
    expect(screen.getByText("joined the room")).toBeInTheDocument();
  });
});

describe("More actions on a message", () => {
  /** More actions, while it's open. */
  const moreActions = () => screen.getByRole("group", { name: "More actions" });

  /** The names of More actions' items. */
  const items = () => within(moreActions()).getAllByRole("button").map((item) => item.textContent);

  /** Opens More actions on the message `article` as a mouse does: hovering the message, then clicking Message options. */
  async function openMoreActions(user: UserEvent, article: HTMLElement) {
    fireEvent.pointerEnter(article, { pointerType: "mouse" });
    await user.click(within(article).getByRole("button", { name: "Message options" }));
    return moreActions();
  }

  it("opens from Message options, the bar's last button with a mouse, focusing its first item and keeping the bar open", async () => {
    withMouse();
    const { article, user } = show(message(), { me: grace });
    const options = optionsOn("Hello");
    fireEvent.pointerEnter(article, { pointerType: "mouse" });
    expect(screen.queryByRole("group", { name: "More actions" })).not.toBeInTheDocument();
    await user.hover(options);
    expect(screen.getByRole("tooltip")).toHaveTextContent("More actions");

    await user.click(options);
    expect(items()).toEqual(["Quote", "Copy text", "Copy link", "Block Ada", "Report message"]);
    expect(within(moreActions()).getByRole("button", { name: "Quote" })).toHaveFocus();
    expect(options).toHaveClass("bg-hover");
    // The pointer leaving no longer closes the bar.
    fireEvent.pointerLeave(article, { pointerType: "mouse" });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(actionBar()).toBeVisible();

    await user.click(options);
    expect(screen.queryByRole("group", { name: "More actions" })).not.toBeInTheDocument();
    expect(options).toHaveAttribute("aria-expanded", "true");
    expect(options).not.toHaveClass("bg-hover");
  });

  it("offers Edit message and Delete message on messages you can change, and copies no file's text", async () => {
    withMouse();
    const { article, user } = show(message());
    await openMoreActions(user, article);
    expect(items()).toEqual(["Quote", "Copy text", "Copy link", "Edit message", "Delete message"]);
    expect(within(moreActions()).getByRole("button", { name: "Delete message" })).toHaveClass("text-negative");
    cleanup();

    const file = show(fileMessage(), { me: grace, administrator: true });
    await openMoreActions(file.user, file.article);
    expect(items()).toEqual(["Copy link", "Block Ada", "Report message", "Delete message"]);
    cleanup();

    // A bot's cards can't be edited either, but their text can be quoted and copied.
    const cards = show(cardMessage(), { me: grace, administrator: true });
    await openMoreActions(cards.user, cards.article);
    expect(items()).toEqual(["Quote", "Copy text", "Copy link", "Block Ada", "Report message", "Delete message"]);
  });

  it("offers only Copy link on a join line, and Delete message to whoever can change it, as it says nothing of its author's", async () => {
    withMouse();
    const theirs = show(joinLine(), { me: grace });
    await openMoreActions(theirs.user, theirs.article);
    expect(items()).toEqual(["Copy link"]);
    cleanup();

    const mine = show(joinLine());
    await openMoreActions(mine.user, mine.article);
    expect(items()).toEqual(["Copy link", "Delete message"]);
  });

  it("offers Delete message on touch screens in More actions for your own messages, as with a mouse", async () => {
    const { user } = show(message());
    await tapMoreActions(user);
    expect(within(moreActions()).getByRole("button", { name: "Delete message" })).toBeVisible();
    cleanup();

    const theirs = show(message(), { me: grace });
    await tapMoreActions(theirs.user);
    expect(within(moreActions()).queryByRole("button", { name: "Delete message" })).not.toBeInTheDocument();
  });

  it("blocks on touch screens from More actions, as with a mouse, closing the actions", async () => {
    const { setBlocked, user } = show(message(), { me: grace });
    await tapMoreActions(user);
    const block = within(moreActions()).getByRole("button", { name: "Block Ada" });
    expect(block.querySelector("svg")).toHaveClass("iconoir-user-xmark");
    await user.click(block);
    expect(setBlocked).toHaveBeenCalledExactlyOnceWith(ada, true);
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "false");
  });

  it("blocks the author of someone else's message, or unblocks them once they're blocked, handing focus to the composer", async () => {
    withMouse();
    const { article, editors, setBlocked, user } = show(message(), { me: grace });
    await openMoreActions(user, article);
    await user.click(within(moreActions()).getByRole("button", { name: "Block Ada" }));
    expect(setBlocked).toHaveBeenCalledExactlyOnceWith(ada, true);
    expect(editors.returnFocus).toHaveBeenCalledOnce();
    expect(screen.queryByRole("group", { name: "More actions" })).not.toBeInTheDocument();
    cleanup();

    const blocked = show(message(), { me: grace, blocked: [ada.id] });
    await blocked.user.click(within(blocked.article).getByRole("button", { name: BLOCKED_MESSAGE }));
    await openMoreActions(blocked.user, screen.getByRole("article"));
    expect(items()).toEqual(["Quote", "Copy text", "Copy link", "Unblock Ada", "Report message"]);
    await blocked.user.click(within(moreActions()).getByRole("button", { name: "Unblock Ada" }));
    expect(blocked.setBlocked).toHaveBeenCalledExactlyOnceWith(ada, false);
  });

  it("reports someone else's message from More actions, with a mouse or a finger, the composer taking focus once Report closes", async () => {
    withMouse();
    const shown = message();
    const { article, editors, openReport, user } = show(shown, { me: grace });
    await openMoreActions(user, article);
    const item = within(moreActions()).getByRole("button", { name: "Report message" });
    expect(item.querySelector("svg")).toHaveClass("iconoir-triangle-flag");
    await user.click(item);
    expect(openReport).toHaveBeenCalledExactlyOnceWith({ kind: "message", message: shown }, editors.returnFocus);
    expect(screen.queryByRole("group", { name: "More actions" })).not.toBeInTheDocument();
    cleanup();
    vi.unstubAllGlobals();

    const touch = show(shown, { me: grace });
    await pressMoreAction(touch.user, "Report message");
    expect(touch.openReport).toHaveBeenCalledExactlyOnceWith({ kind: "message", message: shown }, touch.editors.returnFocus);
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "false");
  });

  it("offers no Report on your own messages", async () => {
    withMouse();
    const { article, user } = show(message());
    await openMoreActions(user, article);
    expect(within(moreActions()).queryByRole("button", { name: "Report message" })).not.toBeInTheDocument();
  });

  it("names the author as the people directory lists them in Block", async () => {
    withMouse();
    const actions = { boost: vi.fn(), unboost: vi.fn(), edit: vi.fn(), remove: vi.fn(), click: vi.fn() };
    const editors = { open: vi.fn(), close: vi.fn(), returnFocus: vi.fn(), attach: vi.fn(), reply: vi.fn() };
    const king: DirectoryUser = { ...ada, name: "Ada King", bio: null, role: "member", status: "active", avatarUrl: "" };
    render(
      <PeopleContext value={new Map([[ada.id, king]])}>
        <MessageItem message={message()} me={{ ...grace, administrator: false }} threaded={false} editing={false} actions={actions} editors={editors} />
      </PeopleContext>,
    );
    await openMoreActions(userEvent.setup(), screen.getByRole("article"));
    expect(items()).toContain("Block Ada King");
  });

  it("copies the message's text, or its address, turning the item green and leaving the actions open", async () => {
    withMouse();
    const { article, user } = show(message({ plainText: "Copy me, please" }));
    await openMoreActions(user, article);
    const copyText = within(moreActions()).getByRole("button", { name: "Copy text" });
    await user.click(copyText);
    expect(await navigator.clipboard.readText()).toBe("Copy me, please");
    expect(copyText).toHaveClass("text-positive");

    const copyLink = within(moreActions()).getByRole("button", { name: "Copy link" });
    await user.click(copyLink);
    expect(await navigator.clipboard.readText()).toBe(`${location.origin}/rooms/general/@m1`);
    expect(copyLink).toHaveClass("text-positive");
    expect(moreActions()).toBeVisible();
  });

  it("copies the message's text in Safari, which moves focus to the main content as a button is pressed, leaving the actions open", async () => {
    withMouse();
    const { article, user } = show(message({ plainText: "Copy me, please" }));
    const pressInSafari = inMainContent(article);
    await openMoreActions(user, article);
    const copyText = within(moreActions()).getByRole("button", { name: "Copy text" });
    pressInSafari(copyText);
    await vi.waitFor(() => expect(copyText).toHaveClass("text-positive"));
    expect(await navigator.clipboard.readText()).toBe("Copy me, please");
    expect(moreActions()).toBeVisible();
  });

  it("edits from Edit message, closing the actions", async () => {
    withMouse();
    const { article, editors, user } = show(message());
    await openMoreActions(user, article);
    await user.click(within(moreActions()).getByRole("button", { name: "Edit message" }));
    expect(editors.open).toHaveBeenCalledWith("m1");
    expect(await editBox()).toHaveFocus();
  });

  it("deletes from Delete message after asking, handing focus to the composer", async () => {
    withMouse();
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    const { actions, article, editors, user } = show(message({ creator: grace }), { administrator: true });
    await openMoreActions(user, article);
    await user.click(within(moreActions()).getByRole("button", { name: "Delete message" }));
    expect(confirm).toHaveBeenCalledWith("Are you sure you want to delete this message?");
    expect(actions.remove).not.toHaveBeenCalled();
    expect(moreActions()).toBeVisible();

    await user.click(within(moreActions()).getByRole("button", { name: "Delete message" }));
    expect(actions.remove).toHaveBeenCalledWith("m1");
    expect(editors.returnFocus).toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "Message actions" })).not.toBeInTheDocument();
  });

  it("hands focus back to Message options when the deletion can't be sent", async () => {
    withMouse();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { actions, article, editors, user } = show(message(), { sent: false });
    await openMoreActions(user, article);
    await user.click(within(moreActions()).getByRole("button", { name: "Delete message" }));
    expect(actions.remove).toHaveBeenCalledWith("m1");
    expect(editors.returnFocus).not.toHaveBeenCalled();
    expect(optionsOn("Hello")).toHaveFocus();
  });

  it("closes on Escape, handing focus to Message options, then the bar", async () => {
    withMouse();
    const { article, user } = show(message());
    await openMoreActions(user, article);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("group", { name: "More actions" })).not.toBeInTheDocument();
    expect(optionsOn("Hello")).toHaveFocus();
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "true");

    await user.keyboard("{Escape}");
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "false");
    expect(optionsOn("Hello")).toHaveFocus();
  });

  it("closes on Escape as Message options opened it on a bar Add a boost opened, rather than closing the bar", async () => {
    withMouse();
    const { user } = show(message({ boosts: [boost("b1", grace, "👍")] }));
    await user.click(screen.getByRole("button", { name: "Add a boost" }));
    await user.click(optionsOn("Hello"));
    expect(within(moreActions()).getByRole("button", { name: "Quote" })).toHaveFocus();
    expect(screen.queryByRole("group", { name: "More reactions" })).not.toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("group", { name: "More actions" })).not.toBeInTheDocument();
    expect(optionsOn("Hello")).toHaveFocus();
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "true");

    await user.keyboard("{Escape}");
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "false");
    expect(optionsOn("Hello")).toHaveFocus();
  });

  it("opens from the keyboard once Message options has opened the bar", async () => {
    withMouse();
    const { user } = show(message());
    act(() => optionsOn("Hello").focus());
    await user.keyboard("{Enter}");
    expect(actionBar()).toBeVisible();
    expect(screen.queryByRole("group", { name: "More actions" })).not.toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(within(moreActions()).getByRole("button", { name: "Quote" })).toHaveFocus();
  });

  it("shares its place under the bar with More reactions, one open at a time", async () => {
    withMouse();
    const { article, user } = show(message());
    await openMoreActions(user, article);
    await user.click(within(actionBar()).getByRole("button", { name: "More reactions" }));
    expect(screen.getByRole("group", { name: "More reactions" })).toBeVisible();
    expect(screen.queryByRole("group", { name: "More actions" })).not.toBeInTheDocument();

    await user.click(optionsOn("Hello"));
    expect(moreActions()).toBeVisible();
    expect(screen.queryByRole("group", { name: "More reactions" })).not.toBeInTheDocument();
  });

  it("opens on touch screens from the bar's own More actions, as Message options opens and closes the bar", async () => {
    const { user } = show(message());
    await user.click(optionsOn("Hello"));
    expect(screen.queryByRole("group", { name: "More actions" })).not.toBeInTheDocument();
    const button = within(actionBar()).getByRole("button", { name: "More actions" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    await user.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(button).toHaveAttribute("aria-controls", moreActions().id);
    expect(items()).toEqual(["Quote", "Copy text", "Copy link", "Edit message", "Delete message"]);
    expect(within(moreActions()).getByRole("button", { name: "Quote" })).toHaveFocus();

    // Escape shuts it, handing focus back to its button, then the bar, handing it to Message options.
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("group", { name: "More actions" })).not.toBeInTheDocument();
    expect(button).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "false");
    expect(optionsOn("Hello")).toHaveFocus();

    await user.click(optionsOn("Hello"));
    await user.click(optionsOn("Hello"));
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "false");
    // Message options names itself in no tooltip, which fingers can't show.
    await user.hover(optionsOn("Hello"));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("shuts on touch screens as its button's pressed again, leaving the bar open, and shares its place with More reactions", async () => {
    const { user } = show(message());
    await tapMoreActions(user);
    await user.click(within(actionBar()).getByRole("button", { name: "More reactions" }));
    expect(screen.getByRole("group", { name: "More reactions" })).toBeVisible();
    expect(screen.queryByRole("group", { name: "More actions" })).not.toBeInTheDocument();

    const button = within(actionBar()).getByRole("button", { name: "More actions" });
    await user.click(button);
    expect(moreActions()).toBeVisible();
    expect(screen.queryByRole("group", { name: "More reactions" })).not.toBeInTheDocument();
    await user.click(button);
    expect(screen.queryByRole("group", { name: "More actions" })).not.toBeInTheDocument();
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "true");
  });

  it("names Message options for what it opens with a mouse: More actions as the bar's last button, or else the bar", async () => {
    withMouse();
    const { user } = show(message());
    await user.hover(optionsOn("Hello"));
    expect(screen.getByRole("tooltip")).toHaveTextContent("More actions");

    // A reaction shuts the bar under the pointer.
    await user.click(within(actionBar()).getByRole("button", { name: "Thumbs up" }));
    await user.hover(optionsOn("Hello"));
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("tooltip")).toHaveTextContent("Message options");
  });
});

describe("Quote a message", () => {
  it("writes a quote of the message in the composer, citing its author with a link to it, and closes the actions", async () => {
    const { editors, user } = show(message({ plainText: "Third time's a charm." }), { me: grace });
    await pressMoreAction(user, "Quote", "Third time's a charm.");
    expect(editors.reply).toHaveBeenCalledWith(
      `<blockquote><p>Third time's a charm.</p></blockquote><cite>Ada <a href="${location.origin}/rooms/general/@m1">#</a></cite><p><br></p>`,
    );
    expect(optionsOn("Third time's a charm.")).toHaveAttribute("aria-expanded", "false");
  });

  it("names the author, and those the message mentions, as the people directory lists them now", async () => {
    const listed = (user: User, name: string) => [user.id, { ...user, name, bio: null, role: "member", status: "active", avatarUrl: "" }] as const;
    const body = `<p>Thanks <action-text-attachment content-type="application/vnd.campfire.mention" sgid="0123456789abcdef"></action-text-attachment>!</p>`;
    const editors = { open: vi.fn(), close: vi.fn(), returnFocus: vi.fn(), attach: vi.fn(), reply: vi.fn() };
    const actions = { boost: vi.fn(), unboost: vi.fn(), edit: vi.fn(), remove: vi.fn(), click: vi.fn() };
    render(
      <PeopleContext value={new Map([listed(ada, "Ada King"), listed({ id: "0123456789abcdef", name: "Grace" }, "Grace Hopper")])}>
        <MessageItem message={message({ body, plainText: "Thanks @Grace!" })} me={{ ...grace, administrator: false }} threaded={false} editing={false} actions={actions} editors={editors} />
      </PeopleContext>,
    );
    await pressMoreAction(userEvent.setup(), "Quote", "Ada King");
    expect(editors.reply.mock.lastCall![0]).toMatch(/^<blockquote><p>Thanks Grace Hopper!<\/p><\/blockquote><cite>Ada King <a /);
  });

  it("quotes the rooms the message mentions as mentions of them, shown as you see them, by name or as a private room", async () => {
    const { editors, user } = show(roomsMessage(), { me: grace, rooms: OTTER_POND });
    await pressMoreAction(user, "Quote", "Ada");
    const quote = editors.reply.mock.lastCall![0];
    expect(quote).toMatch(/^<blockquote><p>See <action-text-attachment [^>]+><\/action-text-attachment> and <action-text-attachment [^>]+><\/action-text-attachment><\/p><\/blockquote><cite>Ada <a /);
    const mentions = new DOMParser().parseFromString(quote, "text/html").querySelectorAll(`action-text-attachment[content-type="${ROOM_MENTION_CONTENT_TYPE}"]`);
    const shown = (content: string | null) => new DOMParser().parseFromString(content ?? "", "text/html").body.textContent;
    expect([...mentions].map((mention) => [mention.getAttribute("sgid"), shown(mention.getAttribute("content"))])).toEqual([
      ["otters", "#Otter Pond"],
      ["secret", "private room"],
    ]);
  });

  it("quotes from More actions with a mouse, whose bar has Reply in thread in its place", async () => {
    withMouse();
    const { article, editors, user } = show(message({ plainText: "Third time's a charm." }), { me: grace });
    fireEvent.pointerEnter(article, { pointerType: "mouse" });
    const bar = within(actionBar().firstElementChild as HTMLElement);
    expect(bar.queryByRole("button", { name: "Quote" })).not.toBeInTheDocument();
    expect(bar.getByRole("link", { name: "Reply in thread" })).toBeInTheDocument();

    await user.click(optionsOn("Third time's a charm."));
    await user.click(within(screen.getByRole("group", { name: "More actions" })).getByRole("button", { name: "Quote" }));
    expect(editors.reply.mock.lastCall![0]).toMatch(/^<blockquote><p>Third time's a charm.<\/p><\/blockquote><cite>Ada <a /);
    expect(optionsOn("Third time's a charm.")).toHaveAttribute("aria-expanded", "false");
  });

  it("links a quoted reply to its place in its thread", async () => {
    const { editors, user } = show(message({ id: "r1", parentId: "m0", plainText: "In the thread" }), { me: grace, thread: { roomName: "general", direct: false } });
    await pressMoreAction(user, "Quote", "In the thread");
    expect(editors.reply.mock.lastCall![0]).toContain(`<a href="${location.origin}/rooms/general/threads/m0/@r1">#</a>`);
  });
});

describe("Messages from someone you've blocked", () => {
  const replies = { count: 2, latestAt: new Date().toISOString(), people: [grace, ada] };

  it("collapses to a button that shows the message, keeping its thread's summary", async () => {
    const { article, user } = show(message({ thread: replies }), { me: grace, blocked: [ada.id] });
    expect(article).toHaveTextContent(BLOCKED_MESSAGE);
    expect(article).not.toHaveTextContent("Hello");
    expect(within(article).queryByText("Ada")).not.toBeInTheDocument();
    expect(within(article).queryByRole("button", { name: "Message options" })).not.toBeInTheDocument();
    expect(within(article).getByRole("link", { name: /^2 replies/ })).toHaveAttribute("href", "/rooms/general/threads/m1");

    await user.click(within(article).getByRole("button", { name: BLOCKED_MESSAGE }));
    const shown = screen.getByRole("article");
    expect(shown).toHaveTextContent("Hello");
    expect(within(shown).getByRole("button", { name: "Message options" })).toBeInTheDocument();
  });

  it("says whose a message is once it's shown, even where it follows on from the one before", async () => {
    const { user } = show(message(), { me: grace, blocked: [ada.id], threaded: true });
    await user.click(screen.getByRole("button", { name: BLOCKED_MESSAGE }));
    expect(screen.getByRole("heading", { level: 3 })).toHaveTextContent("Ada");
  });

  it("leaves the messages of anyone else, and your own, as they are", () => {
    show(message(), { me: grace, blocked: ["u3"] });
    expect(screen.getByRole("article")).toHaveTextContent("Hello");
    cleanup();

    show(message(), { me: ada, blocked: [grace.id] });
    expect(screen.getByRole("article")).toHaveTextContent("Hello");
  });

  it("collapses as its author is blocked, and shows again as they're unblocked", () => {
    const { block } = show(message(), { me: grace });
    block([ada.id]);
    expect(screen.getByRole("article")).toHaveTextContent(BLOCKED_MESSAGE);
    block([]);
    expect(screen.getByRole("article")).toHaveTextContent("Hello");
  });

  it("stays shown while its author stays blocked, but collapses again once they're unblocked and blocked again", async () => {
    const { block, user } = show(message(), { me: grace, blocked: [ada.id] });
    await user.click(screen.getByRole("button", { name: BLOCKED_MESSAGE }));
    block([ada.id, "u3"]);
    expect(screen.getByRole("article")).toHaveTextContent("Hello");
    block([]);
    block([ada.id]);
    expect(screen.getByRole("article")).toHaveTextContent(BLOCKED_MESSAGE);
  });
});

describe("Threads", () => {
  const place: ThreadPlace = { roomName: "general", direct: false };
  const now = new Date();
  const replies = { count: 2, latestAt: now.toISOString(), people: [grace, ada] };

  it("offers Reply in thread, which opens the message's thread, or the thread a reply is in", async () => {
    const { user } = show(message(), { me: grace });
    await user.click(optionsOn("Hello"));
    expect(within(actionBar()).getByRole("link", { name: "Reply in thread" })).toHaveAttribute("href", "/rooms/general/threads/m1");
    cleanup();

    const reply = show(message({ id: "r1", parentId: "m0", alsoSent: true, parentText: "Who has the keys?" }), { me: grace });
    await reply.user.click(optionsOn("Hello"));
    expect(within(actionBar()).getByRole("link", { name: "Reply in thread" })).toHaveAttribute("href", "/rooms/general/threads/m0");
  });

  it("doesn't offer Reply in thread in the thread itself", async () => {
    const { user } = show(message(), { me: grace, thread: place });
    await user.click(optionsOn("Hello"));
    expect(within(actionBar()).queryByRole("link", { name: "Reply in thread" })).not.toBeInTheDocument();
  });

  it("sums a message's thread up under it, with who replied, how many replies and when the last came, linking to the thread", () => {
    const { article } = show(message({ thread: replies }));
    const summary = within(article).getByRole("link", { name: /^2 replies/ });
    expect(summary).toHaveAttribute("href", "/rooms/general/threads/m1");
    expect(summary).toHaveTextContent(`Last reply today at ${timeLabel(now)}`);
    expect(summary.querySelectorAll("img")).toHaveLength(2);
    cleanup();

    const one = show(message({ thread: { ...replies, count: 1, people: [grace] } }));
    expect(within(one.article).getByRole("link", { name: /^1 reply(?!s)/ })).toBeInTheDocument();
  });

  it("shows no summary in the thread, where its replies are", () => {
    const { article } = show(message({ thread: replies }), { thread: place });
    expect(within(article).queryByRole("link", { name: /replies/ })).not.toBeInTheDocument();
  });

  it("says over a reply sent to the room too what it replied to, linking to it in its thread", () => {
    const { article } = show(message({ id: "r1", parentId: "m0", alsoSent: true, parentText: "Who has the keys?" }));
    const replied = within(article).getByRole("link", { name: "Who has the keys?" });
    expect(replied).toHaveAttribute("href", "/rooms/general/threads/m0/@r1");
    expect(replied.parentElement).toHaveTextContent("replied to a thread: Who has the keys?");
    cleanup();

    const gone = show(message({ id: "r1", parentId: "m0", alsoSent: true, parentText: "" }));
    expect(within(gone.article).getByRole("link", { name: "This message was deleted." })).toHaveAttribute("href", "/rooms/general/threads/m0/@r1");
  });

  it("says in the thread which replies went to the room too, linking to them there", () => {
    const { article } = show(message({ id: "r1", parentId: "m0", alsoSent: true }), { thread: place });
    expect(within(article).getByRole("link", { name: "#general" })).toHaveAttribute("href", "/rooms/general/@r1");
    expect(within(article).getByRole("link", { name: "#general" }).parentElement).toHaveTextContent("Also sent to #general");
    cleanup();

    const direct = show(message({ id: "r1", parentId: "m0", alsoSent: true }), { thread: { roomName: "Grace", direct: true } });
    expect(within(direct.article).getByRole("link", { name: "direct message" }).parentElement).toHaveTextContent("Also sent as direct message");
    cleanup();

    const only = show(message({ id: "r1", parentId: "m0", alsoSent: false }), { thread: place });
    expect(within(only.article).queryByText(/Also sent/)).not.toBeInTheDocument();
  });

  it("keeps a deleted message's place for its replies, with its summary and nothing else", () => {
    const { article } = show(message({ deleted: true, body: "", plainText: "", thread: replies }));
    expect(article).toHaveTextContent("This message was deleted.");
    expect(within(article).queryByText("Ada")).not.toBeInTheDocument();
    expect(within(article).queryByRole("button", { name: "Message options" })).not.toBeInTheDocument();
    expect(within(article).getByRole("link", { name: /^2 replies/ })).toHaveAttribute("href", "/rooms/general/threads/m1");
    cleanup();

    const inThread = show(message({ deleted: true, body: "", plainText: "", thread: replies }), { thread: place });
    expect(inThread.article).toHaveTextContent("This message was deleted.");
    expect(within(inThread.article).queryByRole("link")).not.toBeInTheDocument();
  });

  it("marks the message whose thread is open beside the room", () => {
    expect(show(message(), { open: true }).article).toHaveClass("bg-hover");
    cleanup();
    expect(show(message()).article).not.toHaveClass("bg-hover");
  });

  it("links a reply's time, and Copy link, to its place in its thread", async () => {
    const { article, user } = show(message({ id: "r1", parentId: "m0" }), { thread: place });
    expect(within(article).getByRole("link", { name: timeLabel(new Date("2026-10-12T10:00:00.000Z")) })).toHaveAttribute("href", "/rooms/general/threads/m0/@r1");
    await pressMoreAction(user, "Copy link");
    expect(await navigator.clipboard.readText()).toBe(`${location.origin}/rooms/general/threads/m0/@r1`);
  });
});

describe("Copy a link to a message", () => {
  it("copies the message's address and turns Copy link green, keeping the actions open", async () => {
    const { user } = show(message());
    await pressMoreAction(user, "Copy link");
    expect(await navigator.clipboard.readText()).toBe(`${location.origin}/rooms/general/@m1`);
    const copy = within(screen.getByRole("group", { name: "More actions" })).getByRole("button", { name: "Copy link" });
    expect(copy).toHaveClass("text-positive");
    expect(copy).toBeVisible();
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "true");
  });

  it("leaves Copy link as it was when the clipboard refuses", async () => {
    const { user } = show(message());
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
    await pressMoreAction(user, "Copy link");
    expect(within(screen.getByRole("group", { name: "More actions" })).getByRole("button", { name: "Copy link" })).not.toHaveClass("text-positive");
  });
});

describe("Delete a message", () => {
  it("deletes from the editor, after asking, and hands focus back", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    const { actions, editors, user } = show(message({ creator: grace }), { administrator: true });
    await pressAction(user, "Edit");
    await user.click(screen.getByRole("button", { name: "Delete message" }));
    expect(confirm).toHaveBeenCalledWith("Are you sure you want to delete this message?");
    expect(actions.remove).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Delete message" }));
    expect(actions.remove).toHaveBeenCalledWith("m1");
    expect(editors.returnFocus).toHaveBeenCalled();
    // The editor stays until the message goes.
    expect(editors.close).not.toHaveBeenCalled();
    expect(await editBox()).toBeInTheDocument();
  });

  it("keeps focus in the editor when the deletion can't be sent", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { actions, editors, user } = show(message(), { sent: false });
    await pressAction(user, "Edit");
    await user.click(screen.getByRole("button", { name: "Delete message" }));
    expect(actions.remove).toHaveBeenCalledWith("m1");
    expect(editors.returnFocus).not.toHaveBeenCalled();
  });
});

describe("React to a message", () => {
  it("offers three quick reactions on every message", async () => {
    const { actions, user } = show(message(), { me: grace });
    await user.click(optionsOn("Hello"));
    const quick = within(actionBar()).getByRole("group", { name: "Quick reactions" });
    expect(within(quick).getAllByRole("button").map((b) => b.textContent)).toEqual(["👍Thumbs up", "👏Clapping", "👋Waving hand"]);
    await user.click(within(quick).getByRole("button", { name: "Clapping" }));
    expect(actions.boost).toHaveBeenCalledWith("m1", "👏");
  });

  it("keeps the other reactions and New boost in a tray", async () => {
    const { actions, user } = show(message(), { me: grace });
    await pressAction(user, "More reactions");
    const tray = screen.getByRole("group", { name: "More reactions" });
    expect(tray).toHaveTextContent(/^More reactions/);
    expect(within(tray).getAllByRole("button").map((b) => b.textContent)).toEqual(["💪Muscle", "❤️Red heart", "😂Face with tears of joy", "🎉Party popper", "🔥Fire", "New boost"]);
    await user.click(within(tray).getByRole("button", { name: "Fire" }));
    expect(actions.boost).toHaveBeenCalledWith("m1", "🔥");
    expect(screen.queryByRole("group", { name: "Message actions" })).not.toBeInTheDocument();
    expect(optionsOn("Hello")).toHaveFocus();
  });

  it("shows one chip a reaction, in the order each was first added, with how many added it, and emoji larger than words", () => {
    show(message({ boosts: [boost("b1", grace, "👍"), boost("b2", ada, "🎉"), boost("b3", grace, "Nice one!"), boost("b4", ada, "👍")] }));
    const chips = reactions().getAllByRole("button");
    expect(chips.map((chip) => chip.getAttribute("aria-label"))).toEqual(["👍, 2 reactions: Grace and you", "🎉, 1 reaction: you", "Nice one!, 1 reaction: Grace"]);
    expect(chips.map((chip) => chip.textContent)).toEqual(["👍2", "🎉1", "Nice one!1"]);
    expect(within(chips[0]!).getByText("👍")).toHaveClass("text-base");
    expect(within(chips[2]!).getByText("Nice one!")).toHaveClass("text-[0.8rem]");
  });

  it("counts each person who added a reaction once, showing no faces, and names them as the pointer rests on it, as Slack does", async () => {
    const linus = { id: "u3", name: "Linus" };
    const { update, user } = show(message({ boosts: [boost("b1", ada, "👍"), boost("b2", grace, "👍")] }));
    const chip = () => reactions().getByRole("button");
    expect(chip()).toHaveTextContent("👍2");
    expect(chip().querySelector("img")).toBeNull();
    // A bot can add the same one again, and counts once.
    update(message({ boosts: [boost("b1", ada, "👍"), boost("b2", grace, "👍"), boost("b3", linus, "👍"), boost("b4", linus, "👍")] }));
    expect(chip()).toHaveTextContent("👍3");
    expect(chip()).toHaveAccessibleName("👍, 3 reactions: you, Grace, and Linus");

    await user.hover(chip());
    expect(await screen.findByRole("tooltip")).toHaveTextContent("You, Grace, and Linus reacted with 👍");
    await user.unhover(chip());
    await vi.waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeInTheDocument());
  });

  it("names who added a reaction as a finger holds it, without adding it, while a tap or the keyboard still does", () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { actions } = show(message({ boosts: [boost("b1", grace, "👍")] }));
    const chip = reactions().getByRole("button");
    const finger = { pointerType: "touch", pointerId: 2, button: 0, clientX: 10, clientY: 10 };

    // A finger that moves off, as it does to scroll, isn't holding it.
    fireEvent.pointerDown(chip, finger);
    fireEvent.pointerMove(chip, { ...finger, clientY: 30 });
    act(() => vi.advanceTimersByTime(HOLD_MS));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.pointerCancel(chip, finger);

    fireEvent.pointerDown(chip, finger);
    act(() => vi.advanceTimersByTime(HOLD_MS));
    expect(screen.getByRole("tooltip")).toHaveTextContent("Grace reacted with 👍");
    // It stays as the finger lifts, and the click a phone may end the hold with adds nothing.
    fireEvent.pointerUp(chip, finger);
    fireEvent.pointerLeave(chip, finger);
    fireEvent.click(chip, { detail: 1 });
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    expect(actions.boost).not.toHaveBeenCalled();

    // A hold a phone ends with no click leaves the keyboard's click, which no pointer makes, adding it.
    fireEvent.pointerDown(chip, finger);
    act(() => vi.advanceTimersByTime(HOLD_MS));
    fireEvent.pointerUp(chip, finger);
    fireEvent.click(chip, { detail: 0 });
    expect(actions.boost).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(chip, finger);
    fireEvent.pointerUp(chip, finger);
    fireEvent.click(chip, { detail: 1 });
    expect(actions.boost).toHaveBeenCalledTimes(2);
    expect(actions.boost).toHaveBeenLastCalledWith("m1", "👍");
  });

  it("opens the bar with More reactions from Add a boost, focusing the first, and Escape hands focus back", async () => {
    const { actions, user } = show(message({ boosts: [boost("b1", grace, "👍")] }));
    const add = screen.getByRole("button", { name: "Add a boost" });
    await user.click(add);
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "true");
    expect(within(screen.getByRole("group", { name: "More reactions" })).getByRole("button", { name: "Muscle" })).toHaveFocus();
    // Clicking it again leaves them open.
    await user.click(add);
    expect(optionsOn("Hello")).toHaveAttribute("aria-expanded", "true");

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("group", { name: "Message actions" })).not.toBeInTheDocument();
    expect(add).toHaveFocus();

    await user.click(add);
    await user.click(screen.getByRole("button", { name: "Party popper" }));
    expect(actions.boost).toHaveBeenCalledWith("m1", "🎉");
    expect(optionsOn("Hello")).toHaveFocus();
  });

  it("shows Add a boost only once a message has a reaction", () => {
    show(message());
    expect(screen.queryByRole("list", { name: "Reactions" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add a boost" })).not.toBeInTheDocument();
  });

  it("shows reactions, but offers nothing, where nothing can be done, as in a room that's gone", async () => {
    const editors = { open: vi.fn(), close: vi.fn(), returnFocus: vi.fn(), attach: vi.fn(), reply: vi.fn() };
    render(<MessageItem message={message({ boosts: [boost("b1", ada, "👍")] })} me={{ ...ada, administrator: true }} threaded={false} editing={false} actions={null} editors={editors} />);
    const chip = reactions().getByRole("button", { name: "👍, 1 reaction: you" });
    expect(chip).toHaveAttribute("aria-disabled", "true");
    expect(chip).not.toHaveAttribute("aria-pressed");
    expect(screen.queryByRole("button", { name: "Add a boost" })).not.toBeInTheDocument();
    // Who reacted still shows.
    await userEvent.hover(chip);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("You reacted with 👍");
  });
});

describe("Custom reactions", () => {
  /** Opens New boost's form on the message, from its bar's tray. */
  async function newBoost(user: UserEvent) {
    await pressAction(user, "More reactions");
    await user.click(screen.getByRole("button", { name: "New boost" }));
  }

  it("adds a reaction of your own from New boost's form, then hands focus to Message options", async () => {
    const { actions, user } = show(message());
    await newBoost(user);
    expect(screen.queryByRole("group", { name: "Message actions" })).not.toBeInTheDocument();
    const field = customField();
    expect(field).toHaveFocus();
    expect(field).toHaveAttribute("placeholder", "Emoji or a word");
    expect(field).toHaveAttribute("maxlength", "16");
    expect(field).toHaveAccessibleDescription("Up to 16 characters.");

    await user.type(field, "Ship it{Enter}");
    expect(actions.boost).toHaveBeenCalledWith("m1", "Ship it");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(optionsOn("Hello")).toHaveFocus();
  });

  it("offers Add reaction once something's written, but won't add a blank reaction, or one that starts with a space", async () => {
    const { actions, user } = show(message());
    await newBoost(user);
    expect(screen.queryByRole("button", { name: "Add reaction" })).not.toBeInTheDocument();
    // A browser's Enter won't send the field while it's empty, as that's invalid. The browser tests press it,
    // since user-event submits a form of one field without checking it.
    expect(customField()).toBeInvalid();

    await user.type(customField(), " hi");
    await user.click(screen.getByRole("button", { name: "Add reaction" }));
    await user.keyboard("{Enter}");
    expect(actions.boost).not.toHaveBeenCalled();
    expect(customField()).toBeInvalid();
  });

  it("shows how many characters are left once five or fewer are", async () => {
    const { user } = show(message());
    await newBoost(user);
    await user.type(customField(), "Ten chars!");
    expect(screen.queryByText(/ left$/)).not.toBeInTheDocument();
    await user.type(customField(), "1");
    expect(screen.getByText("5 left")).toBeInTheDocument();
    await user.type(customField(), "23456789");
    expect(customField()).toHaveValue("Ten chars!123456");
    expect(screen.getByText("0 left")).toBeInTheDocument();
  });

  it("cancels on its X or Escape, handing focus to Message options", async () => {
    const { actions, user } = show(message({ boosts: [boost("b1", grace, "👍")] }));
    await newBoost(user);
    // The form takes Add a boost's place.
    expect(screen.queryByRole("button", { name: "Add a boost" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(optionsOn("Hello")).toHaveFocus();

    await newBoost(user);
    await user.type(customField(), "Nope{Escape}");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add a boost" })).toBeInTheDocument();
    expect(optionsOn("Hello")).toHaveFocus();
    expect(actions.boost).not.toHaveBeenCalled();
  });

  it("keeps the form and what's written when the reaction can't be sent", async () => {
    const { actions, user } = show(message(), { sent: false });
    await newBoost(user);
    await user.type(customField(), "LGTM{Enter}");
    expect(actions.boost).toHaveBeenCalledWith("m1", "LGTM");
    expect(customField()).toHaveValue("LGTM");
  });

  it("keeps what's written as others edit or react to the message, and goes as its editor opens", async () => {
    const { update, user } = show(message());
    await newBoost(user);
    await user.type(customField(), "Wow");
    update(message({ plainText: "Hello, edited", boosts: [boost("b1", grace, "👍")] }));
    expect(customField()).toHaveValue("Wow");
    expect(customField()).toHaveFocus();

    await pressAction(user, "Edit", "Hello, edited");
    expect(await editBox()).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Custom reaction" })).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("textbox", { name: "Custom reaction" })).not.toBeInTheDocument();
  });

  it("focuses the form open already, keeping what's written, when New boost is chosen again", async () => {
    const { user } = show(message());
    await newBoost(user);
    await user.type(customField(), "Wow");
    await newBoost(user);
    expect(customField()).toHaveValue("Wow");
    expect(customField()).toHaveFocus();
  });
});

describe("Join or take back a reaction", () => {
  it("adds the reaction for you as you tap someone else's, keeping focus on it", async () => {
    const { actions, user } = show(message({ boosts: [boost("b1", grace, "👍")] }));
    const chip = reactions().getByRole("button", { name: "👍, 1 reaction: Grace" });
    expect(chip).toHaveAttribute("aria-pressed", "false");
    await user.click(chip);
    expect(actions.boost).toHaveBeenCalledWith("m1", "👍");
    expect(actions.unboost).not.toHaveBeenCalled();
    expect(chip).toHaveFocus();
  });

  it("takes yours back as you tap a reaction you've added, or press Enter on it", async () => {
    const { actions, user } = show(message({ boosts: [boost("b1", grace, "👍"), boost("b2", ada, "👍")] }));
    const chip = reactions().getByRole("button", { name: "👍, 2 reactions: Grace and you" });
    expect(chip).toHaveAttribute("aria-pressed", "true");
    await user.click(chip);
    expect(actions.unboost).toHaveBeenCalledWith("b2");
    expect(actions.boost).not.toHaveBeenCalled();
    act(() => chip.focus());
    await user.keyboard("{Enter}");
    expect(actions.unboost).toHaveBeenCalledTimes(2);
    // Others' reactions keep the chip, so it keeps focus.
    expect(chip).toHaveFocus();
  });

  it("hands focus to Message options as you take back a reaction only you had added, every copy of it", async () => {
    const { actions, user } = show(message({ boosts: [boost("b1", ada, "👍"), boost("b2", ada, "👍")] }));
    await user.click(reactions().getByRole("button", { name: "👍, 1 reaction: you" }));
    expect(actions.unboost.mock.calls).toEqual([["b1"], ["b2"]]);
    expect(optionsOn("Hello")).toHaveFocus();
  });
});

describe("Highlight mentions of you", () => {
  const highlight = (article: HTMLElement) => article.querySelector(".border-mention");

  it("highlights a message that mentions you, wiggling it as it shows unless motion is reduced", () => {
    const { article } = show(message({ creator: grace, plainText: "Thanks @Ada!", mentions: [ada] }));
    expect(highlight(article)).toHaveClass("animate-wiggle", "motion-reduce:animate-none");
  });

  it("highlights your own messages that mention you too", () => {
    expect(highlight(show(message({ plainText: "Note to self @Ada", mentions: [grace, ada] })).article)).not.toBeNull();
  });

  it.each([
    ["mentions of others", [grace]],
    ["your name typed without mentioning you", []],
  ])("leaves %s alone", (_, mentions) => {
    expect(highlight(show(message({ creator: grace, plainText: "Thanks @Ada", mentions })).article)).toBeNull();
  });

  it.each(["here", "channel", "everyone"] as const)("highlights a message that notified the room with @%s, as Slack does for everyone it notified", (notifies) => {
    expect(highlight(show(message({ creator: grace, plainText: `Standup @${notifies}`, notifies })).article)).not.toBeNull();
    // As a message whose @here, written in a thread or a DM, notified nobody isn't.
    expect(highlight(show(message({ creator: grace, plainText: `Standup @${notifies}` })).article)).toBeNull();
  });
});

describe("How mentions look", () => {
  const mention = (id: string) => `<action-text-attachment content-type="application/vnd.campfire.mention" sgid="${id}"></action-text-attachment>`;
  const hopper: User = { id: "0123456789abcdef", name: "Grace" };
  const listed = { ...hopper, name: "Grace Hopper", bio: null, role: "member", status: "active", avatarUrl: "" } as const;

  /** A message open in its editor, seen by Ada with `people` in the people directory, which has `loaded`. */
  const editing = (m: Message, people: People, loaded = true) => {
    const actions = { boost: vi.fn(), unboost: vi.fn(), edit: vi.fn(), remove: vi.fn(), click: vi.fn() };
    const editors = { open: vi.fn(), close: vi.fn(), returnFocus: vi.fn(), attach: vi.fn(), reply: vi.fn() };
    return (
      <PeopleContext value={people}>
        <DirectoryLoaded value={loaded}>
          <MessageItem message={m} me={{ ...ada, administrator: false }} threaded={false} editing actions={actions} editors={editors} />
        </DirectoryLoaded>
      </PeopleContext>
    );
  };

  it("edits a message with its mentions as the people directory lists them now, dropping those of no one", async () => {
    const body = `<p>Thanks ${mention(hopper.id)} and ${mention("fedcba9876543210")}!</p>`;
    render(editing(message({ body, plainText: "Thanks @Grace and !", mentions: [hopper] }), new Map([[hopper.id, listed]])));
    expect(await editBox()).toHaveValue("Thanks @Grace Hopper and !");
  });

  it("edits a message with @here and @channel as they show", async () => {
    render(editing(message({ body: `<p>Standup ${mention("here")} ${mention("channel")}</p>`, plainText: "Standup @here @channel", notifies: "channel" }), new Map()));
    expect(await editBox()).toHaveValue("Standup @here @channel");
  });

  it("waits for the people directory to edit a message from before messages named the people they mention", async () => {
    const old = message({ body: `<p>Thanks ${mention(hopper.id)}!</p>`, plainText: "Thanks @Grace!", mentions: [{ id: hopper.id, name: "" }] });
    // Before it loads, the directory may hold someone the workspace socket said had changed.
    const changed = { ...ada, bio: null, role: "member", status: "active", avatarUrl: "" } as const;
    const { rerender } = render(editing(old, new Map([[ada.id, changed]]), false));
    await act(() => Promise.resolve());
    expect(screen.queryByRole("textbox", { name: "Edit message" })).not.toBeInTheDocument();
    rerender(editing(old, new Map([[ada.id, changed], [hopper.id, listed]])));
    expect(await editBox()).toHaveValue("Thanks @Grace Hopper!");
  });
});

describe("Avatars open people's pages", () => {
  afterEach(() => history.replaceState(null, "", "/"));

  it("links the author's avatar and name to their page, the avatar titled with their name, and goes there in place", async () => {
    const { article, user } = show(message());
    const [avatar, name] = within(article).getAllByRole("link", { name: "Ada" });
    expect(avatar).toHaveAttribute("href", "/users/u1");
    expect(avatar).toHaveAttribute("title", "Ada");
    expect(avatar!.querySelector("img")).toHaveAttribute("aria-hidden", "true");
    expect(name).toHaveAttribute("href", "/users/u1");
    expect(name!.closest("h3")).not.toBeNull();
    await user.click(avatar!);
    expect(location.pathname).toBe("/users/u1");
    history.replaceState(null, "", "/");
    await user.click(name!);
    expect(location.pathname).toBe("/users/u1");
  });

  it("has no avatar on a message grouped under the one before, whose only link is its time's", () => {
    const { article } = show(message(), { threaded: true });
    expect(within(article).getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(["/rooms/general/@m1"]);
  });
});

describe("Edit your profile", () => {
  it("names the author and whoever reacted as the people directory lists them now, so a rename shows on messages sent before it", () => {
    const listed = (user: User, name: string) => [user.id, { ...user, name, bio: null, role: "member", status: "active", avatarUrl: `/users/${user.id}/avatar` }] as const;
    const m = message({ boosts: [boost("b1", grace, "👍"), boost("b2", { id: "u3", name: "Linus" }, "👍")] });
    const actions = { boost: vi.fn(), unboost: vi.fn(), edit: vi.fn(), remove: vi.fn(), click: vi.fn() };
    const editors = { open: vi.fn(), close: vi.fn(), returnFocus: vi.fn(), attach: vi.fn(), reply: vi.fn() };
    render(
      <PeopleContext value={new Map([listed(ada, "Ada King"), listed(grace, "Grace Hopper")])}>
        <MessageItem message={m} me={{ ...ada, administrator: false }} threaded={false} editing={false} actions={actions} editors={editors} />
      </PeopleContext>,
    );
    expect(screen.getByText("Ada King")).toBeInTheDocument();
    expect(screen.queryByText("Ada")).not.toBeInTheDocument();
    // Someone the directory doesn't list keeps the name the boost was given.
    expect(reactions().getByRole("button")).toHaveAccessibleName("👍, 2 reactions: Grace Hopper and Linus");
  });
});

describe("Bot cards", () => {
  it("shows a bot's cards under its text, with no text above them where it sent none", () => {
    const { article } = show(message({ plainText: "Nightly report", cards: [deployCard] }));
    const [text, card] = [within(article).getByText("Nightly report"), within(article).getByRole("article", { name: "Deployed 🚀" })];
    expect(text.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    cleanup();

    const alone = show(cardMessage()).article;
    expect(within(alone).getByRole("article", { name: "Deployed 🚀" })).toBeInTheDocument();
    expect(alone.querySelector("[data-body-content] > .message-content")).toBeNull();
  });

  it("never shows a message with cards large, though its plain text is only emoji", () => {
    const { article } = show(message({ plainText: "🚀", cards: [{ source: "attachment", parts: [{ kind: "title", text: "🚀" }] }] }));
    expect(article.querySelector(".text-\\[2\\.4em\\]")).toBeNull();
  });

  it("quotes a bot's cards' plain text where they're all the message shows, and otherwise its text", async () => {
    const { editors, user } = show(cardMessage(), { me: grace });
    await pressMoreAction(user, "Quote", "Ada");
    const cite = `<cite>Ada <a href="${location.origin}/rooms/general/@m1">#</a></cite><p><br></p>`;
    expect(editors.reply).toHaveBeenCalledWith(`<blockquote><p>Deployed 🚀<br>web is live</p></blockquote>${cite}`);
    cleanup();

    const withText = show(message({ plainText: "Nightly report", cards: [deployCard] }), { me: grace });
    await pressMoreAction(withText.user, "Quote", "Nightly report");
    expect(withText.editors.reply).toHaveBeenCalledWith(`<blockquote><p>Nightly report</p></blockquote>${cite}`);
  });

  it("edits a message with cards as it shows, with Delete message alone, as a file message's editor does", async () => {
    const { actions, user, article } = show(message({ plainText: "Nightly report", cards: [deployCard] }));
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await pressAction(user, "Edit", "Nightly report");
    expect(screen.queryByRole("textbox", { name: "Edit message" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save changes" })).not.toBeInTheDocument();
    expect(within(article).getByText("Nightly report")).toBeInTheDocument();
    expect(within(article).getByRole("article", { name: "Deployed 🚀" })).toBeInTheDocument();

    const remove = screen.getByRole("button", { name: "Delete message" });
    expect(remove).toHaveFocus();
    await user.click(remove);
    expect(actions.remove).toHaveBeenCalledWith("m1");
  });
});

describe("Thread follow in message actions", () => {
  it("loads follows lazily when More actions opens, updates reactively via subscribe, and hides the toggle on replies", async () => {
    withMouse();
    const user = userEvent.setup();
    let following = false;
    const listeners = new Set<() => void>();
    const ensureLoaded = vi.fn();
    const setFollowing = vi.fn(async (_id: string, next: boolean) => {
      following = next;
      for (const listener of listeners) listener();
    });
    const store = {
      isFollowing: () => following,
      setFollowing,
      ensureLoaded,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    };
    const actions = { boost: vi.fn(() => true), unboost: vi.fn(() => true), edit: vi.fn(() => true), remove: vi.fn(() => true), click: vi.fn(async () => true) };
    const editors = { open: vi.fn(), close: vi.fn(), returnFocus: vi.fn(), attach: vi.fn(), reply: vi.fn() };
    const me = { ...ada, administrator: false };

    const { rerender } = render(
      <FlashProvider workspace>
        <ThreadFollowContext value={store}>
          <MessageItem message={message({ id: "m-root", creator: grace })} me={me} threaded={false} editing={false} actions={actions} editors={editors} />
        </ThreadFollowContext>
      </FlashProvider>,
    );

    const openMore = async () => {
      fireEvent.pointerEnter(screen.getByRole("article"), { pointerType: "mouse" });
      await user.click(screen.getByRole("button", { name: "Message options" }));
    };

    // Idle message and bare hover never trigger ensureLoaded or register a store subscriber.
    expect(ensureLoaded).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
    fireEvent.pointerEnter(screen.getByRole("article"), { pointerType: "mouse" });
    expect(ensureLoaded).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);

    await user.click(screen.getByRole("button", { name: "Message options" }));
    expect(ensureLoaded).toHaveBeenCalledTimes(1);
    // One for whether the thread's followed, one for whether that's known yet.
    expect(listeners.size).toBe(2);

    // Store updating while More actions is open (e.g. GET /thread-follows resolving) flips the item label in place.
    act(() => {
      following = true;
      for (const listener of listeners) listener();
    });
    const more = screen.getByRole("group", { name: "More actions" });
    await user.click(within(more).getByRole("button", { name: "Turn off notifications for replies" }));
    expect(setFollowing).toHaveBeenCalledExactlyOnceWith("m-root", false);
    // Closing the menu unsubscribes.
    expect(listeners.size).toBe(0);

    await openMore();
    await user.click(within(screen.getByRole("group", { name: "More actions" })).getByRole("button", { name: "Get notified about new replies" }));
    expect(setFollowing).toHaveBeenLastCalledWith("m-root", true);

    // Replies (parentId !== undefined) must NOT show the follow toggle.
    rerender(
      <FlashProvider workspace>
        <ThreadFollowContext value={store}>
          <MessageItem message={message({ id: "r1", parentId: "m-root", creator: grace })} me={me} threaded={false} editing={false} actions={actions} editors={editors} />
        </ThreadFollowContext>
      </FlashProvider>,
    );
    await openMore();
    const replyMore = screen.getByRole("group", { name: "More actions" });
    expect(within(replyMore).queryByRole("button", { name: "Get notified about new replies" })).not.toBeInTheDocument();
    expect(within(replyMore).queryByRole("button", { name: "Turn off notifications for replies" })).not.toBeInTheDocument();
  });

  it("holds the follow toggle until the thread's state is known, as its label may be the default's", async () => {
    withMouse();
    const user = userEvent.setup();
    let known = false;
    const listeners = new Set<() => void>();
    const store = {
      isFollowing: () => true,
      isKnown: () => known,
      setFollowing: vi.fn(async () => {}),
      ensureLoaded: vi.fn(),
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    };
    const actions = { boost: vi.fn(() => true), unboost: vi.fn(() => true), edit: vi.fn(() => true), remove: vi.fn(() => true), click: vi.fn(async () => true) };
    const editors = { open: vi.fn(), close: vi.fn(), returnFocus: vi.fn(), attach: vi.fn(), reply: vi.fn() };
    const root = message({ id: "m-root", creator: grace });
    render(
      <FlashProvider workspace>
        <ThreadFollowContext value={store}>
          <MessageItem message={root} me={{ ...ada, administrator: false }} threaded={false} editing={false} actions={actions} editors={editors} />
        </ThreadFollowContext>
      </FlashProvider>,
    );

    fireEvent.pointerEnter(screen.getByRole("article"), { pointerType: "mouse" });
    await user.click(screen.getByRole("button", { name: "Message options" }));
    expect(store.ensureLoaded).toHaveBeenCalledWith(root);
    const toggle = within(screen.getByRole("group", { name: "More actions" })).getByRole("button", { name: "Turn off notifications for replies" });
    expect(toggle).toBeDisabled();
    await user.click(toggle);
    expect(store.setFollowing).not.toHaveBeenCalled();

    act(() => {
      known = true;
      for (const listener of listeners) listener();
    });
    expect(toggle).toBeEnabled();
    await user.click(toggle);
    expect(store.setFollowing).toHaveBeenCalledExactlyOnceWith("m-root", false);
  });

  it("offers the follow toggle in More actions on touch screens, not the bar, loading the thread's state only as More actions opens", async () => {
    const user = userEvent.setup();
    const ensureLoaded = vi.fn();
    const listeners = new Set<() => void>();
    const store = {
      isFollowing: () => false,
      setFollowing: vi.fn(async () => {}),
      ensureLoaded,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    };
    const actions = { boost: vi.fn(() => true), unboost: vi.fn(() => true), edit: vi.fn(() => true), remove: vi.fn(() => true), click: vi.fn(async () => true) };
    const editors = { open: vi.fn(), close: vi.fn(), returnFocus: vi.fn(), attach: vi.fn(), reply: vi.fn() };
    const me = { ...ada, administrator: false };

    render(
      <FlashProvider workspace>
        <ThreadFollowContext value={store}>
          <MessageItem
            message={message({ id: "m-touch", creator: grace, boosts: [boost("b1", grace, "👍")] })}
            me={me}
            threaded={false}
            editing={false}
            actions={actions}
            editors={editors}
          />
        </ThreadFollowContext>
      </FlashProvider>,
    );

    await user.click(screen.getByRole("button", { name: "Message options" }));
    expect(barNames()).toEqual(["👍Thumbs up", "👏Clapping", "👋Waving hand", "More reactions", "Reply in thread", "More actions"]);
    expect(ensureLoaded).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);

    await user.click(screen.getByRole("button", { name: "Add a boost" }));
    expect(within(actionBar()).queryByRole("button", { name: "Get notified about new replies" })).not.toBeInTheDocument();
    expect(ensureLoaded).not.toHaveBeenCalled();

    await user.click(within(actionBar()).getByRole("button", { name: "More actions" }));
    expect(ensureLoaded).toHaveBeenCalledTimes(1);
    await user.click(within(screen.getByRole("group", { name: "More actions" })).getByRole("button", { name: "Get notified about new replies" }));
    expect(store.setFollowing).toHaveBeenCalledExactlyOnceWith("m-touch", true);
    expect(listeners.size).toBe(0);
  });
});
