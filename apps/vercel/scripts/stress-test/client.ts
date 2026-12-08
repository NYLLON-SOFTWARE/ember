import { randomUUID } from "node:crypto";
import {
  AVATAR_PATH,
  LOGO_PATH,
  roomSocketQuery,
  uploadCompletePath,
  uploadPartPath,
  uploadPreviewPath,
  uploadsPath,
  type Bootstrap,
  type ClientFrame,
  type Me,
  type Message,
  type NewRoom,
  type RoomId,
  type ServerFrame,
  type SharedRoom,
  type Sidebar,
  type Upload,
  type WorkspaceClientFrame,
  type WorkspaceServerFrame,
  type WorkspaceSettings,
} from "@ember/protocol";
import { WebSocket as WsClient, type RawData } from "ws";
import type { GeneratedFile } from "./fixtures.ts";
import { summarizeLatency, type LatencySummary } from "./stats.ts";

export interface Session {
  readonly user: Me;
  readonly cookie: string;
  readonly emailAddress?: string;
  readonly password?: string;
}

export interface RequestOptions extends Omit<RequestInit, "headers"> {
  readonly session?: Session;
  readonly headers?: Record<string, string>;
  readonly expected?: readonly number[];
  readonly omitSameOrigin?: boolean;
  readonly recordStats?: boolean;
}

export interface UploadResult {
  readonly message: Message;
  readonly upload: Upload;
  readonly usedDirect: boolean;
  readonly directTargetUrl?: string;
  readonly durationMs: number;
}

export interface HttpStatsSnapshot {
  readonly totalRequests: number;
  readonly statusCounts: Record<string, number>;
  readonly unexpected5xx: number;
  readonly retryAfter503: number;
  readonly latency: LatencySummary | null;
}

export const DEFAULT_WS_TIMEOUT_MS = 20_000;

