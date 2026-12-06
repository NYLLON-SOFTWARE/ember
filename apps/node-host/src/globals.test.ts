import type { webcrypto } from "node:crypto";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NodeCloseEvent,
  NodeFixedLengthStream,
  NodeRequest,
  NodeResponse,
  NodeWebSocketRequestResponsePair,
  createSchedulerScope,
  getFixedLengthStreamSize,
  installGlobals,
  isGlobalsInstalled,
  nodeScheduler,
  runWithSchedulerScope,
  uninstallGlobals,
} from "./globals.ts";
import type { NodeResponseInit, NodeResponseLike, NodeScheduler } from "./types.ts";
import { WebSocketPair } from "./websockets.ts";

const NativeResponse = globalThis.Response;
const NativeRequest = globalThis.Request;
const nativeCloseEventDescriptor = Object.getOwnPropertyDescriptor(globalThis, "CloseEvent");
const SUBTLE_METHODS = [
  "encrypt",
  "decrypt",
  "sign",
  "verify",
  "digest",
  "generateKey",
  "deriveKey",
  "deriveBits",
  "importKey",
  "exportKey",
  "wrapKey",
  "unwrapKey",
] as const;
const nativeSubtleProto = Object.getPrototypeOf(globalThis.crypto.subtle) as object;
const nativeSubtleDescriptors = new Map(
  SUBTLE_METHODS.map((name) => [name, Object.getOwnPropertyDescriptor(nativeSubtleProto, name)]),
);

function globalRecord(): Record<string, unknown> {
  return globalThis as unknown as Record<string, unknown>;
}

