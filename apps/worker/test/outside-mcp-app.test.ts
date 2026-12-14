import { CloseCode, roomSocketQuery, type Directory, type Me, type Message, type NewWorkspace, type RoomId, type Sidebar, type WorkspaceServerFrame } from "@ember/protocol";
import { MCP_APP_BUNDLE_PATH, MCP_APP_RESOURCE_URI, OUTSIDE_APP_PROTOCOL, OUTSIDE_APP_TOKEN_PREFIX, type OutsideAppSession, type OutsideAsk, type OutsideAnswered } from "@ember/protocol/outside";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { toBase64url } from "../src/encoding";
import { claudeSandboxHost, claudeSandboxOrigin, EMBER_SERVER_ICONS, mcpAppResourceMeta } from "../src/outside/app-meta";
import { outsideAppTokenFromProtocols, signOutsideAppToken, verifyOutsideAppToken } from "../src/outside/app-tokens";
import { api, apiWith, builtPages, connect, cookieOf, createRoom, direct, freshDeploy, origin, post, recordedImage, shown, upload, workspaceSql, type Session } from "./support";

// Interactive Claude MCP App tests (Option 2): verifies embed token signing, deterministic sandbox
// origin CORS, MCP Apps resource & global entry-point metadata, real-time Workspace and ChatRoom
// WebSockets over Sec-WebSocket-Protocol, open-only broadcast isolation, read-only WS enforcement,
// and atomic socket closure on disconnect, token revocation, and turning Outside AI off.

const ada = { name: "Ada Lovelace", emailAddress: "ada@example.com", password: "analytical engine" };
const grace = { name: "Grace Hopper", emailAddress: "grace@example.com", password: "nanoseconds" };

const BACK = "https://claude.example/api/mcp/auth_callback";
const MCP = `${origin}/mcp`;
const VERIFIER = "a-verifier-only-the-app-that-began-has-0123456789";

let challenge: string;
let sandboxOrigin: string;

const as = (session?: Session | null): Record<string, string> => (session ? { Cookie: session.cookie } : {});
const form = (fields: Record<string, string>) => ({ method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });

async function setUpOn(): Promise<{ administrator: Session; member: Session; general: RoomId }> {
  const first = await api("/api/first_run", { method: "POST", body: JSON.stringify(ada) });
  expect(first.status).toBe(201);
  const administrator: Session = { user: shown(((await first.json()) as NewWorkspace).user), cookie: cookieOf(first) };
  expect((await api("/api/account/outside_ai", { method: "PUT", headers: as(administrator), body: JSON.stringify({ on: true }) })).status).toBe(200);
  const [{ join_code: joinCode }] = (await workspaceSql("SELECT join_code FROM accounts")) as [{ join_code: string }];
  const joined = await api(`/api/join/${joinCode}`, { method: "POST", body: JSON.stringify(grace) });
  expect(joined.status).toBe(201);
  const member: Session = { user: shown(((await joined.json()) as { user: Me }).user), cookie: cookieOf(joined) };
  await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM pending_join_lines")).toEqual([{ n: 0 }]), { timeout: 5_000 });
  const sidebar = (await (await api("/api/sidebar", { headers: as(member) })).json()) as Sidebar;
  const general = sidebar.rooms.find((r) => r.kind === "open" && r.name === "general")!.id;
  return { administrator, member, general };
}

async function connectOAuth(session: Session, scope = "read write private", ticked: string[] = scope.includes("private") ? ["private"] : []) {
  const reg = await api("/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [BACK] }),
  });
  expect(reg.status).toBe(201);
  const { client_id: clientId } = (await reg.json()) as { client_id: string };
  const ask: OutsideAsk = {
    responseType: "code",
    clientId,
    redirectUri: BACK,
    state: "st",
    codeChallenge: challenge,
    codeChallengeMethod: "S256",
    scope,
    resource: MCP,
  };
  const ans = await api("/api/outside/answers", { method: "POST", headers: as(session), body: JSON.stringify({ ask, allow: true, without: [], with: ticked }) });
  expect(ans.status).toBe(200);
  const code = new URL(((await ans.json()) as OutsideAnswered).redirectTo).searchParams.get("code")!;
  const tok = await api("/oauth/token", form({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: VERIFIER, redirect_uri: BACK, resource: MCP }));
  expect(tok.status).toBe(200);
  const tokens = (await tok.json()) as { access_token: string; refresh_token: string; scope: string };
  return { clientId, tokens };
}

