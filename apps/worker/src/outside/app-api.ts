import {
  CloseCode,
  hasWords,
  HISTORY_PAGE_SIZE,
  isRoomId,
  MAX_ID_LENGTH,
  MAX_SEARCH_LENGTH,
  searchWords,
  type Directory,
  type Message,
  type Room,
  type RoomId,
  type Sidebar,
  type ThreadRepliesPage,
  type UserId,
} from "@ember/protocol";
import { OUTSIDE_APP_PREFIX, OUTSIDE_APP_PROTOCOL } from "@ember/protocol/outside";
import { clientOf } from "../auth";
import { avatarTokenUser, directoryOf } from "../avatar-tokens";
import { avatarResponse } from "../avatars";
import { jsonBodyOf } from "../bodies";
import {
  ADDRESS_HEADER,
  AUTHORIZED_AT_HEADER,
  BANNED_HEADER,
  HANG_HEADER,
  OPEN_ONLY_HEADER,
  OUTSIDE_CONNECTION_HEADER,
  READ_ONLY_HEADER,
  ROOM_HEADER,
  SESSION_HEADER,
  USER_HEADER,
} from "../chat-room";
import { sharedDb } from "../db";
import type { Env } from "../env";
import { fileAddressOf, isSignedAddress, servedFile, type FileAddress } from "../files/serving";
import { urlOf } from "../request-url";
import { taggedAddress } from "../revocations";
import { searchIndex } from "../search-index";
import { matchesOf } from "../searches";
import { closedAtOnce } from "../sockets";
import { MessageStore } from "../store";
import { CREDENTIALS_HEADER, workspace, WORKSPACE_OUTSIDE_CONNECTION_HEADER } from "../workspace";
import { claudeSandboxOrigin } from "./app-meta";
import { isOutsideFileToken, outsideAppTokenFromProtocols, outsideFileTokenOf, verifyOutsideAppToken, type OutsideAppClaims } from "./app-tokens";

// Origin-pinned, zero-cookie HTTP and WebSocket routes for Ember's interactive Claude MCP App
// (`/api/outside-app/*`). Every request must carry the exact deterministic `*.claudemcpcontent.com`
// sandbox `Origin` for this Ember deployment and a valid, short-lived HMAC embed token minted by
// the app-only `ember_app_session` tool, always verified against live `outside_connections` state.

const NO_STORE = { "Cache-Control": "no-store" };
const SEARCH_LIMIT = 20;
const isThreadId = (threadId: string) => threadId.length > 0 && threadId.length <= MAX_ID_LENGTH;

/** Extracts a Bearer token from `Authorization`, or null if absent or malformed. */
function bearerOf(request: Request): string | null {
  const [scheme, token, ...rest] = (request.headers.get("Authorization") ?? "").trim().split(/\s+/);
  return scheme?.toLowerCase() === "bearer" && token && rest.length === 0 ? token : null;
}

/** Adds strict single-origin CORS headers for Claude's sandbox iframe onto an HTTP response. */
function withSandboxCors(response: Response, allowedOrigin: string, noStore = true): Response {
  if (response.webSocket) return response;
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", allowedOrigin);
  headers.set("Vary", "Origin");
  if (noStore && !headers.has("Cache-Control")) headers.set("Cache-Control", "no-store");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

const forbiddenOrigin = () => Response.json({ error: "Origin not allowed" }, { status: 403, headers: NO_STORE });
const problem = (status: number, message: string, allowedOrigin: string) =>
  withSandboxCors(Response.json({ error: message }, { status, headers: NO_STORE }), allowedOrigin);

function preflight(allowedOrigin: string): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": allowedOrigin,
      Vary: "Origin",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Max-Age": "86400",
    },
  });
}

function present(value: string | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function segmentText(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return "";
  }
}

