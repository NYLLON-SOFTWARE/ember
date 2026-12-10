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

function createFakeHost(scopes: OutsideScope[], options: { revoked?: boolean } = {}) {
  let viewActions: EmberViewActions | null = null;
  let contextListener: ((ctx: HostViewContext) => void) | null = null;
  let hintListener: ((hint: OpenEmberArgs) => void) | null = null;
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
    connect: vi.fn(async () => ({
      theme: "light" as const,
      displayMode: "inline" as const,
      availableDisplayModes: ["inline" as const, "fullscreen" as const],
      safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
    })),
    callTool: async <T,>(name: string, args: Record<string, unknown>): Promise<T> => {
      toolCalls.push({ name, args });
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
    sentMessages,
    openedLinks,
    toolCalls,
    getViewActions: () => viewActions,
    emitContext: (ctx: HostViewContext) => contextListener?.(ctx),
    emitHint: (hint: OpenEmberArgs) => hintListener?.(hint),
  };
}

describe("EmberMcpApp", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
  });

  it("shows missing-private nudge and read-only banner when only read scope is granted", async () => {
    const fake = createFakeHost(["read"]);
    render(<EmberMcpApp host={fake.host} forcePolling />);

    await waitFor(() => expect(screen.getByText("Hello from Ember")).toBeInTheDocument());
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

  it("shows a clean disconnected screen when the connection is revoked", async () => {
    const fake = createFakeHost(["read"], { revoked: true });
    render(<EmberMcpApp host={fake.host} forcePolling />);

    await waitFor(() => expect(screen.getByText(/Ember connection ended/i)).toBeInTheDocument());
  });
});
