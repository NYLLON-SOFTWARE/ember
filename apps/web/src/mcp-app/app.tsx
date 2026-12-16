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
import { initialRoomState, isPending, roomReducer, type PendingMessage } from "@/lib/room-state";
import { cn } from "@/lib/utils";
import {
  clearAvatarCache,
  clearFileLinks,
  fallbackBootstrap,
  fallbackMarkRead,
  fallbackPollRoom,
  fallbackSendMessage,
  fallbackToggleBoost,
  fetchOutsideDirectory,
  fetchOutsideSidebar,
  markOutsideRoomRead,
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
const FALLBACK_SIDEBAR_POLL_MS = 12_000;
const TYPING_EXPIRE_MS = 5_000;
const NEAR_BOTTOM_PX = 120;

type TransportMode = "connecting" | "realtime" | "polling" | "revoked" | "error";

interface DraftState {
  text: string;
  fromClaude: boolean;
}

const EMPTY_DRAFT: DraftState = { text: "", fromClaude: false };

const threadDraftKey = (roomId: RoomId, threadId: string) => `${roomId}:${threadId}`;

/** Whether a message belongs in the main room timeline (top-level or a thread reply also sent to the room). */
const isInRoom = (message: Message) => message.parentId === undefined || message.alsoSent === true;

/** Whether `message` is plain text that our inline editor can round-trip without losing links, formatting, or mentions. */
const canInlineEdit = (message: Message) =>
  !message.cards &&
  !message.huddle &&
  !message.attachment &&
  message.mentions.length === 0 &&
  plainTextToMessageHtml(message.plainText) === message.body;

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
  const modeRef = useRef<TransportMode>(mode);
  const activeRoomIdRef = useRef<RoomId | null>(null);
  const openThreadIdRef = useRef<string | null>(null);
  const roomMessagesRef = useRef<Array<Message | PendingMessage>>(roomState.messages);
  const roomHasNewerRef = useRef(roomState.hasNewer);
  const pendingLaunchRef = useRef<OpenEmberArgs | null>(null);
  const timelineScrollRef = useRef<HTMLDivElement | null>(null);
  const timelineEndRef = useRef<HTMLDivElement | null>(null);
  const lastScrollRef = useRef<{ roomId: RoomId | null; newestId: string | null }>({ roomId: null, newestId: null });
  const searchRequestIdRef = useRef(0);
  const sendingTargetsRef = useRef<Set<string>>(new Set());
  const pendingLiveSendsRef = useRef<Map<string, { roomId: RoomId; parentId?: string; rawText: string; fromClaude: boolean }>>(new Map());

  // Composer drafts keyed by roomId (and thread drafts keyed by `${roomId}:${threadId}`).
  const [drafts, setDrafts] = useState<Record<string, DraftState>>({});
  const [threadDrafts, setThreadDrafts] = useState<Record<string, DraftState>>({});
  const draftsRef = useRef(drafts);
  const threadDraftsRef = useRef(threadDrafts);
  const [roomReady, setRoomReady] = useState<{ roomId: RoomId; count: number } | null>(null);
  const [sendingTargets, setSendingTargets] = useState<Record<string, boolean>>({});
  const [editingMessage, setEditingMessage] = useState<{ id: string; text: string } | null>(null);

  // Thread pane state.
  const [openThreadId, setOpenThreadId] = useState<string | null>(null);
  const [threadParent, setThreadParent] = useState<Message | null>(null);
  const [threadReplies, setThreadReplies] = useState<Message[]>([]);
  const [threadHasMore, setThreadHasMore] = useState(false);
  const [threadLoading, setThreadLoading] = useState(false);
  const [threadLoadingOlder, setThreadLoadingOlder] = useState(false);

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

  modeRef.current = mode;
  roomMessagesRef.current = roomState.messages;
  roomHasNewerRef.current = roomState.hasNewer;
  draftsRef.current = drafts;
  threadDraftsRef.current = threadDrafts;

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  useEffect(() => {
    activeRoomIdRef.current = activeRoomId;
  }, [activeRoomId]);

  useEffect(() => {
    openThreadIdRef.current = openThreadId;
  }, [openThreadId]);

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
      const msg = error instanceof Error ? error.message : "Could not load Ember";
      if (/no longer active|unauthorized|revoked/i.test(msg)) {
        setMode("revoked");
      } else {
        setErrorMessage(msg);
        setMode("error");
      }
    }
  }, [host]);

  /** Loads session, sidebar, and directory after `host.connect()` has already succeeded (used on boot and retry). */
  const bootstrapEmber = useCallback(
    async (isDisposed: () => boolean = () => false) => {
      const minted = await refreshSession();
      if (isDisposed() || !minted) return;
      if (forcePolling) {
        await enterPollingMode();
        return;
      }
      try {
        const [loadedSidebar, loadedDirectory] = await Promise.all([fetchOutsideSidebar(minted), fetchOutsideDirectory(minted)]);
        if (isDisposed()) return;
        setSidebar(loadedSidebar);
        setDirectory(loadedDirectory.users);
        setMode("realtime");
      } catch (error) {
        if (isDisposed()) return;
        if (error instanceof OutsideApiError && error.status === 401) {
          setMode("revoked");
          return;
        }
        // Network or host CSP restriction -> gracefully fall back to MCP tool polling.
        await enterPollingMode();
      }
    },
    [enterPollingMode, forcePolling, refreshSession],
  );

  /** Applies a polled newest room page without discarding older history or silently skipping message gaps. */
  const applyPolledRoomPage = useCallback((page: { messages: Message[]; hasMore: boolean; hasNewer: boolean }, initial: boolean) => {
    const you = { id: (sessionRef.current?.me.id ?? "") as UserId, name: sessionRef.current?.me.name ?? "" };
    if (!initial && roomHasNewerRef.current) return;
    const current = roomMessagesRef.current.filter((m) => !isPending(m));
    const windowStart = page.messages[0]?.id;
    const currentNewestId = current.at(-1)?.id;
    // If more than one full page arrived while hidden or disconnected, the newest page no longer overlaps
    // our loaded tail. Reset to the newest contiguous page rather than stitching a silent gap.
    const hasGap = page.hasMore && windowStart !== undefined && currentNewestId !== undefined && windowStart > currentNewestId;
    if (initial || current.length === 0 || hasGap) {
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
          you,
          present: [],
        },
      });
      return;
    }
    const pageIds = new Set(page.messages.map((m) => m.id));
    const deletedIds =
      windowStart !== undefined
        ? current.filter((m) => m.id >= windowStart && !pageIds.has(m.id)).map((m) => m.id)
        : !page.hasMore
          ? current.map((m) => m.id)
          : [];
    dispatchRoom({
      type: "frame",
      now: Date.now(),
      frame: {
        type: "resumed",
        messages: page.messages,
        deletedIds,
        seq: 0,
        you,
        present: [],
      },
    });
  }, []);

  /** Loads a thread over MCP `read_thread` in polling mode. */
  const loadPollingThread = useCallback(
    async (roomId: RoomId, threadId: string, isCancelled: () => boolean = () => false) => {
      const data = await host.callTool<{
        message: { id: string; at: string; from: string; text: string };
        replies: Array<{ id: string; at: string; from: string; text: string }>;
      }>("read_thread", { room_id: roomId, message_id: threadId });
      if (isCancelled()) return;
      const toMessage = (m: { id: string; at: string; from: string; text: string }, parentId?: string): Message => ({
        id: m.id,
        roomId,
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
      const existingParent = roomMessagesRef.current.find((m) => m.id === threadId) ?? null;
      setThreadParent(existingParent ?? toMessage(data.message));
      setThreadReplies(data.replies.map((r) => toMessage(r, threadId)));
      setThreadHasMore(false);
    },
    [host],
  );

  /** Runs search against `/api/outside-app/searches` (or `search_messages` in polling fallback), ignoring stale responses. */
  const runSearch = useCallback(
    async (query: string, roomId?: RoomId) => {
      const requestId = ++searchRequestIdRef.current;
      const trimmed = query.trim();
      if (!trimmed) {
        setSearchResults([]);
        setSearchLoading(false);
        return;
      }
      setSearchLoading(true);
      try {
        if (modeRef.current === "realtime" && sessionRef.current) {
          const data = await searchOutsideMessages(sessionRef.current, trimmed, roomId);
          if (searchRequestIdRef.current !== requestId) return;
          setSearchResults(data.matches);
        } else {
          const data = await host.callTool<{
            matches: Array<{ room: { id: RoomId; kind: Room["kind"]; name: string }; id: string; at: string; from: string; text: string; reply_to?: string }>;
          }>("search_messages", { words: trimmed, ...(roomId && { room_id: roomId }) });
          if (searchRequestIdRef.current !== requestId) return;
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
        if (searchRequestIdRef.current === requestId) setSearchResults([]);
      } finally {
        if (searchRequestIdRef.current === requestId) setSearchLoading(false);
      }
    },
    [host],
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

  // One-time connection handshake with Claude host + Ember session bootstrap.
  // Dependencies are strictly stable for the lifetime of `host` so `host.connect()` is never called twice.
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
      clearFileLinks();
    });

    const boot = async () => {
      try {
        const ctx = await host.connect();
        if (disposed) return;
        setHostCtx(ctx);
        await bootstrapEmber(() => disposed);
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
      clearFileLinks();
    };
  }, [applyLaunchHint, bootstrapEmber, host]);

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

  // Periodic sidebar refresh while running in polling fallback mode.
  useEffect(() => {
    if (mode !== "polling") return;
    let stopped = false;
    const refreshSidebar = async () => {
      try {
        const boot = await fallbackBootstrap(host);
        if (stopped) return;
        const currentRoomId = activeRoomIdRef.current;
        setSidebar({
          ...boot.sidebar,
          rooms: boot.sidebar.rooms.map((r) =>
            r.id === currentRoomId ? { ...r, unread: false, unreadSince: undefined, unreadCount: undefined, mentionCount: undefined } : r,
          ),
        });
      } catch (error) {
        if (stopped) return;
        const msg = error instanceof Error ? error.message : "";
        if (/no longer active|unauthorized|revoked/i.test(msg)) setMode("revoked");
      }
    };
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void refreshSidebar();
    }, FALLBACK_SIDEBAR_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [host, mode]);

  // Real-time Workspace WebSocket (live rooms, unreads, active hangs, user updates).
  useEffect(() => {
    if (mode !== "realtime" || !sessionRef.current?.wsOrigin) return;
    let closed = false;
    let refreshing = false;
    let hadWelcome = false;
    const ws = reconnectingSocket<WorkspaceClientFrame>({
      url: () => outsideWorkspaceSocketUrl(sessionRef.current!.wsOrigin, document.visibilityState === "visible"),
      protocols: () => outsideSocketProtocols(sessionRef.current!.token),
      onMessage: (raw) => {
        const frame = parseWorkspaceFrame(raw);
        if (!frame) return;
        if (frame.type === "welcome") {
          const isReconnect = hadWelcome;
          hadWelcome = true;
          ws.connected();
          // Reload sidebar and directory on reconnect so updates missed while disconnected are restored.
          if (isReconnect && sessionRef.current) {
            const currentSession = sessionRef.current;
            void Promise.all([fetchOutsideSidebar(currentSession), fetchOutsideDirectory(currentSession)])
              .then(([loadedSidebar, loadedDirectory]) => {
                if (closed) return;
                setSidebar(loadedSidebar);
                setDirectory(loadedDirectory.users);
              })
              .catch((error) => {
                if (!closed && error instanceof OutsideApiError && error.status === 401) setMode("revoked");
              });
          }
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
    const onWorkspaceVisibility = () => ws.send({ type: "presence.visible", visible: document.visibilityState === "visible" });
    document.addEventListener("visibilitychange", onWorkspaceVisibility);
    return () => {
      closed = true;
      document.removeEventListener("visibilitychange", onWorkspaceVisibility);
      ws.close();
      if (workspaceSocketRef.current === ws) workspaceSocketRef.current = null;
    };
  }, [enterPollingMode, mode, refreshSession]);

  // Real-time ChatRoom WebSocket for the active room (or polling fallback when in polling mode).
  useEffect(() => {
    if (!activeRoomId) return;
    dispatchRoom({ type: "reset" });
    setRoomReady(null);
    setEditingMessage(null);

    if (mode === "realtime" && sessionRef.current?.wsOrigin) {
      let latestChange: number | undefined;
      let refreshing = false;
      const clearActiveUnread = () =>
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
      const roomWs = reconnectingSocket<ClientFrame>({
        url: () =>
          outsideRoomSocketUrl(sessionRef.current!.wsOrigin, activeRoomId, {
            visible: document.visibilityState === "visible",
            since: latestChange,
          }),
        protocols: () => outsideSocketProtocols(sessionRef.current!.token),
        onConnecting: (status) => dispatchRoom({ type: "status", status }),
        onOffline: (offline) => dispatchRoom({ type: "offline", offline }),
        onMessage: (raw) => {
          const frame = parseServerFrame(raw);
          if (!frame) return;
          if (frame.type === "welcome" || frame.type === "resumed") {
            roomWs.connected();
            latestChange = frame.seq;
            setRoomReady((prev) => ({ roomId: activeRoomId, count: (prev?.roomId === activeRoomId ? prev.count : 0) + 1 }));
            if (document.visibilityState === "visible") clearActiveUnread();
          } else if ("seq" in frame && typeof frame.seq === "number") {
            latestChange = frame.seq;
          }

          // Thread-only replies belong in the thread drawer, never as top-level room timeline messages.
          if (frame.type !== "message.created" || isInRoom(frame.message)) {
            dispatchRoom({ type: "frame", frame, now: Date.now() });
          }

          // Reconcile pending live sends and surface/restore refused messages.
          if (frame.type === "message.created" && frame.message.clientMessageId) {
            pendingLiveSendsRef.current.delete(frame.message.clientMessageId);
          } else if (frame.type === "error") {
            if (frame.failed === "thread.open" || frame.failed === "thread.before") {
              setThreadLoading(false);
              setThreadLoadingOlder(false);
              dispatchRoom({ type: "warn", message: frame.message });
            }
            if (frame.clientMessageId) {
              const entry = pendingLiveSendsRef.current.get(frame.clientMessageId);
              if (entry) {
                pendingLiveSendsRef.current.delete(frame.clientMessageId);
                if (entry.parentId) {
                  const key = threadDraftKey(entry.roomId, entry.parentId);
                  if (!threadDraftsRef.current[key]?.text) {
                    setThreadDrafts((prev) => (prev[key]?.text ? prev : { ...prev, [key]: { text: entry.rawText, fromClaude: entry.fromClaude } }));
                  }
                  dispatchRoom({ type: "warn", message: frame.message });
                } else {
                  const composerEmpty = !draftsRef.current[entry.roomId]?.text;
                  if (composerEmpty) {
                    setDrafts((prev) => (prev[entry.roomId]?.text ? prev : { ...prev, [entry.roomId]: { text: entry.rawText, fromClaude: entry.fromClaude } }));
                    if (frame.rewrite) {
                      dispatchRoom({ type: "given-back", clientMessageId: frame.clientMessageId, taken: true });
                      dispatchRoom({ type: "warn", message: frame.message });
                    }
                  }
                }
              }
            }
          }

          // Mirror live thread snapshots, pagination, and updates into the open thread drawer.
          const currentThreadId = openThreadIdRef.current;
          if (frame.type === "thread.opened" && currentThreadId && frame.parentId === currentThreadId) {
            setThreadParent(frame.parent);
            setThreadReplies(frame.messages);
            setThreadHasMore(frame.hasMore);
            setThreadLoading(false);
            setThreadLoadingOlder(false);
          } else if (frame.type === "thread.history" && currentThreadId && frame.parentId === currentThreadId) {
            setThreadReplies((prev) => {
              const seen = new Set(prev.map((m) => m.id));
              return [...frame.messages.filter((m) => !seen.has(m.id)), ...prev];
            });
            setThreadHasMore(frame.hasMore);
            setThreadLoadingOlder(false);
          } else if (frame.type === "message.created" && currentThreadId && frame.message.parentId === currentThreadId) {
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
      const onRoomVisibility = () => {
        const visible = document.visibilityState === "visible";
        roomWs.send({ type: "presence.visible", visible });
        if (visible) clearActiveUnread();
      };
      document.addEventListener("visibilitychange", onRoomVisibility);
      const expireTyping = setInterval(() => dispatchRoom({ type: "expire-typing", before: Date.now() - TYPING_EXPIRE_MS }), 2_000);
      return () => {
        document.removeEventListener("visibilitychange", onRoomVisibility);
        clearInterval(expireTyping);
        roomWs.close();
        if (roomSocketRef.current === roomWs) roomSocketRef.current = null;
        for (const [id, entry] of pendingLiveSendsRef.current) {
          if (entry.roomId === activeRoomId) pendingLiveSendsRef.current.delete(id);
        }
      };
    }

    if (mode === "polling") {
      let stopped = false;
      let loadedInitial = false;
      const loadPage = async () => {
        try {
          const page = await fallbackPollRoom(host, activeRoomId);
          if (stopped) return;
          applyPolledRoomPage(page, !loadedInitial);
          loadedInitial = true;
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
  }, [activeRoomId, applyPolledRoomPage, host, mode, refreshSession]);

  // Reset thread UI state only when switching to a different thread/room or closing the drawer.
  useEffect(() => {
    if (!openThreadId || !activeRoomId) {
      setThreadParent(null);
      setThreadReplies([]);
      setThreadHasMore(false);
      setThreadLoading(false);
      setThreadLoadingOlder(false);
      return;
    }
    const existingParent = roomMessagesRef.current.find((m) => m.id === openThreadId) ?? null;
    setThreadParent(existingParent);
    setThreadReplies([]);
    setThreadHasMore(false);
    setThreadLoading(true);
    setThreadLoadingOlder(false);
  }, [activeRoomId, openThreadId]);

  // Open/sync thread over the live ChatRoom WebSocket (`thread.open` returns parent + replies + hasMore)
  // or via MCP `read_thread` when in polling fallback mode.
  useEffect(() => {
    if (!openThreadId || !activeRoomId) return;
    if (mode === "realtime") {
      if (roomReady?.roomId !== activeRoomId || !roomSocketRef.current) return;
      const sent = roomSocketRef.current.send({ type: "thread.open", parentId: openThreadId });
      if (!sent) setThreadLoading(false);
      return () => {
        roomSocketRef.current?.send({ type: "thread.close", parentId: openThreadId });
      };
    }
    if (mode === "polling") {
      let cancelled = false;
      void loadPollingThread(activeRoomId, openThreadId, () => cancelled)
        .catch(() => {
          if (!cancelled) setThreadReplies([]);
        })
        .finally(() => {
          if (!cancelled) setThreadLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }
  }, [activeRoomId, loadPollingThread, mode, openThreadId, roomReady]);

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
          setThreadDrafts((prev) => ({ ...prev, [threadDraftKey(room.id, threadId)]: { text, fromClaude: true } }));
          return `Prefilled thread reply draft in ${roomDisplayName(room, meId)}. Waiting for the user to review and send.`;
        }
        setDrafts((prev) => ({ ...prev, [room.id]: { text, fromClaude: true } }));
        return `Prefilled message draft in ${roomDisplayName(room, meId)}. Waiting for the user to review and send.`;
      },
    });
  }, [host, meId, roomsById, runSearch]);

  // Auto-scroll only on room switches / initial load or when new messages append while near the bottom
  // (never when prepending older history with `loadOlder()`).
  useEffect(() => {
    const newest = roomState.messages.at(-1) ?? null;
    const newestId = newest?.id ?? null;
    const prev = lastScrollRef.current;
    const roomChanged = prev.roomId !== activeRoomId;
    const initialLoad = !roomChanged && prev.newestId === null && newestId !== null;
    const appended = !roomChanged && prev.newestId !== null && newestId !== null && newestId !== prev.newestId;
    lastScrollRef.current = { roomId: activeRoomId, newestId };

    if (roomChanged || initialLoad) {
      if (newestId !== null) timelineEndRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
      return;
    }
    if (!appended || !newest) return;
    const mine = isPending(newest) || (meId !== null && newest.creator.id === meId);
    const scroller = timelineScrollRef.current;
    const nearBottom = !scroller || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < NEAR_BOTTOM_PX;
    if (mine || nearBottom) {
      timelineEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [activeRoomId, meId, roomState.messages]);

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
      const targetRoomId = activeRoomId;
      const draftKey = parentId ? threadDraftKey(targetRoomId, parentId) : targetRoomId;

      if (mode === "realtime" && roomSocketRef.current) {
        if (!parentId && roomHasNewerRef.current && roomSocketRef.current.send({ type: "history.around" })) {
          dispatchRoom({ type: "loading-page" });
        }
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
        const fromClaude = parentId ? (threadDraftsRef.current[draftKey]?.fromClaude ?? false) : (draftsRef.current[targetRoomId]?.fromClaude ?? false);
        pendingLiveSendsRef.current.set(clientMessageId, { roomId: targetRoomId, parentId, rawText, fromClaude });
        if (!parentId) {
          const now = new Date().toISOString();
          const optimistic: PendingMessage = {
            id: clientMessageId,
            clientMessageId,
            roomId: targetRoomId,
            creator: { id: (meId ?? "") as UserId, name: sessionRef.current?.me.name ?? "" },
            body,
            plainText: text,
            createdAt: now,
            updatedAt: now,
            editedAt: null,
            boosts: [],
            mentions: [],
            pending: true,
          };
          dispatchRoom({ type: "pending", message: optimistic });
          setDrafts((prev) => (prev[targetRoomId]?.text === rawText ? { ...prev, [targetRoomId]: EMPTY_DRAFT } : prev));
        } else {
          setThreadDrafts((prev) => (prev[draftKey]?.text === rawText ? { ...prev, [draftKey]: EMPTY_DRAFT } : prev));
        }
        return;
      }

      const targetKey = parentId ? `thread:${draftKey}` : `room:${targetRoomId}`;
      if (sendingTargetsRef.current.has(targetKey)) return;
      sendingTargetsRef.current.add(targetKey);
      setSendingTargets((prev) => ({ ...prev, [targetKey]: true }));
      try {
        await fallbackSendMessage(host, targetRoomId, text, parentId);
      } catch (error) {
        dispatchRoom({ type: "warn", message: error instanceof Error ? error.message : "Could not send message." });
        return;
      } finally {
        sendingTargetsRef.current.delete(targetKey);
        setSendingTargets((prev) => {
          const { [targetKey]: _, ...rest } = prev;
          return rest;
        });
      }

      // Send succeeded: clear draft only if the user hasn't edited it while the send was in flight.
      if (parentId) {
        setThreadDrafts((prev) => (prev[draftKey]?.text === rawText ? { ...prev, [draftKey]: EMPTY_DRAFT } : prev));
      } else {
        setDrafts((prev) => (prev[targetRoomId]?.text === rawText ? { ...prev, [targetRoomId]: EMPTY_DRAFT } : prev));
      }

      // Refresh independently so a transient poll error never reports a failed send or retains the sent draft.
      try {
        const page = await fallbackPollRoom(host, targetRoomId);
        if (activeRoomIdRef.current === targetRoomId) {
          applyPolledRoomPage(page, roomHasNewerRef.current && !parentId);
        }
        if (parentId && activeRoomIdRef.current === targetRoomId && openThreadIdRef.current === parentId) {
          await loadPollingThread(targetRoomId, parentId, () => activeRoomIdRef.current !== targetRoomId || openThreadIdRef.current !== parentId);
        }
      } catch {
        // The next polling tick will catch up.
      }
    },
    [activeRoomId, applyPolledRoomPage, canWrite, host, loadPollingThread, meId, mode],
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
    (message: Message, text: string) => {
      const trimmed = text.trim();
      if (!trimmed || mode !== "realtime" || !roomSocketRef.current) return;
      if (!canInlineEdit(message)) {
        setEditingMessage(null);
        dispatchRoom({ type: "warn", message: "Open Ember to edit messages with links, mentions, or formatting." });
        return;
      }
      if (trimmed === message.plainText.trim()) {
        setEditingMessage(null);
        return;
      }
      const sent = roomSocketRef.current.send({ type: "message.update", messageId: message.id, body: plainTextToMessageHtml(trimmed) });
      if (!sent) {
        dispatchRoom({ type: "warn", message: "Not connected yet. Your edit wasn't saved." });
        return;
      }
      setEditingMessage(null);
    },
    [mode],
  );

  const deleteMessage = useCallback(
    (messageId: string) => {
      if (mode !== "realtime" || !roomSocketRef.current) return;
      const sent = roomSocketRef.current.send({ type: "message.delete", messageId });
      if (!sent) dispatchRoom({ type: "warn", message: "Not connected yet. Could not delete message." });
    },
    [mode],
  );

  const loadOlder = useCallback(() => {
    if (!activeRoomId || !roomState.hasMore || roomState.loadingOlder || !roomState.oldestId) return;
    const targetRoomId = activeRoomId;
    const before = roomState.oldestId;
    if (mode === "realtime" && roomSocketRef.current) {
      const sent = roomSocketRef.current.send({ type: "history.before", before, limit: HISTORY_PAGE_SIZE });
      if (sent) dispatchRoom({ type: "loading-older" });
      else dispatchRoom({ type: "warn", message: "Not connected yet. Could not load older messages." });
    } else {
      dispatchRoom({ type: "loading-older" });
      void fallbackPollRoom(host, targetRoomId, { before })
        .then((page) => {
          if (activeRoomIdRef.current !== targetRoomId) return;
          dispatchRoom({
            type: "frame",
            now: Date.now(),
            frame: { type: "history", before, messages: page.messages, hasMore: page.hasMore },
          });
        })
        .catch((error) => {
          if (activeRoomIdRef.current !== targetRoomId) return;
          dispatchRoom({
            type: "frame",
            now: Date.now(),
            frame: { type: "error", message: error instanceof Error ? error.message : "Could not load older messages.", failed: "history.before" },
          });
        });
    }
  }, [activeRoomId, host, mode, roomState.hasMore, roomState.loadingOlder, roomState.oldestId]);

  const jumpToNewest = useCallback(() => {
    if (!activeRoomId || roomState.loadingPage) return;
    const targetRoomId = activeRoomId;
    if (mode === "realtime" && roomSocketRef.current) {
      const sent = roomSocketRef.current.send({ type: "history.around" });
      if (sent) dispatchRoom({ type: "loading-page" });
      else dispatchRoom({ type: "warn", message: "Not connected yet. Could not load newest messages." });
    } else {
      dispatchRoom({ type: "loading-page" });
      void fallbackPollRoom(host, targetRoomId)
        .then((page) => {
          if (activeRoomIdRef.current !== targetRoomId) return;
          applyPolledRoomPage(page, true);
        })
        .catch((error) => {
          if (activeRoomIdRef.current !== targetRoomId) return;
          dispatchRoom({
            type: "frame",
            now: Date.now(),
            frame: { type: "error", message: error instanceof Error ? error.message : "Could not load newest messages.", failed: "history.around" },
          });
        });
    }
  }, [activeRoomId, applyPolledRoomPage, host, mode, roomState.loadingPage]);

  const loadOlderThreadReplies = useCallback(() => {
    const oldestReply = threadReplies[0];
    if (!openThreadId || !threadHasMore || threadLoadingOlder || !oldestReply || mode !== "realtime" || !roomSocketRef.current) return;
    const sent = roomSocketRef.current.send({ type: "thread.before", parentId: openThreadId, before: oldestReply.id, limit: HISTORY_PAGE_SIZE });
    if (sent) setThreadLoadingOlder(true);
    else dispatchRoom({ type: "warn", message: "Not connected yet. Could not load older replies." });
  }, [mode, openThreadId, threadHasMore, threadLoadingOlder, threadReplies]);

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

  const activeDraft = activeRoomId ? (drafts[activeRoomId] ?? EMPTY_DRAFT) : EMPTY_DRAFT;
  const activeThreadKey = activeRoomId && openThreadId ? threadDraftKey(activeRoomId, openThreadId) : null;
  const activeThreadDraft = activeThreadKey ? (threadDrafts[activeThreadKey] ?? EMPTY_DRAFT) : EMPTY_DRAFT;
  const sendingRoom = activeRoomId ? Boolean(sendingTargets[`room:${activeRoomId}`]) : false;
  const sendingThread = activeThreadKey ? Boolean(sendingTargets[`thread:${activeThreadKey}`]) : false;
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
              void bootstrapEmber();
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
            onQueryChange={(next) => {
              setSearchQuery(next);
              if (!next.trim()) {
                searchRequestIdRef.current++;
                setSearchResults([]);
                setSearchLoading(false);
              }
            }}
            onSubmit={() => void runSearch(searchQuery, searchScopeRoomId)}
            onClose={() => setSearchOpen(false)}
            onSelectHit={(hit) => {
              setActiveRoomId(hit.room.id);
              setOpenThreadId(hit.message.parentId ?? null);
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

              <div ref={timelineScrollRef} className="flex-1 space-y-1 overflow-y-auto px-3 py-3">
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
                      onSaveEdit={(text) => saveEdit(message, text)}
                      onDelete={() => deleteMessage(message.id)}
                      onToggleBoost={(emoji) => toggleBoost(message, emoji)}
                      onOpenThread={() => setOpenThreadId(message.parentId ?? message.id)}
                      onAskClaude={() => askClaudeAboutThread(message.parentId ?? message.id)}
                      onOpenLink={(url) => void host.openLink(url)}
                      onSelectRoom={selectRoom}
                    />
                  ))
                )}

                {roomState.hasNewer && (
                  <div className="flex justify-center pt-2">
                    <button
                      type="button"
                      disabled={roomState.loadingPage}
                      onClick={jumpToNewest}
                      className="cursor-pointer rounded-md border border-border bg-surface px-3 py-1 text-xs font-medium text-foreground hover:bg-hover disabled:opacity-50"
                    >
                      {roomState.loadingPage ? "Loading newest…" : "Jump to newest messages"}
                    </button>
                  </div>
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
                      sending={sendingRoom}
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
                        session={session}
                        realtime={mode === "realtime"}
                        peopleById={peopleById}
                        roomsById={roomsById}
                        onOpenLink={(url) => void host.openLink(url)}
                        onSelectRoom={selectRoom}
                      />
                    </div>
                  )}

                  {threadHasMore && (
                    <div className="flex justify-center pb-1">
                      <button
                        type="button"
                        disabled={threadLoadingOlder}
                        onClick={loadOlderThreadReplies}
                        className="cursor-pointer rounded-md border border-border bg-surface px-2.5 py-1 text-xs font-medium text-muted-foreground hover:bg-hover hover:text-foreground disabled:opacity-50"
                      >
                        {threadLoadingOlder ? "Loading older…" : "Load older replies"}
                      </button>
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
                        onSaveEdit={(text) => saveEdit(reply, text)}
                        onDelete={() => deleteMessage(reply.id)}
                        onToggleBoost={(emoji) => toggleBoost(reply, emoji)}
                        onOpenLink={(url) => void host.openLink(url)}
                        onSelectRoom={selectRoom}
                      />
                    ))
                  )}
                </div>

                {canWrite && activeThreadKey && (
                  <div className="border-t border-border p-2.5">
                    <ComposerBox
                      value={activeThreadDraft.text}
                      fromClaude={activeThreadDraft.fromClaude}
                      sending={sendingThread}
                      placeholder="Reply in thread…"
                      onChange={(text) =>
                        setThreadDrafts((prev) => ({ ...prev, [activeThreadKey]: { text, fromClaude: prev[activeThreadKey]?.fromClaude ?? false } }))
                      }
                      onSend={() => void sendMessage(activeThreadDraft.text, openThreadId)}
                      onClearClaudeFlag={() =>
                        setThreadDrafts((prev) => ({ ...prev, [activeThreadKey]: { text: activeThreadDraft.text, fromClaude: false } }))
                      }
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
  message: Message | PendingMessage;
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
  const pending = isPending(message);
  const failed = pending && message.failed === true;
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
    <article
      className={cn(
        "group relative flex gap-2.5 rounded-lg px-2 py-1.5 transition-colors hover:bg-message-hover",
        compact && "px-1.5 py-1",
        pending && !failed && "opacity-60",
      )}
    >
      <img src={avatarSrc} alt="" className={cn("mt-0.5 flex-none rounded-full object-cover", compact ? "size-7" : "size-8")} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="truncate text-sm font-semibold text-foreground">{author?.name ?? message.creator.name}</span>
          <time dateTime={message.createdAt} className="text-[11px] text-muted-foreground">
            {formatClock(message.createdAt)}
          </time>
          {message.editedAt && <span className="text-[11px] text-muted-foreground">(edited)</span>}
          {pending && !failed && <span className="text-[11px] text-muted-foreground">Sending…</span>}
          {failed && <span className="text-[11px] font-medium text-destructive">Not sent</span>}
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
            session={session}
            realtime={realtime}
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
      {!pending && !message.deleted && !message.joined && editing === null && (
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
              {canInlineEdit(message) && (
                <button
                  type="button"
                  onClick={onStartEdit}
                  aria-label="Edit message"
                  className="flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-hover hover:text-foreground"
                >
                  <EditPencil className="size-3.5" />
                </button>
              )}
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
  sending = false,
  placeholder,
  onChange,
  onSend,
  onClearClaudeFlag,
}: {
  value: string;
  fromClaude: boolean;
  sending?: boolean;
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
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              if (!sending) onSend();
            }
          }}
          rows={1}
          placeholder={placeholder}
          className="max-h-32 min-h-[34px] flex-1 resize-none bg-transparent px-2 py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
        />
        <button
          type="button"
          disabled={sending || !value.trim()}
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