async function mcpRequest(token: string, method: string, params: Record<string, unknown> = {}, useBuiltPages = false) {
  const init: RequestInit<IncomingRequestCfProperties> = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  };
  const response = useBuiltPages ? await apiWith({ ASSETS: builtPages }, "/mcp", init) : await api("/mcp", init);
  const text = await response.text();
  const sent = response.headers.get("Content-Type")?.includes("event-stream") ? (text.split("\n").find((line) => line.startsWith("data: "))?.slice(6) ?? "{}") : text;
  const { result, error } = (text === "" ? {} : JSON.parse(sent)) as { result?: Record<string, unknown>; error?: unknown };
  return { status: response.status, result, error };
}

async function mintEmbedSession(accessToken: string): Promise<OutsideAppSession> {
  const { status, result } = await mcpRequest(accessToken, "tools/call", { name: "ember_app_session", arguments: {} });
  expect(status).toBe(200);
  const [{ text }] = result!.content as [{ text: string }];
  return JSON.parse(text) as OutsideAppSession;
}

/** Minimal WebSocket test wrapper matching `support.ts`'s `connect` for `/api/outside-app/*` upgrades. */
async function openOutsideSocket(path: string, embedToken: string, originHeader = sandboxOrigin) {
  const response = await api(path, {
    headers: {
      Upgrade: "websocket",
      Origin: originHeader,
      "Sec-WebSocket-Protocol": `${OUTSIDE_APP_PROTOCOL}, ${OUTSIDE_APP_TOKEN_PREFIX}${embedToken}`,
    },
  });
  return response;
}

function attachSocket(ws: WebSocket) {
  ws.accept();
  const received: Array<Record<string, unknown>> = [];
  let closed: { code: number; reason: string } | null = null;
  const closeWaiters: Array<(c: { code: number; reason: string }) => void> = [];
  const msgWaiters: Array<(m: Record<string, unknown>) => void> = [];

  ws.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
    const waiter = msgWaiters.shift();
    if (waiter) waiter(frame);
    else received.push(frame);
  });
  ws.addEventListener("close", (event) => {
    closed = { code: event.code, reason: event.reason };
    while (closeWaiters.length > 0) closeWaiters.shift()!(closed);
  });

  const next = async <T = Record<string, unknown>>(predicate?: (frame: Record<string, unknown>) => boolean, timeoutMs = 4_000): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      while (received.length > 0) {
        const frame = received.shift()!;
        if (!predicate || predicate(frame)) return frame as T;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Timed out waiting for WebSocket frame");
      const frame = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for WebSocket frame")), remaining);
        msgWaiters.push((m) => {
          clearTimeout(timer);
          resolve(m);
        });
      });
      if (!predicate || predicate(frame)) return frame as T;
    }
  };

  const waitForClose = async (timeoutMs = 4_000): Promise<{ code: number; reason: string }> => {
    if (closed) return closed;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for WebSocket close")), timeoutMs);
      closeWaiters.push((c) => {
        clearTimeout(timer);
        resolve(c);
      });
    });
  };

  return {
    ws,
    received,
    next,
    waitForClose,
    send: (frame: unknown) => ws.send(JSON.stringify(frame)),
    close: () => ws.close(1000),
    isClosed: () => closed !== null,
  };
}

beforeAll(async () => {
  challenge = toBase64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER))));
  sandboxOrigin = await claudeSandboxOrigin(origin);
});

