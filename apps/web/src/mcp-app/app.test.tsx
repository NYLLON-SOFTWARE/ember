import type { Message, RoomId, Sidebar, UserId } from "@ember/protocol";
import type { OpenEmberArgs, OutsideAppSession, OutsideScope } from "@ember/protocol/outside";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EmberMcpApp } from "./app";
import type { EmberViewActions, HostViewContext, McpAppHost } from "./host";

const GENERAL_ID = "room-general" as RoomId;
const SECRET_ID = "room-secret" as RoomId;
const DM_ID = "room-dm" as RoomId;
const ADA_ID = "user-ada" as UserId;
const GRACE_ID = "user-grace" as UserId;

function makeSidebar(includePrivate: boolean): Sidebar {
  return {
    rooms: [
      { id: GENERAL_ID, kind: "open", name: "general", icon: null, unread: false, involvement: "mentions" },
      ...(includePrivate
        ? [
            { id: SECRET_ID, kind: "closed" as const, name: "roadmap", icon: null, unread: true, mentionCount: 1, involvement: "everything" as const },
            {
              id: DM_ID,
              kind: "direct" as const,
              members: [
                { id: ADA_ID, name: "Ada Lovelace" },
                { id: GRACE_ID, name: "Grace Hopper" },
              ],
              unread: false,
              activeAt: "2026-12-09T12:00:00.000Z",
              involvement: "everything" as const,
            },
          ]
        : []),
    ],
    favorites: { rooms: [], version: 1 },
    sharedOrder: [],
    invitation: null,
    huddles: {
      [GENERAL_ID]: { startedAt: "2026-12-09T12:00:00.000Z", userIds: [ADA_ID, GRACE_ID] },
    },
    blocks: { userIds: [], version: 1 },
  };
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg-1",
    roomId: GENERAL_ID,
    creator: { id: ADA_ID, name: "Ada Lovelace" },
    body: "<p>Hello from Ember</p>",
    plainText: "Hello from Ember",
    createdAt: "2026-12-09T12:01:00.000Z",
    updatedAt: "2026-12-09T12:01:00.000Z",
    editedAt: null,
    clientMessageId: "c-1",
    boosts: [],
    mentions: [],
    ...overrides,
  };
}