function rawDataToString(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function asBlob(file: GeneratedFile): Blob {
  const copy = new Uint8Array(file.bytes.byteLength);
  copy.set(file.bytes);
  return new Blob([copy], { type: file.type });
}

export function buildUserForm(fields: object, avatar?: GeneratedFile): RequestInit {
  if (!avatar) {
    return {
      body: JSON.stringify(fields),
      headers: { "Content-Type": "application/json" },
    };
  }
  const form = new FormData();
  form.set("user", JSON.stringify(fields));
  form.set("avatar", asBlob(avatar), avatar.name);
  form.set("variant", asBlob(avatar), avatar.name);
  return { body: form };
}

export async function parseSession(response: Response, extra?: { emailAddress?: string; password?: string }): Promise<Session> {
  const { user } = (await response.json()) as { user: Me };
  const setCookies = response.headers.getSetCookie();
  const cookie = setCookies[0]?.split(";")[0];
  if (!cookie) {
    throw new Error(`Response for ${user.name} did not return a session cookie`);
  }
  return {
    user,
    cookie,
    ...(extra?.emailAddress !== undefined ? { emailAddress: extra.emailAddress } : {}),
    ...(extra?.password !== undefined ? { password: extra.password } : {}),
  };
}

export class StressEmberClient {
  readonly origin: string;
  readonly #latencies: number[] = [];
  readonly #statusCounts = new Map<string, number>();
  #totalRequests = 0;
  #unexpected5xx = 0;
  #retryAfter503 = 0;

  constructor(url: string) {
    const parsed = new URL(url);
    this.origin = parsed.origin;
  }

  snapshotHttpStats(): HttpStatsSnapshot {
    const statusCounts: Record<string, number> = {};
    for (const [k, v] of this.#statusCounts) {
      statusCounts[k] = v;
    }
    return {
      totalRequests: this.#totalRequests,
      statusCounts,
      unexpected5xx: this.#unexpected5xx,
      retryAfter503: this.#retryAfter503,
      latency: summarizeLatency(this.#latencies),
    };
  }

  get unexpected5xxCount(): number {
    return this.#unexpected5xx;
  }

  async request(pathOrUrl: string, options: RequestOptions = {}): Promise<Response> {
    const {
      session,
      headers: extraHeaders,
      expected,
      omitSameOrigin = false,
      recordStats = true,
      ...init
    } = options;
    const headers = new Headers(extraHeaders);
    if (!omitSameOrigin) {
      if (!headers.has("Origin")) headers.set("Origin", this.origin);
      if (!headers.has("Sec-Fetch-Site")) headers.set("Sec-Fetch-Site", "same-origin");
    }
    if (session && !headers.has("Cookie")) {
      headers.set("Cookie", session.cookie);
    }

    const target = pathOrUrl.startsWith("http://") || pathOrUrl.startsWith("https://")
      ? pathOrUrl
      : new URL(pathOrUrl, this.origin).href;

    const started = performance.now();
    const response = await fetch(target, { ...init, headers, redirect: init.redirect ?? "manual" });
    const elapsed = performance.now() - started;

    if (recordStats) {
      this.#totalRequests++;
      this.#latencies.push(elapsed);
      const codeKey = String(response.status);
      this.#statusCounts.set(codeKey, (this.#statusCounts.get(codeKey) ?? 0) + 1);
      if (response.status >= 500) {
        if (response.status === 503 && response.headers.get("retry-after") !== null) {
          this.#retryAfter503++;
        } else if (!expected || !expected.includes(response.status)) {
          this.#unexpected5xx++;
        }
      }
    }

    if (expected && !expected.includes(response.status)) {
      const text = await response.text().catch(() => "");
      throw new Error(
        `${init.method ?? "GET"} ${pathOrUrl} returned ${response.status} (expected ${expected.join("/")}): ${text.slice(0, 300)}`,
      );
    }
    return response;
  }

  async json<T = unknown>(
    path: string,
    method: string,
    body: unknown,
    options: Omit<RequestOptions, "method" | "body"> = {},
  ): Promise<{ response: Response; data: T }> {
    const response = await this.request(path, {
      ...options,
      method,
      headers: { "Content-Type": "application/json", ...options.headers },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    const data = text.length > 0 ? (JSON.parse(text) as T) : (undefined as T);
    return { response, data };
  }

  async getJson<T>(path: string, options: Omit<RequestOptions, "method"> = {}): Promise<{ response: Response; data: T }> {
    const response = await this.request(path, { expected: [200], ...options, method: "GET" });
    const data = (await response.json()) as T;
    return { response, data };
  }

  async bootstrap(session?: Session): Promise<Bootstrap> {
    const { data } = await this.getJson<Bootstrap>("/api/bootstrap", session ? { session } : {});
    return data;
  }

  async firstRun(
    person: { name: string; emailAddress: string; password: string },
    setupSecret?: string,
    avatar?: GeneratedFile,
  ): Promise<Session> {
    const form = buildUserForm(person, avatar);
    const headers: Record<string, string> = {};
    if (form.headers && typeof form.headers === "object" && !Array.isArray(form.headers)) {
      Object.assign(headers, form.headers);
    }
    if (setupSecret) {
      headers["Authorization"] = `Bearer ${encodeURIComponent(setupSecret)}`;
    }
    const res = await this.request("/api/first_run", {
      method: "POST",
      body: form.body,
      headers,
      expected: [201],
    });
    return parseSession(res, { emailAddress: person.emailAddress, password: person.password });
  }

  async signIn(emailAddress: string, password: string): Promise<Session> {
    const res = await this.request("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ emailAddress, password }),
      expected: [201],
    });
    return parseSession(res, { emailAddress, password });
  }

  async join(
    joinCode: string,
    person: { name: string; emailAddress: string; password: string },
    avatar?: GeneratedFile,
  ): Promise<Session> {
    const form = buildUserForm(person, avatar);
    const headers: Record<string, string> = {};
    if (form.headers && typeof form.headers === "object" && !Array.isArray(form.headers)) {
      Object.assign(headers, form.headers);
    }
    const res = await this.request(`/api/join/${encodeURIComponent(joinCode)}`, {
      method: "POST",
      body: form.body,
      headers,
      expected: [201],
    });
    return parseSession(res, { emailAddress: person.emailAddress, password: person.password });
  }

  async settings(session: Session): Promise<WorkspaceSettings> {
    const { data } = await this.getJson<WorkspaceSettings>("/api/account", { session });
    return data;
  }

  async sidebar(session: Session): Promise<{ sidebar: Sidebar; etag: string | null }> {
    const { response, data } = await this.getJson<Sidebar>("/api/sidebar", { session });
    return { sidebar: data, etag: response.headers.get("etag") };
  }

  async createRoom(session: Session, room: NewRoom): Promise<SharedRoom> {
    const { data } = await this.json<{ room: SharedRoom }>("/api/rooms", "POST", room, {
      session,
      expected: [201],
    });
    return data.room;
  }

  async uploadAvatar(session: Session, avatar: GeneratedFile): Promise<Response> {
    const form = new FormData();
    form.set("avatar", asBlob(avatar), avatar.name);
    form.set("variant", asBlob(avatar), avatar.name);
    return this.request(AVATAR_PATH, { method: "PUT", body: form, session, expected: [200] });
  }

  async uploadLogo(session: Session, logo: GeneratedFile, large: GeneratedFile, small: GeneratedFile): Promise<Response> {
    const form = new FormData();
    form.set("logo", asBlob(logo), logo.name);
    form.set("large", asBlob(large), large.name);
    form.set("small", asBlob(small), small.name);
    return this.request(LOGO_PATH, { method: "PUT", body: form, session, expected: [200] });
  }

  /**
   * Uploads a file to a room using Ember's Direct-to-Storage plan (`Upload.direct`) when the host
   * provides one (e.g., Private Vercel Blob presigned PUT + `POST /complete`), and falls back cleanly
   * to server-proxied chunked parts (e.g., for 0-byte files or Cloudflare Workers).
   */
  async uploadFile(
    session: Session,
    roomId: RoomId,
    file: GeneratedFile,
    options: {
      readonly preview?: GeneratedFile;
      readonly parentId?: string;
      readonly alsoSend?: boolean;
      readonly waveform?: number[];
      readonly duration?: number;
    } = {},
  ): Promise<UploadResult> {
    const started = performance.now();
    const clientMessageId = randomUUID();
    const payload = {
      name: file.name,
      type: file.type,
      size: file.bytes.byteLength,
      clientMessageId,
      ...(options.parentId ? { parentId: options.parentId, alsoSend: options.alsoSend === true } : {}),
      ...(options.waveform ? { waveform: options.waveform } : {}),
      ...(options.duration !== undefined ? { duration: options.duration } : {}),
    };

    const { data: upload } = await this.json<Upload>(uploadsPath(roomId), "POST", payload, {
      session,
      expected: [201],
    });

    if (upload.direct) {
      let directTargetUrl: string | undefined;
      const receipts: Array<{ partNumber: number; etag: string }> = [];

      if (upload.direct.target) {
        directTargetUrl = upload.direct.target.url;
        const putRes = await fetch(upload.direct.target.url, {
          method: upload.direct.target.method ?? "PUT",
          headers: {
            "Content-Type": file.type || "application/octet-stream",
            ...upload.direct.target.headers,
          },
          body: new Uint8Array(file.bytes),
        });
        if (!putRes.ok) {
          throw new Error(
            `Direct Blob PUT failed (${putRes.status}): ${(await putRes.text().catch(() => "")).slice(0, 300)}`,
          );
        }
        // Try reading canonical blob URL from Vercel Blob JSON response if present
        const contentType = putRes.headers.get("content-type") ?? "";
        if (contentType.includes("application/json")) {
          const putJson = (await putRes.json().catch(() => null)) as { url?: string } | null;
          if (putJson?.url) directTargetUrl = putJson.url;
        }
      } else if (upload.direct.parts && upload.direct.parts.length > 0) {
        for (let i = 0; i < upload.direct.parts.length; i++) {
          const target = upload.direct.parts[i]!;
          const start = i * upload.partSize;
          const end = Math.min(file.bytes.byteLength, start + upload.partSize);
          const slice = new Uint8Array(file.bytes.subarray(start, end));
          const partRes = await fetch(target.url, {
            method: target.method ?? "PUT",
            headers: target.headers,
            body: slice,
          });
          if (!partRes.ok) {
            throw new Error(`Direct multipart PUT part ${i + 1} failed (${partRes.status})`);
          }
          const etag = partRes.headers.get("etag") ?? `"part-${i + 1}"`;
          receipts.push({ partNumber: i + 1, etag });
        }
      } else {
        throw new Error("Direct upload response had neither target nor parts");
      }

      if (options.preview) {
        if (upload.direct.preview) {
          const prevRes = await fetch(upload.direct.preview.url, {
            method: upload.direct.preview.method ?? "PUT",
            headers: {
              "Content-Type": options.preview.type || "image/png",
              ...upload.direct.preview.headers,
            },
            body: new Uint8Array(options.preview.bytes),
          });
          if (!prevRes.ok) {
            throw new Error(`Direct preview PUT failed (${prevRes.status})`);
          }
        } else {
          await this.request(uploadPreviewPath(roomId, upload.id), {
            method: "PUT",
            body: new Uint8Array(options.preview.bytes),
            session,
            expected: [204],
          });
        }
      }

      const completeBody = receipts.length > 0 ? { parts: receipts } : {};
      const { data: message } = await this.json<Message>(
        uploadCompletePath(roomId, upload.id),
        "POST",
        completeBody,
        { session, expected: [200, 201] },
      );

      return {
        message,
        upload,
        usedDirect: true,
        ...(directTargetUrl ? { directTargetUrl } : {}),
        durationMs: performance.now() - started,
      };
    }

    // Server-proxied chunked upload fallback (used for 0-byte files on Vercel or all files on Cloudflare)
    const sliceFor = (n: number): Uint8Array => {
      const start = (n - 1) * upload.partSize;
      const end = n === upload.parts ? file.bytes.byteLength : n * upload.partSize;
      return new Uint8Array(file.bytes.subarray(start, end));
    };
    for (let n = 1; n < upload.parts; n++) {
      await this.request(uploadPartPath(roomId, upload.id, n), {
        method: "PUT",
        body: sliceFor(n),
        session,
        expected: [204],
      });
    }
    if (options.preview) {
      await this.request(uploadPreviewPath(roomId, upload.id), {
        method: "PUT",
        body: new Uint8Array(options.preview.bytes),
        session,
        expected: [204],
      });
    }
    const finalRes = await this.request(uploadPartPath(roomId, upload.id, upload.parts), {
      method: "PUT",
      body: sliceFor(upload.parts),
      session,
      expected: [200, 201],
    });
    const message = (await finalRes.json()) as Message;
    return {
      message,
      upload,
      usedDirect: false,
      durationMs: performance.now() - started,
    };
  }

  wsUrl(path: string): string {
    const url = new URL(path, this.origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return url.href;
  }

  async openRoomSocket(
    session: Session,
    roomId: RoomId,
    options: { visible?: boolean; since?: number; around?: string; timeoutMs?: number } = {},
  ): Promise<{ socket: RoomSocket; welcomeOrResumed: Extract<ServerFrame, { type: "welcome" | "resumed" }>; openMs: number }> {
    const started = performance.now();
    const query = roomSocketQuery({
      visible: options.visible ?? true,
      ...(options.since !== undefined ? { since: options.since } : {}),
      ...(options.around !== undefined ? { around: options.around } : {}),
    });
    const url = this.wsUrl(`/api/rooms/${encodeURIComponent(roomId)}/socket${query}`);
    const ws = new WsClient(url, {
      headers: { Cookie: session.cookie, Origin: this.origin },
    });
    const socket = new RoomSocket(session, roomId, ws);
    try {
      const frame = await socket.waitFor(
        (f): f is Extract<ServerFrame, { type: "welcome" | "resumed" }> =>
          f.type === "welcome" || f.type === "resumed",
        options.timeoutMs ?? DEFAULT_WS_TIMEOUT_MS,
      );
      return { socket, welcomeOrResumed: frame, openMs: performance.now() - started };
    } catch (err) {
      ws.terminate();
      throw err;
    }
  }

  async openWorkspaceSocket(
    session: Session,
    timeoutMs = DEFAULT_WS_TIMEOUT_MS,
  ): Promise<{ socket: WorkspaceSocket; welcome: Extract<WorkspaceServerFrame, { type: "welcome" }>; openMs: number }> {
    const started = performance.now();
    const url = this.wsUrl("/api/socket");
    const ws = new WsClient(url, {
      headers: { Cookie: session.cookie, Origin: this.origin },
    });
    const socket = new WorkspaceSocket(session, ws);
    try {
      const welcome = await socket.waitFor(
        (f): f is Extract<WorkspaceServerFrame, { type: "welcome" }> => f.type === "welcome",
        timeoutMs,
      );
      return { socket, welcome, openMs: performance.now() - started };
    } catch (err) {
      ws.terminate();
      throw err;
    }
  }

  /**
   * Opens a raw WebSocket (e.g. to verify rejection HTTP status or immediate close code
   * like `CloseCode.NotFound` or `1009`).
   */
  probeWebSocket(
    path: string,
    options: { session?: Session; origin?: string; timeoutMs?: number } = {},
  ): Promise<
    | { kind: "http-rejected"; status: number }
    | { kind: "closed"; code: number; reason: string }
    | { kind: "opened"; ws: WsClient }
  > {
    const url = this.wsUrl(path);
    const headers: Record<string, string> = {};
    if (options.origin !== undefined) headers["Origin"] = options.origin;
    else headers["Origin"] = this.origin;
    if (options.session) headers["Cookie"] = options.session.cookie;

    return new Promise((resolve, reject) => {
      const ws = new WsClient(url, { headers });
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          ws.terminate();
          reject(new Error(`WebSocket probe timed out for ${path}`));
        }
      }, options.timeoutMs ?? DEFAULT_WS_TIMEOUT_MS);

      const finish = (value: { kind: "http-rejected"; status: number } | { kind: "closed"; code: number; reason: string } | { kind: "opened"; ws: WsClient }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };

      ws.once("unexpected-response", (_req, res) => {
        res.resume();
        finish({ kind: "http-rejected", status: res.statusCode ?? 0 });
      });
      ws.once("open", () => {
        // Wait briefly in case the server immediately closes (e.g., CloseCode.NotFound via closedAtOnce)
        const onEarlyClose = (code: number, reason: Buffer) => {
          finish({ kind: "closed", code, reason: reason.toString("utf8") });
        };
        ws.once("close", onEarlyClose);
        setTimeout(() => {
          if (!settled) {
            ws.off("close", onEarlyClose);
            finish({ kind: "opened", ws });
          }
        }, 1_500);
      });
      ws.once("close", (code, reason) => {
        finish({ kind: "closed", code, reason: reason.toString("utf8") });
      });
      ws.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }
}

export class RoomSocket {
  readonly session: Session;
  readonly roomId: RoomId;
  readonly ws: WsClient;
  readonly frames: ServerFrame[] = [];
  readonly #waiters = new Set<(frame: ServerFrame) => boolean>();
  readonly #closeWaiters = new Set<(info: { code: number; reason: string }) => void>();
  #closed: { code: number; reason: string } | null = null;
  #lastSeq = 0;
  #outOfOrder = 0;
  onFrame: ((frame: ServerFrame, receivedAt: number) => void) | null = null;

  constructor(session: Session, roomId: RoomId, ws: WsClient) {
    this.session = session;
    this.roomId = roomId;
    this.ws = ws;

    ws.on("message", (data) => {
      const at = performance.now();
      const frame = JSON.parse(rawDataToString(data)) as ServerFrame;
      this.frames.push(frame);
      if ("seq" in frame && typeof frame.seq === "number") {
        if (frame.type === "welcome" || frame.type === "resumed") {
          this.#lastSeq = frame.seq;
        } else {
          if (frame.seq <= this.#lastSeq) this.#outOfOrder++;
          if (frame.seq > this.#lastSeq) this.#lastSeq = frame.seq;
        }
      }
      this.onFrame?.(frame, at);
      for (const waiter of [...this.#waiters]) {
        if (waiter(frame)) this.#waiters.delete(waiter);
      }
    });

    ws.on("close", (code, reason) => {
      this.#closed = { code, reason: reason.toString("utf8") };
      for (const w of this.#closeWaiters) w(this.#closed);
      this.#closeWaiters.clear();
    });

    // Prevent unhandled 'error' event crashes when testing abrupt disconnects/rejections.
    ws.on("error", () => {});
  }

  get lastSeq(): number {
    return this.#lastSeq;
  }

  get outOfOrder(): number {
    return this.#outOfOrder;
  }

  get closedInfo(): { code: number; reason: string } | null {
    return this.#closed;
  }

  send(frame: ClientFrame): void {
    this.ws.send(JSON.stringify(frame));
  }

  sendRaw(payload: string | Buffer): void {
    this.ws.send(payload);
  }

  waitFor<T extends ServerFrame>(
    predicate: (frame: ServerFrame) => frame is T,
    timeoutMs?: number,
  ): Promise<T>;
  waitFor(predicate: (frame: ServerFrame) => boolean, timeoutMs?: number): Promise<ServerFrame>;
  waitFor(predicate: (frame: ServerFrame) => boolean, timeoutMs = DEFAULT_WS_TIMEOUT_MS): Promise<ServerFrame> {
    const promise = new Promise<ServerFrame>((resolve, reject) => {
      if (this.#closed) {
        reject(new Error(`RoomSocket already closed (${this.#closed.code}: ${this.#closed.reason})`));
        return;
      }
      const timer = setTimeout(() => {
        this.#waiters.delete(listener);
        this.#closeWaiters.delete(onClose);
        reject(new Error(`Timed out waiting for room frame after ${timeoutMs}ms (room=${this.roomId})`));
      }, timeoutMs);
      const onClose = (info: { code: number; reason: string }) => {
        clearTimeout(timer);
        this.#waiters.delete(listener);
        reject(new Error(`RoomSocket closed while waiting (${info.code}: ${info.reason})`));
      };
      const listener = (frame: ServerFrame): boolean => {
        if (!predicate(frame)) return false;
        clearTimeout(timer);
        this.#closeWaiters.delete(onClose);
        resolve(frame);
        return true;
      };
      this.#waiters.add(listener);
      this.#closeWaiters.add(onClose);
    });
    // Prevent unhandled rejection if the socket closes during cleanup after an earlier error.
    promise.catch(() => {});
    return promise;
  }

  waitForClose(timeoutMs = DEFAULT_WS_TIMEOUT_MS): Promise<{ code: number; reason: string }> {
    if (this.#closed) return Promise.resolve(this.#closed);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#closeWaiters.delete(onClose);
        reject(new Error(`Timed out waiting for RoomSocket close after ${timeoutMs}ms`));
      }, timeoutMs);
      const onClose = (info: { code: number; reason: string }) => {
        clearTimeout(timer);
        resolve(info);
      };
      this.#closeWaiters.add(onClose);
    });
  }

  async post(
    body: string,
    opts?: { parentId?: string; alsoSend?: boolean; clientMessageId?: string },
  ): Promise<{ message: Message; seq: number; ackMs: number }> {
    const clientMessageId = opts?.clientMessageId ?? randomUUID();
    const started = performance.now();
    const waiter = this.waitFor(
      (f): f is Extract<ServerFrame, { type: "message.created" | "error" }> =>
        (f.type === "message.created" && f.message.clientMessageId === clientMessageId) ||
        (f.type === "error" && f.clientMessageId === clientMessageId),
    );
    this.send({
      type: "message.create",
      clientMessageId,
      body,
      ...(opts?.parentId ? { parentId: opts.parentId, alsoSend: opts.alsoSend === true } : {}),
    });
    const frame = await waiter;
    if (frame.type === "error") {
      throw new Error(`message.create failed: ${frame.message}`);
    }
    return { message: frame.message, seq: frame.seq, ackMs: performance.now() - started };
  }

  async ping(): Promise<number> {
    const started = performance.now();
    const waiter = this.waitFor((f) => f.type === "pong");
    // Exact string matching gateway local auto-response fast path.
    this.ws.send('{"type":"ping"}');
    await waiter;
    return performance.now() - started;
  }

  close(): void {
    if (this.ws.readyState === WsClient.OPEN || this.ws.readyState === WsClient.CONNECTING) {
      this.ws.close(1000);
    }
  }
}

export class WorkspaceSocket {
  readonly session: Session;
  readonly ws: WsClient;
  readonly frames: WorkspaceServerFrame[] = [];
  readonly #waiters = new Set<(frame: WorkspaceServerFrame) => boolean>();
  readonly #closeWaiters = new Set<(info: { code: number; reason: string }) => void>();
  #closed: { code: number; reason: string } | null = null;

  constructor(session: Session, ws: WsClient) {
    this.session = session;
    this.ws = ws;

    ws.on("message", (data) => {
      const frame = JSON.parse(rawDataToString(data)) as WorkspaceServerFrame;
      this.frames.push(frame);
      for (const waiter of [...this.#waiters]) {
        if (waiter(frame)) this.#waiters.delete(waiter);
      }
    });

    ws.on("close", (code, reason) => {
      this.#closed = { code, reason: reason.toString("utf8") };
      for (const w of this.#closeWaiters) w(this.#closed);
      this.#closeWaiters.clear();
    });

    ws.on("error", () => {});
  }

  get closedInfo(): { code: number; reason: string } | null {
    return this.#closed;
  }

  send(frame: WorkspaceClientFrame): void {
    this.ws.send(JSON.stringify(frame));
  }

  sendRaw(payload: string | Buffer): void {
    this.ws.send(payload);
  }

  waitFor<T extends WorkspaceServerFrame>(
    predicate: (frame: WorkspaceServerFrame) => frame is T,
    timeoutMs?: number,
  ): Promise<T>;
  waitFor(predicate: (frame: WorkspaceServerFrame) => boolean, timeoutMs?: number): Promise<WorkspaceServerFrame>;
  waitFor(
    predicate: (frame: WorkspaceServerFrame) => boolean,
    timeoutMs = DEFAULT_WS_TIMEOUT_MS,
  ): Promise<WorkspaceServerFrame> {
    const promise = new Promise<WorkspaceServerFrame>((resolve, reject) => {
      if (this.#closed) {
        reject(new Error(`WorkspaceSocket already closed (${this.#closed.code}: ${this.#closed.reason})`));
        return;
      }
      const timer = setTimeout(() => {
        this.#waiters.delete(listener);
        this.#closeWaiters.delete(onClose);
        reject(new Error(`Timed out waiting for workspace frame after ${timeoutMs}ms`));
      }, timeoutMs);
      const onClose = (info: { code: number; reason: string }) => {
        clearTimeout(timer);
        this.#waiters.delete(listener);
        reject(new Error(`WorkspaceSocket closed while waiting (${info.code}: ${info.reason})`));
      };
      const listener = (frame: WorkspaceServerFrame): boolean => {
        if (!predicate(frame)) return false;
        clearTimeout(timer);
        this.#closeWaiters.delete(onClose);
        resolve(frame);
        return true;
      };
      this.#waiters.add(listener);
      this.#closeWaiters.add(onClose);
    });
    // Prevent unhandled rejection if the socket closes during cleanup after an earlier error.
    promise.catch(() => {});
    return promise;
  }

  waitForClose(timeoutMs = DEFAULT_WS_TIMEOUT_MS): Promise<{ code: number; reason: string }> {
    if (this.#closed) return Promise.resolve(this.#closed);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#closeWaiters.delete(onClose);
        reject(new Error(`Timed out waiting for WorkspaceSocket close after ${timeoutMs}ms`));
      }, timeoutMs);
      const onClose = (info: { code: number; reason: string }) => {
        clearTimeout(timer);
        resolve(info);
      };
      this.#closeWaiters.add(onClose);
    });
  }

  async ping(): Promise<number> {
    const started = performance.now();
    const waiter = this.waitFor((f) => f.type === "pong");
    this.ws.send('{"type":"ping"}');
    await waiter;
    return performance.now() - started;
  }

  close(): void {
    if (this.ws.readyState === WsClient.OPEN || this.ws.readyState === WsClient.CONNECTING) {
      this.ws.close(1000);
    }
  }
}