afterEach(() => {
  uninstallGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("installGlobals / uninstallGlobals lifecycle", () => {
  it("installs all shims idempotently and restores original globals cleanly", () => {
    expect(isGlobalsInstalled()).toBe(false);
    expect("webSocket" in NativeResponse.prototype).toBe(false);

    installGlobals();
    expect(isGlobalsInstalled()).toBe(true);
    expect(globalThis.Response).toBe(NodeResponse);
    expect(globalThis.Request).toBe(NodeRequest);
    expect(globalRecord()["FixedLengthStream"]).toBe(NodeFixedLengthStream);
    expect(globalRecord()["scheduler"]).toBe(nodeScheduler);
    expect(globalRecord()["WebSocketRequestResponsePair"]).toBe(NodeWebSocketRequestResponsePair);
    expect(globalRecord()["WebSocketPair"]).toBe(WebSocketPair);
    expect(typeof globalThis.CloseEvent).toBe("function");
    expect("webSocket" in NativeResponse.prototype).toBe(true);

    // Second call is an idempotent no-op.
    installGlobals();
    expect(isGlobalsInstalled()).toBe(true);

    uninstallGlobals();
    expect(isGlobalsInstalled()).toBe(false);
    expect(globalThis.Response).toBe(NativeResponse);
    expect(globalThis.Request).toBe(NativeRequest);
    expect("webSocket" in NativeResponse.prototype).toBe(false);
    expect("FixedLengthStream" in globalThis).toBe(false);
    expect("scheduler" in globalThis).toBe(false);
    expect("WebSocketRequestResponsePair" in globalThis).toBe(false);
    expect("WebSocketPair" in globalThis).toBe(false);
    expect(Object.getOwnPropertyDescriptor(globalThis, "CloseEvent")).toEqual(
      nativeCloseEventDescriptor,
    );

    // Extra uninstall is a no-op; re-installing works cleanly.
    uninstallGlobals();
    installGlobals();
    expect(isGlobalsInstalled()).toBe(true);
    expect(globalThis.Response).toBe(NodeResponse);
  });

  it("installs FixedLengthStream and scheduler as configurable and writable (runtime.test.ts pattern)", () => {
    installGlobals();

    const flsDesc = Object.getOwnPropertyDescriptor(globalThis, "FixedLengthStream");
    expect(flsDesc?.configurable).toBe(true);
    expect(flsDesc?.writable).toBe(true);

    Object.defineProperty(globalThis, "FixedLengthStream", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    expect(globalRecord()["FixedLengthStream"]).toBeUndefined();
    Object.defineProperty(globalThis, "FixedLengthStream", flsDesc!);
    expect(globalRecord()["FixedLengthStream"]).toBe(NodeFixedLengthStream);

    const schedDesc = Object.getOwnPropertyDescriptor(globalThis, "scheduler");
    expect(schedDesc?.configurable).toBe(true);
    expect(schedDesc?.writable).toBe(true);
  });

  it("preserves a pre-existing global CloseEvent (Node 24/26 compatibility)", () => {
    class NativeLikeCloseEvent extends Event {}
    Object.defineProperty(globalThis, "CloseEvent", {
      value: NativeLikeCloseEvent,
      writable: true,
      enumerable: false,
      configurable: true,
    });
    try {
      installGlobals();
      expect(globalThis.CloseEvent).toBe(NativeLikeCloseEvent);
      uninstallGlobals();
      expect(globalThis.CloseEvent).toBe(NativeLikeCloseEvent);
    } finally {
      if (nativeCloseEventDescriptor) {
        Object.defineProperty(globalThis, "CloseEvent", nativeCloseEventDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "CloseEvent");
      }
    }
  });

  it("does not stack Response/Request prototypes across module reloads and remains cleanly reversible", async () => {
    installGlobals();
    expect(globalThis.Response).toBe(NodeResponse);
    expect(Object.getPrototypeOf(NodeResponse)).toBe(NativeResponse);
    expect(Object.getPrototypeOf(NodeRequest)).toBe(NativeRequest);

    // Simulate Vitest fork file reload while globals remain installed from the prior file.
    vi.resetModules();
    const reloaded = await import("./globals.ts");

    expect(reloaded.isGlobalsInstalled()).toBe(true);
    expect(reloaded.NodeResponse).not.toBe(NodeResponse);
    expect(Object.getPrototypeOf(reloaded.NodeResponse)).toBe(NativeResponse);
    expect(Object.getPrototypeOf(reloaded.NodeRequest)).toBe(NativeRequest);

    // Calling installGlobals() from the reloaded module rebinds active globals without
    // corrupting the original pre-patch descriptors.
    reloaded.installGlobals();
    expect(globalThis.Response).toBe(reloaded.NodeResponse);
    expect(globalThis.Request).toBe(reloaded.NodeRequest);
    const { 0: ws0 } = new (globalRecord()["WebSocketPair"] as typeof WebSocketPair)();
    expect(ws0.readyState).toBe(1);

    // Calling uninstallGlobals() restores true native Undici Response/Request cleanly.
    reloaded.uninstallGlobals();
    expect(reloaded.isGlobalsInstalled()).toBe(false);
    expect(isGlobalsInstalled()).toBe(false);
    expect(globalThis.Response).toBe(NativeResponse);
    expect(globalThis.Request).toBe(NativeRequest);
    expect("webSocket" in NativeResponse.prototype).toBe(false);
  });
});

describe("NodeResponse (status 101 + webSocket)", () => {
  it("constructs status 101 upgrade responses with webSocket and preserves statusText and headers", () => {
    installGlobals();
    const { 0: client } = new WebSocketPair();
    const res = new Response(null, {
      status: 101,
      statusText: "Switching Protocols",
      headers: { "X-Custom": "yes" },
      webSocket: client,
    } as NodeResponseInit) as NodeResponseLike;

    expect(res).toBeInstanceOf(Response);
    expect(res).toBeInstanceOf(NativeResponse);
    expect(res).toBeInstanceOf(NodeResponse);
    expect(res.status).toBe(101);
    expect(res.ok).toBe(false);
    expect(res.statusText).toBe("Switching Protocols");
    expect(res.headers.get("x-custom")).toBe("yes");
    expect(res.body).toBeNull();
    expect(res.webSocket).toBe(client);

    // Default statusText and empty headers when omitted.
    const minimal = new NodeResponse(null, { status: 101, webSocket: client });
    expect(minimal.status).toBe(101);
    expect(minimal.ok).toBe(false);
    expect(minimal.statusText).toBe("");
    expect([...minimal.headers.entries()]).toEqual([]);
    expect(minimal.webSocket).toBe(client);

    // Numeric string status "101" coerces cleanly like native Response({ status: "200" }).
    const coercedStatus = new NodeResponse(null, {
      status: "101" as unknown as number,
      webSocket: client,
    });
    expect(coercedStatus.status).toBe(101);
    expect(coercedStatus.ok).toBe(false);
    expect(coercedStatus.webSocket).toBe(client);
  });

  it("enforces workerd validation rules for status 101 and webSocket", () => {
    const { 0: client } = new WebSocketPair();

    // Status 101 without webSocket -> RangeError.
    expect(() => new NodeResponse(null, { status: 101 })).toThrow(RangeError);
    expect(() => new NodeResponse(null, { status: 101, webSocket: null })).toThrow(RangeError);

    // Status 101 with non-null/non-undefined body -> TypeError.
    expect(() => new NodeResponse("", { status: 101, webSocket: client })).toThrow(TypeError);
    expect(() => new NodeResponse("body", { status: 101, webSocket: client })).toThrow(TypeError);

    // Non-101 status with webSocket -> RangeError.
    expect(() => new NodeResponse(null, { status: 200, webSocket: client })).toThrow(RangeError);
    expect(() => new NodeResponse(null, { webSocket: client })).toThrow(RangeError);

    // Non-object webSocket -> TypeError.
    expect(
      () =>
        new NodeResponse(null, {
          status: 101,
          webSocket: "bad" as unknown as NodeResponseInit["webSocket"],
        }),
    ).toThrow(TypeError);

    // Cloning a WebSocket upgrade response throws TypeError.
    const upgrade = new NodeResponse(null, { status: 101, webSocket: client });
    expect(() => upgrade.clone()).toThrow(TypeError);
  });

  it("handles webSocket: null, copying responses (headers.ts changeable pattern), static factories, clone, and instanceof", async () => {
    installGlobals();
    const { 0: client } = new WebSocketPair();

    // Explicit webSocket: null on normal response succeeds.
    const normal = new NodeResponse("hello", { status: 200, webSocket: null });
    expect(normal.status).toBe(200);
    expect(normal.ok).toBe(true);
    expect(normal.webSocket).toBeNull();
    expect(await normal.text()).toBe("hello");

    // Re-wrapping a 101 response preserves status, headers, statusText, and webSocket.
    const r101 = new NodeResponse(null, {
      status: 101,
      statusText: "Switching Protocols",
      headers: { "X-Upgrade": "1" },
      webSocket: client,
    });
    const r101Copy = new NodeResponse(r101.body, r101);
    expect(r101Copy.status).toBe(101);
    expect(r101Copy.statusText).toBe("Switching Protocols");
    expect(r101Copy.headers.get("x-upgrade")).toBe("1");
    expect(r101Copy.webSocket).toBe(client);

    // Response.redirect() preserves immutable headers; copying via new Response(res.body, res) succeeds.
    const redir = Response.redirect("https://example.test/elsewhere", 302) as NodeResponseLike;
    expect(redir).toBeInstanceOf(Response);
    expect(redir).toBeInstanceOf(NodeResponse);
    expect(redir.status).toBe(302);
    expect(redir.ok).toBe(false);
    expect(redir.webSocket).toBeNull();
    expect(() => redir.headers.delete("X-Ember-Unset")).toThrow(TypeError);

    const mutableRedir = new Response(redir.body, redir) as NodeResponseLike;
    expect(mutableRedir.status).toBe(302);
    expect(mutableRedir.headers.get("location")).toBe("https://example.test/elsewhere");
    expect(mutableRedir.webSocket).toBeNull();
    mutableRedir.headers.set("X-Added", "ok");
    expect(mutableRedir.headers.get("x-added")).toBe("ok");

    // Response.json() preserves custom Content-Type or defaults to application/json.
    const jsonDefault = Response.json({ ok: true }) as NodeResponseLike;
    expect(jsonDefault).toBeInstanceOf(NodeResponse);
    expect(jsonDefault.headers.get("content-type")).toBe("application/json");
    expect(jsonDefault.webSocket).toBeNull();
    expect(await jsonDefault.json()).toEqual({ ok: true });

    const jsonCustom = Response.json(
      { ok: true },
      { headers: { "content-type": "application/vnd.ember+json" } },
    ) as NodeResponseLike;
    expect(jsonCustom.headers.get("content-type")).toBe("application/vnd.ember+json");

    // Response.error() returns network error NodeResponse with webSocket === null.
    const errRes = Response.error() as NodeResponseLike;
    expect(errRes).toBeInstanceOf(NodeResponse);
    expect(errRes.type).toBe("error");
    expect(errRes.webSocket).toBeNull();

    // Multi Set-Cookie preserved through clone().
    const headers = new Headers();
    headers.append("Set-Cookie", "a=1; Path=/");
    headers.append("Set-Cookie", "b=2; Path=/");
    const withCookies = new NodeResponse("cookies", { status: 201, headers });
    const cloned = withCookies.clone();
    expect(cloned).toBeInstanceOf(NodeResponse);
    expect(cloned.status).toBe(201);
    expect(cloned.webSocket).toBeNull();
    expect(cloned.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
    expect(await cloned.text()).toBe("cookies");
    expect(await withCookies.text()).toBe("cookies");

    // Native OriginalResponse passes `instanceof Response` and exposes `.webSocket === null`,
    // while subclasses of NodeResponse do NOT falsely match native responses.
    const nativeRes = new NativeResponse("raw", { status: 200 });
    expect(nativeRes instanceof Response).toBe(true);
    expect((nativeRes as unknown as NodeResponseLike).webSocket).toBeNull();

    class CustomResponse extends NodeResponse {}
    const custom = new CustomResponse("sub");
    expect(custom instanceof CustomResponse).toBe(true);
    expect(nativeRes instanceof CustomResponse).toBe(false);
  });

  it("ignores own-property Symbol.for status/websocket tampering across same-module and cross-reload getters and clone()", async () => {
    const statusSym = Symbol.for("@ember/node-host/response-status");
    const wsSym = Symbol.for("@ember/node-host/response-websocket");
    const { 0: client } = new WebSocketPair();

    // Tampering on a 200 NodeResponse cannot spoof status 101 or attach a webSocket.
    const normal = new NodeResponse("payload", { status: 200 });
    expect(Object.getOwnPropertySymbols(normal)).not.toContain(statusSym);
    expect(Object.getOwnPropertySymbols(normal)).not.toContain(wsSym);
    (normal as unknown as Record<symbol, unknown>)[statusSym] = 101;
    (normal as unknown as Record<symbol, unknown>)[wsSym] = client;
    expect(normal.status).toBe(200);
    expect(normal.ok).toBe(true);
    expect(normal.webSocket).toBeNull();
    expect(await normal.clone().text()).toBe("payload");

    // Tampering on a 101 NodeResponse cannot forge status/webSocket or bypass clone() guard.
    const upgrade = new NodeResponse(null, { status: 101, webSocket: client });
    expect(Object.getOwnPropertySymbols(upgrade)).not.toContain(statusSym);
    expect(Object.getOwnPropertySymbols(upgrade)).not.toContain(wsSym);
    (upgrade as unknown as Record<symbol, unknown>)[statusSym] = 200;
    (upgrade as unknown as Record<symbol, unknown>)[wsSym] = null;
    expect(upgrade.status).toBe(101);
    expect(upgrade.ok).toBe(false);
    expect(upgrade.webSocket).toBe(client);
    expect(() => upgrade.clone()).toThrow(TypeError);

    // Cross-reload NodeResponse.prototype getters and clone() still see the authoritative WeakMap metadata.
    vi.resetModules();
    const reloaded = await import("./globals.ts");
    const reloadedStatusGet = Object.getOwnPropertyDescriptor(
      reloaded.NodeResponse.prototype,
      "status",
    )?.get;
    const reloadedOkGet = Object.getOwnPropertyDescriptor(
      reloaded.NodeResponse.prototype,
      "ok",
    )?.get;
    const reloadedWsGet = Object.getOwnPropertyDescriptor(
      reloaded.NodeResponse.prototype,
      "webSocket",
    )?.get;

    expect(reloadedStatusGet?.call(upgrade)).toBe(101);
    expect(reloadedOkGet?.call(upgrade)).toBe(false);
    expect(reloadedWsGet?.call(upgrade)).toBe(client);
    expect(() => reloaded.NodeResponse.prototype.clone.call(upgrade)).toThrow(TypeError);
    expect(reloadedStatusGet?.call(normal)).toBe(200);
    expect(reloadedWsGet?.call(normal)).toBeNull();
  });

  it("preserves 101 status, ok: false, webSocket, and clone() guard on Object.create(res101) and Proxy(res101) same-module and across vi.resetModules() (R5-C2-2)", async () => {
    const statusSym = Symbol.for("@ember/node-host/response-status");
    const wsSym = Symbol.for("@ember/node-host/response-websocket");
    const { 0: preClient } = new WebSocketPair();

    const preRes101 = new NodeResponse(null, {
      status: 101,
      webSocket: preClient,
      headers: { "X-Handshake": "pre-r5" },
    });
    const preRes201 = new NodeResponse("created-body", { status: 201 });

    vi.resetModules();
    const reloaded = await import("./globals.ts");
    const { 0: postClient } = new WebSocketPair();
    const postRes101 = new reloaded.NodeResponse(null, {
      status: 101,
      webSocket: postClient,
      headers: { "X-Handshake": "post-r5" },
    });

    const preStatusGet = Object.getOwnPropertyDescriptor(NodeResponse.prototype, "status")!.get!;
    const preOkGet = Object.getOwnPropertyDescriptor(NodeResponse.prototype, "ok")!.get!;
    const preWsGet = Object.getOwnPropertyDescriptor(NodeResponse.prototype, "webSocket")!.get!;
    const postStatusGet = Object.getOwnPropertyDescriptor(
      reloaded.NodeResponse.prototype,
      "status",
    )!.get!;
    const postOkGet = Object.getOwnPropertyDescriptor(
      reloaded.NodeResponse.prototype,
      "ok",
    )!.get!;
    const postWsGet = Object.getOwnPropertyDescriptor(
      reloaded.NodeResponse.prototype,
      "webSocket",
    )!.get!;

    for (const [base101, expectedClient, expectedHeader] of [
      [preRes101, preClient, "pre-r5"],
      [postRes101, postClient, "post-r5"],
    ] as const) {
      const derived = Object.create(base101) as NodeResponse;
      const doubleDerived = Object.create(derived) as NodeResponse;
      const proxied = new Proxy(base101, {});

      // Own Symbol.for tampering on wrappers must remain completely ignored.
      for (const wrapped of [derived, doubleDerived, proxied]) {
        (wrapped as unknown as Record<symbol, unknown>)[statusSym] = 200;
        (wrapped as unknown as Record<symbol, unknown>)[wsSym] = null;

        expect(wrapped.status).toBe(101);
        expect(wrapped.ok).toBe(false);
        expect(wrapped.webSocket).toBe(expectedClient);
        expect(() => wrapped.clone()).toThrow(
          new TypeError("Cannot clone a response to a WebSocket handshake."),
        );

        // Cross-module prototype getters & clone() also observe the authoritative state metadata.
        expect(preStatusGet.call(wrapped)).toBe(101);
        expect(preOkGet.call(wrapped)).toBe(false);
        expect(preWsGet.call(wrapped)).toBe(expectedClient);
        expect(() => NodeResponse.prototype.clone.call(wrapped)).toThrow(TypeError);

        expect(postStatusGet.call(wrapped)).toBe(101);
        expect(postOkGet.call(wrapped)).toBe(false);
        expect(postWsGet.call(wrapped)).toBe(expectedClient);
        expect(() => reloaded.NodeResponse.prototype.clone.call(wrapped)).toThrow(TypeError);

        // Re-wrapping via `new NodeResponse(wrapped.body, wrapped)` preserves 101 & webSocket.
        const rewrapped = new NodeResponse(wrapped.body, wrapped);
        expect(rewrapped.status).toBe(101);
        expect(rewrapped.ok).toBe(false);
        expect(rewrapped.webSocket).toBe(expectedClient);
        expect(rewrapped.headers.get("X-Handshake")).toBe(expectedHeader);
        expect(() => rewrapped.clone()).toThrow(TypeError);
      }
    }

    // Normal 201 wrappers preserve 201, ok: true, webSocket: null, clone(), and ignore Symbol.for spoofing.
    for (const wrapped201 of [Object.create(preRes201) as NodeResponse, new Proxy(preRes201, {})]) {
      (wrapped201 as unknown as Record<symbol, unknown>)[statusSym] = 101;
      (wrapped201 as unknown as Record<symbol, unknown>)[wsSym] = preClient;
      expect(wrapped201.status).toBe(201);
      expect(wrapped201.ok).toBe(true);
      expect(wrapped201.webSocket).toBeNull();
      expect(await wrapped201.clone().text()).toBe("created-body");
    }

    // A 200 NodeResponse re-parented onto a 101 prototype keeps its own Undici state (200, not 101).
    const reparented200 = new NodeResponse("still-200", { status: 200 });
    Object.setPrototypeOf(reparented200, preRes101);
    expect(reparented200.status).toBe(200);
    expect(reparented200.ok).toBe(true);
    expect(reparented200.webSocket).toBeNull();
    expect(await reparented200.clone().text()).toBe("still-200");

    // Primitive receivers still fail with TypeError("Illegal invocation").
    expect(() => preStatusGet.call(42 as unknown as Response)).toThrow(TypeError);
    expect(() => preOkGet.call(null as unknown as Response)).toThrow(TypeError);
    expect(() => preWsGet.call(42 as unknown as Response)).toThrow(TypeError);
  });
});

describe("NodeRequest (auto duplex: half & FixedLengthStream Content-Length)", () => {
  it("auto-injects duplex: half for ReadableStream and async iterables without mutating caller init or adding Content-Length", async () => {
    installGlobals();

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("streamed"));
        controller.close();
      },
    });
    const init: RequestInit = { method: "POST", body: stream };
    const req = new Request("https://example.test/upload", init);

    expect(req).toBeInstanceOf(Request);
    expect(req).toBeInstanceOf(NodeRequest);
    expect(req).toBeInstanceOf(NativeRequest);
    expect("duplex" in init).toBe(false);
    expect(req.headers.has("content-length")).toBe(false);
    expect(await req.text()).toBe("streamed");

    // Async iterable body also auto-injects duplex: "half" without Content-Length.
    async function* chunks() {
      yield new TextEncoder().encode("async-");
      yield new TextEncoder().encode("body");
    }
    const asyncInit: RequestInit = {
      method: "POST",
      body: chunks() as unknown as RequestInit["body"],
    };
    const asyncReq = new Request("https://example.test/async", asyncInit);
    expect("duplex" in asyncInit).toBe(false);
    expect(asyncReq.headers.has("content-length")).toBe(false);
    expect(await asyncReq.text()).toBe("async-body");
  });

  it("propagates Content-Length for FixedLengthStream.readable without mutating caller init or headers, and respects explicit Content-Length", async () => {
    installGlobals();

    const fls = new NodeFixedLengthStream(5);
    const callerHeaders = new Headers({ Cookie: "s=1" });
    const callerInit: RequestInit = {
      method: "PUT",
      headers: callerHeaders,
      body: fls.readable,
    };

    const req = new Request("https://example.test/part", callerInit);
    expect(req.headers.get("content-length")).toBe("5");
    expect(req.headers.get("cookie")).toBe("s=1");
    expect(callerHeaders.has("content-length")).toBe(false);
    expect("duplex" in callerInit).toBe(false);

    const writer = fls.writable.getWriter();
    const reading = req.text();
    await writer.write(new TextEncoder().encode("hello"));
    await writer.close();
    expect(await reading).toBe("hello");

    // Explicit Content-Length is preserved.
    const fls2 = new NodeFixedLengthStream(5);
    const reqExplicit = new Request("https://example.test/part", {
      method: "PUT",
      headers: { "Content-Length": "99" },
      body: fls2.readable,
    });
    expect(reqExplicit.headers.get("content-length")).toBe("99");

    // Request input without init.headers copies input headers and injects Content-Length if absent.
    const baseReq = new Request("https://example.test/part", {
      headers: { "X-From-Base": "yes" },
    });
    const fls3 = new NodeFixedLengthStream(7);
    const wrapped = new Request(baseReq, { method: "PUT", body: fls3.readable });
    expect(wrapped.headers.get("x-from-base")).toBe("yes");
    expect(wrapped.headers.get("content-length")).toBe("7");
    expect(baseReq.headers.has("content-length")).toBe(false);

    // BigInt queuingStrategy highWaterMark validation.
    expect(() => new NodeFixedLengthStream(4, { highWaterMark: 2n })).not.toThrow();
    expect(() => new NodeFixedLengthStream(4, { highWaterMark: -1n })).toThrow(RangeError);
  });

  it("still rejects GET/HEAD with stream bodies and preserves clone, FormData, symbols, and Undici fetch compatibility", async () => {
    installGlobals();

    expect(() => new Request("https://example.test/get", { method: "GET", body: null })).not.toThrow();
    expect(() => new Request("https://example.test/head", { method: "HEAD", body: undefined })).not.toThrow();

    const s1 = new ReadableStream();
    expect(() => new Request("https://example.test/get", { method: "GET", body: s1 })).toThrow(TypeError);
    const s2 = new NodeFixedLengthStream(4).readable;
    expect(() => new Request("https://example.test/head", { method: "HEAD", body: s2 })).toThrow(TypeError);

    // Cloning and wrapping existing requests (index.ts:1609 pattern) + Symbol attachment (request-url.ts).
    const parsedSym = Symbol("parsed URL");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("payload"));
        controller.close();
      },
    });
    const base = new Request("https://example.test/api", { method: "POST", body: stream });
    (base as unknown as Record<symbol, URL>)[parsedSym] = new URL(base.url);
    expect((base as unknown as Record<symbol, URL>)[parsedSym]?.pathname).toBe("/api");

    const cloned = base.clone();
    expect(cloned).toBeInstanceOf(NodeRequest);
    expect((cloned as unknown as Record<symbol, URL>)[parsedSym]).toBeUndefined();

    const wrapped = new Request(base, { headers: { "X-Forwarded": "1" } });
    expect(wrapped.headers.get("x-forwarded")).toBe("1");
    expect(await wrapped.text()).toBe("payload");
    expect(await cloned.text()).toBe("payload");

    // FormData multipart boundary preserved untouched.
    const form = new FormData();
    form.append("file", new Blob(["abc"], { type: "text/plain" }), "a.txt");
    const formReq = new Request("https://example.test/form", { method: "POST", body: form });
    expect(formReq.headers.get("content-type")).toMatch(/^multipart\/form-data; boundary=/);

    // Passing NodeRequest to native fetch passes Undici brand checks (aborts with our signal reason).
    const ac = new AbortController();
    ac.abort("stop-now");
    const abortedReq = new Request("https://example.test/abort", { signal: ac.signal });
    await expect(fetch(abortedReq)).rejects.toBe("stop-now");

    // Native Request passes instanceof NodeRequest, while subclass does not falsely match.
    const nativeReq = new NativeRequest("https://example.test/native");
    expect(nativeReq instanceof Request).toBe(true);
    class CustomRequest extends NodeRequest {}
    expect(nativeReq instanceof CustomRequest).toBe(false);
    expect(new CustomRequest("https://example.test/sub") instanceof CustomRequest).toBe(true);
  });

  it("preserves method, headers, Content-Length, signal, and body when rewriting new Request(url, existingFlsRequest)", async () => {
    installGlobals();

    // 1. NodeRequest with FixedLengthStream body (already has Content-Length).
    const fls1 = new NodeFixedLengthStream(5);
    const ac1 = new AbortController();
    const nodeFlsReq = new Request("https://example.test/a", {
      method: "PUT",
      headers: { "X-Tag": "from-node-req" },
      body: fls1.readable,
      signal: ac1.signal,
    });
    const rewrittenNode = new Request("https://example.test/rewritten", nodeFlsReq);
    expect(rewrittenNode.url).toBe("https://example.test/rewritten");
    expect(rewrittenNode.method).toBe("PUT");
    expect(rewrittenNode.headers.get("x-tag")).toBe("from-node-req");
    expect(rewrittenNode.headers.get("content-length")).toBe("5");
    expect(rewrittenNode.body).not.toBeNull();
    expect(rewrittenNode.signal.aborted).toBe(false);

    const w1 = fls1.writable.getWriter();
    const reading1 = rewrittenNode.text();
    await w1.write(new TextEncoder().encode("hello"));
    await w1.close();
    expect(await reading1).toBe("hello");

    // 2. NativeRequest with FixedLengthStream body and NO Content-Length header yet.
    const fls2 = new NodeFixedLengthStream(5);
    const nativeFlsReq = new NativeRequest("https://example.test/native-a", {
      method: "PUT",
      headers: { "X-Tag": "from-native-req" },
      body: fls2.readable,
      duplex: "half",
    });
    expect(nativeFlsReq.headers.has("content-length")).toBe(false);

    const rewrittenNative = new Request("https://example.test/rewritten-native", nativeFlsReq);
    expect(rewrittenNative.method).toBe("PUT");
    expect(rewrittenNative.headers.get("x-tag")).toBe("from-native-req");
    expect(rewrittenNative.headers.get("content-length")).toBe("5");
    // Must NOT mutate the original NativeRequest's headers.
    expect(nativeFlsReq.headers.has("content-length")).toBe(false);

    const w2 = fls2.writable.getWriter();
    const reading2 = rewrittenNative.text();
    await w2.write(new TextEncoder().encode("hello"));
    await w2.close();
    expect(await reading2).toBe("hello");

    // 3. Explicit Content-Length on existing NodeRequest is preserved verbatim.
    const fls3 = new NodeFixedLengthStream(5);
    const explicitReq = new Request("https://example.test/explicit-a", {
      method: "PUT",
      headers: { "Content-Length": "42", "X-Keep": "yes" },
      body: fls3.readable,
    });
    const rewrittenExplicit = new Request("https://example.test/explicit-b", explicitReq);
    expect(rewrittenExplicit.method).toBe("PUT");
    expect(rewrittenExplicit.headers.get("content-length")).toBe("42");
    expect(rewrittenExplicit.headers.get("x-keep")).toBe("yes");
  });

  it("preserves prototype-inherited RequestInit properties and handles null init and non-callable Symbol.asyncIterator", async () => {
    installGlobals();

    // Prototype-inherited init with ReadableStream body.
    const ac1 = new AbortController();
    const proto1 = { method: "POST", headers: { "X-Proto": "yes" }, signal: ac1.signal };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("proto-stream"));
        controller.close();
      },
    });
    const init1 = Object.assign(Object.create(proto1) as RequestInit, { body: stream });
    const req1 = new Request("https://example.test/proto-stream", init1);
    expect(req1.method).toBe("POST");
    expect(req1.headers.get("x-proto")).toBe("yes");
    expect(req1.headers.has("content-length")).toBe(false);
    expect("duplex" in init1).toBe(false);
    expect(await req1.text()).toBe("proto-stream");
    ac1.abort("done");
    expect(req1.signal.aborted).toBe(true);

    // Prototype-inherited init with FixedLengthStream body.
    const ac2 = new AbortController();
    const protoHeaders = new Headers({ "X-Proto": "fls" });
    const proto2 = { method: "PUT", headers: protoHeaders, signal: ac2.signal };
    const fls = new NodeFixedLengthStream(5);
    const init2 = Object.assign(Object.create(proto2) as RequestInit, { body: fls.readable });
    const req2 = new Request("https://example.test/proto-fls", init2);
    expect(req2.method).toBe("PUT");
    expect(req2.headers.get("x-proto")).toBe("fls");
    expect(req2.headers.get("content-length")).toBe("5");
    expect(protoHeaders.has("content-length")).toBe(false);
    expect("duplex" in init2).toBe(false);
    const w = fls.writable.getWriter();
    const reading = req2.text();
    await w.write(new TextEncoder().encode("hello"));
    await w.close();
    expect(await reading).toBe("hello");

    // new Request(url, null) matches native Request(url, null).
    const nullInitReq = new Request(
      "https://example.test/null-init",
      null as unknown as RequestInit,
    );
    expect(nullInitReq).toBeInstanceOf(NodeRequest);
    expect(nullInitReq.method).toBe("GET");
    expect(nullInitReq.body).toBeNull();

    // Object with non-callable [Symbol.asyncIterator]: undefined is not treated as streaming.
    const fakeAsyncBody = {
      [Symbol.asyncIterator]: undefined,
      toString() {
        return "plain-text";
      },
    };
    const fakeInit = {
      method: "POST",
      body: fakeAsyncBody as unknown as RequestInit["body"],
    };
    const fakeReq = new Request("https://example.test/non-streaming", fakeInit);
    expect("duplex" in fakeInit).toBe(false);
    expect(await fakeReq.text()).toBe("plain-text");

    // One-shot iterable headers with FixedLengthStream are consumed only once.
    function* oneShotHeaders(): Generator<[string, string]> {
      yield ["X-One-Shot", "ok"];
    }
    const flsIter = new NodeFixedLengthStream(2);
    const iterReq = new Request("https://example.test/iter-headers", {
      method: "POST",
      headers: oneShotHeaders() as unknown as RequestInit["headers"],
      body: flsIter.readable,
    });
    expect(iterReq.headers.get("x-one-shot")).toBe("ok");
    expect(iterReq.headers.get("content-length")).toBe("2");
  });

  it("preserves filename=\"\" and normalizes field-name newlines (matching Undici) when serializing FormData containing empty-name File entries", async () => {
    installGlobals();

    const fieldName = 'field"with\nnewline\rand\r\ncrlf';
    const form = new FormData();
    form.append("note", "hi");
    form.append(fieldName, "line1\nline2\rline3");
    form.append("attachment", new File([], ""));
    form.append("attachment", new File(["Report"], 'a"b\nc\rd.txt', { type: "text/plain" }));

    const req = new Request("https://example.test/bot", { method: "POST", body: form });
    expect(req.headers.get("content-type")).toMatch(/^multipart\/form-data; boundary=/);
    const reqText = await req.text();
    expect(reqText).toContain('Content-Disposition: form-data; name="attachment"; filename=""');
    expect(reqText).toContain(
      'Content-Disposition: form-data; name="attachment"; filename="a%22b%0Ac%0Dd.txt"',
    );
    expect(reqText).toContain(
      'Content-Disposition: form-data; name="field%22with%0D%0Anewline%0D%0Aand%0D%0Acrlf"',
    );

    // Match native Undici wire encoding for field names and filenames.
    const nativeForm = new FormData();
    nativeForm.append(fieldName, "v");
    nativeForm.append("attachment", new File(["Report"], 'a"b\nc\rd.txt', { type: "text/plain" }));
    const nativeText = await new NativeRequest("https://example.test/native", {
      method: "POST",
      body: nativeForm,
    }).text();
    expect(nativeText).toContain(
      'Content-Disposition: form-data; name="field%22with%0D%0Anewline%0D%0Aand%0D%0Acrlf"',
    );
    expect(nativeText).toContain(
      'Content-Disposition: form-data; name="attachment"; filename="a%22b%0Ac%0Dd.txt"',
    );

    const res = new Response(form);
    expect(res.headers.get("content-type")).toMatch(/^multipart\/form-data; boundary=/);
    const resText = await res.text();
    expect(resText).toContain('Content-Disposition: form-data; name="attachment"; filename=""');
    expect(resText).toContain(
      'Content-Disposition: form-data; name="field%22with%0D%0Anewline%0D%0Aand%0D%0Acrlf"',
    );
  });
});

