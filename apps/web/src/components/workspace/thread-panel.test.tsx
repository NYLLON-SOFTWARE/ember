import type { ClientFrame, Me, Message, Room, ServerFrame } from "@ember/protocol";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomFrames } from "@/hooks/use-room";
import { ThreadFollowBusContext, threadFollowBus } from "@/hooks/use-thread-follows";
import { PageGrid } from "./page-grid";
import { ThreadPanel } from "./thread-panel";

const ada: Me = { id: "u1", name: "Ada", administrator: false };
const grace = { id: "u2", name: "Grace" };
const general: Room = { id: "general", name: "general", kind: "open", icon: null };

const message = (id: string, overrides: Partial<Message> = {}): Message => ({
  id,
  clientMessageId: id,
  roomId: "general",
  creator: ada,
  body: `<p>${id}</p>`,
  plainText: id,
  mentions: [],
  createdAt: "2026-10-12T10:00:00.000Z",
  updatedAt: "2026-10-12T10:00:00.000Z",
  editedAt: null,
  boosts: [],
  ...overrides,
});
const parent = message("Who has the keys?", { id: "m1", thread: { count: 2, latestAt: "2026-10-12T10:00:00.000Z", people: [grace] } });
const reply = (text: string) => message(text, { id: `r-${text}`, creator: grace, parentId: "m1", alsoSent: false });

/** The room's socket, as the panel listens to and sends on it, which the test plays the room on. */
function roomFrames() {
  const listeners = new Set<(frame: ServerFrame) => void>();
  const send = vi.fn((_frame: ClientFrame) => true);
  const frames: RoomFrames = {
    send,
    listen: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const receive = (frame: ServerFrame) => act(() => listeners.forEach((listener) => listener(frame)));
  return { frames, send, receive };
}

function showThread({ deleted = false, replyId = undefined as string | undefined } = {}) {
  const room = roomFrames();
  const { unmount } = render(
    <ThreadPanel room={general} name="general" me={ada} parentId="m1" replyId={replyId} frames={room.frames} status="open" offline={false} deleted={deleted} roomNotice={null} onDismissRoomNotice={() => {}} />,
  );
  return { ...room, unmount, user: userEvent.setup() };
}

class NoObserver {
  observe() {}
  disconnect() {}
}

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", NoObserver);
  vi.stubGlobal("ResizeObserver", NoObserver);
});
afterEach(() => vi.unstubAllGlobals());

