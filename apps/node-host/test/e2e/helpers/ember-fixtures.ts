import crypto from "node:crypto";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { HttpClient } from "./http-client.ts";
import {
  createCorruptPng,
  createTruncatedPng,
  createValidPng,
  parseWebpDimensions,
} from "./png-webp.ts";
import { pollUntil } from "./poll.ts";
import type { E2eHostHandle, E2eServerHandle } from "./server.ts";
import type { TempDirHandle } from "./temp.ts";
import type { WsTestClient } from "./ws-client.ts";

export { createCorruptPng, createTruncatedPng, createValidPng, parseWebpDimensions };

// Repository path helpers (resolved strictly relative to this file; never assumes process.cwd).
export const REPO_ROOT = path.resolve(import.meta.dirname, "../../../../..");
export const WORKER_MIGRATIONS_DIR = path.join(REPO_ROOT, "apps/worker/migrations");
export const WORKER_SEARCH_MIGRATIONS_DIR = path.join(REPO_ROOT, "apps/worker/search-migrations");
export const NODE_HOST_CLI_PATH = path.join(REPO_ROOT, "apps/node-host/src/cli.ts");

export const CORE_MAIN_TABLES = [
  "accounts",
  "boosts",
  "memberships",
  "messages",
  "past_huddles",
  "push_subscriptions",
  "rooms",
  "session_addresses",
  "sessions",
  "thread_follows",
  "users",
] as const;

export const CORE_SEARCH_TABLES = [
  "search_index",
  "search_index_config",
  "search_index_content",
  "search_index_data",
  "search_index_docsize",
  "search_index_idx",
  "search_keys",
  "search_mentions",
  "search_messages",
  "search_pairing",
  "search_readers",
  "search_rekeys",
  "search_rooms",
] as const;

const SQL_IDENT = '(?:"([^"]+)"|`([^`]+)`|\\[([^\\]]+)\\]|([A-Za-z_][A-Za-z0-9_]*))';
const QUALIFIED_TABLE_RE = `(?:${SQL_IDENT}\\s*\\.\\s*)?${SQL_IDENT}`;
const CREATE_VIRTUAL_TABLE_RE = new RegExp(
  `^CREATE\\s+VIRTUAL\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${QUALIFIED_TABLE_RE}\\s+USING\\s+([A-Za-z_][A-Za-z0-9_]*)`,
  "i",
);
const CREATE_TABLE_RE = new RegExp(
  `^CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${QUALIFIED_TABLE_RE}\\b`,
  "i",
);
const DROP_TABLE_RE = new RegExp(
  `^DROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?${QUALIFIED_TABLE_RE}\\b`,
  "i",
);
const ALTER_TABLE_RENAME_RE = new RegExp(
  `^ALTER\\s+TABLE\\s+${QUALIFIED_TABLE_RE}\\s+RENAME\\s+TO\\s+${SQL_IDENT}\\b`,
  "i",
);
const FTS5_SHADOW_SUFFIXES = ["_config", "_content", "_data", "_docsize", "_idx"] as const;

function stripLeadingSqlComments(sql: string): string {
  let i = 0;
  while (i < sql.length) {
    while (i < sql.length && /\s/.test(sql[i]!)) {
      i += 1;
    }
    if (sql.startsWith("--", i)) {
      const nl = sql.indexOf("\n", i + 2);
      if (nl === -1) return "";
      i = nl + 1;
      continue;
    }
    if (sql.startsWith("/*", i)) {
      const close = sql.indexOf("*/", i + 2);
      if (close === -1) return "";
      i = close + 2;
      continue;
    }
    break;
  }
  return sql.slice(i);
}

function captureSqlIdent(match: RegExpExecArray, offset: number): string {
  return (match[offset] ?? match[offset + 1] ?? match[offset + 2] ?? match[offset + 3])!;
}

