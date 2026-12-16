import {
  avatarSvg,
  roomSocketQuery,
  workspaceSocketQuery,
  type Directory,
  type DirectoryUser,
  type Message,
  type Room,
  type RoomId,
  type Sidebar,
  type ThreadRepliesPage,
  type UserId,
} from "@ember/protocol";
import { OUTSIDE_APP_PREFIX, OUTSIDE_APP_PROTOCOL, OUTSIDE_APP_TOKEN_PREFIX, type OutsideAppSession } from "@ember/protocol/outside";
import { useEffect, useState } from "react";
import type { McpAppHost } from "./host";

// Authenticated API, WebSocket URL/subprotocol helpers, avatar blob caching, file links, and
// tool-polling fallback helpers for Ember's sandboxed MCP App view.

/** Refresh the 15-minute embed token 3 minutes before expiry. */
export const TOKEN_REFRESH_LEAD_MS = 3 * 60_000;

export interface OutsideSearchHit {
  room: { id: RoomId; kind: Room["kind"]; name: string };
  message: Message;
}

export interface OutsideSearchResponse {
  matches: OutsideSearchHit[];
  next: number | null;
}

export class OutsideApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Builds the `Sec-WebSocket-Protocol` pair for `/api/outside-app/*` WebSockets. */
export const outsideSocketProtocols = (token: string): string[] => [OUTSIDE_APP_PROTOCOL, `${OUTSIDE_APP_TOKEN_PREFIX}${token}`];

/** Builds the Workspace WebSocket URL for the MCP App view. */
export const outsideWorkspaceSocketUrl = (wsOrigin: string, visible: boolean) =>
  `${wsOrigin}${OUTSIDE_APP_PREFIX}/socket${workspaceSocketQuery({ visible })}`;

/** Builds a ChatRoom WebSocket URL for the MCP App view. */
export const outsideRoomSocketUrl = (wsOrigin: string, roomId: RoomId, params: { visible: boolean; since?: number }) =>
  `${wsOrigin}${OUTSIDE_APP_PREFIX}/rooms/${encodeURIComponent(roomId)}/socket${roomSocketQuery(params)}`;

/** Performs a Bearer-authenticated request against `/api/outside-app/*`. */
export async function outsideFetchJson<T>(session: OutsideAppSession, path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${session.token}`);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const response = await fetch(`${session.apiOrigin}${OUTSIDE_APP_PREFIX}${path}`, {
    ...init,
    headers,
    mode: "cors",
    credentials: "omit",
  });
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  const data = text ? (JSON.parse(text) as { error?: string } & T) : ({} as { error?: string } & T);
  if (!response.ok) throw new OutsideApiError(response.status, data.error ?? `Request failed (${response.status})`);
  return data;
}

export const fetchOutsideSidebar = (session: OutsideAppSession) => outsideFetchJson<Sidebar>(session, "/sidebar");
export const fetchOutsideDirectory = (session: OutsideAppSession) => outsideFetchJson<Directory>(session, "/directory");
export const markOutsideRoomRead = (session: OutsideAppSession, roomId: RoomId) =>
  outsideFetchJson<void>(session, `/rooms/${encodeURIComponent(roomId)}/read`, { method: "POST" });
export const fetchOutsideThreadReplies = (session: OutsideAppSession, roomId: RoomId, threadId: string, before?: string) => {
  const query = before ? `?before=${encodeURIComponent(before)}` : "";
  return outsideFetchJson<ThreadRepliesPage>(session, `/rooms/${encodeURIComponent(roomId)}/threads/${encodeURIComponent(threadId)}/replies${query}`);
};
export const markOutsideThreadRead = (session: OutsideAppSession, roomId: RoomId, threadId: string, upTo?: string) =>
  outsideFetchJson<void>(session, `/rooms/${encodeURIComponent(roomId)}/threads/${encodeURIComponent(threadId)}/read`, {
    method: "POST",
    body: JSON.stringify(upTo ? { upTo } : {}),
  });
export const searchOutsideMessages = (session: OutsideAppSession, query: string, roomId?: RoomId, after?: number | null) => {
  const params = new URLSearchParams({ q: query });
  if (roomId) params.set("room_id", roomId);
  if (after !== null && after !== undefined) params.set("after", String(after));
  return outsideFetchJson<OutsideSearchResponse>(session, `/searches?${params.toString()}`);
};

/** Tool-backed fallback helpers (used automatically if direct HTTP/WS is blocked by a host CSP). */
export async function fallbackBootstrap(host: McpAppHost) {
  return host.callTool<{ workspaceName: string; me: { id: UserId; name: string; administrator: boolean }; scopes: OutsideAppSession["scopes"]; sidebar: Sidebar }>(
    "ember_app_bootstrap",
    {},
  );
}

export async function fallbackPollRoom(host: McpAppHost, roomId: RoomId, cursor?: { before?: string; after?: string }) {
  return host.callTool<{ room: Room; messages: Message[]; hasMore: boolean; hasNewer: boolean }>("ember_app_poll_room", {
    room_id: roomId,
    ...(cursor?.before && { before: cursor.before }),
    ...(cursor?.after && { after: cursor.after }),
  });
}

export async function fallbackSendMessage(host: McpAppHost, roomId: RoomId, text: string, threadId?: string) {
  return host.callTool<{ room: { id: string }; message: { id: string } }>("send_message", {
    room_id: roomId,
    text,
    ...(threadId && { thread_id: threadId }),
  });
}

export async function fallbackMarkRead(host: McpAppHost, roomId: RoomId) {
  return host.callTool<{ ok: boolean }>("ember_app_mark_read", { room_id: roomId });
}

export async function fallbackToggleBoost(host: McpAppHost, roomId: RoomId, messageId: string, content: string) {
  return host.callTool<{ added: boolean }>("ember_app_toggle_boost", { room_id: roomId, message_id: messageId, content });
}

/** Extracts `<token>` from Ember's `/users/<token>/avatar` path so we can fetch it via `/api/outside-app/avatars/:token`. */
function avatarTokenFromUrl(avatarUrl: string | undefined): string | null {
  if (!avatarUrl) return null;
  const match = avatarUrl.match(/\/users\/([^/?]+)\/avatar/);
  return match?.[1] ?? null;
}

/** Cached `blob:` URLs for authenticated avatars, keyed by `${apiOrigin}${avatarUrl}`. */
const avatarCache = new Map<string, string>();
const avatarInflight = new Map<string, Promise<string | null>>();

/** Resets cached avatar blob URLs (on teardown or tests). */
export function clearAvatarCache(): void {
  for (const url of avatarCache.values()) URL.revokeObjectURL(url);
  avatarCache.clear();
  avatarInflight.clear();
}

/** Instant inline SVG data URI fallback matching Ember's initials avatar while an uploaded photo loads. */
export function initialsAvatarDataUrl(userId: UserId, name: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(avatarSvg(userId, name))}`;
}