describe("Threads", () => {
  it("heads the thread with its room, linking back to it, and Close thread", () => {
    showThread();
    const panel = screen.getByRole("complementary", { name: "Thread" });
    expect(within(panel).getByRole("heading", { name: "Thread" })).toBeInTheDocument();
    for (const name of ["general", "Close thread", "Back to general"]) expect(within(panel).getByRole("link", { name })).toHaveAttribute("href", "/rooms/general");
  });

  it("has the page's grid make room for it while it's open", () => {
    const room = roomFrames();
    const { unmount } = render(
      <PageGrid>
        <ThreadPanel room={general} name="general" me={ada} parentId="m1" frames={room.frames} status="open" offline={false} deleted={false} roomNotice={null} onDismissRoomNotice={() => {}} />
      </PageGrid>,
    );
    expect(document.querySelector("[data-page-grid]")).toHaveAttribute("data-with-thread");
    unmount();
  });

  it("tells the room as it closes, so its replies are pushed again", () => {
    const { send, unmount } = showThread();
    expect(send).not.toHaveBeenCalledWith({ type: "thread.close", parentId: "m1" });
    unmount();
    expect(send).toHaveBeenLastCalledWith({ type: "thread.close", parentId: "m1" });
  });

  it("asks the room for the thread, then shows the message, how many replies it has, and the replies", async () => {
    const { send, receive } = showThread();
    expect(send).toHaveBeenCalledWith({ type: "thread.open", parentId: "m1" });
    receive({ type: "thread.opened", parentId: "m1", parent, messages: [reply("I do"), reply("It's in the cupboard")], hasMore: false });
    const log = screen.getByRole("log", { name: "Thread" });
    expect(within(log).getAllByRole("article").map((article) => article.querySelector(".message-content")!.textContent)).toEqual([
      "Who has the keys?",
      "I do",
      "It's in the cupboard",
    ]);
    expect(within(log).getByText("2 replies")).toBeInTheDocument();
    expect(await screen.findByRole("textbox", { name: "Write a reply" })).toBeInTheDocument();
    // Under a room's thread is the window's end, which the people @ lists keep clear of by themselves.
    expect(screen.getByRole("textbox", { name: "Write a reply" })).not.toHaveAttribute("data-mentions-above");
  });

  it("shows @ember typing as it answers in the thread, until its reply comes, but not who types in the room", async () => {
    const { receive } = showThread();
    receive({ type: "thread.opened", parentId: "m1", parent, messages: [reply("I do")], hasMore: false });
    await screen.findByRole("textbox", { name: "Write a reply" });
    const typists = () => document.querySelector(".spinner")!.textContent;
    const ember = { id: "ember", name: "Ember" };

    receive({ type: "typing", user: grace, typing: true });
    expect(typists()).toBe("");
    receive({ type: "typing", user: ember, typing: true, threadId: "m1" });
    expect(typists()).toBe("Ember");
    receive({ type: "message.created", message: message("In the cupboard.", { id: "r-ember", creator: ember, parentId: "m1", alsoSent: false }), seq: 3 });
    expect(typists()).toBe("");
  });

  it("pages back to the reply its permalink names, older than the newest, a page at a time", () => {
    const { send, receive } = showThread({ replyId: "r-a" });
    const pagesBack = () => send.mock.calls.flatMap(([frame]) => (frame.type === "thread.before" ? [frame.before] : []));
    receive({ type: "thread.opened", parentId: "m1", parent, messages: [reply("e"), reply("f")], hasMore: true });
    expect(pagesBack()).toEqual(["r-e"]);
    receive({ type: "thread.history", parentId: "m1", before: "r-e", messages: [reply("c"), reply("d")], hasMore: true });
    expect(pagesBack()).toEqual(["r-e", "r-c"]);
    receive({ type: "thread.history", parentId: "m1", before: "r-c", messages: [reply("a"), reply("b")], hasMore: true });
    expect(pagesBack()).toEqual(["r-e", "r-c"]);
    expect(screen.getAllByRole("article").map((article) => article.querySelector(".message-content")!.textContent)).toEqual(["Who has the keys?", "a", "b", "c", "d", "e", "f"]);
  });

  it("says the message is gone, with nothing to reply in, when the room hasn't it", () => {
    const { receive } = showThread();
    receive({ type: "thread.opened", parentId: "m1", parent: null, messages: [], hasMore: false });
    expect(screen.getByText("This message no longer exists.")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Write a reply" })).not.toBeInTheDocument();
  });

  it("sends a reply in the thread, and to the room too when asked", async () => {
    const { send, receive, user } = showThread();
    receive({ type: "thread.opened", parentId: "m1", parent, messages: [], hasMore: false });
    const box = await screen.findByRole("textbox", { name: "Write a reply" });
    await user.type(box, "On my way{Enter}");
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "message.create", body: "<p>On my way</p>", parentId: "m1", alsoSend: false }));

    await user.click(screen.getByRole("checkbox", { name: "Also send to #general" }));
    await user.type(box, "Found them{Enter}");
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "message.create", body: "<p>Found them</p>", parentId: "m1", alsoSend: true }));
  });

  it("gives a reply the room won't take for what it says back to the composer, ticked to go to the room too as it was, saying why", async () => {
    const { send, receive, user } = showThread();
    receive({ type: "thread.opened", parent, parentId: "m1", messages: [], hasMore: false });
    const box = await screen.findByRole("textbox", { name: "Write a reply" });
    await user.click(screen.getByRole("checkbox", { name: "Also send to #general" }));
    await user.type(box, "Oh fudge{Enter}");
    const { clientMessageId } = send.mock.lastCall![0] as Extract<ClientFrame, { type: "message.create" }>;
    const why = "This community doesn't allow one of these words.";

    receive({ type: "error", message: why, clientMessageId, failed: "message.create", rewrite: true });
    expect(box).toHaveValue("Oh fudge");
    expect(screen.getByRole("checkbox", { name: "Also send to #general" })).toBeChecked();
    expect(screen.getAllByRole("alert").map((alert) => alert.textContent)).toEqual([why]);
    expect(screen.getAllByRole("article")).toHaveLength(1);
    expect(screen.queryByText("Not sent")).toBeNull();
  });

  it("leaves a reply the room won't take for what it says as not sent, with why, once another is being written", async () => {
    const { send, receive, user } = showThread();
    receive({ type: "thread.opened", parent, parentId: "m1", messages: [], hasMore: false });
    const box = await screen.findByRole("textbox", { name: "Write a reply" });
    await user.type(box, "Oh fudge{Enter}");
    const { clientMessageId } = send.mock.lastCall![0] as Extract<ClientFrame, { type: "message.create" }>;
    await user.type(box, "Sorry");

    receive({ type: "error", message: "This community doesn't allow one of these words.", clientMessageId, failed: "message.create", rewrite: true });
    expect(box).toHaveValue("Sorry");
    expect(screen.getByText("Not sent")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("This community doesn't allow one of these words.");
  });

  it("says the room was deleted in place of the composer", () => {
    const { receive } = showThread({ deleted: true });
    receive({ type: "thread.opened", parentId: "m1", parent, messages: [], hasMore: false });
    expect(screen.getByRole("alert")).toHaveTextContent("This room was deleted.");
    expect(screen.queryByRole("textbox", { name: "Write a reply" })).not.toBeInTheDocument();
  });

  it("renders NewSeparator before unreadMessageId from thread.opened and keeps it as a bookmark across reconnects", () => {
    const { receive } = showThread();
    const r1 = message("Earlier", { id: "r1", creator: grace, parentId: "m1", alsoSent: false, createdAt: "2026-10-12T10:01:00.000Z" });
    const r2 = message("Unread reply", { id: "r2", creator: grace, parentId: "m1", alsoSent: false, createdAt: "2026-10-12T10:05:00.000Z" });
    receive({
      type: "thread.opened",
      parentId: "m1",
      parent,
      messages: [r1, r2],
      hasMore: false,
      following: true,
      unreadAt: r2.createdAt,
      unreadMessageId: r2.id,
    });
    const separator = screen.getByRole("separator", { name: "New messages" });
    expect(separator.closest("[data-message-id]")).toHaveAttribute("data-message-id", "r2");

    // Reconnect sends thread.opened without unread info (since opening marked it read); bookmark stays visible.
    receive({
      type: "thread.opened",
      parentId: "m1",
      parent,
      messages: [r1, r2],
      hasMore: false,
      following: true,
      unreadAt: null,
      unreadMessageId: null,
    });
    expect(screen.getByRole("separator", { name: "New messages" }).closest("[data-message-id]")).toHaveAttribute("data-message-id", "r2");
  });

  it("toggles follow state from the header Thread options menu and re-follows when replying", async () => {
    const calls: Array<{ url: string; method?: string; body: unknown }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: String(input), method: init?.method, body });
      return Response.json(body);
    });

    const { receive, user } = showThread();
    receive({ type: "thread.opened", parentId: "m1", parent, messages: [reply("I do")], hasMore: false, following: true });

    const options = screen.getByRole("button", { name: "Thread options" });
    await user.click(options);
    await user.click(await screen.findByRole("menuitem", { name: "Turn off notifications for replies" }));
    expect(calls).toEqual([{ url: "/api/rooms/general/threads/m1/follow", method: "PUT", body: { following: false } }]);

    await user.click(options);
    expect(await screen.findByRole("menuitem", { name: "Get notified about new replies" })).toBeInTheDocument();
    await user.keyboard("{Escape}");

    // Unconfirmed reply does not prematurely flip follow state (e.g. if rejected); confirming via message.created re-follows.
    const box = await screen.findByRole("textbox", { name: "Write a reply" });
    await user.type(box, "Back in{Enter}");
    await user.click(options);
    expect(await screen.findByRole("menuitem", { name: "Get notified about new replies" })).toBeInTheDocument();
    await user.keyboard("{Escape}");

    receive({ type: "message.created", seq: 1, message: message("Back in", { id: "r-back", creator: ada, parentId: "m1", alsoSent: false }) });
    await user.click(options);
    expect(await screen.findByRole("menuitem", { name: "Turn off notifications for replies" })).toBeInTheDocument();
    vi.restoreAllMocks();
  });

  it("keeps a follow change heard while its own toggle was saved, which is newer than the toggle's answer", async () => {
    let answer!: (response: Response) => void;
    vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const bus = threadFollowBus();
    const heard = vi.fn();
    bus.listen(heard);
    const room = roomFrames();
    render(
      <ThreadFollowBusContext value={bus}>
        <ThreadPanel room={general} name="general" me={ada} parentId="m1" frames={room.frames} status="open" offline={false} deleted={false} roomNotice={null} onDismissRoomNotice={() => {}} />
      </ThreadFollowBusContext>,
    );
    const user = userEvent.setup();
    room.receive({ type: "thread.opened", parentId: "m1", parent, messages: [reply("I do")], hasMore: false, following: true });

    const options = screen.getByRole("button", { name: "Thread options" });
    await user.click(options);
    await user.click(await screen.findByRole("menuitem", { name: "Turn off notifications for replies" }));
    // Another tab follows it again, which the workspace's socket tells of before this answer comes.
    act(() => bus.hear({ roomId: "general", threadId: "m1", following: true }));
    await act(async () => answer(Response.json({ following: false })));

    await user.click(options);
    expect(await screen.findByRole("menuitem", { name: "Turn off notifications for replies" })).toBeInTheDocument();
    expect(heard).toHaveBeenCalledExactlyOnceWith({ roomId: "general", threadId: "m1", following: true });
    vi.restoreAllMocks();
  });
});