/** Verifies the HTTP Bearer embed token against `SESSION_SECRET` and this Ember's origin. */
async function verifiedBearer(request: Request, env: Env, origin: string): Promise<OutsideAppClaims | null> {
  const token = bearerOf(request);
  return token ? verifyOutsideAppToken(env.SESSION_SECRET, token, origin) : null;
}

/** Wraps a `101` WebSocket upgrade response echoing `Sec-WebSocket-Protocol: ember-app`. */
function withSubprotocol(response: Response): Response {
  if (!response.webSocket) return response;
  const headers = new Headers(response.headers);
  headers.set("Sec-WebSocket-Protocol", OUTSIDE_APP_PROTOCOL);
  return new Response(null, { status: 101, webSocket: response.webSocket, headers });
}

/** `GET /api/outside-app/socket`: opens a real-time Workspace WebSocket for an MCP App view. */
async function connectOutsideWorkspace(request: Request, env: Env, origin: string, allowedOrigin: string): Promise<Response> {
  if (request.headers.get("Upgrade") !== "websocket") return problem(426, "Expected a WebSocket upgrade", allowedOrigin);
  const token = outsideAppTokenFromProtocols(request.headers.get("Sec-WebSocket-Protocol"));
  const claims = token ? await verifyOutsideAppToken(env.SESSION_SECRET, token, origin) : null;
  if (!claims) return problem(401, "Invalid or expired session token", allowedOrigin);
  const headers = new Headers(request.headers);
  headers.delete(CREDENTIALS_HEADER);
  headers.set(WORKSPACE_OUTSIDE_CONNECTION_HEADER, claims.cid);
  const response = await workspace(env).fetch(new Request(request, { headers }));
  return response.webSocket ? withSubprotocol(response) : withSandboxCors(response, allowedOrigin);
}

/** `GET /api/outside-app/rooms/:roomId/socket`: opens a real-time ChatRoom WebSocket for an MCP App view. */
async function connectOutsideRoom(request: Request, env: Env, origin: string, allowedOrigin: string, roomId: RoomId): Promise<Response> {
  if (request.headers.get("Upgrade") !== "websocket") return problem(426, "Expected a WebSocket upgrade", allowedOrigin);
  const token = outsideAppTokenFromProtocols(request.headers.get("Sec-WebSocket-Protocol"));
  const claims = token ? await verifyOutsideAppToken(env.SESSION_SECRET, token, origin) : null;
  if (!claims) return problem(401, "Invalid or expired session token", allowedOrigin);
  const ip = clientOf(request, env).ip;
  const access = await workspace(env).outsideAppRoomAccess(claims.cid, roomId, ip);
  if (access === "off") return problem(404, "Not found", allowedOrigin);
  if (!access) return closedAtOnce(CloseCode.Revoked, OUTSIDE_APP_PROTOCOL);
  if (!access.member) return closedAtOnce(CloseCode.NotFound, OUTSIDE_APP_PROTOCOL);

  const headers = new Headers(request.headers);
  headers.set(USER_HEADER, JSON.stringify(access.user));
  headers.set(ROOM_HEADER, roomId);
  headers.delete(SESSION_HEADER);
  headers.set(OUTSIDE_CONNECTION_HEADER, access.connectionId);
  headers.set(OPEN_ONLY_HEADER, String(access.openOnly));
  headers.set(READ_ONLY_HEADER, String(access.readOnly));
  headers.set(AUTHORIZED_AT_HEADER, String(access.authorizedAt));
  headers.set(BANNED_HEADER, String(access.banned));
  headers.set(HANG_HEADER, "false");
  const address = taggedAddress(ip);
  if (address !== null) headers.set(ADDRESS_HEADER, address);
  else headers.delete(ADDRESS_HEADER);
  const response = await env.CHAT_ROOM.getByName(roomId).fetch(new Request(request, { headers }));
  return response.webSocket ? withSubprotocol(response) : withSandboxCors(response, allowedOrigin);
}

