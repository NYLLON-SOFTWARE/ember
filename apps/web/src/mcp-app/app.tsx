import {
  CloseCode,
  HISTORY_PAGE_SIZE,
  parseServerFrame,
  type ClientFrame,
  type DirectoryUser,
  type Message,
  type Room,
  type RoomId,
  type Sidebar,
  type SidebarRoom,
  type UserId,
  type WorkspaceClientFrame,
  type WorkspaceServerFrame,
} from "@ember/protocol";
import type { LiveHang } from "@ember/protocol/hangs";
import type { OpenEmberArgs, OutsideAppSession } from "@ember/protocol/outside";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  ChatBubbleEmpty,
  ChatLines,
  Collapse,
  EditPencil,
  Expand,
  Hashtag,
  Headset,
  Lock,
  Menu,
  RefreshDouble,
  Search,
  Send,
  ShareIos,
  Sparks,
  Trash,
  WarningTriangle,
  WifiWarning,
  Xmark,
} from "@/components/icons/iconoir";
import { reconnectingSocket, type ReconnectingSocket } from "@/lib/reconnecting-socket";
import { initialRoomState, roomReducer } from "@/lib/room-state";
import { cn } from "@/lib/utils";
import {
  clearAvatarCache,
  fallbackBootstrap,
  fallbackMarkRead,
  fallbackPollRoom,
  fallbackSendMessage,
  fallbackToggleBoost,
  fetchOutsideDirectory,
  fetchOutsideSidebar,
  fetchOutsideThreadReplies,
  markOutsideRoomRead,
  markOutsideThreadRead,
  OutsideApiError,
  outsideRoomSocketUrl,
  outsideSocketProtocols,
  outsideWorkspaceSocketUrl,
  searchOutsideMessages,
  TOKEN_REFRESH_LEAD_MS,
  useOutsideAvatar,
  type OutsideSearchHit,
} from "./client";
import { createMcpAppHost, type HostViewContext, type McpAppHost } from "./host";
import { McpMessageContent, plainTextToMessageHtml } from "./rich-text";

const QUICK_REACTIONS = ["👍", "❤️", "🎉", "😂", "👀"] as const;
const FALLBACK_POLL_MS = 3_000;
const TYPING_EXPIRE_MS = 5_000;

type TransportMode = "connecting" | "realtime" | "polling" | "revoked" | "error";

interface DraftState {
  text: string;
  fromClaude: boolean;
}

/** Human-readable name for a shared room or direct message. */
function roomDisplayName(room: Room, meId: UserId | null): string {
  if (room.kind !== "direct") return room.name;
  const others = meId ? room.members.filter((m) => m.id !== meId) : room.members;
  return (others.length > 0 ? others : room.members).map((m) => m.name).join(", ");
}

function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function parseWorkspaceFrame(raw: string): WorkspaceServerFrame | null {
  try {
    const parsed = JSON.parse(raw) as { type?: unknown };
    return parsed && typeof parsed === "object" && typeof parsed.type === "string" ? (parsed as WorkspaceServerFrame) : null;
  } catch {
    return null;
  }
}

function applyWorkspaceFrame(sidebar: Sidebar, frame: WorkspaceServerFrame): Sidebar {
  switch (frame.type) {
    case "room.saved": {
      const idx = sidebar.rooms.findIndex((r) => r.id === frame.room.id);
      const existing = idx >= 0 ? sidebar.rooms[idx]! : null;
      const updated: SidebarRoom = existing
        ? ({ ...existing, ...frame.room } as SidebarRoom)
        : ({ ...frame.room, unread: false, involvement: "mentions" } as SidebarRoom);
      const rooms = idx >= 0 ? sidebar.rooms.map((r, i) => (i === idx ? updated : r)) : [...sidebar.rooms, updated];
      return { ...sidebar, rooms };
    }
    case "room.gone": {
      const huddles = { ...sidebar.huddles };
      delete huddles[frame.roomId];
      return { ...sidebar, rooms: sidebar.rooms.filter((r) => r.id !== frame.roomId), huddles };
    }
    case "room.read":
      return {
        ...sidebar,
        rooms: sidebar.rooms.map((r) =>
          r.id === frame.roomId ? { ...r, unread: false, unreadSince: undefined, unreadCount: undefined, mentionCount: undefined } : r,
        ),
      };
    case "room.unread":
      return {
        ...sidebar,
        rooms: sidebar.rooms.map((r) =>
          r.id === frame.roomId
            ? { ...r, unread: true, unreadSince: frame.at, ...(frame.count !== undefined && { unreadCount: frame.count }), ...(frame.mentions !== undefined && { mentionCount: frame.mentions }) }
            : r,
        ),
      };
    case "room.active":
      return {
        ...sidebar,
        rooms: sidebar.rooms.map((r) => (r.id === frame.roomId && r.kind === "direct" ? { ...r, activeAt: frame.at } : r)),
      };
    case "room.huddle": {
      const huddles = { ...sidebar.huddles };
      if (frame.huddle) huddles[frame.roomId] = frame.huddle;
      else delete huddles[frame.roomId];
      return { ...sidebar, huddles };
    }
    default:
      return sidebar;
  }
}

export interface EmberMcpAppProps {
  /** Injectable MCP Apps host (defaults to the real Claude `PostMessageTransport` bridge). */
  host?: McpAppHost;
  /** Disables direct WebSocket connections when testing the Milestone 1 tool-polling fallback. */
  forcePolling?: boolean;
}