/**
 * Loads a user's avatar inside the sandbox via `Authorization: Bearer` fetch -> `blob:` URL,
 * showing Ember's instant initials SVG immediately until the image resolves.
 */
export function useOutsideAvatar(
  user: Pick<DirectoryUser, "id" | "name"> & { avatarUrl?: string },
  session: OutsideAppSession | null,
  realtimeEnabled: boolean,
): string {
  const fallback = initialsAvatarDataUrl(user.id, user.name);
  const token = avatarTokenFromUrl(user.avatarUrl);
  const cacheKey = session && token ? `${session.apiOrigin}${user.avatarUrl}` : null;
  const [src, setSrc] = useState<string>(() => (cacheKey && avatarCache.get(cacheKey)) || fallback);

  useEffect(() => {
    if (!realtimeEnabled || !session || !token || !cacheKey) {
      setSrc(fallback);
      return;
    }
    const cached = avatarCache.get(cacheKey);
    if (cached) {
      setSrc(cached);
      return;
    }
    setSrc(fallback);
    let cancelled = false;
    let loading = avatarInflight.get(cacheKey);
    if (!loading) {
      loading = fetch(`${session.apiOrigin}${OUTSIDE_APP_PREFIX}/avatars/${token}`, {
        headers: { Authorization: `Bearer ${session.token}` },
        mode: "cors",
        credentials: "omit",
      })
        .then(async (res) => {
          if (!res.ok) return null;
          const blob = await res.blob();
          const objectUrl = URL.createObjectURL(blob);
          avatarCache.set(cacheKey, objectUrl);
          return objectUrl;
        })
        .catch(() => null)
        .finally(() => avatarInflight.delete(cacheKey));
      avatarInflight.set(cacheKey, loading);
    }
    void loading.then((resolved) => {
      if (!cancelled && resolved) setSrc(resolved);
    });
    return () => {
      cancelled = true;
    };
  }, [cacheKey, fallback, realtimeEnabled, session, token]);

  return src;
}

/** Ember's own addresses of a room's files and previews, which open only for a session's cookie. */
const FILE_ADDRESS = /^\/(?:files|previews)\//;

/** Links made for this connection's files, keyed by `${apiOrigin}${address}`, and those being made. */
const fileLinks = new Map<string, string>();
const fileLinksInflight = new Map<string, Promise<string | null>>();

/** Forgets the links made for files (on teardown or tests). */
export function clearFileLinks(): void {
  fileLinks.clear();
  fileLinksInflight.clear();
}

/**
 * The link the sandbox's `<img>`, `<video>` or `<audio>` loads the file at Ember's `address` from: Ember
 * opens a room's files only for a session's cookie, which the sandbox hasn't got, so the view asks over
 * the Bearer API for a link made for this connection, which opens that file alone while the connection
 * reaches its room. Undefined while it's being made, and null when it can't be, as in the tool-polling
 * fallback, so that the view shows the file as a link to open in Ember.
 */
export function useOutsideFileLink(address: string | null, session: OutsideAppSession | null, realtimeEnabled: boolean): string | null | undefined {
  const linkable = address !== null && FILE_ADDRESS.test(address) ? address : null;
  const cacheKey = session && linkable ? `${session.apiOrigin}${linkable}` : null;
  const [link, setLink] = useState<string | null | undefined>(() => (realtimeEnabled && cacheKey ? fileLinks.get(cacheKey) : null));

  useEffect(() => {
    if (!realtimeEnabled || !session || !linkable || !cacheKey) {
      setLink(null);
      return;
    }
    const made = fileLinks.get(cacheKey);
    if (made) {
      setLink(made);
      return;
    }
    setLink(undefined);
    let cancelled = false;
    let loading = fileLinksInflight.get(cacheKey);
    if (!loading) {
      loading = outsideFetchJson<{ url: string }>(session, `/file-links${linkable}`)
        .then(({ url }) => {
          const absolute = `${session.apiOrigin}${url}`;
          fileLinks.set(cacheKey, absolute);
          return absolute;
        })
        .catch(() => null)
        .finally(() => fileLinksInflight.delete(cacheKey));
      fileLinksInflight.set(cacheKey, loading);
    }
    void loading.then((resolved) => {
      if (!cancelled) setLink(resolved);
    });
    return () => {
      cancelled = true;
    };
  }, [cacheKey, linkable, realtimeEnabled, session]);

  return link;
}