/** `GET /api/outside-app/sidebar`: scope-filtered rooms, sections, unreads, and live hangs. */
async function outsideSidebar(request: Request, env: Env, origin: string, allowedOrigin: string): Promise<Response> {
  const claims = await verifiedBearer(request, env, origin);
  if (!claims) return problem(401, "Invalid or expired session token", allowedOrigin);
  const sidebar = await workspace(env).outsideAppSidebar(claims.cid);
  if (sidebar === "off") return problem(404, "Not found", allowedOrigin);
  if (!sidebar) return problem(401, "Connection ended", allowedOrigin);
  return withSandboxCors(Response.json(sidebar satisfies Sidebar, { headers: NO_STORE }), allowedOrigin);
}

/** `GET /api/outside-app/directory`: workspace people directory with avatar paths. */
async function outsideDirectory(request: Request, env: Env, origin: string, allowedOrigin: string): Promise<Response> {
  const claims = await verifiedBearer(request, env, origin);
  if (!claims) return problem(401, "Invalid or expired session token", allowedOrigin);
  const entries = await workspace(env).outsideAppDirectory(claims.cid);
  if (entries === "off") return problem(404, "Not found", allowedOrigin);
  if (!entries) return problem(401, "Connection ended", allowedOrigin);
  const users = await directoryOf(entries, env.SESSION_SECRET);
  return withSandboxCors(Response.json({ users } satisfies Directory, { headers: NO_STORE }), allowedOrigin);
}

/** `GET /api/outside-app/searches`: scope-filtered FTS5 message search across reached rooms. */
async function outsideSearch(request: Request, env: Env, origin: string, allowedOrigin: string): Promise<Response> {
  const claims = await verifiedBearer(request, env, origin);
  if (!claims) return problem(401, "Invalid or expired session token", allowedOrigin);
  const conn = await workspace(env).outsideAppConnection(claims.cid);
  if (conn === "off") return problem(404, "Not found", allowedOrigin);
  if (!conn) return problem(401, "Connection ended", allowedOrigin);
  const params = urlOf(request).searchParams;
  const words = present(params.get("q")) ?? "";
  if (!hasWords(words)) return withSandboxCors(Response.json({ matches: [], next: null }, { headers: NO_STORE }), allowedOrigin);
  if (words.length > MAX_SEARCH_LENGTH) return problem(400, "Search query is too long", allowedOrigin);
  const roomParam = present(params.get("room_id"));
  const afterRaw = present(params.get("after"));
  const afterNum = afterRaw === undefined ? null : Number(afterRaw);
  if (afterNum !== null && !Number.isSafeInteger(afterNum)) return problem(400, "Invalid cursor", allowedOrigin);

  const reach = { userId: conn.user.id, scopes: conn.scopes };
  const readable = await workspace(env).outsideReadable(reach);
  const rooms = roomParam === undefined ? readable : readable.filter(({ id }) => id === roomParam);
  if (rooms.length === 0) return withSandboxCors(Response.json({ matches: [], next: null }, { headers: NO_STORE }), allowedOrigin);
  const { hits, next } = await searchIndex(env).search({
    words: searchWords(words),
    roomIds: rooms.map(({ id }) => id),
    searcherId: conn.user.id,
    sort: "newest",
    after: afterNum,
  });
  const taken = hits.slice(0, SEARCH_LIMIT);
  const found = await matchesOf(env, taken);
  const stillReached = new Set((await workspace(env).outsideReadable(reach)).map(({ id }) => id));
  const byId = new Map<RoomId, Room>(rooms.filter(({ id }) => stillReached.has(id)).map((room) => [room.id, room]));
  const matches = found.flatMap(({ message }) => {
    const room = byId.get(message.roomId);
    return room ? [{ room: { id: room.id, kind: room.kind, name: roomNameOf(room, conn.user.id) }, message }] : [];
  });
  return withSandboxCors(
    Response.json({ matches, next: taken.length < hits.length ? taken.at(-1)!.number : next } satisfies { matches: Array<{ room: { id: RoomId; kind: Room["kind"]; name: string }; message: Message }>; next: number | null }, {
      headers: NO_STORE,
    }),
    allowedOrigin,
  );
}