describe("NodeFixedLengthStream", () => {
  it("validates expectedLength, supports 0, -0, and bigint, and tracks bytesWritten and stream size", async () => {
    for (const invalid of [
      -1,
      -1n,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      BigInt(Number.MAX_SAFE_INTEGER) + 1n,
      "5",
      null,
      undefined,
    ]) {
      expect(
        () => new NodeFixedLengthStream(invalid as unknown as number),
      ).toThrow(TypeError);
    }

    // -0 normalizes to +0 and succeeds on immediate close without writing.
    const zero = new NodeFixedLengthStream(-0);
    expect(zero).toBeInstanceOf(TransformStream);
    expect(getFixedLengthStreamSize(zero.readable)).toBe(0);
    expect(Object.is(getFixedLengthStreamSize(zero.readable), 0)).toBe(true);
    await zero.writable.getWriter().close();
    expect(zero.bytesWritten).toBe(0);
    expect(await new NativeResponse(zero.readable).arrayBuffer()).toEqual(new ArrayBuffer(0));

    // 0-length also succeeds when writing an empty chunk with an active reader.
    const zeroWrite = new NodeFixedLengthStream(0);
    const zwRead = new NativeResponse(zeroWrite.readable).arrayBuffer();
    const zwWriter = zeroWrite.writable.getWriter();
    await zwWriter.write(new Uint8Array(0));
    await zwWriter.close();
    expect(zeroWrite.bytesWritten).toBe(0);
    expect(await zwRead).toEqual(new ArrayBuffer(0));

    // Zero-length rejects non-empty write.
    const zeroFail = new NodeFixedLengthStream(0);
    const zfRead = new NativeResponse(zeroFail.readable).arrayBuffer();
    const zfWriter = zeroFail.writable.getWriter();
    await expect(zfWriter.write(new Uint8Array([1]))).rejects.toThrow(TypeError);
    await expect(zfRead).rejects.toThrow(TypeError);

    // BigInt length works and accepts subarray, Buffer, ArrayBuffer, DataView, Int16Array.
    const fls = new NodeFixedLengthStream(11n);
    expect(getFixedLengthStreamSize(fls.readable)).toBe(11);
    const readPromise = new NativeResponse(fls.readable).arrayBuffer();
    const writer = fls.writable.getWriter();

    const sub = new Uint8Array([9, 1, 2, 9]).subarray(1, 3); // 2 bytes: [1, 2]
    const buf = Buffer.from([3, 4]); // 2 bytes: [3, 4]
    const ab = new Uint8Array([5, 6]).buffer; // 2 bytes: [5, 6]
    const dv = new DataView(new Uint8Array([0, 7, 8, 9]).buffer, 1, 3); // 3 bytes: [7, 8, 9]
    const i16 = new Int16Array([0x0b0a]); // 2 bytes (little-endian: [10, 11])

    await writer.write(sub);
    expect(fls.bytesWritten).toBe(2);
    await writer.write(buf);
    await writer.write(ab);
    await writer.write(dv);
    await writer.write(i16);
    expect(fls.bytesWritten).toBe(11);
    await writer.close();

    const result = new Uint8Array(await readPromise);
    expect(result.byteLength).toBe(11);
    expect([...result.subarray(0, 9)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("rejects overflow, underflow, and non-byte chunks on both writable and readable ends", async () => {
    // Overflow
    const over = new NodeFixedLengthStream(3);
    const overRead = new NativeResponse(over.readable).arrayBuffer();
    const overWriter = over.writable.getWriter();
    await expect(overWriter.write(new Uint8Array([1, 2, 3, 4]))).rejects.toThrow(TypeError);
    await expect(overRead).rejects.toThrow(TypeError);

    // Underflow on close
    const under = new NodeFixedLengthStream(5);
    const underRead = new NativeResponse(under.readable).arrayBuffer();
    const underWriter = under.writable.getWriter();
    await underWriter.write(new Uint8Array([1, 2]));
    await expect(underWriter.close()).rejects.toThrow(TypeError);
    await expect(underRead).rejects.toThrow(TypeError);

    // Non-byte chunk
    const bad = new NodeFixedLengthStream(4);
    const badRead = new NativeResponse(bad.readable).arrayBuffer();
    const badWriter = bad.writable.getWriter();
    await expect(badWriter.write("text" as unknown as Uint8Array)).rejects.toThrow(TypeError);
    await expect(badRead).rejects.toThrow(TypeError);
  });

  it("preserves highWaterMark: 0 backpressure sync and supports pipeTo({ preventClose: true }) + abort()", async () => {
    // Backpressure synchronization (uploads.test.ts pattern): writer.write() waits for reader pull.
    const synced = new NodeFixedLengthStream(4);
    const writer = synced.writable.getWriter();
    let writeResolved = false;
    const writePromise = writer.write(new Uint8Array([1, 2])).then(() => {
      writeResolved = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(writeResolved).toBe(false);

    const reader = synced.readable.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect([...first.value!]).toEqual([1, 2]);
    await writePromise;
    expect(writeResolved).toBe(true);

    const secondRead = reader.read();
    await writer.write(new Uint8Array([3, 4]));
    expect([...(await secondRead).value!]).toEqual([3, 4]);
    const doneRead = reader.read();
    await writer.close();
    expect((await doneRead).done).toBe(true);

    // pipeTo({ preventClose: true }) interleaved with writer writes (serving.ts pattern).
    const piped = new NodeFixedLengthStream(9);
    const pipedRead = new NativeResponse(piped.readable).text();
    const pWriter = piped.writable.getWriter();
    await pWriter.write(new TextEncoder().encode("AA-"));
    pWriter.releaseLock();

    const middle = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("BBB"));
        controller.close();
      },
    });
    await middle.pipeTo(piped.writable, { preventClose: true });

    const pWriter2 = piped.writable.getWriter();
    await pWriter2.write(new TextEncoder().encode("-CC"));
    await pWriter2.close();
    expect(await pipedRead).toBe("AA-BBB-CC");

    // writable.abort(err) propagates error to readable end.
    const aborted = new NodeFixedLengthStream(10);
    const abortRead = new NativeResponse(aborted.readable).arrayBuffer();
    const boom = new Error("stream aborted");
    await aborted.writable.abort(boom);
    await expect(abortRead).rejects.toBe(boom);
  });

  it("accepts null queuingStrategy and cross-realm ArrayBuffer chunks while still rejecting SharedArrayBuffer", async () => {
    const nullStrategy = new NodeFixedLengthStream(4, null);
    const readNull = new NativeResponse(nullStrategy.readable).text();
    const nw = nullStrategy.writable.getWriter();
    await nw.write(new TextEncoder().encode("test"));
    await nw.close();
    expect(await readNull).toBe("test");

    // Cross-realm ArrayBuffer created via node:vm is accepted and decoded accurately.
    const crossRealmAb = vm.runInNewContext("new Uint8Array([65, 66, 67]).buffer") as ArrayBuffer;
    expect(crossRealmAb instanceof ArrayBuffer).toBe(false);
    const fls = new NodeFixedLengthStream(3);
    const readCross = new NativeResponse(fls.readable).text();
    const cw = fls.writable.getWriter();
    await cw.write(crossRealmAb);
    await cw.close();
    expect(fls.bytesWritten).toBe(3);
    expect(await readCross).toBe("ABC");

    // Raw SharedArrayBuffer is still rejected.
    const sabStream = new NodeFixedLengthStream(4);
    const sabRead = new NativeResponse(sabStream.readable).arrayBuffer();
    const sw = sabStream.writable.getWriter();
    await expect(
      sw.write(new SharedArrayBuffer(4) as unknown as ArrayBuffer),
    ).rejects.toThrow(TypeError);
    await expect(sabRead).rejects.toThrow(TypeError);
  });
});

describe("nodeScheduler (scheduler.wait)", () => {
  it("resolves after delay, clamps negative/NaN/0, and works with fake timers and vi.spyOn", async () => {
    installGlobals();
    const sched = globalRecord()["scheduler"] as NodeScheduler;

    // Clamping negative / NaN / 0 resolves promptly.
    await expect(sched.wait(0)).resolves.toBeUndefined();
    await expect(sched.wait(-50)).resolves.toBeUndefined();
    await expect(sched.wait(Number.NaN)).resolves.toBeUndefined();

    // Works unbound.
    const { wait } = sched;
    await expect(wait(1)).resolves.toBeUndefined();

    // Works with vi.useFakeTimers().
    vi.useFakeTimers();
    let settled = false;
    const pending = sched.wait(500).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(499);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(settled).toBe(true);
    vi.useRealTimers();

    // Works with vi.spyOn(scheduler, "wait") (support.ts pattern).
    const spy = vi.spyOn(sched, "wait").mockImplementation(async () => {});
    await sched.wait(12345);
    expect(spy).toHaveBeenCalledWith(12345);
  });

  it("handles pre-aborted signals (including falsy custom reasons), mid-wait aborts, Infinity delay, and listener cleanup", async () => {
    // Default AbortError reason.
    const preDefault = new AbortController();
    preDefault.abort();
    await expect(nodeScheduler.wait(100, { signal: preDefault.signal })).rejects.toBe(
      preDefault.signal.reason,
    );

    // Falsy custom reasons preserved verbatim (null, 0, "").
    for (const reason of [null, 0, ""]) {
      const ac = new AbortController();
      ac.abort(reason);
      let caught: unknown = Symbol("not-caught");
      try {
        await nodeScheduler.wait(100, { signal: ac.signal });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBe(reason);
    }

    // Mock signal with reason === undefined falls back to DOMException("AbortError").
    const mockPreAborted = {
      aborted: true,
      reason: undefined,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as AbortSignal;
    await expect(nodeScheduler.wait(100, { signal: mockPreAborted })).rejects.toMatchObject({
      name: "AbortError",
    });

    // Infinity delay does not fire early and aborts cleanly via signal.
    const infAc = new AbortController();
    let infResolved = false;
    const infPromise = nodeScheduler
      .wait(Number.POSITIVE_INFINITY, { signal: infAc.signal })
      .then(() => {
        infResolved = true;
      });
    await new Promise((r) => setTimeout(r, 15));
    expect(infResolved).toBe(false);
    infAc.abort("cancelled-inf");
    await expect(infPromise).rejects.toBe("cancelled-inf");

    // Listener removed when timer completes first.
    const ac = new AbortController();
    const removeSpy = vi.spyOn(ac.signal, "removeEventListener");
    await nodeScheduler.wait(5, { signal: ac.signal });
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));

    // Promise.race + finally { ac.abort() } pattern (workspace.ts:7031-7037) produces zero unhandled rejections.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const raceAc = new AbortController();
      try {
        await Promise.race([
          Promise.resolve("won"),
          nodeScheduler.wait(5000, { signal: raceAc.signal }),
        ]);
      } finally {
        raceAc.abort();
      }
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("returns a rejected Promise without leaking timers on invalid delay or invalid options.signal", async () => {
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const liveTimers = new Set<ReturnType<typeof setTimeout>>();

    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      ...args: Parameters<typeof setTimeout>
    ) => {
      const id = origSetTimeout(...args);
      liveTimers.add(id);
      return id;
    }) as typeof setTimeout);
    vi.spyOn(globalThis, "clearTimeout").mockImplementation(((
      id?: ReturnType<typeof setTimeout>,
    ) => {
      if (id !== undefined) {
        liveTimers.delete(id);
      }
      return origClearTimeout(id);
    }) as typeof clearTimeout);

    try {
      // Symbol delay rejects asynchronously (does NOT throw synchronously).
      let symbolPromise: Promise<void> | undefined;
      expect(() => {
        symbolPromise = nodeScheduler.wait(Symbol("ms") as unknown as number);
      }).not.toThrow();
      await expect(symbolPromise).rejects.toThrow(TypeError);
      expect(liveTimers.size).toBe(0);

      // Invalid options.signal ({}) rejects and leaks 0 timers.
      await expect(
        nodeScheduler.wait(60_000, { signal: {} as unknown as AbortSignal }),
      ).rejects.toThrow(TypeError);
      expect(liveTimers.size).toBe(0);

      // Throwing signal.addEventListener rejects and leaks 0 timers.
      const throwingSignal = {
        aborted: false,
        addEventListener() {
          throw new Error("addEventListener failed");
        },
        removeEventListener() {},
      } as unknown as AbortSignal;
      await expect(nodeScheduler.wait(60_000, { signal: throwingSignal })).rejects.toThrow(
        "addEventListener failed",
      );
      expect(liveTimers.size).toBe(0);
    } finally {
      for (const id of liveTimers) {
        origClearTimeout(id);
      }
    }
  });

  it("cancels timers with the paired clearTimeout captured at arm time even after globalThis.clearTimeout is replaced", async () => {
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const liveTimers = new Set<ReturnType<typeof setTimeout>>();
    const clearedByPaired: Array<ReturnType<typeof setTimeout>> = [];

    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const id = origSetTimeout(...args);
      liveTimers.add(id);
      return id;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (id !== undefined) {
        liveTimers.delete(id);
        clearedByPaired.push(id);
      }
      return origClearTimeout(id);
    }) as typeof clearTimeout;

    try {
      const ac = new AbortController();
      const abortWait = nodeScheduler.wait(60_000, { signal: ac.signal });
      const scope = createSchedulerScope(Symbol("paired-clear-test"));
      const scopeWait = runWithSchedulerScope(scope, () => nodeScheduler.wait(60_000));
      void scopeWait;
      expect(liveTimers.size).toBe(2);

      // Simulate vi.useFakeTimers() replacing globalThis.clearTimeout before cancellation.
      const fakeClearSpy = vi.fn();
      globalThis.clearTimeout = fakeClearSpy as unknown as typeof clearTimeout;

      ac.abort("stop");
      await expect(abortWait).rejects.toBe("stop");
      scope.cancelAll();

      expect(fakeClearSpy).not.toHaveBeenCalled();
      expect(clearedByPaired).toHaveLength(2);
      expect(liveTimers.size).toBe(0);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      for (const id of liveTimers) {
        origClearTimeout(id);
      }
    }
  });

  it("chunks and re-arms finite delays exceeding 0x7fffffff ms without early resolution or TimeoutOverflowWarning (C1-4)", async () => {
    const warnings: Error[] = [];
    const onWarning = (warning: Error): void => {
      warnings.push(warning);
    };
    process.on("warning", onWarning);
    vi.useFakeTimers();

    try {
      const dayMs = 86_400_000;
      const totalMs = 30 * dayMs;

      let resolved = false;
      const wait30 = nodeScheduler.wait(totalMs).then(() => {
        resolved = true;
      });

      const ac = new AbortController();
      let abortedReason: unknown;
      const wait30Abort = nodeScheduler.wait(totalMs, { signal: ac.signal }).catch((reason) => {
        abortedReason = reason;
      });

      const scope = createSchedulerScope(Symbol("chunked-scope-test"));
      let scopeResolved = false;
      void runWithSchedulerScope(scope, () =>
        nodeScheduler.wait(totalMs).then(() => {
          scopeResolved = true;
        }),
      );

      // Day 24: still inside chunk 1 (< 0x7fffffff ms).
      await vi.advanceTimersByTimeAsync(24 * dayMs);
      expect(resolved).toBe(false);
      expect(abortedReason).toBeUndefined();
      expect(scopeResolved).toBe(false);

      // Day 25: past 0x7fffffff ms (~24.855d) into chunk 2 — must NOT have resolved early.
      await vi.advanceTimersByTimeAsync(dayMs);
      expect(resolved).toBe(false);
      expect(abortedReason).toBeUndefined();
      expect(scopeResolved).toBe(false);

      // Abort mid-chunk-2 via AbortSignal and cancel scope mid-chunk-2.
      ac.abort("mid-chunk-2-abort");
      await wait30Abort;
      expect(abortedReason).toBe("mid-chunk-2-abort");
      scope.cancelAll();

      // 1ms before exact day 30: still pending.
      await vi.advanceTimersByTimeAsync(5 * dayMs - 1);
      expect(resolved).toBe(false);
      expect(scopeResolved).toBe(false);

      // Exact day 30: resolves cleanly.
      await vi.advanceTimersByTimeAsync(1);
      await wait30;
      expect(resolved).toBe(true);
      expect(scopeResolved).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      expect(warnings.filter((w) => w.name === "TimeoutOverflowWarning")).toEqual([]);
    } finally {
      vi.useRealTimers();
      process.off("warning", onWarning);
    }
  });
});