export function EmberMcpApp({ host: injectedHost, forcePolling = false }: EmberMcpAppProps) {
  const host = useMemo(() => injectedHost ?? createMcpAppHost(), [injectedHost]);

  const [hostCtx, setHostCtx] = useState<HostViewContext>({
    theme: "light",
    displayMode: "inline",
    availableDisplayModes: ["inline", "fullscreen"],
    safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
  });
  const [mode, setMode] = useState<TransportMode>("connecting");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [session, setSession] = useState<OutsideAppSession | null>(null);
  const [sidebar, setSidebar] = useState<Sidebar | null>(null);
  const [directory, setDirectory] = useState<DirectoryUser[]>([]);
  const [activeRoomId, setActiveRoomId] = useState<RoomId | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  // Active room timeline state (reuses Ember's roomReducer for live WS frames).
  const [roomState, dispatchRoom] = useReducer(roomReducer, initialRoomState);
  const roomSocketRef = useRef<ReconnectingSocket<ClientFrame> | null>(null);
  const workspaceSocketRef = useRef<ReconnectingSocket<WorkspaceClientFrame> | null>(null);
  const sessionRef = useRef<OutsideAppSession | null>(null);
  const activeRoomIdRef = useRef<RoomId | null>(null);
  const pendingLaunchRef = useRef<OpenEmberArgs | null>(null);
  const timelineEndRef = useRef<HTMLDivElement | null>(null);

  // Composer drafts keyed by roomId (and thread draft).
  const [drafts, setDrafts] = useState<Record<string, DraftState>>({});
  const [editingMessage, setEditingMessage] = useState<{ id: string; text: string } | null>(null);

  // Thread pane state.
  const [openThreadId, setOpenThreadId] = useState<string | null>(null);
  const [threadParent, setThreadParent] = useState<Message | null>(null);
  const [threadReplies, setThreadReplies] = useState<Message[]>([]);
  const [threadLoading, setThreadLoading] = useState(false);
  const [threadDraft, setThreadDraft] = useState<DraftState>({ text: "", fromClaude: false });

  // Search pane state.
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchScopeRoomId, setSearchScopeRoomId] = useState<RoomId | undefined>(undefined);
  const [searchResults, setSearchResults] = useState<OutsideSearchHit[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);

  const scopes = session?.scopes ?? [];
  const hasPrivate = scopes.includes("private");
  const canWrite = scopes.includes("write");
  const meId = (session?.me.id as UserId | undefined) ?? null;

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  useEffect(() => {
    activeRoomIdRef.current = activeRoomId;
  }, [activeRoomId]);

  const peopleById = useMemo(() => new Map(directory.map((u) => [u.id, u])), [directory]);
  const roomsById = useMemo(() => new Map((sidebar?.rooms ?? []).map((r) => [r.id, r])), [sidebar]);
  const activeRoom = activeRoomId ? (roomsById.get(activeRoomId) ?? null) : null;
  const activeHang: LiveHang | null = activeRoomId ? (sidebar?.huddles[activeRoomId] ?? null) : null;

  /** Mints or refreshes the short-lived HMAC embed token via the app-only `ember_app_session` tool. */
  const refreshSession = useCallback(async (): Promise<OutsideAppSession | null> => {
    try {
      const next = await host.callTool<OutsideAppSession>("ember_app_session", {});
      sessionRef.current = next;
      setSession(next);
      return next;
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Could not connect to Ember";
      if (/no longer active|unauthorized|revoked/i.test(msg)) {
        setMode("revoked");
      } else {
        setErrorMessage(msg);
        setMode("error");
      }
      return null;
    }
  }, [host]);

  /** Switches cleanly into tool-backed polling mode if direct HTTP/WS is unavailable. */
  const enterPollingMode = useCallback(async () => {
    try {
      const boot = await fallbackBootstrap(host);
      setSidebar(boot.sidebar);
      setSession((prev) =>
        prev ?? {
          token: "",
          expiresAt: Date.now() + 3_600_000,
          apiOrigin: "",
          wsOrigin: "",
          scopes: boot.scopes,
          me: { id: boot.me.id, name: boot.me.name, avatarUrl: "", role: boot.me.administrator ? "administrator" : "member" },
          workspaceName: boot.workspaceName,
        },
      );
      setMode("polling");
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Could not load Ember");
      setMode("error");
    }
  }, [host]);

  /** Runs search against `/api/outside-app/searches` (or `search_messages` in polling fallback). */
  const runSearch = useCallback(
    async (query: string, roomId?: RoomId) => {
      const trimmed = query.trim();
      if (!trimmed) {
        setSearchResults([]);
        return;
      }
      setSearchLoading(true);
      try {
        if (mode === "realtime" && sessionRef.current) {
          const data = await searchOutsideMessages(sessionRef.current, trimmed, roomId);
          setSearchResults(data.matches);
        } else {
          const data = await host.callTool<{
            matches: Array<{ room: { id: RoomId; kind: Room["kind"]; name: string }; id: string; at: string; from: string; text: string; reply_to?: string }>;
          }>("search_messages", { words: trimmed, ...(roomId && { room_id: roomId }) });
          setSearchResults(
            data.matches.map((hit) => ({
              room: hit.room,
              message: {
                id: hit.id,
                roomId: hit.room.id,
                creator: { id: "" as UserId, name: hit.from },
                body: plainTextToMessageHtml(hit.text),
                plainText: hit.text,
                createdAt: hit.at,
                updatedAt: hit.at,
                editedAt: null,
                clientMessageId: hit.id,
                boosts: [],
                mentions: [],
                ...(hit.reply_to && { parentId: hit.reply_to }),
              },
            })),
          );
        }
      } catch {
        setSearchResults([]);
      } finally {
        setSearchLoading(false);
      }
    },
    [host, mode],
  );

  /** Applies launch hints from `open_ember` or client-side tools once sidebar rooms are loaded. */
  const applyLaunchHint = useCallback(
    (hint: OpenEmberArgs, rooms: SidebarRoom[]) => {
      if (hint.room_id && rooms.some((r) => r.id === hint.room_id)) {
        setActiveRoomId(hint.room_id as RoomId);
        if (hint.thread_id) setOpenThreadId(hint.thread_id);
      }
      if (hint.query) {
        setSearchOpen(true);
        setSearchQuery(hint.query);
        setSearchScopeRoomId(hint.room_id as RoomId | undefined);
        void runSearch(hint.query, hint.room_id as RoomId | undefined);
      }
    },
    [runSearch],
  );

  // Initial connection handshake with Claude host + Ember session bootstrap.
  useEffect(() => {
    let disposed = false;

    const stopContext = host.onContextChange((ctx) => setHostCtx(ctx));
    const stopHint = host.onLaunchHint((hint) => {
      pendingLaunchRef.current = hint;
      setSidebar((current) => {
        if (current) applyLaunchHint(hint, current.rooms);
        return current;
      });
    });
    const stopTeardown = host.onTeardown(() => {
      roomSocketRef.current?.close();
      workspaceSocketRef.current?.close();
      clearAvatarCache();
    });

    const boot = async () => {
      try {
        const ctx = await host.connect();
        if (disposed) return;
        setHostCtx(ctx);
        const minted = await refreshSession();
        if (disposed || !minted) return;
        if (forcePolling) {
          await enterPollingMode();
          return;
        }
        try {
          const [loadedSidebar, loadedDirectory] = await Promise.all([fetchOutsideSidebar(minted), fetchOutsideDirectory(minted)]);
          if (disposed) return;
          setSidebar(loadedSidebar);
          setDirectory(loadedDirectory.users);
          setMode("realtime");
        } catch (error) {
          if (disposed) return;
          if (error instanceof OutsideApiError && error.status === 401) {
            setMode("revoked");
            return;
          }
          // Network or host CSP restriction -> gracefully fall back to MCP tool polling.
          await enterPollingMode();
        }
      } catch (error) {
        if (disposed) return;
        setErrorMessage(error instanceof Error ? error.message : "Could not initialize Ember view");
        setMode("error");
      }
    };

    void boot();
    return () => {
      disposed = true;
      stopContext();
      stopHint();
      stopTeardown();
      roomSocketRef.current?.close();
      workspaceSocketRef.current?.close();
      clearAvatarCache();
    };
  }, [applyLaunchHint, enterPollingMode, forcePolling, host, refreshSession]);

  // Select default room once sidebar loads (or honor pending launch hint).
  useEffect(() => {
    if (!sidebar) return;
    if (pendingLaunchRef.current) {
      const hint = pendingLaunchRef.current;
      pendingLaunchRef.current = null;
      applyLaunchHint(hint, sidebar.rooms);
    }
    setActiveRoomId((current) => {
      if (current && sidebar.rooms.some((r) => r.id === current)) return current;
      const firstOpen = sidebar.rooms.find((r) => r.kind === "open") ?? sidebar.rooms[0];
      return firstOpen?.id ?? null;
    });
  }, [applyLaunchHint, sidebar]);

  // Proactive embed token refresh 3 minutes before expiry.
  useEffect(() => {
    if (mode !== "realtime" || !session) return;
    const delay = Math.max(5_000, session.expiresAt - Date.now() - TOKEN_REFRESH_LEAD_MS);
    const timer = setTimeout(() => void refreshSession(), delay);
    return () => clearTimeout(timer);
  }, [mode, refreshSession, session]);

  // Real-time Workspace WebSocket (live rooms, unreads, active hangs, user updates).
  useEffect(() => {
    if (mode !== "realtime" || !sessionRef.current?.wsOrigin) return;
    let refreshing = false;
    const ws = reconnectingSocket<WorkspaceClientFrame>({
      url: () => outsideWorkspaceSocketUrl(sessionRef.current!.wsOrigin, document.visibilityState === "visible"),
      protocols: () => outsideSocketProtocols(sessionRef.current!.token),
      onMessage: (raw) => {
        const frame = parseWorkspaceFrame(raw);
        if (!frame) return;
        if (frame.type === "welcome") {
          ws.connected();
          return;
        }
        if (frame.type === "user.updated") {
          setDirectory((prev) => {
            const exists = prev.some((u) => u.id === frame.user.id);
            return exists ? prev.map((u) => (u.id === frame.user.id ? frame.user : u)) : [...prev, frame.user];
          });
          return;
        }
        if (frame.type === "user.gone") {
          setDirectory((prev) => prev.filter((u) => u.id !== frame.userId));
          return;
        }
        if (frame.type === "rooms.reordered") {
          if (sessionRef.current) void fetchOutsideSidebar(sessionRef.current).then(setSidebar).catch(() => {});
          return;
        }
        setSidebar((prev) => (prev ? applyWorkspaceFrame(prev, frame) : prev));
      },
      onClose: (code, opened) => {
        if (code === CloseCode.Revoked) {
          setMode("revoked");
          return false;
        }
        if (!opened && code === 1006) {
          // Handshake rejected before opening (e.g. host blocked connectDomains) -> fall back to polling.
          void enterPollingMode();
          return false;
        }
        if (code === CloseCode.Reconnect && !refreshing) {
          refreshing = true;
          void refreshSession().then((next) => {
            refreshing = false;
            if (next) ws.retry();
          });
          return false;
        }
        return true;
      },
    });
    workspaceSocketRef.current = ws;
    return () => {
      ws.close();
      if (workspaceSocketRef.current === ws) workspaceSocketRef.current = null;
    };
  }, [enterPollingMode, mode, refreshSession]);

  // Real-time ChatRoom WebSocket for the active room (or polling fallback when in polling mode).
  useEffect(() => {
    if (!activeRoomId) return;
    dispatchRoom({ type: "reset" });
    setEditingMessage(null);

    if (mode === "realtime" && sessionRef.current?.wsOrigin) {
      let latestChange: number | undefined;
      let refreshing = false;
      const roomWs = reconnectingSocket<ClientFrame>({
        url: () => outsideRoomSocketUrl(sessionRef.current!.wsOrigin, activeRoomId, { visible: true, since: latestChange }),
        protocols: () => outsideSocketProtocols(sessionRef.current!.token),
        onConnecting: (status) => dispatchRoom({ type: "status", status }),
        onOffline: (offline) => dispatchRoom({ type: "offline", offline }),
        onMessage: (raw) => {
          const frame = parseServerFrame(raw);
          if (!frame) return;
          if (frame.type === "welcome" || frame.type === "resumed") {
            roomWs.connected();
            latestChange = frame.seq;
            setSidebar((prev) =>
              prev
                ? {
                    ...prev,
                    rooms: prev.rooms.map((r) =>
                      r.id === activeRoomId ? { ...r, unread: false, unreadSince: undefined, unreadCount: undefined, mentionCount: undefined } : r,
                    ),
                  }
                : prev,
            );
          } else if ("seq" in frame && typeof frame.seq === "number") {
            latestChange = frame.seq;
          }
          dispatchRoom({ type: "frame", frame, now: Date.now() });
          // Mirror live thread updates into the open thread drawer.
          if (frame.type === "message.created" && frame.message.parentId) {
            setThreadReplies((prev) => (prev.some((m) => m.id === frame.message.id) ? prev : [...prev, frame.message]));
          } else if (frame.type === "message.updated") {
            setThreadReplies((prev) => prev.map((m) => (m.id === frame.message.id ? frame.message : m)));
            setThreadParent((prev) => (prev?.id === frame.message.id ? frame.message : prev));
          } else if (frame.type === "message.deleted") {
            setThreadReplies((prev) => prev.filter((m) => m.id !== frame.messageId));
          } else if (frame.type === "boost.created") {
            setThreadReplies((prev) => prev.map((m) => (m.id === frame.boost.messageId ? { ...m, boosts: [...m.boosts, frame.boost] } : m)));
            setThreadParent((prev) => (prev?.id === frame.boost.messageId ? { ...prev, boosts: [...prev.boosts, frame.boost] } : prev));
          } else if (frame.type === "boost.deleted") {
            setThreadReplies((prev) => prev.map((m) => (m.id === frame.messageId ? { ...m, boosts: m.boosts.filter((b) => b.id !== frame.boostId) } : m)));
            setThreadParent((prev) => (prev?.id === frame.messageId ? { ...prev, boosts: prev.boosts.filter((b) => b.id !== frame.boostId) } : prev));
          }
        },
        onClose: (code) => {
          if (code === CloseCode.Revoked) {
            setMode("revoked");
            return false;
          }
          if (code === CloseCode.NotFound) {
            dispatchRoom({ type: "status", status: "gone" });
            return false;
          }
          if (code === CloseCode.Reconnect && !refreshing) {
            refreshing = true;
            void refreshSession().then((next) => {
              refreshing = false;
              if (next) roomWs.retry();
            });
            return false;
          }
          return true;
        },
      });
      roomSocketRef.current = roomWs;
      const expireTyping = setInterval(() => dispatchRoom({ type: "expire-typing", before: Date.now() - TYPING_EXPIRE_MS }), 2_000);
      return () => {
        clearInterval(expireTyping);
        roomWs.close();
        if (roomSocketRef.current === roomWs) roomSocketRef.current = null;
      };
    }

    if (mode === "polling") {
      let stopped = false;
      const loadPage = async () => {
        try {
          const page = await fallbackPollRoom(host, activeRoomId);
          if (stopped) return;
          dispatchRoom({
            type: "frame",
            now: Date.now(),
            frame: {
              type: "welcome",
              messages: page.messages,
              hasMore: page.hasMore,
              hasNewer: page.hasNewer,
              around: null,
              seq: 0,
              you: { id: (meId ?? "") as UserId, name: sessionRef.current?.me.name ?? "" },
              present: [],
            },
          });
          void fallbackMarkRead(host, activeRoomId).catch(() => {});
          setSidebar((prev) =>
            prev
              ? {
                  ...prev,
                  rooms: prev.rooms.map((r) =>
                    r.id === activeRoomId ? { ...r, unread: false, unreadSince: undefined, unreadCount: undefined, mentionCount: undefined } : r,
                  ),
                }
              : prev,
          );
        } catch {
          // Keep existing state on transient poll error.
        }
      };
      void loadPage();
      const timer = setInterval(() => {
        if (document.visibilityState === "visible") void loadPage();
      }, FALLBACK_POLL_MS);
      return () => {
        stopped = true;
        clearInterval(timer);
      };
    }
  }, [activeRoomId, host, meId, mode, refreshSession]);

  // Load thread replies whenever a thread drawer is opened.
  useEffect(() => {
    if (!openThreadId || !activeRoomId) {
      setThreadParent(null);
      setThreadReplies([]);
      return;
    }
    const existingParent = roomState.messages.find((m) => m.id === openThreadId) ?? null;
    setThreadParent(existingParent);
    let cancelled = false;
    setThreadLoading(true);
    const load = async () => {
      try {
        if (mode === "realtime" && sessionRef.current) {
          const page = await fetchOutsideThreadReplies(sessionRef.current, activeRoomId, openThreadId);
          if (cancelled) return;
          setThreadReplies(page.messages);
          const lastReply = page.messages.at(-1);
          void markOutsideThreadRead(sessionRef.current, activeRoomId, openThreadId, lastReply?.createdAt).catch(() => {});
        } else {
          const data = await host.callTool<{
            message: { id: string; at: string; from: string; text: string };
            replies: Array<{ id: string; at: string; from: string; text: string }>;
          }>("read_thread", { room_id: activeRoomId, message_id: openThreadId });
          if (cancelled) return;
          const toMessage = (m: { id: string; at: string; from: string; text: string }, parentId?: string): Message => ({
            id: m.id,
            roomId: activeRoomId,
            creator: { id: "" as UserId, name: m.from },
            body: plainTextToMessageHtml(m.text),
            plainText: m.text,
            createdAt: m.at,
            updatedAt: m.at,
            editedAt: null,
            clientMessageId: m.id,
            boosts: [],
            mentions: [],
            ...(parentId && { parentId }),
          });
          setThreadParent(existingParent ?? toMessage(data.message));
          setThreadReplies(data.replies.map((r) => toMessage(r, openThreadId)));
        }
      } catch {
        if (!cancelled) setThreadReplies([]);
      } finally {
        if (!cancelled) setThreadLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [activeRoomId, host, mode, openThreadId]);

  // Register two-way Claude client tools so the user can steer the open view from Claude chat.
  useEffect(() => {
    host.setViewActions({
      navigateRoom: (roomId) => {
        const room = roomsById.get(roomId as RoomId);
        if (!room) throw new Error(`Room ${roomId} is not available in this connection.`);
        setActiveRoomId(room.id);
        setOpenThreadId(null);
        setSearchOpen(false);
        setDrawerOpen(false);
        return `Switched Ember view to ${roomDisplayName(room, meId)}.`;
      },
      openThread: (roomId, messageId) => {
        const room = roomsById.get(roomId as RoomId);
        if (!room) throw new Error(`Room ${roomId} is not available in this connection.`);
        setActiveRoomId(room.id);
        setOpenThreadId(messageId);
        setSearchOpen(false);
        return `Opened thread ${messageId} in ${roomDisplayName(room, meId)}.`;
      },
      searchView: (query, roomId) => {
        setSearchOpen(true);
        setSearchQuery(query);
        setSearchScopeRoomId(roomId as RoomId | undefined);
        void runSearch(query, roomId as RoomId | undefined);
        return `Opened Ember search for "${query}".`;
      },
      draftMessage: (roomId, text, threadId) => {
        const room = roomsById.get(roomId as RoomId);
        if (!room) throw new Error(`Room ${roomId} is not available in this connection.`);
        setActiveRoomId(room.id);
        setSearchOpen(false);
        if (threadId) {
          setOpenThreadId(threadId);
          setThreadDraft({ text, fromClaude: true });
          return `Prefilled thread reply draft in ${roomDisplayName(room, meId)}. Waiting for the user to review and send.`;
        }
        setDrafts((prev) => ({ ...prev, [room.id]: { text, fromClaude: true } }));
        return `Prefilled message draft in ${roomDisplayName(room, meId)}. Waiting for the user to review and send.`;
      },
    });
  }, [host, meId, roomsById, runSearch]);

  // Auto-scroll to bottom when new messages land at the end.
  useEffect(() => {
    timelineEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [roomState.messages.length, activeRoomId]);

  const selectRoom = useCallback(
    (roomId: RoomId) => {
      setActiveRoomId(roomId);
      setOpenThreadId(null);
      setSearchOpen(false);
      setDrawerOpen(false);
      if (mode === "realtime" && sessionRef.current) {
        void markOutsideRoomRead(sessionRef.current, roomId).catch(() => {});
      }
    },
    [mode],
  );

  const sendMessage = useCallback(
    async (rawText: string, parentId?: string) => {
      const text = rawText.trim();
      if (!text || !activeRoomId || !canWrite) return;
      if (mode === "realtime" && roomSocketRef.current) {
        const clientMessageId = crypto.randomUUID();
        const body = plainTextToMessageHtml(text);
        const sent = roomSocketRef.current.send({
          type: "message.create",
          body,
          clientMessageId,
          ...(parentId && { parentId }),
        });
        if (!sent) {
          dispatchRoom({ type: "warn", message: "Not connected yet. Try again in a moment." });
          return;
        }
      } else {
        try {
          await fallbackSendMessage(host, activeRoomId, text, parentId);
          const page = await fallbackPollRoom(host, activeRoomId);
          dispatchRoom({
            type: "frame",
            now: Date.now(),
            frame: {
              type: "welcome",
              messages: page.messages,
              hasMore: page.hasMore,
              hasNewer: page.hasNewer,
              around: null,
              seq: 0,
              you: { id: (meId ?? "") as UserId, name: sessionRef.current?.me.name ?? "" },
              present: [],
            },
          });
        } catch (error) {
          dispatchRoom({ type: "warn", message: error instanceof Error ? error.message : "Could not send message." });
          return;
        }
      }
      if (parentId) {
        setThreadDraft({ text: "", fromClaude: false });
      } else {
        setDrafts((prev) => ({ ...prev, [activeRoomId]: { text: "", fromClaude: false } }));
      }
    },
    [activeRoomId, canWrite, host, meId, mode],
  );

  const toggleBoost = useCallback(
    (message: Message, emoji: string) => {
      if (!canWrite || !activeRoomId || !meId) return;
      const mine = message.boosts.find((b) => b.booster.id === meId && b.content === emoji);
      if (mode === "realtime" && roomSocketRef.current) {
        if (mine) roomSocketRef.current.send({ type: "boost.delete", boostId: mine.id });
        else roomSocketRef.current.send({ type: "boost.create", messageId: message.id, content: emoji });
      } else {
        void fallbackToggleBoost(host, activeRoomId, message.id, emoji).catch(() => {});
      }
    },
    [activeRoomId, canWrite, host, meId, mode],
  );

  const saveEdit = useCallback(
    (messageId: string, text: string) => {
      const trimmed = text.trim();
      if (!trimmed || mode !== "realtime" || !roomSocketRef.current) return;
      roomSocketRef.current.send({ type: "message.update", messageId, body: plainTextToMessageHtml(trimmed) });
      setEditingMessage(null);
    },
    [mode],
  );

  const deleteMessage = useCallback(
    (messageId: string) => {
      if (mode !== "realtime" || !roomSocketRef.current) return;
      roomSocketRef.current.send({ type: "message.delete", messageId });
    },
    [mode],
  );

  const loadOlder = useCallback(() => {
    if (!activeRoomId || !roomState.hasMore || roomState.loadingOlder || !roomState.oldestId) return;
    dispatchRoom({ type: "loading-older" });
    if (mode === "realtime" && roomSocketRef.current) {
      roomSocketRef.current.send({ type: "history.before", before: roomState.oldestId, limit: HISTORY_PAGE_SIZE });
    } else {
      void fallbackPollRoom(host, activeRoomId, { before: roomState.oldestId }).then((page) => {
        dispatchRoom({
          type: "frame",
          now: Date.now(),
          frame: { type: "history", before: roomState.oldestId!, messages: page.messages, hasMore: page.hasMore },
        });
      });
    }
  }, [activeRoomId, host, mode, roomState.hasMore, roomState.loadingOlder, roomState.oldestId]);

  const askClaudeAboutRoom = useCallback(() => {
    if (!activeRoom) return;
    const label = roomDisplayName(activeRoom, meId);
    void host.sendMessage(`Help me catch up on the Ember room "${label}" (room_id: ${activeRoom.id}).`);
  }, [activeRoom, host, meId]);

  const askClaudeAboutThread = useCallback(
    (messageId: string) => {
      if (!activeRoom) return;
      const label = roomDisplayName(activeRoom, meId);
      void host.sendMessage(`Summarize this Ember thread in "${label}" (room_id: ${activeRoom.id}, message_id: ${messageId}) and highlight any action items.`);
    },
    [activeRoom, host, meId],
  );

  const openInEmber = useCallback(
    (roomId?: RoomId) => {
      const base = session?.apiOrigin;
      if (!base) return;
      const url = roomId ? `${base}/rooms/${encodeURIComponent(roomId)}` : base;
      void host.openLink(url);
    },
    [host, session?.apiOrigin],
  );

  const toggleDisplayMode = useCallback(() => {
    const next = hostCtx.displayMode === "fullscreen" ? "inline" : "fullscreen";
    void host.requestDisplayMode(next);
  }, [host, hostCtx.displayMode]);

  const activeDraft = activeRoomId ? (drafts[activeRoomId] ?? { text: "", fromClaude: false }) : { text: "", fromClaude: false };
  const typingNames = useMemo(() => Object.values(roomState.typing).map((t) => t.user.name), [roomState.typing]);

  // Safe area padding for mobile/embedded viewports.
  const containerStyle = {
    paddingTop: hostCtx.safeAreaInsets.top,
    paddingRight: hostCtx.safeAreaInsets.right,
    paddingBottom: hostCtx.safeAreaInsets.bottom,
    paddingLeft: hostCtx.safeAreaInsets.left,
  };

  if (mode === "revoked") {
    return (
      <div style={containerStyle} className="flex h-dvh min-h-[420px] items-center justify-center bg-background p-6 text-foreground">
        <div className="flex max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-surface p-6 text-center">
          <WarningTriangle className="size-8 text-caution" />
          <h1 className="text-base font-semibold">Ember connection ended</h1>
          <p className="text-sm text-muted-foreground">
            Your Ember connection was disconnected or turned off. Reconnect Ember in Claude's connector settings to continue chatting.
          </p>
        </div>
      </div>
    );
  }

  if (mode === "error") {
    return (
      <div style={containerStyle} className="flex h-dvh min-h-[420px] items-center justify-center bg-background p-6 text-foreground">
        <div className="flex max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-surface p-6 text-center">
          <WifiWarning className="size-8 text-destructive" />
          <h1 className="text-base font-semibold">Couldn't connect to Ember</h1>
          <p className="text-sm text-muted-foreground">{errorMessage ?? "Check your connection and try again."}</p>
          <button
            type="button"
            onClick={() => {
              setMode("connecting");
              setErrorMessage(null);
              void refreshSession().then((s) => s && setMode("realtime"));
            }}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-primary px-3.5 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            <RefreshDouble className="size-4" />
            Try again
          </button>
        </div>
      </div>
    );
  }

  if (mode === "connecting" || !sidebar || !session) {
    return (
      <div style={containerStyle} className="flex h-dvh min-h-[420px] items-center justify-center bg-background text-sm text-muted-foreground">
        Connecting to Ember…
      </div>
    );
  }

  const openRooms = sidebar.rooms.filter((r) => r.kind === "open");
  const privateRooms = sidebar.rooms.filter((r) => r.kind === "closed");
  const directRooms = sidebar.rooms.filter((r) => r.kind === "direct");

  return (
    <div style={containerStyle} className="flex h-dvh min-h-[480px] w-full overflow-hidden bg-background text-foreground">
      {/* Mobile / side-panel drawer backdrop */}
      {drawerOpen && (
        <div
          aria-hidden="true"
          onClick={() => setDrawerOpen(false)}
          className="fixed inset-0 z-20 bg-black/30 md:hidden"
        />
      )}

      {/* Room Sidebar */}
      <aside
        aria-label="Rooms"
        className={cn(
          "z-30 flex w-60 flex-none flex-col border-e border-border bg-surface transition-transform",
          "fixed inset-y-0 start-0 md:static md:translate-x-0",
          drawerOpen ? "translate-x-0" : "-translate-x-full",
        )}
      >
        <div className="flex h-12 items-center justify-between border-b border-border px-3">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-sm font-semibold">{session.workspaceName}</span>
            <span
              title={mode === "realtime" ? "Live WebSocket connected" : "Polling fallback mode"}
              className={cn("size-2 flex-none rounded-full", mode === "realtime" ? "bg-positive" : "bg-warning")}
            />
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                setSearchOpen((v) => !v);
                setDrawerOpen(false);
              }}
              aria-label="Search messages"
              className="flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground"
            >
              <Search className="size-4" />
            </button>
            <button
              type="button"
              onClick={() => setDrawerOpen(false)}
              aria-label="Close rooms menu"
              className="flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground md:hidden"
            >
              <Xmark className="size-4" />
            </button>
          </div>
        </div>

        <nav className="flex-1 space-y-4 overflow-y-auto p-2">
          <RoomGroup title="Open rooms" rooms={openRooms} activeRoomId={activeRoomId} meId={meId} huddles={sidebar.huddles} onSelect={selectRoom} />
          {privateRooms.length > 0 && (
            <RoomGroup title="Private rooms" rooms={privateRooms} activeRoomId={activeRoomId} meId={meId} huddles={sidebar.huddles} onSelect={selectRoom} />
          )}
          {directRooms.length > 0 && (
            <RoomGroup title="Direct messages" rooms={directRooms} activeRoomId={activeRoomId} meId={meId} huddles={sidebar.huddles} onSelect={selectRoom} />
          )}
          {!hasPrivate && (
            <div className="rounded-lg border border-caution-border bg-caution-background p-2.5 text-xs text-foreground">
              <div className="flex items-start gap-1.5">
                <Lock className="mt-0.5 size-3.5 flex-none text-caution" />
                <p className="leading-snug">
                  Private rooms and DMs aren't connected. Reconnect Ember in Claude settings and tick private access to include them.
                </p>
              </div>
            </div>
          )}
        </nav>

        <div className="flex items-center justify-between border-t border-border px-3 py-2 text-xs text-muted-foreground">
          <span className="truncate font-medium text-foreground">{session.me.name}</span>
          {session.apiOrigin && (
            <button
              type="button"
              onClick={() => openInEmber(activeRoomId ?? undefined)}
              className="inline-flex cursor-pointer items-center gap-1 text-link hover:underline"
            >
              Open Ember
              <ShareIos className="size-3" />
            </button>
          )}
        </div>
      </aside>

      {/* Main Column */}
      <main className="flex min-w-0 flex-1 flex-col bg-background">
        {/* Top Bar */}
        <header className="flex h-12 flex-none items-center justify-between gap-2 border-b border-border px-3">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              aria-label="Open rooms"
              className="flex size-8 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground md:hidden"
            >
              <Menu className="size-4" />
            </button>
            {activeRoom ? (
              <div className="flex min-w-0 items-center gap-1.5">
                <RoomKindIcon kind={activeRoom.kind} className="size-4 flex-none text-muted-foreground" />
                <h1 className="truncate text-sm font-semibold">{roomDisplayName(activeRoom, meId)}</h1>
              </div>
            ) : (
              <h1 className="text-sm font-semibold">{session.workspaceName}</h1>
            )}
            {mode === "polling" && (
              <span className="rounded bg-hover px-1.5 py-0.5 text-[11px] text-muted-foreground">Polling</span>
            )}
          </div>

          <div className="flex flex-none items-center gap-1">
            {activeRoom && (
              <button
                type="button"
                onClick={askClaudeAboutRoom}
                title="Ask Claude about this room"
                className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-surface px-2 py-1 text-xs font-medium text-foreground hover:bg-hover"
              >
                <Sparks className="size-3.5" />
                <span className="hidden sm:inline">Ask Claude</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setSearchOpen((v) => !v)}
              aria-label="Search"
              className={cn(
                "flex size-8 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground",
                searchOpen && "bg-hover text-foreground",
              )}
            >
              <Search className="size-4" />
            </button>
            {hostCtx.availableDisplayModes.includes("fullscreen") && (
              <button
                type="button"
                onClick={toggleDisplayMode}
                aria-label={hostCtx.displayMode === "fullscreen" ? "Exit fullscreen" : "Expand fullscreen"}
                className="flex size-8 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground"
              >
                {hostCtx.displayMode === "fullscreen" ? <Collapse className="size-4" /> : <Expand className="size-4" />}
              </button>
            )}
          </div>
        </header>

        {/* Active Hang hand-off banner (Hangs require WebRTC/mic outside Claude's sandbox) */}
        {activeRoom && activeHang && (
          <div className="flex items-center justify-between gap-2 border-b border-border bg-surface px-3 py-2 text-xs">
            <div className="flex min-w-0 items-center gap-2">
              <Headset className="size-4 flex-none text-positive" />
              <span className="truncate font-medium">
                Hang in progress ({activeHang.userIds.length} {activeHang.userIds.length === 1 ? "person" : "people"})
              </span>
            </div>
            {session.apiOrigin && (
              <button
                type="button"
                onClick={() => openInEmber(activeRoom.id)}
                className="inline-flex flex-none cursor-pointer items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground hover:opacity-90"
              >
                Open Hang in Ember
                <ShareIos className="size-3" />
              </button>
            )}
          </div>
        )}

        {/* Search Pane or Message Timeline */}
        {searchOpen ? (
          <SearchPane
            query={searchQuery}
            loading={searchLoading}
            results={searchResults}
            onQueryChange={setSearchQuery}
            onSubmit={() => void runSearch(searchQuery, searchScopeRoomId)}
            onClose={() => setSearchOpen(false)}
            onSelectHit={(hit) => {
              setActiveRoomId(hit.room.id);
              if (hit.message.parentId) setOpenThreadId(hit.message.parentId);
              setSearchOpen(false);
            }}
          />
        ) : (
          <div className="flex min-h-0 flex-1 overflow-hidden">
            {/* Timeline + Composer */}
            <section className="flex min-w-0 flex-1 flex-col">
              {roomState.notice && (
                <div className="flex items-center justify-between gap-2 border-b border-auth-error-border bg-auth-error-background px-3 py-1.5 text-xs text-auth-error">
                  <span>{roomState.notice}</span>
                  <button type="button" onClick={() => dispatchRoom({ type: "dismiss-notice" })} aria-label="Dismiss notice" className="cursor-pointer">
                    <Xmark className="size-3.5" />
                  </button>
                </div>
              )}

              <div className="flex-1 space-y-1 overflow-y-auto px-3 py-3">
                {roomState.hasMore && (
                  <div className="flex justify-center pb-2">
                    <button
                      type="button"
                      disabled={roomState.loadingOlder}
                      onClick={loadOlder}
                      className="cursor-pointer rounded-md border border-border bg-surface px-3 py-1 text-xs font-medium text-muted-foreground hover:bg-hover hover:text-foreground disabled:opacity-50"
                    >
                      {roomState.loadingOlder ? "Loading older…" : "Load older messages"}
                    </button>
                  </div>
                )}

                {roomState.status === "gone" ? (
                  <p className="py-8 text-center text-sm text-muted-foreground">This room is no longer accessible with this connection.</p>
                ) : roomState.messages.length === 0 ? (
                  <p className="py-8 text-center text-sm text-muted-foreground">
                    {roomState.status === "connecting" ? "Loading messages…" : "No messages yet."}
                  </p>
                ) : (
                  roomState.messages.map((message) => (
                    <TimelineMessage
                      key={message.id}
                      message={message}
                      meId={meId}
                      canWrite={canWrite}
                      realtime={mode === "realtime"}
                      session={session}
                      peopleById={peopleById}
                      roomsById={roomsById}
                      editing={editingMessage?.id === message.id ? editingMessage.text : null}
                      onStartEdit={() => setEditingMessage({ id: message.id, text: message.plainText })}
                      onChangeEdit={(text) => setEditingMessage({ id: message.id, text })}
                      onCancelEdit={() => setEditingMessage(null)}
                      onSaveEdit={(text) => saveEdit(message.id, text)}
                      onDelete={() => deleteMessage(message.id)}
                      onToggleBoost={(emoji) => toggleBoost(message, emoji)}
                      onOpenThread={() => setOpenThreadId(message.parentId ?? message.id)}
                      onAskClaude={() => askClaudeAboutThread(message.parentId ?? message.id)}
                      onOpenLink={(url) => void host.openLink(url)}
                      onSelectRoom={selectRoom}
                    />
                  ))
                )}
                <div ref={timelineEndRef} />
              </div>

              {typingNames.length > 0 && (
                <div className="px-3 pb-1 text-xs text-muted-foreground">
                  {typingNames.join(", ")} {typingNames.length === 1 ? "is" : "are"} typing…
                </div>
              )}

              {/* Composer */}
              {activeRoom && (
                <div className="border-t border-border p-2.5">
                  {canWrite ? (
                    <ComposerBox
                      value={activeDraft.text}
                      fromClaude={activeDraft.fromClaude}
                      placeholder={`Message ${activeRoom.kind === "direct" ? roomDisplayName(activeRoom, meId) : `#${activeRoom.name}`}`}
                      onChange={(text) => {
                        setDrafts((prev) => ({ ...prev, [activeRoom.id]: { text, fromClaude: prev[activeRoom.id]?.fromClaude ?? false } }));
                        if (mode === "realtime" && text.trim()) roomSocketRef.current?.send({ type: "typing.start" });
                      }}
                      onSend={() => void sendMessage(activeDraft.text)}
                      onClearClaudeFlag={() => setDrafts((prev) => ({ ...prev, [activeRoom.id]: { text: activeDraft.text, fromClaude: false } }))}
                    />
                  ) : (
                    <div className="flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-xs text-muted-foreground">
                      <Lock className="size-3.5 flex-none" />
                      <span>Read-only connection — reconnect Ember with sending permission to post messages.</span>
                    </div>
                  )}
                </div>
              )}
            </section>

            {/* Thread Drawer */}
            {openThreadId && activeRoom && (
              <aside
                aria-label="Thread"
                className="fixed inset-y-0 end-0 z-30 flex w-full max-w-sm flex-col border-s border-border bg-background shadow-lg md:static md:w-80 md:shadow-none"
              >
                <div className="flex h-11 items-center justify-between border-b border-border px-3">
                  <div className="flex items-center gap-1.5 text-sm font-semibold">
                    <ChatLines className="size-4 text-muted-foreground" />
                    <span>Thread</span>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => askClaudeAboutThread(openThreadId)}
                      title="Summarize thread with Claude"
                      className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-surface px-2 py-1 text-xs font-medium hover:bg-hover"
                    >
                      <Sparks className="size-3.5" />
                      <span>Summarize</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setOpenThreadId(null)}
                      aria-label="Close thread"
                      className="flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground"
                    >
                      <Xmark className="size-4" />
                    </button>
                  </div>
                </div>

                <div className="flex-1 space-y-2 overflow-y-auto p-3">
                  {threadParent && (
                    <div className="rounded-lg border border-border bg-surface p-2.5">
                      <div className="mb-1 flex items-center gap-1.5 text-xs">
                        <span className="font-semibold text-foreground">{threadParent.creator.name}</span>
                        <span className="text-muted-foreground">{formatClock(threadParent.createdAt)}</span>
                      </div>
                      <McpMessageContent
                        message={threadParent}
                        apiOrigin={session.apiOrigin}
                        peopleById={peopleById}
                        roomsById={roomsById}
                        onOpenLink={(url) => void host.openLink(url)}
                        onSelectRoom={selectRoom}
                      />
                    </div>
                  )}

                  {threadLoading ? (
                    <p className="py-4 text-center text-xs text-muted-foreground">Loading replies…</p>
                  ) : threadReplies.length === 0 ? (
                    <p className="py-4 text-center text-xs text-muted-foreground">No replies yet.</p>
                  ) : (
                    threadReplies.map((reply) => (
                      <TimelineMessage
                        key={reply.id}
                        message={reply}
                        meId={meId}
                        canWrite={canWrite}
                        realtime={mode === "realtime"}
                        session={session}
                        peopleById={peopleById}
                        roomsById={roomsById}
                        compact
                        editing={editingMessage?.id === reply.id ? editingMessage.text : null}
                        onStartEdit={() => setEditingMessage({ id: reply.id, text: reply.plainText })}
                        onChangeEdit={(text) => setEditingMessage({ id: reply.id, text })}
                        onCancelEdit={() => setEditingMessage(null)}
                        onSaveEdit={(text) => saveEdit(reply.id, text)}
                        onDelete={() => deleteMessage(reply.id)}
                        onToggleBoost={(emoji) => toggleBoost(reply, emoji)}
                        onOpenLink={(url) => void host.openLink(url)}
                        onSelectRoom={selectRoom}
                      />
                    ))
                  )}
                </div>

                {canWrite && (
                  <div className="border-t border-border p-2.5">
                    <ComposerBox
                      value={threadDraft.text}
                      fromClaude={threadDraft.fromClaude}
                      placeholder="Reply in thread…"
                      onChange={(text) => setThreadDraft((prev) => ({ text, fromClaude: prev.fromClaude }))}
                      onSend={() => void sendMessage(threadDraft.text, openThreadId)}
                      onClearClaudeFlag={() => setThreadDraft((prev) => ({ ...prev, fromClaude: false }))}
                    />
                  </div>
                )}
              </aside>
            )}
          </div>
        )}
      </main>
    </div>
  );
}

function RoomKindIcon({ kind, className }: { kind: Room["kind"]; className?: string }) {
  if (kind === "closed") return <Lock className={className} />;
  if (kind === "direct") return <ChatBubbleEmpty className={className} />;
  return <Hashtag className={className} />;
}

function RoomGroup({
  title,
  rooms,
  activeRoomId,
  meId,
  huddles,
  onSelect,
}: {
  title: string;
  rooms: SidebarRoom[];
  activeRoomId: RoomId | null;
  meId: UserId | null;
  huddles: Record<string, LiveHang>;
  onSelect: (roomId: RoomId) => void;
}) {
  if (rooms.length === 0) return null;
  return (
    <div>
      <div className="mb-1 px-2 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">{title}</div>
      <ul className="space-y-0.5">
        {rooms.map((room) => {
          const active = room.id === activeRoomId;
          const liveHang = huddles[room.id];
          return (
            <li key={room.id}>
              <button
                type="button"
                onClick={() => onSelect(room.id)}
                className={cn(
                  "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-start text-sm transition-colors",
                  active ? "bg-hover font-semibold text-foreground" : "text-message-muted hover:bg-hover hover:text-foreground",
                  room.unread && !active && "font-semibold text-foreground",
                )}
              >
                <RoomKindIcon kind={room.kind} className="size-3.5 flex-none opacity-75" />
                <span className="min-w-0 flex-1 truncate">{roomDisplayName(room, meId)}</span>
                {liveHang && <Headset className="size-3.5 flex-none text-positive" aria-label="Active hang" />}
                {(room.mentionCount ?? 0) > 0 ? (
                  <span className="rounded-full bg-mention px-1.5 text-[11px] font-semibold text-mention-foreground">{room.mentionCount}</span>
                ) : room.unread ? (
                  <span className="size-2 flex-none rounded-full bg-badge" aria-label="Unread" />
                ) : null}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function TimelineMessage({
  message,
  meId,
  canWrite,
  realtime,
  session,
  peopleById,
  roomsById,
  compact = false,
  editing,
  onStartEdit,
  onChangeEdit,
  onCancelEdit,
  onSaveEdit,
  onDelete,
  onToggleBoost,
  onOpenThread,
  onAskClaude,
  onOpenLink,
  onSelectRoom,
}: {
  message: Message;
  meId: UserId | null;
  canWrite: boolean;
  realtime: boolean;
  session: OutsideAppSession;
  peopleById: Map<UserId, DirectoryUser>;
  roomsById: Map<RoomId, Room>;
  compact?: boolean;
  editing: string | null;
  onStartEdit: () => void;
  onChangeEdit: (text: string) => void;
  onCancelEdit: () => void;
  onSaveEdit: (text: string) => void;
  onDelete: () => void;
  onToggleBoost: (emoji: string) => void;
  onOpenThread?: () => void;
  onAskClaude?: () => void;
  onOpenLink: (url: string) => void;
  onSelectRoom: (roomId: RoomId) => void;
}) {
  const author = peopleById.get(message.creator.id);
  const avatarSrc = useOutsideAvatar(
    { id: message.creator.id, name: author?.name ?? message.creator.name, avatarUrl: author?.avatarUrl },
    session,
    realtime,
  );
  const isMine = meId !== null && message.creator.id === meId;
  const groupedBoosts = useMemo(() => {
    const map = new Map<string, { content: string; count: number; mine: boolean }>();
    for (const boost of message.boosts) {
      const existing = map.get(boost.content);
      if (existing) {
        existing.count++;
        if (boost.booster.id === meId) existing.mine = true;
      } else {
        map.set(boost.content, { content: boost.content, count: 1, mine: boost.booster.id === meId });
      }
    }
    return [...map.values()];
  }, [meId, message.boosts]);

  return (
    <article className={cn("group relative flex gap-2.5 rounded-lg px-2 py-1.5 transition-colors hover:bg-message-hover", compact && "px-1.5 py-1")}>
      <img src={avatarSrc} alt="" className={cn("mt-0.5 flex-none rounded-full object-cover", compact ? "size-7" : "size-8")} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="truncate text-sm font-semibold text-foreground">{author?.name ?? message.creator.name}</span>
          <time dateTime={message.createdAt} className="text-[11px] text-muted-foreground">
            {formatClock(message.createdAt)}
          </time>
          {message.editedAt && <span className="text-[11px] text-muted-foreground">(edited)</span>}
        </div>

        {editing !== null ? (
          <div className="mt-1 flex flex-col gap-1.5">
            <textarea
              value={editing}
              onChange={(e) => onChangeEdit(e.target.value)}
              rows={2}
              className="w-full rounded-md border border-input bg-field px-2.5 py-1.5 text-sm text-foreground focus:ring-1 focus:ring-ring focus:outline-none"
            />
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => onSaveEdit(editing)}
                className="cursor-pointer rounded-md bg-send px-2.5 py-1 text-xs font-medium text-send-foreground"
              >
                Save
              </button>
              <button
                type="button"
                onClick={onCancelEdit}
                className="cursor-pointer rounded-md border border-border px-2.5 py-1 text-xs text-muted-foreground hover:bg-hover"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <McpMessageContent
            message={message}
            apiOrigin={session.apiOrigin}
            peopleById={peopleById}
            roomsById={roomsById}
            onOpenLink={onOpenLink}
            onSelectRoom={onSelectRoom}
          />
        )}

        {/* Reactions & Thread Reply Count */}
        {(groupedBoosts.length > 0 || (message.thread && message.thread.count > 0 && onOpenThread)) && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {groupedBoosts.map((boost) => (
              <button
                key={boost.content}
                type="button"
                disabled={!canWrite}
                onClick={() => onToggleBoost(boost.content)}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-xs transition-colors disabled:cursor-default",
                  boost.mine ? "border-link bg-reacted font-medium text-foreground" : "border-border bg-surface text-message-muted hover:bg-hover",
                )}
              >
                <span>{boost.content}</span>
                <span>{boost.count}</span>
              </button>
            ))}
            {message.thread && message.thread.count > 0 && onOpenThread && (
              <button
                type="button"
                onClick={onOpenThread}
                className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-link hover:bg-hover"
              >
                <ChatLines className="size-3.5" />
                {message.thread.count} {message.thread.count === 1 ? "reply" : "replies"}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Hover Action Toolbar */}
      {!message.deleted && !message.joined && editing === null && (
        <div className="absolute -top-2.5 end-2 hidden items-center gap-0.5 rounded-md border border-border bg-popover p-0.5 shadow-sm group-hover:flex">
          {canWrite &&
            QUICK_REACTIONS.slice(0, 3).map((emoji) => (
              <button
                key={emoji}
                type="button"
                onClick={() => onToggleBoost(emoji)}
                aria-label={`React with ${emoji}`}
                className="flex size-6 cursor-pointer items-center justify-center rounded text-xs hover:bg-hover"
              >
                {emoji}
              </button>
            ))}
          {onOpenThread && (
            <button
              type="button"
              onClick={onOpenThread}
              aria-label="Reply in thread"
              className="flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-hover hover:text-foreground"
            >
              <ChatLines className="size-3.5" />
            </button>
          )}
          {onAskClaude && (
            <button
              type="button"
              onClick={onAskClaude}
              aria-label="Ask Claude about this message"
              className="flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-hover hover:text-foreground"
            >
              <Sparks className="size-3.5" />
            </button>
          )}
          {canWrite && realtime && isMine && !message.cards && !message.huddle && (
            <>
              <button
                type="button"
                onClick={onStartEdit}
                aria-label="Edit message"
                className="flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-hover hover:text-foreground"
              >
                <EditPencil className="size-3.5" />
              </button>
              <button
                type="button"
                onClick={onDelete}
                aria-label="Delete message"
                className="flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-hover hover:text-destructive"
              >
                <Trash className="size-3.5" />
              </button>
            </>
          )}
        </div>
      )}
    </article>
  );
}

function ComposerBox({
  value,
  fromClaude,
  placeholder,
  onChange,
  onSend,
  onClearClaudeFlag,
}: {
  value: string;
  fromClaude: boolean;
  placeholder: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onClearClaudeFlag: () => void;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      {fromClaude && (
        <div className="flex items-center justify-between gap-2 rounded-md border border-caution-border bg-caution-background px-2.5 py-1 text-xs">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <Sparks className="size-3.5 text-caution" />
            Drafted by Claude — review before sending
          </span>
          <button type="button" onClick={onClearClaudeFlag} aria-label="Dismiss draft notice" className="cursor-pointer text-muted-foreground hover:text-foreground">
            <Xmark className="size-3.5" />
          </button>
        </div>
      )}
      <div className="flex items-end gap-2 rounded-lg border border-input bg-field p-1.5 focus-within:ring-1 focus-within:ring-ring">
        <textarea
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              onSend();
            }
          }}
          rows={1}
          placeholder={placeholder}
          className="max-h-32 min-h-[34px] flex-1 resize-none bg-transparent px-2 py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
        />
        <button
          type="button"
          disabled={!value.trim()}
          onClick={onSend}
          aria-label="Send message"
          className="flex size-8 flex-none cursor-pointer items-center justify-center rounded-md bg-send text-send-foreground transition-opacity hover:opacity-90 disabled:cursor-default disabled:opacity-40"
        >
          <Send className="size-4" />
        </button>
      </div>
    </div>
  );
}

function SearchPane({
  query,
  loading,
  results,
  onQueryChange,
  onSubmit,
  onClose,
  onSelectHit,
}: {
  query: string;
  loading: boolean;
  results: OutsideSearchHit[];
  onQueryChange: (q: string) => void;
  onSubmit: () => void;
  onClose: () => void;
  onSelectHit: (hit: OutsideSearchHit) => void;
}) {
  return (
    <section aria-label="Search messages" className="flex min-h-0 flex-1 flex-col p-3">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
        className="mb-3 flex items-center gap-2"
      >
        <div className="flex flex-1 items-center gap-2 rounded-lg border border-input bg-field px-2.5 py-1.5">
          <Search className="size-4 text-muted-foreground" />
          <input
            type="search"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder="Search messages…"
            autoFocus
            className="flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
        </div>
        <button type="submit" className="cursor-pointer rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground">
          Search
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close search"
          className="flex size-8 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground"
        >
          <Xmark className="size-4" />
        </button>
      </form>

      <div className="flex-1 space-y-2 overflow-y-auto">
        {loading ? (
          <p className="py-6 text-center text-sm text-muted-foreground">Searching…</p>
        ) : results.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            {query.trim() ? "No matching messages." : "Type words to search across your connected rooms."}
          </p>
        ) : (
          results.map((hit) => (
            <button
              key={`${hit.room.id}-${hit.message.id}`}
              type="button"
              onClick={() => onSelectHit(hit)}
              className="flex w-full cursor-pointer flex-col gap-1 rounded-lg border border-border bg-surface p-2.5 text-start transition-colors hover:bg-hover"
            >
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-foreground">{hit.room.name}</span>
                <span className="text-muted-foreground">{formatClock(hit.message.createdAt)}</span>
              </div>
              <div className="text-xs font-medium text-message-muted">{hit.message.creator.name}</div>
              <p className="line-clamp-2 text-sm text-message-ink">{hit.message.plainText}</p>
            </button>
          ))
        )}
      </div>
    </section>
  );
}