export async function listSqlMigrationFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function deriveExpectedTablesFromMigrations(
  migrations: ReadonlyArray<{ readonly queries: readonly string[] }>,
): string[] {
  const tables = new Set<string>();
  const fts5Tables = new Set<string>();

  for (const migration of migrations) {
    for (const rawQuery of migration.queries) {
      const query = stripLeadingSqlComments(rawQuery);
      if (query.length === 0) continue;

      const virtualMatch = CREATE_VIRTUAL_TABLE_RE.exec(query);
      if (virtualMatch) {
        const name = captureSqlIdent(virtualMatch, 5);
        tables.add(name);
        if (virtualMatch[9]?.toLowerCase() === "fts5") {
          fts5Tables.add(name);
          for (const suffix of FTS5_SHADOW_SUFFIXES) {
            tables.add(`${name}${suffix}`);
          }
        }
        continue;
      }

      const createMatch = CREATE_TABLE_RE.exec(query);
      if (createMatch) {
        tables.add(captureSqlIdent(createMatch, 5));
        continue;
      }

      const dropMatch = DROP_TABLE_RE.exec(query);
      if (dropMatch) {
        const name = captureSqlIdent(dropMatch, 5);
        tables.delete(name);
        if (fts5Tables.delete(name)) {
          for (const suffix of FTS5_SHADOW_SUFFIXES) {
            tables.delete(`${name}${suffix}`);
          }
        }
        continue;
      }

      const renameMatch = ALTER_TABLE_RENAME_RE.exec(query);
      if (renameMatch) {
        const oldName = captureSqlIdent(renameMatch, 5);
        const newName = captureSqlIdent(renameMatch, 9);
        tables.delete(oldName);
        tables.add(newName);
      }
    }
  }

  return Array.from(tables).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// Verified Ember wire-protocol constants (zero imports from @ember/protocol).
export const E2E_ROOM_PROTOCOL = 5;
export const E2E_SETUP_TOKEN = "fedcba9876543210".repeat(4);
export const E2E_UPLOAD_PART_SIZE = 10 * 1024 * 1024;
export const E2E_MAX_PREVIEW_SIZE = 5 * 1024 * 1024;

// Minimal opaque-box wire DTO shapes matching Ember's HTTP/WS responses.
export interface E2eUser {
  id: string;
  name: string;
  emailAddress?: string | null;
  role?: string;
  guest?: boolean;
  [key: string]: unknown;
}

export interface E2eRoom {
  id: string;
  kind: string;
  name?: string | null;
  [key: string]: unknown;
}

export interface E2eAttachment {
  id: string;
  name: string;
  contentType: string;
  byteSize: number;
  url: string;
  downloadUrl: string;
  previewUrl?: string | null;
  width?: number | null;
  height?: number | null;
  [key: string]: unknown;
}

export interface E2eMessage {
  id: string;
  roomId?: string;
  clientMessageId?: string;
  body: string;
  creator?: E2eUser;
  editedAt?: string | null;
  deleted?: boolean;
  parentId?: string | null;
  attachment?: E2eAttachment | null;
  [key: string]: unknown;
}

export interface E2eFileMessage extends E2eMessage {
  attachment: E2eAttachment;
}

export interface E2eSearchMatch {
  message: E2eMessage;
  words: string[];
}

export interface E2eSearchResults {
  search: Record<string, unknown> | null;
  matches: E2eSearchMatch[];
  next: number | null;
  rooms: E2eRoom[];
  recent: Array<Record<string, unknown>>;
}

export type E2eClientFactory = Pick<E2eServerHandle, "createClient" | "setupToken"> | Pick<E2eHostHandle, "createClient" | "setupToken">;

export function htmlParagraph(text: string): string {
  const escaped = text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return `<p>${escaped}</p>`;
}

export function roomSocketPath(
  roomId: string,
  params?: {
    visible?: boolean;
    protocol?: number;
    since?: number;
    around?: string;
    apart?: boolean;
  },
): string {
  const search = new URLSearchParams();
  search.set("visible", params?.visible === false ? "0" : "1");
  search.set("protocol", String(params?.protocol ?? E2E_ROOM_PROTOCOL));
  if (params?.since !== undefined) {
    search.set("since", String(params.since));
  }
  if (params?.around !== undefined) {
    search.set("around", params.around);
  }
  if (params?.apart) {
    search.set("apart", "1");
  }
  return `/api/rooms/${encodeURIComponent(roomId)}/socket?${search.toString()}`;
}

export function workspaceSocketPath(params?: {
  visible?: boolean;
  notifications?: boolean;
}): string {
  const search = new URLSearchParams();
  search.set("visible", params?.visible === false ? "0" : "1");
  if (params?.notifications) {
    search.set("notifications", "1");
  }
  return `/api/socket?${search.toString()}`;
}

export async function setupWorkspace(
  target: E2eClientFactory,
  admin?: {
    name?: string;
    emailAddress?: string;
    password?: string;
    setupToken?: string;
    headers?: Record<string, string | undefined>;
  },
): Promise<{ client: HttpClient; user: E2eUser; room: E2eRoom; joinCode: string }> {
  const client = target.createClient();
  const setupToken = admin?.setupToken ?? target.setupToken;
  const headers: Record<string, string | undefined> = {
    ...(setupToken ? { Authorization: `Bearer ${setupToken}` } : {}),
    ...admin?.headers,
  };

  const { data } = await client.json<{ user: E2eUser; room: E2eRoom }>("/api/first_run", {
    method: "POST",
    headers,
    json: {
      name: admin?.name ?? "Ada Lovelace",
      emailAddress: admin?.emailAddress ?? "ada@example.com",
      password: admin?.password ?? "analytical engine",
    },
    expectedStatus: 201,
  });

  const account = await client.json<{ joinCode: string | null }>("/api/account", {
    expectedStatus: 200,
  });
  let joinCode = account.data.joinCode;
  if (!joinCode) {
    const regenerated = await client.json<{ joinCode: string }>("/api/account/join_code", {
      method: "POST",
      expectedStatus: 200,
    });
    joinCode = regenerated.data.joinCode;
  }

  return { client, user: data.user, room: data.room, joinCode };
}

export async function joinWorkspace(
  target: E2eClientFactory,
  joinCode: string,
  user: { name: string; emailAddress: string; password: string },
  headers?: Record<string, string | undefined>,
): Promise<{ client: HttpClient; user: E2eUser }> {
  const client = target.createClient();
  const { data } = await client.json<{ user: E2eUser }>(
    `/api/join/${encodeURIComponent(joinCode)}`,
    {
      method: "POST",
      headers,
      json: user,
      expectedStatus: 201,
    },
  );
  return { client, user: data.user };
}

export async function signInWithPassword(
  target: E2eClientFactory,
  credentials: { emailAddress: string; password: string },
  headers?: Record<string, string | undefined>,
): Promise<{ client: HttpClient; user: E2eUser }> {
  const client = target.createClient();
  const { data } = await client.json<{ user: E2eUser }>("/api/session", {
    method: "POST",
    headers,
    json: credentials,
    expectedStatus: 201,
  });
  return { client, user: data.user };
}

export async function signInGuest(
  target: E2eClientFactory,
  name: string,
  headers?: Record<string, string | undefined>,
): Promise<{ client: HttpClient; user: E2eUser }> {
  const client = target.createClient();
  const { data } = await client.json<{ user: E2eUser }>("/api/session", {
    method: "POST",
    headers,
    json: { name },
    expectedStatus: 201,
  });
  return { client, user: data.user };
}

export async function createRoom(
  client: HttpClient,
  options: { name: string; kind?: "open" | "closed"; memberIds?: string[] },
): Promise<E2eRoom> {
  const kind = options.kind ?? "open";
  const body =
    kind === "closed"
      ? { kind: "closed", name: options.name, memberIds: options.memberIds ?? [] }
      : { kind: "open", name: options.name };
  const { data } = await client.json<{ room: E2eRoom }>("/api/rooms", {
    method: "POST",
    json: body,
    expectedStatus: 201,
  });
  return data.room;
}

export async function createDirect(
  client: HttpClient,
  userIds: string[],
): Promise<E2eRoom> {
  const { data } = await client.json<{ room: E2eRoom }>("/api/directs", {
    method: "POST",
    json: { userIds },
    expectedStatus: [200, 201],
  });
  return data.room;
}

export interface ConnectedRoom {
  readonly ws: WsTestClient;
  readonly opening: Record<string, unknown>;
  postMessage(
    body: string,
    options?: { clientMessageId?: string; parentId?: string; alsoSend?: boolean },
  ): Promise<E2eMessage>;
  settle(): Promise<void>;
}

export async function connectRoom(
  server: E2eServerHandle,
  client: HttpClient,
  roomId: string,
  params?: {
    visible?: boolean;
    protocol?: number;
    since?: number;
    around?: string;
    apart?: boolean;
    headers?: Record<string, string>;
  },
): Promise<ConnectedRoom> {
  const ws = await server.connectWs(roomSocketPath(roomId, params), {
    client,
    ...(params?.headers ? { headers: params.headers } : {}),
  });
  const opening = await ws.nextType(["welcome", "resumed"]);

  return {
    ws,
    opening,
    async postMessage(body, options): Promise<E2eMessage> {
      const clientMessageId = options?.clientMessageId ?? crypto.randomUUID();
      const frame: Record<string, unknown> = {
        type: "message.create",
        clientMessageId,
        body,
      };
      if (options?.parentId !== undefined) {
        frame["parentId"] = options.parentId;
      }
      if (options?.alsoSend !== undefined) {
        frame["alsoSend"] = options.alsoSend;
      }
      ws.sendJson(frame);
      const created = await ws.nextJson<{ type: "message.created"; message: E2eMessage }>(
        (msg) => {
          if (msg["type"] !== "message.created") {
            return false;
          }
          const message = msg["message"] as Record<string, unknown> | undefined;
          return message?.["clientMessageId"] === clientMessageId;
        },
      );
      return created.message;
    },
    async settle(): Promise<void> {
      // Non-exact ping wakes webSocketMessage so reply proves prior frames completed in FIFO order.
      ws.sendJson({ type: "ping", nonce: crypto.randomUUID() });
      await ws.nextType("pong");
    },
  };
}

export async function connectWorkspaceSocket(
  server: E2eServerHandle,
  client: HttpClient,
  params?: {
    visible?: boolean;
    notifications?: boolean;
    headers?: Record<string, string>;
  },
): Promise<{ ws: WsTestClient; welcome: Record<string, unknown> }> {
  const ws = await server.connectWs(workspaceSocketPath(params), {
    client,
    ...(params?.headers ? { headers: params.headers } : {}),
  });
  const welcome = await ws.nextType("welcome");
  return { ws, welcome };
}

export async function uploadFile(
  client: HttpClient,
  roomId: string,
  file: {
    name: string;
    bytes: Uint8Array;
    type?: string;
    previewBytes?: Uint8Array;
    previewType?: string;
    clientMessageId?: string;
    parentId?: string;
    alsoSend?: boolean;
  },
): Promise<E2eFileMessage> {
  const clientMessageId = file.clientMessageId ?? crypto.randomUUID();
  const startBody: Record<string, unknown> = {
    name: file.name,
    type: file.type ?? "application/octet-stream",
    size: file.bytes.byteLength,
    clientMessageId,
  };
  if (file.parentId !== undefined) {
    startBody["parentId"] = file.parentId;
  }
  if (file.alsoSend !== undefined) {
    startBody["alsoSend"] = file.alsoSend;
  }

  const start = await client.json<{ id: string; partSize: number; parts: number }>(
    `/api/rooms/${encodeURIComponent(roomId)}/uploads`,
    {
      method: "POST",
      json: startBody,
      expectedStatus: 201,
    },
  );

  const upload = start.data;
  if (file.previewBytes) {
    const previewRes = await client.putBytes(
      `/api/rooms/${encodeURIComponent(roomId)}/uploads/${encodeURIComponent(upload.id)}/preview`,
      file.previewBytes,
      {
        headers: {
          "Content-Type": file.previewType ?? "image/png",
        },
      },
    );
    if (previewRes.status !== 204) {
      const body = await previewRes.text().catch(() => "");
      throw new Error(`Preview upload failed with status ${previewRes.status}: ${body}`);
    }
    await previewRes.body?.cancel();
  }

  let posted: E2eFileMessage | null = null;
  for (let partNumber = 1; partNumber <= upload.parts; partNumber += 1) {
    const offset = (partNumber - 1) * upload.partSize;
    const end = Math.min(offset + upload.partSize, file.bytes.byteLength);
    const chunk = file.bytes.subarray(offset, end);
    const partPath = `/api/rooms/${encodeURIComponent(roomId)}/uploads/${encodeURIComponent(upload.id)}/parts/${partNumber}`;

    if (partNumber < upload.parts) {
      const res = await client.putBytes(partPath, chunk);
      if (res.status !== 204) {
        const body = await res.text().catch(() => "");
        throw new Error(`Upload part ${partNumber} returned ${res.status}, expected 204: ${body}`);
      }
      await res.body?.cancel();
    } else {
      const res = await client.putBytes(partPath, chunk);
      if (res.status !== 201 && res.status !== 200) {
        const body = await res.text().catch(() => "");
        throw new Error(
          `Final upload part ${partNumber} returned ${res.status}, expected 201 or 200: ${body}`,
        );
      }
      posted = (await res.json()) as E2eFileMessage;
    }
  }

  if (!posted) {
    throw new Error(`Upload ${upload.id} produced no message response.`);
  }
  return posted;
}

export async function waitForSearchHit(
  client: HttpClient,
  query: string,
  predicate: (results: E2eSearchResults) => boolean,
  options?: {
    timeoutMs?: number;
    intervalMs?: number;
    params?: Record<string, string>;
    message?: string;
  },
): Promise<E2eSearchResults> {
  const search = new URLSearchParams();
  search.set("q", query);
  if (options?.params) {
    for (const [k, v] of Object.entries(options.params)) {
      search.set(k, v);
    }
  }
  const urlPath = `/api/searches?${search.toString()}`;

  return pollUntil(
    async () => {
      const { data } = await client.json<E2eSearchResults>(urlPath, { expectedStatus: 200 });
      return predicate(data) ? data : false;
    },
    {
      intervalMs: options?.intervalMs ?? 50,
      timeoutMs: options?.timeoutMs ?? 5_000,
      message: options?.message ?? `Search query ${JSON.stringify(query)} did not satisfy predicate`,
    },
  );
}

export interface StaticAssetsFixture {
  readonly dir: string;
  readonly inlineScriptContent: string;
  readonly inlineScriptSha256: string;
}

export async function createStaticAssetsFixture(
  tempDir: TempDirHandle,
): Promise<StaticAssetsFixture> {
  const dir = tempDir.path("assets");
  await mkdir(path.join(dir, "assets"), { recursive: true });
  await mkdir(path.join(dir, "logos"), { recursive: true });

  const inlineScriptContent = "window.__emberE2eBoot = true;";
  const inlineScriptSha256 = crypto
    .createHash("sha256")
    .update(inlineScriptContent, "utf8")
    .digest("base64");

  const indexHtml = [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '  <meta charset="utf-8">',
    "  <title>Ember E2E</title>",
    `  <script>${inlineScriptContent}</script>`,
    '  <script type="module" src="/assets/app.js"></script>',
    "</head>",
    '<body><div id="root"></div></body>',
    "</html>",
    "",
  ].join("\n");

  const notFoundHtml = [
    "<!doctype html>",
    "<html><body><h1>404 Not Found (Ember E2E)</h1></body></html>",
    "",
  ].join("\n");

  const appJs = 'export const emberAssetLoaded = "ok";\n';
  const appVersionJson = `${JSON.stringify({ assets: ["/assets/app.js"] })}\n`;
  const robotsTxt = "User-agent: *\nDisallow:\n";
  const assistantSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7"/></svg>\n';
  const iconPng = createValidPng(16, 16);

  await Promise.all([
    writeFile(path.join(dir, "index.html"), indexHtml, "utf8"),
    writeFile(path.join(dir, "404.html"), notFoundHtml, "utf8"),
    writeFile(path.join(dir, "assets", "app.js"), appJs, "utf8"),
    writeFile(path.join(dir, "app-version.json"), appVersionJson, "utf8"),
    writeFile(path.join(dir, "robots.txt"), robotsTxt, "utf8"),
    writeFile(path.join(dir, "assistant-avatar.svg"), assistantSvg, "utf8"),
    writeFile(path.join(dir, "logos", "app-icon.png"), iconPng),
    writeFile(path.join(dir, "logos", "app-icon-192.png"), iconPng),
  ]);

  return { dir, inlineScriptContent, inlineScriptSha256 };
}