describe("crypto.subtle FIFO serialization", () => {
  it("serializes concurrent crypto.subtle calls in strict FIFO order, survives rejections, supports spying/reload, and restores native descriptors on uninstall", async () => {
    installGlobals();

    expect(globalThis.crypto.subtle).toBeInstanceOf(SubtleCrypto);
    for (const method of SUBTLE_METHODS) {
      const desc = Object.getOwnPropertyDescriptor(nativeSubtleProto, method);
      expect(desc?.configurable).toBe(true);
      expect(desc?.writable).toBe(true);
      expect(desc?.value).not.toBe(nativeSubtleDescriptors.get(method)?.value);
    }

    // 6+ concurrent heavy WebCrypto operations (ECDH generateKey/deriveBits, AES-GCM encrypt, SHA-256 digest)
    // settle in strict FIFO order across repeated rounds.
    const peerPair = (await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    )) as webcrypto.CryptoKeyPair;
    const aesKey = await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 128 },
      false,
      ["encrypt"],
    );
    const payload = new Uint8Array(256);

    for (let round = 0; round < 3; round += 1) {
      const settled: number[] = [];
      const iv = new Uint8Array(12);
      const ops: Promise<unknown>[] = [
        crypto.subtle
          .generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])
          .then(() => settled.push(0)),
        crypto.subtle
          .deriveBits({ name: "ECDH", public: peerPair.publicKey }, peerPair.privateKey, 256)
          .then(() => settled.push(1)),
        crypto.subtle
          .encrypt({ name: "AES-GCM", iv }, aesKey, payload)
          .then(() => settled.push(2)),
        crypto.subtle.digest("SHA-256", payload).then(() => settled.push(3)),
        crypto.subtle
          .generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])
          .then(() => settled.push(4)),
        crypto.subtle
          .encrypt({ name: "AES-GCM", iv }, aesKey, payload)
          .then(() => settled.push(5)),
        crypto.subtle
          .deriveBits({ name: "ECDH", public: peerPair.publicKey }, peerPair.privateKey, 256)
          .then(() => settled.push(6)),
      ];
      await Promise.all(ops);
      expect(settled).toEqual([0, 1, 2, 3, 4, 5, 6]);
    }

    // A rejected SubtleCrypto call in the middle must reject with the original error
    // without stalling or poisoning subsequent queued operations.
    const mixedOrder: string[] = [];
    const p1 = crypto.subtle.digest("SHA-256", payload).then(() => mixedOrder.push("ok-1"));
    const pBad = crypto.subtle
      .importKey("raw", new Uint8Array([1, 2, 3]), { name: "ECDH", namedCurve: "P-256" }, false, [])
      .then(
        () => mixedOrder.push("unexpected"),
        (err: unknown) => {
          mixedOrder.push("err-2");
          return err;
        },
      );
    const p3 = crypto.subtle.digest("SHA-256", payload).then(() => mixedOrder.push("ok-3"));
    const [, caughtErr] = await Promise.all([p1, pBad, p3]);
    expect(caughtErr).toBeInstanceOf(Error);
    expect(mixedOrder).toEqual(["ok-1", "err-2", "ok-3"]);

    // vi.spyOn(crypto.subtle, ...) continues working cleanly.
    const digestSpy = vi.spyOn(crypto.subtle, "digest");
    await crypto.subtle.digest("SHA-256", new Uint8Array([1, 2, 3]));
    expect(digestSpy).toHaveBeenCalledTimes(1);
    digestSpy.mockRestore();

    // Reload safety: re-importing globals.ts and calling installGlobals() never double-wraps
    // and uninstallGlobals() restores exact native SubtleCrypto descriptors.
    vi.resetModules();
    const reloaded = await import("./globals.ts");
    reloaded.installGlobals();
    const afterReload: number[] = [];
    await Promise.all(
      [0, 1, 2, 3, 4, 5].map((idx) =>
        crypto.subtle.digest("SHA-256", payload).then(() => {
          afterReload.push(idx);
        }),
      ),
    );
    expect(afterReload).toEqual([0, 1, 2, 3, 4, 5]);

    reloaded.uninstallGlobals();
    for (const method of SUBTLE_METHODS) {
      expect(Object.getOwnPropertyDescriptor(nativeSubtleProto, method)).toEqual(
        nativeSubtleDescriptors.get(method),
      );
    }
  });

  it("snapshots importKey secret bytes synchronously before caller zeroing (idle and queued)", async () => {
    installGlobals();

    const message = new TextEncoder().encode("ember-hmac-payload");
    const referenceKey = await crypto.subtle.importKey(
      "raw",
      new Uint8Array(32).fill(0x42),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const zeroKey = await crypto.subtle.importKey(
      "raw",
      new Uint8Array(32),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const expectedSig = Buffer.from(await crypto.subtle.sign("HMAC", referenceKey, message)).toString("hex");
    const zeroSig = Buffer.from(await crypto.subtle.sign("HMAC", zeroKey, message)).toString("hex");
    expect(expectedSig).not.toBe(zeroSig);

    // 1. Idle queue: zeroing secret immediately after importKey() must not corrupt the imported key.
    const idleSecret = new Uint8Array(32).fill(0x42);
    const idleKeyPromise = crypto.subtle.importKey(
      "raw",
      idleSecret,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    idleSecret.fill(0);
    const idleKey = await idleKeyPromise;
    const idleSig = Buffer.from(await crypto.subtle.sign("HMAC", idleKey, message)).toString("hex");
    expect(idleSig).toBe(expectedSig);
    expect(idleSig).not.toBe(zeroSig);

    // 2. Queued behind a slower op: secret bytes must still be captured synchronously at call time.
    const slowLead = crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    );
    const queuedSecret = new Uint8Array(32).fill(0x42);
    const queuedKeyPromise = crypto.subtle.importKey(
      "raw",
      queuedSecret,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    queuedSecret.fill(0);
    const [, queuedKey] = await Promise.all([slowLead, queuedKeyPromise]);
    const queuedSig = Buffer.from(await crypto.subtle.sign("HMAC", queuedKey, message)).toString("hex");
    expect(queuedSig).toBe(expectedSig);
    expect(queuedSig).not.toBe(zeroSig);
  });

  it("snapshots AES-GCM IV synchronously across concurrent encrypt() calls reusing one mutated IV buffer", async () => {
    installGlobals();

    const aesKey = await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 128 },
      false,
      ["encrypt", "decrypt"],
    );
    const plaintext = new TextEncoder().encode("concurrent-aes-gcm-message");
    const iv = new Uint8Array(12);

    const encryptPromises: Promise<ArrayBuffer>[] = [];
    for (let i = 0; i < 4; i += 1) {
      iv[0] = i;
      encryptPromises.push(crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, plaintext));
    }

    const ciphertexts = await Promise.all(encryptPromises);
    const uniqueHex = new Set(ciphertexts.map((ct) => Buffer.from(ct).toString("hex")));
    expect(uniqueHex.size).toBe(4);

    for (let i = 0; i < 4; i += 1) {
      const decryptIv = new Uint8Array(12);
      decryptIv[0] = i;
      const decrypted = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: decryptIv },
        aesKey,
        ciphertexts[i]!,
      );
      expect(new TextDecoder().decode(decrypted)).toBe("concurrent-aes-gcm-message");
    }
  });

  it("snapshots digest input buffer and algorithm dictionary synchronously (idle and queued)", async () => {
    installGlobals();

    const originalBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const expectedHex = Buffer.from(await crypto.subtle.digest("SHA-256", originalBytes)).toString("hex");
    const zeroHex = Buffer.from(await crypto.subtle.digest("SHA-256", new Uint8Array(8))).toString("hex");
    expect(expectedHex).not.toBe(zeroHex);

    // Idle queue digest + buffer zeroing.
    const idleBuf = new Uint8Array(originalBytes);
    const idleDigest = crypto.subtle.digest("SHA-256", idleBuf);
    idleBuf.fill(0);
    expect(Buffer.from(await idleDigest).toString("hex")).toBe(expectedHex);

    // Queued digest + buffer zeroing behind a slower op.
    const slowLead = crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    );
    const queuedBuf = new Uint8Array(originalBytes);
    const queuedDigest = crypto.subtle.digest("SHA-256", queuedBuf);
    queuedBuf.fill(0);
    const [, queuedDigestBuf] = await Promise.all([slowLead, queuedDigest]);
    expect(Buffer.from(queuedDigestBuf).toString("hex")).toBe(expectedHex);

    // Algorithm dictionary mutation immediately after call (idle and queued).
    const idleAlg = { name: "SHA-256" };
    const idleAlgDigest = crypto.subtle.digest(idleAlg, originalBytes);
    idleAlg.name = "SHA-512";
    const idleAlgBuf = await idleAlgDigest;
    expect(idleAlgBuf.byteLength).toBe(32);
    expect(Buffer.from(idleAlgBuf).toString("hex")).toBe(expectedHex);

    const slowLead2 = crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    );
    const queuedAlg = { name: "SHA-256" };
    const queuedAlgDigest = crypto.subtle.digest(queuedAlg, originalBytes);
    queuedAlg.name = "SHA-512";
    const [, queuedAlgBuf] = await Promise.all([slowLead2, queuedAlgDigest]);
    expect(queuedAlgBuf.byteLength).toBe(32);
    expect(Buffer.from(queuedAlgBuf).toString("hex")).toBe(expectedHex);
  });

  it("avoids premature unhandledRejection while fast failures wait behind a slow op and preserves FIFO error surfacing without queue poisoning", async () => {
    installGlobals();

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      // 1. No handler attached until AFTER awaiting the slow leading op.
      const largeBuf = new Uint8Array(4 * 1024 * 1024);
      const slow = crypto.subtle.digest("SHA-256", largeBuf);
      const fastAsyncFail = crypto.subtle.importKey(
        "raw",
        new Uint8Array([1, 2, 3]),
        { name: "ECDH", namedCurve: "P-256" },
        false,
        [],
      );
      const fastSyncInvalidThis = (
        crypto.subtle.digest as unknown as (
          this: unknown,
          ...args: unknown[]
        ) => Promise<ArrayBuffer>
      ).call({}, "SHA-256", new Uint8Array([1]));
      const fastSyncGetterFail = crypto.subtle.digest(
        {
          get name(): string {
            throw new TypeError("sync-alg-getter-boom");
          },
        } as unknown as Parameters<typeof crypto.subtle.digest>[0],
        new Uint8Array([1]),
      );
      const trailingValid = crypto.subtle.digest("SHA-256", new Uint8Array([9, 8, 7]));

      const slowResult = await slow;
      expect(slowResult.byteLength).toBe(32);
      expect(unhandled).toEqual([]);

      const [, , , trailingBuf] = await Promise.all([
        expect(fastAsyncFail).rejects.toThrow(),
        expect(fastSyncInvalidThis).rejects.toThrow(TypeError),
        expect(fastSyncGetterFail).rejects.toThrow("sync-alg-getter-boom"),
        trailingValid,
      ]);
      expect(trailingBuf.byteLength).toBe(32);

      // 2. Immediate handler attachment still observes strict FIFO settlement across mixed failures.
      const order: string[] = [];
      const slow2 = crypto.subtle
        .generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])
        .then(() => order.push("slow"));
      const asyncFail2 = crypto.subtle
        .importKey("raw", new Uint8Array([1, 2, 3]), { name: "ECDH", namedCurve: "P-256" }, false, [])
        .then(
          () => order.push("unexpected-async"),
          () => order.push("async-fail"),
        );
      const invalidThis2 = (
        crypto.subtle.digest as unknown as (
          this: unknown,
          ...args: unknown[]
        ) => Promise<ArrayBuffer>
      )
        .call({}, "SHA-256", new Uint8Array([1]))
        .then(
          () => order.push("unexpected-this"),
          () => order.push("sync-invalid-this"),
        );
      const getterFail2 = crypto.subtle
        .digest(
          {
            get name(): string {
              throw new TypeError("sync-alg-getter-boom-2");
            },
          } as unknown as Parameters<typeof crypto.subtle.digest>[0],
          new Uint8Array([1]),
        )
        .then(
          () => order.push("unexpected-getter"),
          () => order.push("sync-getter"),
        );
      const ok2 = crypto.subtle
        .digest("SHA-256", new Uint8Array([4, 5, 6]))
        .then(() => order.push("ok"));

      await Promise.all([slow2, asyncFail2, invalidThis2, getterFail2, ok2]);
      expect(order).toEqual(["slow", "async-fail", "sync-invalid-this", "sync-getter", "ok"]);

      await new Promise((r) => setTimeout(r, 15));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("NodeWebSocketRequestResponsePair and CloseEvent export", () => {
  it("stores stringified request/response via read-only getters, rejects fewer than 2 args, and rejects Symbols", () => {
    const pair = new NodeWebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}');
    expect(pair.request).toBe('{"type":"ping"}');
    expect(pair.response).toBe('{"type":"pong"}');

    expect(() => {
      (pair as { request: string }).request = "x";
    }).toThrow(TypeError);
    expect(() => {
      (pair as { response: string }).response = "y";
    }).toThrow(TypeError);

    const coerced = new NodeWebSocketRequestResponsePair(
      123 as unknown as string,
      456 as unknown as string,
    );
    expect(coerced.request).toBe("123");
    expect(coerced.response).toBe("456");

    const Ctor = NodeWebSocketRequestResponsePair as unknown as new (
      ...args: unknown[]
    ) => NodeWebSocketRequestResponsePair;
    expect(() => new Ctor()).toThrow(TypeError);
    expect(() => new Ctor("only-one")).toThrow(TypeError);
    expect(() => new Ctor(Symbol("ping"), "pong")).toThrow(TypeError);
    expect(() => new Ctor("ping", Symbol("pong"))).toThrow(TypeError);
  });

  it("re-exports NodeCloseEvent cleanly", () => {
    const ev = new NodeCloseEvent("close", { code: 1000, reason: "ok", wasClean: true });
    expect(ev.code).toBe(1000);
    expect(ev.reason).toBe("ok");
    expect(ev.wasClean).toBe(true);
  });
});