function createFakeHost(
  scopes: OutsideScope[],
  options: {
    revoked?: boolean;
    onCallTool?: (name: string, args: Record<string, unknown>) => Promise<unknown> | unknown;
  } = {},
) {
  let viewActions: EmberViewActions | null = null;
  let contextListener: ((ctx: HostViewContext) => void) | null = null;
  let hintListener: ((hint: OpenEmberArgs) => void) | null = null;
  let connected = false;
  const sentMessages: string[] = [];
  const openedLinks: string[] = [];
  const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const sidebar = makeSidebar(scopes.includes("private"));

  const session: OutsideAppSession = {
    token: "signed.token",
    expiresAt: Date.now() + 15 * 60_000,
    apiOrigin: "https://ember.example",
    wsOrigin: "wss://ember.example",
    scopes,
    me: { id: GRACE_ID, name: "Grace Hopper", avatarUrl: "", role: "member" },
    workspaceName: "Acme Chat",
  };

  const host: McpAppHost = {
    connect: vi.fn(async () => {
      // Mirrors the real `@modelcontextprotocol/ext-apps` SDK App, which throws on a second connect().
      if (connected) throw new Error("App is already connected. Call close() before connecting again.");
      connected = true;
      return {
        theme: "light" as const,
        displayMode: "inline" as const,
        availableDisplayModes: ["inline" as const, "fullscreen" as const],
        safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
      };
    }),
    callTool: async <T,>(name: string, args: Record<string, unknown>): Promise<T> => {
      toolCalls.push({ name, args });
      if (options.onCallTool) {
        const custom = await options.onCallTool(name, args);
        if (custom !== undefined) return custom as T;
      }
      if (name === "ember_app_session") {
        if (options.revoked) throw new Error("This connection is no longer active.");
        return session as T;
      }
      if (name === "ember_app_bootstrap") {
        return { workspaceName: "Acme Chat", me: { id: GRACE_ID, name: "Grace Hopper", administrator: false }, scopes, sidebar } as T;
      }
      if (name === "ember_app_poll_room") {
        return { room: sidebar.rooms[0], messages: [makeMessage()], hasMore: false, hasNewer: false } as T;
      }
      if (name === "ember_app_mark_read") {
        return { ok: true } as T;
      }
      if (name === "read_thread") {
        return {
          message: { id: String(args.message_id), at: "2026-12-09T12:01:00.000Z", from: "Ada Lovelace", text: "Original thread parent" },
          replies: [],
        } as T;
      }
      if (name === "send_message") {
        return { room: { id: args.room_id }, message: { id: "msg-sent" } } as T;
      }
      return {} as T;
    },
    sendMessage: vi.fn(async (text: string) => {
      sentMessages.push(text);
    }),
    openLink: vi.fn(async (url: string) => {
      openedLinks.push(url);
    }),
    requestDisplayMode: vi.fn(async (mode: "inline" | "fullscreen") => mode),
    onContextChange: (listener) => {
      contextListener = listener;
      return () => {
        contextListener = null;
      };
    },
    onLaunchHint: (listener) => {
      hintListener = listener;
      return () => {
        hintListener = null;
      };
    },
    onTeardown: () => () => {},
    setViewActions: (actions) => {
      viewActions = actions;
    },
  };

  return {
    host,
    sidebar,
    sentMessages,
    openedLinks,
    toolCalls,
    getViewActions: () => viewActions,
    emitContext: (ctx: HostViewContext) => contextListener?.(ctx),
    emitHint: (hint: OpenEmberArgs) => hintListener?.(hint),
  };
}

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readyState = MockWebSocket.CONNECTING;
  readonly sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {
    MockWebSocket.instances.push(this);
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  receive(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  send(data: string) {
    this.sent.push(data);
  }

  close(code = 1000, reason = "") {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }
}

describe("EmberMcpApp", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    MockWebSocket.instances = [];
    vi.restoreAllMocks();
  });

  it("shows missing-private nudge and read-only banner when only read scope is granted and connects host only once", async () => {
    const fake = createFakeHost(["read"]);
    render(<EmberMcpApp host={fake.host} forcePolling />);

    await waitFor(() => expect(screen.getByText("Hello from Ember")).toBeInTheDocument());
    expect(fake.host.connect).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Private rooms and DMs aren't connected/i)).toBeInTheDocument();
    expect(screen.getByText(/Read-only connection/i)).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/Message #general/i)).not.toBeInTheDocument();
  });

  it("shows private rooms, DMs, active Hang hand-off link, and Ask Claude button when full scopes are granted", async () => {
    const fake = createFakeHost(["read", "write", "private"]);
    render(<EmberMcpApp host={fake.host} forcePolling />);

    await waitFor(() => expect(screen.getByText("Hello from Ember")).toBeInTheDocument());
    expect(screen.queryByText(/Private rooms and DMs aren't connected/i)).not.toBeInTheDocument();
    expect(screen.getByText("roadmap")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Ada Lovelace" })).toBeInTheDocument();

    // Active Hang banner hands off to full Ember via ui/open-link.
    fireEvent.click(screen.getByRole("button", { name: /Open Hang in Ember/i }));
    expect(fake.openedLinks).toEqual([`https://ember.example/rooms/${GENERAL_ID}`]);

    // Ask Claude button sends context prompt via ui/message.
    fireEvent.click(screen.getByRole("button", { name: "Ask Claude" }));
    expect(fake.sentMessages[0]).toContain(GENERAL_ID);
  });

  it("prefills composer on draft_message without ever auto-sending", async () => {
    const fake = createFakeHost(["read", "write", "private"]);
    render(<EmberMcpApp host={fake.host} forcePolling />);

    await waitFor(() => expect(screen.getByPlaceholderText(/Message #general/i)).toBeInTheDocument());

    act(() => {
      fake.getViewActions()!.draftMessage(GENERAL_ID, "Looks great, let's ship it!");
    });

    expect(screen.getByText(/Drafted by Claude — review before sending/i)).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/Message #general/i)).toHaveValue("Looks great, let's ship it!");
    // Never auto-sends: send_message tool has NOT been called.
    expect(fake.toolCalls.some((c) => c.name === "send_message")).toBe(false);

    // Clicking Send explicitly dispatches the message.
    fireEvent.click(screen.getByRole("button", { name: /Send message/i }));
    await waitFor(() => expect(fake.toolCalls.some((c) => c.name === "send_message")).toBe(true));
  });

  it("isolates thread drafts per thread so closing thread A does not carry its draft into thread B", async () => {
    const fake = createFakeHost(["read", "write", "private"]);
    render(<EmberMcpApp host={fake.host} forcePolling />);

    await waitFor(() => expect(screen.getByPlaceholderText(/Message #general/i)).toBeInTheDocument());

    act(() => {
      fake.getViewActions()!.openThread(GENERAL_ID, "msg-a");
    });
    const threadBoxA = await screen.findByPlaceholderText(/Reply in thread/i);
    fireEvent.change(threadBoxA, { target: { value: "Private note for A" } });
    expect(threadBoxA).toHaveValue("Private note for A");

    act(() => {
      fake.getViewActions()!.openThread(GENERAL_ID, "msg-b");
    });
    expect(await screen.findByPlaceholderText(/Reply in thread/i)).toHaveValue("");

    act(() => {
      fake.getViewActions()!.openThread(GENERAL_ID, "msg-a");
    });
    expect(await screen.findByPlaceholderText(/Reply in thread/i)).toHaveValue("Private note for A");
  });

  it("guards polling sends against double-submit, preserves newer text typed in flight, and ignores post-send refresh failures", async () => {
    let resolveSend!: () => void;
    let pollAfterSend = false;
    const fake = createFakeHost(["read", "write", "private"], {
      onCallTool: (name) => {
        if (name === "send_message") {
          pollAfterSend = true;
          return new Promise((resolve) => {
            resolveSend = () => resolve({ room: { id: GENERAL_ID }, message: { id: "msg-sent" } });
          });
        }
        if (name === "ember_app_poll_room" && pollAfterSend) {
          return Promise.reject(new Error("Transient poll hiccup"));
        }
        return undefined;
      },
    });
    render(<EmberMcpApp host={fake.host} forcePolling />);

    const composer = await screen.findByPlaceholderText(/Message #general/i);
    fireEvent.change(composer, { target: { value: "First draft" } });

    const sendBtn = screen.getByRole("button", { name: "Send message" });
    fireEvent.click(sendBtn);
    fireEvent.click(sendBtn);
    expect(fake.toolCalls.filter((c) => c.name === "send_message")).toHaveLength(1);

    // User starts typing a newer message while the first send is still in flight.
    fireEvent.change(composer, { target: { value: "Follow-up draft" } });
    await act(async () => {
      resolveSend();
    });

    // Newer text is preserved and the post-send poll failure does NOT show a send error banner.
    await waitFor(() => expect(sendBtn).not.toBeDisabled());
    expect(composer).toHaveValue("Follow-up draft");
    expect(screen.queryByText(/Transient poll hiccup/i)).not.toBeInTheDocument();
  });

  it("recovers Load older button on failure and keeps loaded older messages when polling refreshes", async () => {
    let failBefore = true;
    const olderMsg = makeMessage({ id: "msg-0", body: "<p>Older history</p>", plainText: "Older history" });
    const newestMsg = makeMessage({ id: "msg-1", body: "<p>Newest message</p>", plainText: "Newest message" });
    const fake = createFakeHost(["read", "write", "private"], {
      onCallTool: (name, args) => {
        if (name === "ember_app_poll_room") {
          if (args.before) {
            if (failBefore) {
              failBefore = false;
              return Promise.reject(new Error("History unavailable"));
            }
            return { room: fake.sidebar.rooms[0], messages: [olderMsg], hasMore: false, hasNewer: false };
          }
          return { room: fake.sidebar.rooms[0], messages: [newestMsg], hasMore: true, hasNewer: false };
        }
        return undefined;
      },
    });

    render(<EmberMcpApp host={fake.host} forcePolling />);
    await waitFor(() => expect(screen.getByText("Newest message")).toBeInTheDocument());

    const loadOlderBtn = screen.getByRole("button", { name: "Load older messages" });
    fireEvent.click(loadOlderBtn);
    await waitFor(() => expect(screen.getByText("History unavailable")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Load older messages" })).not.toBeDisabled();

    // Retry succeeds and prepends older history without scrolling back to bottom.
    const scrollSpy = Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    scrollSpy.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Load older messages" }));
    await waitFor(() => expect(screen.getByText("Older history")).toBeInTheDocument());
    expect(scrollSpy).not.toHaveBeenCalled();

    // Sending a message triggers a polling refresh that merges updates without wiping `Older history`.
    const composer = screen.getByPlaceholderText(/Message #general/i);
    fireEvent.change(composer, { target: { value: "New ping" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(composer).toHaveValue(""));
    expect(screen.getByText("Older history")).toBeInTheDocument();
  });

  it("handles realtime thread filtering, thread.open parent + pagination, blocked-word draft recovery, and workspace reconnect refresh", async () => {
    const fake = createFakeHost(["read", "write", "private"]);
    const originalWs = globalThis.WebSocket;
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;

    let sidebarFetches = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/sidebar")) {
        sidebarFetches++;
        return new Response(JSON.stringify(fake.sidebar), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.includes("/directory")) {
        return new Response(JSON.stringify({ users: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(null, { status: 204 });
    });

    try {
      render(<EmberMcpApp host={fake.host} />);
      await waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(2));
      expect(fake.host.connect).toHaveBeenCalledTimes(1);

      const wsWorkspace = MockWebSocket.instances.find((s) => s.url.includes("/api/outside-app/socket"))!;
      const wsRoom = MockWebSocket.instances.find((s) => s.url.includes(`/rooms/${GENERAL_ID}/socket`))!;

      act(() => {
        wsWorkspace.open();
        wsWorkspace.receive({ type: "welcome" });
        wsRoom.open();
        wsRoom.receive({
          type: "welcome",
          messages: [makeMessage({ id: "msg-1", body: "<p>Main msg</p>", plainText: "Main msg" })],
          hasMore: false,
          hasNewer: false,
          around: null,
          seq: 1,
          you: { id: GRACE_ID, name: "Grace Hopper" },
          present: [],
        });
      });

      await waitFor(() => expect(screen.getByText("Main msg")).toBeInTheDocument());
      const fetchesAfterBoot = sidebarFetches;

      // Opening an older thread not present in the room timeline sends `thread.open` and receives parent + pagination.
      act(() => {
        fake.getViewActions()!.openThread(GENERAL_ID, "old-parent");
      });
      await waitFor(() => expect(wsRoom.sent.some((raw) => JSON.parse(raw).type === "thread.open")).toBe(true));

      act(() => {
        wsRoom.receive({
          type: "thread.opened",
          parentId: "old-parent",
          parent: makeMessage({ id: "old-parent", body: "<p>Older parent context</p>", plainText: "Older parent context" }),
          messages: [makeMessage({ id: "reply-2", parentId: "old-parent", body: "<p>Reply in A</p>", plainText: "Reply in A" })],
          hasMore: true,
        });
      });

      await waitFor(() => expect(screen.getByText("Older parent context")).toBeInTheDocument());
      expect(screen.getByText("Reply in A")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Load older replies" })).toBeInTheDocument();

      // A thread-only reply to thread B must NOT appear in the main timeline OR in thread A's drawer.
      act(() => {
        wsRoom.receive({
          type: "message.created",
          seq: 2,
          message: makeMessage({ id: "reply-other", parentId: "other-thread", body: "<p>Secret reply in B</p>", plainText: "Secret reply in B" }),
        });
      });
      expect(screen.queryByText("Secret reply in B")).not.toBeInTheDocument();

      // Live send creates an optimistic message; server refusal restores the draft and shows the error banner.
      const composer = screen.getByPlaceholderText(/Message #general/i);
      fireEvent.change(composer, { target: { value: "forbidden phrase" } });
      fireEvent.click(screen.getAllByRole("button", { name: "Send message" })[0]!);
      const sentCreate = JSON.parse(wsRoom.sent.at(-1)!) as { type: string; clientMessageId: string };
      expect(sentCreate.type).toBe("message.create");

      act(() => {
        wsRoom.receive({
          type: "error",
          message: "Blocked word detected",
          clientMessageId: sentCreate.clientMessageId,
          failed: "message.create",
          rewrite: true,
        });
      });
      await waitFor(() => expect(screen.getByText("Blocked word detected")).toBeInTheDocument());
      expect(composer).toHaveValue("forbidden phrase");

      // Reconnecting workspace WS (a second `welcome`) reloads sidebar and directory.
      act(() => {
        wsWorkspace.receive({ type: "welcome" });
      });
      await waitFor(() => expect(sidebarFetches).toBeGreaterThan(fetchesAfterBoot));
    } finally {
      fetchSpy.mockRestore();
      globalThis.WebSocket = originalWs;
    }
  });

  it("ignores IME composition Enter, clears stale thread on top-level search hit, resets on polling gaps, and cancels stale post-send thread refresh", async () => {
    let pollCount = 0;
    let resolveDelayedThreadA!: (value: unknown) => void;
    let readThreadACalls = 0;
    const fake = createFakeHost(["read", "write", "private"], {
      onCallTool: (name, args) => {
        if (name === "ember_app_poll_room") {
          pollCount++;
          if (pollCount === 1) {
            return { room: fake.sidebar.rooms[0], messages: [makeMessage({ id: "m010", body: "<p>Old message</p>", plainText: "Old message" })], hasMore: false, hasNewer: false };
          }
          // Non-overlapping newer page (gap between m010 and m090 with hasMore: true) -> resets instead of stitching gap.
          return { room: fake.sidebar.rooms[0], messages: [makeMessage({ id: "m090", body: "<p>Latest after gap</p>", plainText: "Latest after gap" })], hasMore: true, hasNewer: false };
        }
        if (name === "read_thread") {
          if (args.message_id === "thread-a") {
            readThreadACalls++;
            if (readThreadACalls === 2) {
              return new Promise((resolve) => {
                resolveDelayedThreadA = resolve;
              });
            }
            return { message: { id: "thread-a", at: "2026-12-09T12:00:00.000Z", from: "Ada", text: "Parent A" }, replies: [] };
          }
          return { message: { id: "thread-b", at: "2026-12-09T12:00:00.000Z", from: "Ada", text: "Parent B" }, replies: [] };
        }
        if (name === "search_messages") {
          return {
            matches: [
              { room: { id: GENERAL_ID, kind: "open", name: "general" }, id: "m090", at: "2026-12-09T12:05:00.000Z", from: "Ada", text: "Top level hit" },
            ],
          };
        }
        return undefined;
      },
    });

    render(<EmberMcpApp host={fake.host} forcePolling />);
    const composer = await screen.findByPlaceholderText(/Message #general/i);
    // The composer can show before the first poll's page lands.
    expect(await screen.findByText("Old message")).toBeInTheDocument();

    // IME composition Enter must not submit.
    fireEvent.change(composer, { target: { value: "にほんご" } });
    fireEvent.keyDown(composer, { key: "Enter", keyCode: 229, isComposing: true });
    expect(fake.toolCalls.filter((c) => c.name === "send_message")).toHaveLength(0);

    // Open thread A, send a reply, then switch to thread B before thread A's post-send refresh resolves.
    act(() => {
      fake.getViewActions()!.openThread(GENERAL_ID, "thread-a");
    });
    await waitFor(() => expect(screen.getByText("Parent A")).toBeInTheDocument());
    const threadComposer = screen.getByPlaceholderText(/Reply in thread/i);
    fireEvent.change(threadComposer, { target: { value: "Reply to A" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Send message" })[1]!);

    // Non-overlapping poll refresh replaces `Old message` with `Latest after gap` (no silent gap stitched).
    await waitFor(() => expect(screen.getByText("Latest after gap")).toBeInTheDocument());
    expect(screen.queryByText("Old message")).not.toBeInTheDocument();

    // Switch to thread B while thread A's post-send `read_thread` is still pending, then resolve A's stale refresh.
    await waitFor(() => expect(resolveDelayedThreadA).toBeDefined());
    act(() => {
      fake.getViewActions()!.openThread(GENERAL_ID, "thread-b");
    });
    await waitFor(() => expect(screen.getByText("Parent B")).toBeInTheDocument());
    await act(async () => {
      resolveDelayedThreadA({
        message: { id: "thread-a", at: "2026-12-09T12:00:00.000Z", from: "Ada", text: "Stale Parent A" },
        replies: [{ id: "r-stale", at: "2026-12-09T12:02:00.000Z", from: "Grace", text: "Stale Reply A" }],
      });
    });
    expect(screen.getByText("Parent B")).toBeInTheDocument();
    expect(screen.queryByText("Stale Reply A")).not.toBeInTheDocument();

    // Selecting a top-level search hit closes the previously open thread drawer.
    act(() => {
      fake.getViewActions()!.searchView("hit");
    });
    const hitButton = await screen.findByRole("button", { name: /Top level hit/i });
    fireEvent.click(hitButton);
    expect(screen.queryByRole("complementary", { name: "Thread" })).not.toBeInTheDocument();
  });

  it("hides inline edit for rich-text messages, offers Jump to newest when hasNewer is true, and syncs presence.visible", async () => {
    const fake = createFakeHost(["read", "write", "private"]);
    const originalWs = globalThis.WebSocket;
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/sidebar")) return new Response(JSON.stringify(fake.sidebar), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url.includes("/directory")) return new Response(JSON.stringify({ users: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      return new Response(null, { status: 204 });
    });

    try {
      render(<EmberMcpApp host={fake.host} />);
      await waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(2));

      const wsWorkspace = MockWebSocket.instances.find((s) => s.url.includes("/api/outside-app/socket"))!;
      const wsRoom = MockWebSocket.instances.find((s) => s.url.includes(`/rooms/${GENERAL_ID}/socket`))!;

      act(() => {
        wsWorkspace.open();
        wsWorkspace.receive({ type: "welcome" });
        wsRoom.open();
        wsRoom.receive({
          type: "welcome",
          messages: [
            makeMessage({ id: "m-plain", creator: { id: GRACE_ID, name: "Grace Hopper" }, body: "<p>Plain text</p>", plainText: "Plain text" }),
            makeMessage({
              id: "m-rich",
              creator: { id: GRACE_ID, name: "Grace Hopper" },
              body: '<p>See <a href="https://example.com">docs</a></p>',
              plainText: "See docs",
            }),
          ],
          hasMore: true,
          hasNewer: true,
          around: null,
          seq: 1,
          you: { id: GRACE_ID, name: "Grace Hopper" },
          present: [],
        });
      });

      await waitFor(() => expect(screen.getByText("Plain text")).toBeInTheDocument());
      // Only the plain-text message gets an inline Edit button; the rich-text message does not.
      expect(screen.getAllByRole("button", { name: "Edit message" })).toHaveLength(1);
      expect(screen.getAllByRole("button", { name: "Delete message" })).toHaveLength(2);

      // Jump to newest button sends `history.around` to return to live arrivals.
      fireEvent.click(screen.getByRole("button", { name: "Jump to newest messages" }));
      expect(wsRoom.sent.some((raw) => JSON.parse(raw).type === "history.around")).toBe(true);

      // Visibility changes broadcast `presence.visible` to both Workspace and ChatRoom sockets.
      const prevVis = Object.getOwnPropertyDescriptor(document, "visibilityState");
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      try {
        document.dispatchEvent(new Event("visibilitychange"));
        expect(wsRoom.sent.some((raw) => raw === JSON.stringify({ type: "presence.visible", visible: false }))).toBe(true);
        expect(wsWorkspace.sent.some((raw) => raw === JSON.stringify({ type: "presence.visible", visible: false }))).toBe(true);
      } finally {
        if (prevVis) Object.defineProperty(document, "visibilityState", prevVis);
        else Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
      }
    } finally {
      fetchSpy.mockRestore();
      globalThis.WebSocket = originalWs;
    }
  });

  it("shows a clean disconnected screen when the connection is revoked", async () => {
    const fake = createFakeHost(["read"], { revoked: true });
    render(<EmberMcpApp host={fake.host} forcePolling />);

    await waitFor(() => expect(screen.getByText(/Ember connection ended/i)).toBeInTheDocument());
  });
});