function roomNameOf(room: Room, userId: UserId): string {
  if (room.kind !== "direct") return room.name;
  const others = room.members.filter(({ id }) => id !== userId);
  return (others.length > 0 ? others : room.members).map(({ name }) => name).join(", ");
}

/** `POST /api/outside-app/rooms/:roomId/read`: marks a room read for the connected user. */
async function outsideMarkRoomRead(request: Request, env: Env, origin: string, allowedOrigin: string, roomId: RoomId): Promise<Response> {
  const claims = await verifiedBearer(request, env, origin);
  if (!claims) return problem(401, "Invalid or expired session token", allowedOrigin);
  const access = await workspace(env).outsideAppRoomAccess(claims.cid, roomId, null);
  if (access === "off") return problem(404, "Not found", allowedOrigin);
  if (!access) return problem(401, "Connection ended", allowedOrigin);
  if (!access.member) return problem(404, "Room not found", allowedOrigin);
  await env.CHAT_ROOM.getByName(roomId).outsideRead(roomId, access.user.id);
  return withSandboxCors(new Response(null, { status: 204 }), allowedOrigin);
}

/** `GET /api/outside-app/rooms/:roomId/threads/:threadId/replies`: loads a page of thread replies. */
async function outsideThreadReplies(request: Request, env: Env, origin: string, allowedOrigin: string, roomId: RoomId, threadId: string): Promise<Response> {
  if (!isThreadId(threadId)) return problem(404, "Message not found", allowedOrigin);
  const claims = await verifiedBearer(request, env, origin);
  if (!claims) return problem(401, "Invalid or expired session token", allowedOrigin);
  const access = await workspace(env).outsideAppRoomAccess(claims.cid, roomId, null);
  if (access === "off") return problem(404, "Not found", allowedOrigin);
  if (!access) return problem(401, "Connection ended", allowedOrigin);
  if (!access.member) return problem(404, "Room not found", allowedOrigin);
  const params = urlOf(request).searchParams;
  const before = present(params.get("before"));
  if (before !== undefined && before.length > MAX_ID_LENGTH) return problem(400, "Invalid cursor", allowedOrigin);
  const rawLimit = present(params.get("limit"));
  const parsedLimit = rawLimit === undefined ? NaN : Number(rawLimit);
  const limit = Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.min(Math.floor(parsedLimit), 100) : HISTORY_PAGE_SIZE;
  const db = sharedDb(env);
  const page: ThreadRepliesPage = db
    ? await new MessageStore(db, roomId, env.SESSION_SECRET).repliesPage(threadId, before, limit)
    : await env.CHAT_ROOM.getByName(roomId).threadReplies(roomId, threadId, before, limit);
  return withSandboxCors(Response.json(page satisfies ThreadRepliesPage, { headers: NO_STORE }), allowedOrigin);
}

/** `POST /api/outside-app/rooms/:roomId/threads/:threadId/read`: marks a thread read. */
async function outsideMarkThreadRead(request: Request, env: Env, origin: string, allowedOrigin: string, roomId: RoomId, threadId: string): Promise<Response> {
  if (!isThreadId(threadId)) return problem(404, "Message not found", allowedOrigin);
  const claims = await verifiedBearer(request, env, origin);
  if (!claims) return problem(401, "Invalid or expired session token", allowedOrigin);
  const body = await jsonBodyOf(request).catch(() => null);
  const upTo = typeof body === "object" && body !== null && "upTo" in body && typeof (body as { upTo?: unknown }).upTo === "string" ? (body as { upTo: string }).upTo : undefined;
  const marked = await workspace(env).outsideAppMarkThreadRead(claims.cid, roomId, threadId, upTo);
  if (marked === "off") return problem(404, "Not found", allowedOrigin);
  if (marked === null) return problem(401, "Connection ended", allowedOrigin);
  if (marked === "not found") return problem(404, "Room not found", allowedOrigin);
  return withSandboxCors(new Response(null, { status: 204 }), allowedOrigin);
}