beforeEach(async () => {
  await freshDeploy();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("MCP App tokens and metadata helpers", () => {
  it("signs and verifies HMAC embed tokens, rejecting tampered, wrong-origin, wrong-secret, or expired tokens", async () => {
    const now = 1_700_000_000_000;
    const { token, expiresAt } = await signOutsideAppToken("secret-1", { cid: "conn-1", uid: "u-1" as never, origin, scopes: ["read", "write"] }, now);
    expect(expiresAt).toBeGreaterThan(now);

    const verified = await verifyOutsideAppToken("secret-1", token, origin, now + 1_000);
    expect(verified).toEqual({ cid: "conn-1", uid: "u-1", origin, scopes: ["read", "write"], exp: expiresAt });

    expect(await verifyOutsideAppToken("wrong-secret", token, origin, now + 1_000)).toBeNull();
    expect(await verifyOutsideAppToken("secret-1", token, "https://other.example", now + 1_000)).toBeNull();
    expect(await verifyOutsideAppToken("secret-1", token, origin, expiresAt)).toBeNull();
    expect(await verifyOutsideAppToken("secret-1", `${token}x`, origin, now + 1_000)).toBeNull();
  });

  it("extracts embed tokens from Sec-WebSocket-Protocol only when ember-app and one token entry are present", () => {
    expect(outsideAppTokenFromProtocols("ember-app, token.abc.def")).toBe("abc.def");
    expect(outsideAppTokenFromProtocols("token.abc.def, ember-app")).toBe("abc.def");
    expect(outsideAppTokenFromProtocols("token.abc.def")).toBeNull();
    expect(outsideAppTokenFromProtocols("ember-app")).toBeNull();
    expect(outsideAppTokenFromProtocols("ember-app, token.a, token.b")).toBeNull();
    expect(outsideAppTokenFromProtocols(null)).toBeNull();
  });

  it("derives Claude's 32-hex-char SHA-256 sandbox host and CSP resource metadata dynamically", async () => {
    const host = await claudeSandboxHost(origin);
    expect(host).toMatch(/^[0-9a-f]{32}\.claudemcpcontent\.com$/);
    const meta = await mcpAppResourceMeta(origin);
    expect(meta.ui.domain).toBe(host);
    expect(meta.ui.preferredDisplayMode).toBe("fullscreen");
    expect(meta.ui.csp.connectDomains).toEqual([origin, "wss://ember.test"]);
    expect(meta.ui.csp.resourceDomains).toEqual([origin]);
    expect(EMBER_SERVER_ICONS[0]!.src.startsWith("data:image/png;base64,")).toBe(true);
    expect(EMBER_SERVER_ICONS[0]!.src.length).toBeLessThan(10_240);
  });
});

describe("MCP App protocol integration", () => {
  it("exposes open_ember global entrypoint, app-only tools, inline PNG server icon, and ui://ember/chat resource with CSP", async () => {
    const { member } = await setUpOn();
    const { tokens } = await connectOAuth(member, "read write");

    // Initialize advertises Ember's PNG icon.
    const init = await mcpRequest(tokens.access_token, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "Claude", version: "1.0.0" },
    });
    expect(init.status).toBe(200);
    const serverInfo = init.result!.serverInfo as { name: string; icons?: Array<{ src: string; mimeType: string }> };
    expect(serverInfo.name).toBe("ember");
    expect(serverInfo.icons?.[0]?.mimeType).toBe("image/png");

    // tools/list includes open_ember with global entry point and app-only visibility tools.
    const listed = await mcpRequest(tokens.access_token, "tools/list");
    const tools = listed.result!.tools as Array<{ name: string; _meta?: Record<string, unknown> }>;
    const openTool = tools.find((t) => t.name === "open_ember")!;
    expect(openTool).toBeDefined();
    expect(openTool._meta?.ui).toEqual({ resourceUri: MCP_APP_RESOURCE_URI });
    expect(openTool._meta?.["openai/ui"]).toEqual({ entrypoints: [{ type: "global" }] });
    expect(tools.find((t) => t.name === "ember_app_session")?._meta?.ui).toEqual({ resourceUri: MCP_APP_RESOURCE_URI, visibility: ["app"] });
    expect(tools.find((t) => t.name === "ember_app_toggle_boost")?._meta?.ui).toEqual({ resourceUri: MCP_APP_RESOURCE_URI, visibility: ["app"] });

    // Calling open_ember with {} (global launch) succeeds and summarizes rooms.
    const opened = await mcpRequest(tokens.access_token, "tools/call", { name: "open_ember", arguments: {} });
    expect(opened.status).toBe(200);
    const [{ text: openedText }] = opened.result!.content as [{ text: string }];
    expect(JSON.parse(openedText)).toMatchObject({ workspace: "Ember", user: "Grace Hopper", scopes: ["read", "write"] });

    // resources/read returns the MCP App HTML bundle with _meta.ui.csp on the content item.
    const read = await mcpRequest(tokens.access_token, "resources/read", { uri: MCP_APP_RESOURCE_URI }, true);
    expect(read.status).toBe(200);
    const [content] = read.result!.contents as Array<{ uri: string; mimeType: string; text: string; _meta?: { ui?: { domain?: string; csp?: { connectDomains?: string[]; resourceDomains?: string[] } } } }>;
    expect(content!.uri).toBe(MCP_APP_RESOURCE_URI);
    expect(content!.mimeType).toBe("text/html;profile=mcp-app");
    expect(content!.text).toContain(MCP_APP_BUNDLE_PATH);
    expect(content!._meta?.ui?.domain).toBe(await claudeSandboxHost(origin));
    expect(content!._meta?.ui?.csp?.connectDomains).toEqual([origin, "wss://ember.test"]);
    expect(content!._meta?.ui?.csp?.resourceDomains).toEqual([origin]);

    // Direct public access to /_mcp-app/index.html is blocked with 404.
    const directAsset = await apiWith({ ASSETS: builtPages }, MCP_APP_BUNDLE_PATH);
    expect(directAsset.status).toBe(404);
  });

  it("enforces exact sandbox Origin CORS and Bearer authentication on /api/outside-app/*", async () => {
    const { administrator, member } = await setUpOn();
    const { tokens } = await connectOAuth(member, "read");
    const embed = await mintEmbedSession(tokens.access_token);

    // Wrong or missing Origin is rejected with 403 and no ACAO header.
    const noOrigin = await api("/api/outside-app/sidebar", { headers: { Authorization: `Bearer ${embed.token}` } });
    expect(noOrigin.status).toBe(403);
    expect(noOrigin.headers.get("Access-Control-Allow-Origin")).toBeNull();

    const wrongOrigin = await api("/api/outside-app/sidebar", {
      headers: { Origin: "https://00000000000000000000000000000000.claudemcpcontent.com", Authorization: `Bearer ${embed.token}` },
    });
    expect(wrongOrigin.status).toBe(403);
    expect(wrongOrigin.headers.get("Access-Control-Allow-Origin")).toBeNull();

    // Exact sandbox origin succeeds on preflight, sidebar, directory, and avatar proxy.
    const preflight = await api("/api/outside-app/sidebar", { method: "OPTIONS", headers: { Origin: sandboxOrigin } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(sandboxOrigin);

    const sidebarRes = await api("/api/outside-app/sidebar", { headers: { Origin: sandboxOrigin, Authorization: `Bearer ${embed.token}` } });
    expect(sidebarRes.status).toBe(200);
    expect(sidebarRes.headers.get("Access-Control-Allow-Origin")).toBe(sandboxOrigin);

    const dirRes = await api("/api/outside-app/directory", { headers: { Origin: sandboxOrigin, Authorization: `Bearer ${embed.token}` } });
    expect(dirRes.status).toBe(200);
    const { users } = (await dirRes.json()) as Directory;
    const adaAvatarToken = users.find((u) => u.id === administrator.user.id)!.avatarUrl.match(/\/users\/([^/?]+)\/avatar/)![1]!;
    const avatarRes = await api(`/api/outside-app/avatars/${adaAvatarToken}`, { headers: { Origin: sandboxOrigin, Authorization: `Bearer ${embed.token}` } });
    expect(avatarRes.status).toBe(200);
    expect(avatarRes.headers.get("Access-Control-Allow-Origin")).toBe(sandboxOrigin);
  });

  it("shows a room's files in the sandbox from links made for the connection, each opening its file alone while the connection reaches the room", async () => {
    const { administrator, member, general } = await setUpOn();
    const { tokens } = await connectOAuth(member, "read");
    const embed = await mintEmbedSession(tokens.access_token);
    const sandbox = { Origin: sandboxOrigin, Authorization: `Bearer ${embed.token}` };
    const moon = recordedImage("moon-thumb.jpg");
    const { attachment: file } = await upload(member, general, "moon.jpg", moon, "image/jpeg");
    const linkTo = async (address: string) => api(`/api/outside-app/file-links${address}`, { headers: sandbox });

    // The file's own address opens for a session's cookie, which the sandbox hasn't got.
    expect((await api(file.url, { headers: { Origin: sandboxOrigin }, redirect: "manual" })).status).toBe(302);

    const made = await linkTo(file.url);
    expect([made.status, made.headers.get("Access-Control-Allow-Origin"), made.headers.get("Cache-Control")]).toEqual([200, sandboxOrigin, "no-store"]);
    const { url: link } = (await made.json()) as { url: string };
    expect([link.startsWith("/api/outside-app/links/"), link.endsWith(file.url)]).toEqual([true, true]);
    expect(link.slice("/api/outside-app/links/".length, -file.url.length)).toMatch(/^[^/]+\/[0-9a-f]{32}$/);
    expect(link).not.toContain(embed.token);

    // An <img>, <video> or <audio> with crossorigin sends the sandbox's Origin and no token.
    const opened = await api(link, { headers: { Origin: sandboxOrigin } });
    expect([opened.status, opened.headers.get("Access-Control-Allow-Origin"), opened.headers.get("Cache-Control")]).toEqual([200, sandboxOrigin, "max-age=3600, private"]);
    expect(new Uint8Array(await opened.arrayBuffer())).toEqual(moon);
    const part = await api(link, { headers: { Origin: sandboxOrigin, Range: "bytes=0-9" } });
    expect([part.status, part.headers.get("Access-Control-Expose-Headers"), (await part.arrayBuffer()).byteLength]).toEqual([206, "Accept-Ranges, Content-Length, Content-Range", 10]);
    expect((await api(link, { method: "HEAD", headers: { Origin: sandboxOrigin } })).status).toBe(200);
    expect((await api(link)).status).toBe(403);

    // A link opens its own file alone, under the token it was made with.
    const { attachment: other } = await upload(member, general, "other.jpg", moon, "image/jpeg");
    const otherFile = link.slice(0, -file.url.length) + other.url;
    const tampered = link.replace(/\/[0-9a-f]{32}\//, `/${"0".repeat(32)}/`);
    for (const tried of [otherFile, tampered]) {
      const refused = await api(tried, { headers: { Origin: sandboxOrigin } });
      expect([refused.status, refused.headers.get("Access-Control-Allow-Origin")], tried).toEqual([404, sandboxOrigin]);
    }

    // No link without a Bearer token, for an address Ember didn't make, or for a room the connection doesn't reach.
    expect((await api(`/api/outside-app/file-links${file.url}`, { headers: { Origin: sandboxOrigin } })).status).toBe(401);
    expect((await linkTo(`/files/${general}/${"0".repeat(28)}/signature/moon.jpg`)).status).toBe(404);
    const closed = await createRoom("design", { closedTo: [administrator.user.id, member.user.id], as: administrator });
    const { attachment: secret } = await upload(member, closed.id, "secret.jpg", moon, "image/jpeg");
    expect((await linkTo(secret.url)).status).toBe(404);

    // Once the person ends the connection, its links open nothing.
    const [{ id: connectionId }] = (await workspaceSql("SELECT id FROM outside_connections ORDER BY rowid DESC LIMIT 1")) as [{ id: string }];
    expect((await api(`/api/users/me/outside/${connectionId}`, { method: "DELETE", headers: as(member) })).status).toBe(200);
    expect((await api(link, { headers: { Origin: sandboxOrigin } })).status).toBe(404);
    expect((await linkTo(file.url)).status).toBe(401);
  });

  it("filters private/DM room broadcasts from open-only Workspace WS and closes ChatRoom WS when a room turns private", async () => {
    const { administrator, member, general } = await setUpOn();
    const secret = await createRoom("secret-plans", { closedTo: [administrator.user.id, member.user.id], as: administrator });
    const dm = await direct(administrator, member);

    // Open-only connection (no `private` scope).
    const openConn = await connectOAuth(member, "read", []);
    const openEmbed = await mintEmbedSession(openConn.tokens.access_token);

    // Sidebar hides private room and DM (only default open rooms remain).
    const sidebarRes = await api("/api/outside-app/sidebar", { headers: { Origin: sandboxOrigin, Authorization: `Bearer ${openEmbed.token}` } });
    const sidebar = (await sidebarRes.json()) as Sidebar;
    expect(sidebar.rooms.every((r) => r.kind === "open")).toBe(true);
    expect(sidebar.rooms.some((r) => r.id === general)).toBe(true);
    expect(sidebar.rooms.some((r) => r.id === secret.id || r.id === dm.id)).toBe(false);

    const roomQuery = roomSocketQuery({ visible: true });

    // Direct WS upgrade to private room returns CloseCode.NotFound while echoing subprotocol.
    const deniedRoom = await openOutsideSocket(`/api/outside-app/rooms/${secret.id}/socket${roomQuery}`, openEmbed.token);
    expect(deniedRoom.status).toBe(101);
    expect(deniedRoom.headers.get("Sec-WebSocket-Protocol")).toBe(OUTSIDE_APP_PROTOCOL);
    const deniedSock = attachSocket(deniedRoom.webSocket!);
    expect((await deniedSock.waitForClose()).code).toBe(CloseCode.NotFound);

    // Open Workspace WS + general ChatRoom WS on open-only connection.
    const wsRes = await openOutsideSocket("/api/outside-app/socket?visible=1", openEmbed.token);
    expect(wsRes.status).toBe(101);
    expect(wsRes.headers.get("Sec-WebSocket-Protocol")).toBe(OUTSIDE_APP_PROTOCOL);
    const wsSock = attachSocket(wsRes.webSocket!);
    expect((await wsSock.next<WorkspaceServerFrame>()).type).toBe("welcome");

    const roomRes = await openOutsideSocket(`/api/outside-app/rooms/${general}/socket${roomQuery}`, openEmbed.token);
    expect(roomRes.status).toBe(101);
    const roomSock = attachSocket(roomRes.webSocket!);
    expect((await roomSock.next()).type).toBe("welcome");

    // Posting in private room and DM must NOT leak room.unread / room.active / threads.changed to open-only WS.
    const adaSecret = await connect(secret.id, administrator);
    await post(adaSecret, "<p>Top secret update</p>");
    const adaDm = await connect(dm.id, administrator);
    await post(adaDm, "<p>Private DM ping</p>");
    adaSecret.close();
    adaDm.close();

    // Make another open room so we can synchronize and verify no private frames preceded it.
    const watercooler = await createRoom("watercooler", { as: administrator });
    const savedFrame = await wsSock.next<Extract<WorkspaceServerFrame, { type: "room.saved" }>>((f) => f.type === "room.saved");
    expect(savedFrame.room.id).toBe(watercooler.id);
    expect(wsSock.received.some((f) => "roomId" in f && (f.roomId === secret.id || f.roomId === dm.id))).toBe(false);

    // Turning `general` private immediately emits room.gone on open-only Workspace WS AND closes open-only ChatRoom WS.
    const closePromise = roomSock.waitForClose();
    const madePrivate = await api(`/api/rooms/${general}`, {
      method: "PATCH",
      headers: as(administrator),
      body: JSON.stringify({ name: "general", kind: "closed", memberIds: [administrator.user.id, member.user.id] }),
    });
    expect(madePrivate.status).toBe(200);
    const gone = await wsSock.next<Extract<WorkspaceServerFrame, { type: "room.gone" }>>((f) => f.type === "room.gone");
    expect(gone.roomId).toBe(general);
    expect((await closePromise).code).toBe(CloseCode.Reconnect);

    wsSock.close();
  });

  it("enforces read-only ChatRoom WS without write scope and supports real-time human chat with write scope", async () => {
    const { administrator, member, general } = await setUpOn();
    const adaRoom = await connect(general, administrator);
    const roomQuery = roomSocketQuery({ visible: true });

    // Read-only connection cannot send messages over ChatRoom WS.
    const roConn = await connectOAuth(member, "read", []);
    const roEmbed = await mintEmbedSession(roConn.tokens.access_token);
    const roRes = await openOutsideSocket(`/api/outside-app/rooms/${general}/socket${roomQuery}`, roEmbed.token);
    expect(roRes.status).toBe(101);
    const roSock = attachSocket(roRes.webSocket!);
    expect((await roSock.next()).type).toBe("welcome");

    roSock.send({ type: "message.create", body: "<p>Should be refused</p>", clientMessageId: "ro-1" });
    const err = await roSock.next<{ type: string; message: string; clientMessageId?: string }>((f) => f.type === "error");
    expect(err.message).toContain("only allows reading");
    expect(err.clientMessageId).toBe("ro-1");

    // Receives real-time messages from normal Ember tab.
    await post(adaRoom, "<p>Realtime hello</p>");
    const heard = await roSock.next<{ type: string; message: Message }>((f) => f.type === "message.created");
    expect(heard.message.plainText).toBe("Realtime hello");
    roSock.close();

    // Full read+write connection sends real-time messages directly to normal Ember tab.
    const rwConn = await connectOAuth(member, "read write", []);
    const rwEmbed = await mintEmbedSession(rwConn.tokens.access_token);
    const rwRes = await openOutsideSocket(`/api/outside-app/rooms/${general}/socket${roomQuery}`, rwEmbed.token);
    expect(rwRes.status).toBe(101);
    const rwSock = attachSocket(rwRes.webSocket!);
    expect((await rwSock.next()).type).toBe("welcome");

    rwSock.send({ type: "message.create", body: "<p>Live from Claude MCP App!</p>", clientMessageId: "rw-1" });
    const delivered = await adaRoom.next("message.created");
    expect(delivered.message.plainText).toBe("Live from Claude MCP App!");
    expect(delivered.message.creator.id).toBe(member.user.id);

    rwSock.close();
    adaRoom.close();
  });

  it("immediately closes open MCP App Workspace and ChatRoom sockets on disconnect, OAuth revoke, and turning Outside AI off", async () => {
    const { administrator, member, general } = await setUpOn();
    const roomQuery = roomSocketQuery({ visible: true });

    // 1. User disconnects connection from profile -> closes both sockets with CloseCode.Revoked.
    const first = await connectOAuth(member, "read write");
    const embed1 = await mintEmbedSession(first.tokens.access_token);
    const ws1 = attachSocket((await openOutsideSocket("/api/outside-app/socket?visible=1", embed1.token)).webSocket!);
    const room1 = attachSocket((await openOutsideSocket(`/api/outside-app/rooms/${general}/socket${roomQuery}`, embed1.token)).webSocket!);
    expect((await ws1.next()).type).toBe("welcome");
    expect((await room1.next()).type).toBe("welcome");

    const ws1Closed = ws1.waitForClose();
    const room1Closed = room1.waitForClose();
    const [{ id: connId }] = (await workspaceSql("SELECT id FROM outside_connections ORDER BY rowid DESC LIMIT 1")) as [{ id: string }];
    expect((await api(`/api/users/me/outside/${connId}`, { method: "DELETE", headers: as(member) })).status).toBe(200);
    expect((await ws1Closed).code).toBe(CloseCode.Revoked);
    expect((await room1Closed).code).toBe(CloseCode.Revoked);
    expect((await api("/api/outside-app/sidebar", { headers: { Origin: sandboxOrigin, Authorization: `Bearer ${embed1.token}` } })).status).toBe(401);

    // 2. App revokes token via /oauth/revoke -> closes both sockets with CloseCode.Revoked.
    const second = await connectOAuth(member, "read write");
    const embed2 = await mintEmbedSession(second.tokens.access_token);
    const ws2 = attachSocket((await openOutsideSocket("/api/outside-app/socket?visible=1", embed2.token)).webSocket!);
    const room2 = attachSocket((await openOutsideSocket(`/api/outside-app/rooms/${general}/socket${roomQuery}`, embed2.token)).webSocket!);
    expect((await ws2.next()).type).toBe("welcome");
    expect((await room2.next()).type).toBe("welcome");

    const ws2Closed = ws2.waitForClose();
    const room2Closed = room2.waitForClose();
    expect((await api("/oauth/revoke", form({ token: second.tokens.refresh_token, client_id: second.clientId }))).status).toBe(200);
    expect((await ws2Closed).code).toBe(CloseCode.Revoked);
    expect((await room2Closed).code).toBe(CloseCode.Revoked);

    // 3. Admin turns Outside AI off -> closes all open MCP App sockets and returns 404 on /api/outside-app/*.
    const third = await connectOAuth(member, "read write");
    const embed3 = await mintEmbedSession(third.tokens.access_token);
    const ws3 = attachSocket((await openOutsideSocket("/api/outside-app/socket?visible=1", embed3.token)).webSocket!);
    const room3 = attachSocket((await openOutsideSocket(`/api/outside-app/rooms/${general}/socket${roomQuery}`, embed3.token)).webSocket!);
    expect((await ws3.next()).type).toBe("welcome");
    expect((await room3.next()).type).toBe("welcome");

    const ws3Closed = ws3.waitForClose();
    const room3Closed = room3.waitForClose();
    expect((await api("/api/account/outside_ai", { method: "PUT", headers: as(administrator), body: JSON.stringify({ on: false }) })).status).toBe(200);
    expect((await ws3Closed).code).toBe(CloseCode.Revoked);
    expect((await room3Closed).code).toBe(CloseCode.Revoked);
    expect((await api("/api/outside-app/sidebar", { headers: { Origin: sandboxOrigin, Authorization: `Bearer ${embed3.token}` } })).status).toBe(404);
  });

  it("strips spoofed outside-connection headers on normal /api/socket and /api/rooms/:id/socket upgrades", async () => {
    const { member, general } = await setUpOn();
    await connectOAuth(member, "read write");
    const [{ id: connId }] = (await workspaceSql("SELECT id FROM outside_connections ORDER BY rowid DESC LIMIT 1")) as [{ id: string }];
    const cookieName = member.cookie.split("=")[0]!;
    const bogusCookie = `${cookieName}=${toBase64url(new Uint8Array(32))}`;

    // Spoofing X-Ember-Outside-Connection on /api/socket with an unknown session cookie must fail with 401.
    const spoofedWs = await api("/api/socket?visible=1", {
      headers: {
        Upgrade: "websocket",
        Origin: origin,
        Cookie: bogusCookie,
        "X-Ember-Outside-Connection": connId,
      },
    });
    expect(spoofedWs.status).toBe(401);
    expect(spoofedWs.webSocket).toBeNull();

    // Spoofing outside/read-only headers on /api/rooms/:id/socket must not downgrade a normal signed-in user's socket.
    const spoofedRoom = await api(`/api/rooms/${general}/socket${roomSocketQuery({ visible: true })}`, {
      headers: {
        Upgrade: "websocket",
        Origin: origin,
        Cookie: member.cookie,
        "X-Ember-Outside-Connection": connId,
        "X-Ember-Read-Only": "true",
        "X-Ember-Open-Only": "true",
      },
    });
    expect(spoofedRoom.status).toBe(101);
    const sock = attachSocket(spoofedRoom.webSocket!);
    expect((await sock.next()).type).toBe("welcome");
    sock.send({ type: "message.create", body: "<p>Normal session write</p>", clientMessageId: "norm-1" });
    const created = await sock.next<{ type: string; message: Message }>((f) => f.type === "message.created");
    expect(created.message.plainText).toBe("Normal session write");
    sock.close();
  });
});