/** `GET /api/outside-app/avatars/:token`: authenticated avatar proxy for sandboxed MCP App views. */
async function outsideAvatar(request: Request, env: Env, origin: string, allowedOrigin: string, token: string): Promise<Response> {
  const claims = await verifiedBearer(request, env, origin);
  if (!claims) return problem(401, "Invalid or expired session token", allowedOrigin);
  const userId = await avatarTokenUser(token, env.SESSION_SECRET);
  if (userId === null) return problem(404, "Not found", allowedOrigin);
  const owner = await workspace(env).outsideAppAvatarOwner(claims.cid, userId);
  if (owner === "off") return problem(404, "Not found", allowedOrigin);
  if (owner === null) return problem(401, "Connection ended", allowedOrigin);
  if (owner === "not found") return problem(404, "Not found", allowedOrigin);
  return withSandboxCors(await avatarResponse(request, env, userId, owner), allowedOrigin, false);
}

/** A link's connection and token, then the address of the file it opens: `/links/<connection>/<token>/files/…` or `/previews/…`. */
const FILE_LINK = /^\/links\/([^/]+)\/([0-9a-f]{32})(\/(?:files|previews)\/.+)$/s;

/** The signed file address `path` names, or null for an address Ember didn't make. */
async function signedAddressOf(env: Env, path: string): Promise<FileAddress | null> {
  const address = fileAddressOf(path);
  return address && (await isSignedAddress(env.SESSION_SECRET, address)) ? address : null;
}

/**
 * `GET /api/outside-app/file-links/files/…` (or `/previews/…`): the link this connection's view loads the
 * file at that address from, into an `<img>`, `<video>` or `<audio>`, which send no Bearer token.
 */
async function outsideFileLink(request: Request, env: Env, origin: string, allowedOrigin: string, path: string): Promise<Response> {
  const claims = await verifiedBearer(request, env, origin);
  if (!claims) return problem(401, "Invalid or expired session token", allowedOrigin);
  const address = await signedAddressOf(env, path);
  if (!address) return problem(404, "Not found", allowedOrigin);
  const access = await workspace(env).outsideAppRoomAccess(claims.cid, address.roomId, clientOf(request, env).ip);
  if (access === "off") return problem(404, "Not found", allowedOrigin);
  if (!access) return problem(401, "Connection ended", allowedOrigin);
  if (!access.member) return problem(404, "Not found", allowedOrigin);
  const token = await outsideFileTokenOf(env.SESSION_SECRET, claims.cid, address.roomId, address.key);
  return withSandboxCors(Response.json({ url: `${OUTSIDE_APP_PREFIX}/links/${encodeURIComponent(claims.cid)}/${token}${path}` }, { headers: NO_STORE }), allowedOrigin);
}

/**
 * `GET|HEAD /api/outside-app/links/<connection>/<token>/files/…`: the file a link from `outsideFileLink`
 * opens, or its preview, while the connection still reaches the file's room. A link that's ended, or
 * that Ember didn't make, answers 404.
 */
async function outsideLinkedFile(request: Request, env: Env, allowedOrigin: string, connectionId: string, token: string, path: string): Promise<Response> {
  const address = await signedAddressOf(env, path);
  if (!address || !(await isOutsideFileToken(env.SESSION_SECRET, connectionId, address.roomId, address.key, token))) return problem(404, "Not found", allowedOrigin);
  const access = await workspace(env).outsideAppRoomAccess(connectionId, address.roomId, clientOf(request, env).ip);
  if (!access || access === "off" || !access.member) return problem(404, "Not found", allowedOrigin);
  const served = withSandboxCors(await servedFile(request, env, address), allowedOrigin, false);
  // A <video> or <audio> loading with crossorigin reads the ranges it's sent.
  served.headers.set("Access-Control-Expose-Headers", "Accept-Ranges, Content-Length, Content-Range");
  return served;
}

/**
 * Matches and handles `/api/outside-app/*` requests with strict sandbox `Origin` validation.
 * Invoked inside `outsideAction` (`outside/api.ts`) so it is automatically gated by the workspace's
 * Outside AI switch and runs before cookie-CSRF guards.
 */
export function outsideAppAction(request: Request, env: Env, pathname: string): (() => Promise<Response>) | null {
  if (!pathname.startsWith(`${OUTSIDE_APP_PREFIX}/`)) return null;
  const sub = pathname.slice(OUTSIDE_APP_PREFIX.length);
  return async () => {
    const origin = urlOf(request).origin;
    const allowedOrigin = await claudeSandboxOrigin(origin);
    if (request.headers.get("Origin") !== allowedOrigin) return forbiddenOrigin();
    if (request.method === "OPTIONS") return preflight(allowedOrigin);

    if (sub === "/socket" && request.method === "GET") return connectOutsideWorkspace(request, env, origin, allowedOrigin);
    if (sub === "/sidebar" && request.method === "GET") return outsideSidebar(request, env, origin, allowedOrigin);
    if (sub === "/directory" && request.method === "GET") return outsideDirectory(request, env, origin, allowedOrigin);
    if (sub === "/searches" && request.method === "GET") return outsideSearch(request, env, origin, allowedOrigin);

    const roomSocket = sub.match(/^\/rooms\/([^/]+)\/socket$/);
    if (roomSocket && request.method === "GET") {
      return isRoomId(roomSocket[1]!) ? connectOutsideRoom(request, env, origin, allowedOrigin, roomSocket[1]!) : problem(404, "Room not found", allowedOrigin);
    }

    const roomRead = sub.match(/^\/rooms\/([^/]+)\/read$/);
    if (roomRead && request.method === "POST") {
      return isRoomId(roomRead[1]!) ? outsideMarkRoomRead(request, env, origin, allowedOrigin, roomRead[1]!) : problem(404, "Room not found", allowedOrigin);
    }

    const threadReplies = sub.match(/^\/rooms\/([^/]+)\/threads\/([^/]+)\/replies$/);
    if (threadReplies && request.method === "GET") {
      return isRoomId(threadReplies[1]!)
        ? outsideThreadReplies(request, env, origin, allowedOrigin, threadReplies[1]!, segmentText(threadReplies[2]!))
        : problem(404, "Room not found", allowedOrigin);
    }

    const threadRead = sub.match(/^\/rooms\/([^/]+)\/threads\/([^/]+)\/read$/);
    if (threadRead && request.method === "POST") {
      return isRoomId(threadRead[1]!)
        ? outsideMarkThreadRead(request, env, origin, allowedOrigin, threadRead[1]!, segmentText(threadRead[2]!))
        : problem(404, "Room not found", allowedOrigin);
    }

    const avatar = sub.match(/^\/avatars\/([^/]+)$/);
    if (avatar && (request.method === "GET" || request.method === "HEAD")) {
      return outsideAvatar(request, env, origin, allowedOrigin, segmentText(avatar[1]!));
    }

    if (sub.startsWith("/file-links/") && request.method === "GET") return outsideFileLink(request, env, origin, allowedOrigin, sub.slice("/file-links".length));

    const link = FILE_LINK.exec(sub);
    if (link && (request.method === "GET" || request.method === "HEAD")) {
      return outsideLinkedFile(request, env, allowedOrigin, segmentText(link[1]!), link[2]!, link[3]!);
    }

    return problem(404, "Not found", allowedOrigin);
  };
}
