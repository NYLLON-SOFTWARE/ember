import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadGlobalsApi,
  loadWebSocketsApi,
  workersGlobals,
  type NodeWebSocketLike,
} from "../helpers/node-host-api.ts";

function waitForClose(ws: NodeWebSocketLike): Promise<CloseEvent> {
  return new Promise<CloseEvent>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Timed out waiting for WebSocket close event"));
    }, 3_000);
    timer.unref?.();
    ws.addEventListener(
      "close",
      (ev) => {
        clearTimeout(timer);
        resolve(ev);
      },
      { once: true },
    );
  });
}

function waitForMessage(ws: NodeWebSocketLike): Promise<MessageEvent> {
  return new Promise<MessageEvent>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Timed out waiting for WebSocket message event"));
    }, 3_000);
    timer.unref?.();
    ws.addEventListener(
      "message",
      (ev) => {
        clearTimeout(timer);
        resolve(ev);
      },
      { once: true },
    );
  });
}

async function drainStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

describe("Tier 2 Area A: Globals & WebSocketPair Boundary & Corner Cases", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    const { uninstallGlobals } = await loadGlobalsApi();
    uninstallGlobals();
  });

  it("T2-A1: Response 101 preserves headers/status, supports multi Set-Cookie, and clones 302 redirects", async () => {
    const { installGlobals } = await loadGlobalsApi();
    installGlobals();
    const g = workersGlobals();

    const { 0: client } = new g.WebSocketPair();

    // (a) Bare 101 response has empty headers and preserves webSocket.
    const bare101 = new g.Response(null, { status: 101, webSocket: client });
    expect(bare101 instanceof Response).toBe(true);
    expect(bare101.status).toBe(101);
    expect(bare101.webSocket).toBe(client);
    expect(Array.from(bare101.headers.entries())).toEqual([]);

    // (b) Explicit header on 101 is preserved alongside status & webSocket.
    const custom101 = new g.Response(null, {
      status: 101,
      headers: { "X-Custom": "yes" },
      webSocket: client,
    });
    expect(custom101.status).toBe(101);
    expect(custom101.webSocket).toBe(client);
    expect(custom101.headers.get("x-custom")).toBe("yes");

    // (c) Multiple Set-Cookie headers round-trip through getSetCookie() in order.
    const headers = new Headers();
    headers.append("Set-Cookie", "a=1; Path=/; HttpOnly");
    headers.append("Set-Cookie", "b=2; Path=/; SameSite=Lax");
    const multiCookie = new Response("ok", { status: 200, headers });
    expect(multiCookie.headers.getSetCookie()).toEqual([
      "a=1; Path=/; HttpOnly",
      "b=2; Path=/; SameSite=Lax",
    ]);

    // (d) Cloning an immutable 302 redirect via `new Response(r.body, r)` preserves status & Location.
    const redirect = Response.redirect("https://ember.test/next", 302);
    const wrapped = new Response(redirect.body, redirect);
    expect(wrapped.status).toBe(302);
    expect(wrapped.headers.get("location")).toBe("https://ember.test/next");
  });

  it("T2-A2: Request handles streaming ReadableStream, wrapped streaming Request, and 0-byte stream without duplex", async () => {
    const { installGlobals } = await loadGlobalsApi();
    installGlobals();
    const encoder = new TextEncoder();

    const makeStream = (parts: string[]) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const part of parts) {
            controller.enqueue(encoder.encode(part));
          }
          controller.close();
        },
      });

    // (a) Direct streaming Request without duplex.
    const directReq = new Request("https://ember.test/stream", {
      method: "POST",
      body: makeStream(["alpha-", "beta"]),
    });
    expect(await directReq.text()).toBe("alpha-beta");

    // (b) Wrapping an existing streaming Request with extra headers (Ember index.ts pattern).
    const baseReq = new Request("https://ember.test/stream", {
      method: "POST",
      body: makeStream(["chunk1-", "chunk2"]),
    });
    const wrappedReq = new Request(baseReq, {
      headers: { "X-Added": "1" },
    });
    expect(wrappedReq.headers.get("x-added")).toBe("1");
    expect(await wrappedReq.text()).toBe("chunk1-chunk2");

    // (c) Empty ReadableStream resolves cleanly to 0 bytes.
    const emptyReq = new Request("https://ember.test/empty", {
      method: "POST",
      body: makeStream([]),
    });
    expect((await emptyReq.arrayBuffer()).byteLength).toBe(0);
  });

  it("T2-A3: FixedLengthStream is configurable/writable and rejects underflow/overflow while allowing 0-byte", async () => {
    const { installGlobals } = await loadGlobalsApi();
    installGlobals();
    const g = workersGlobals();

    // (a) Descriptor is configurable & writable and supports override + restore.
    const desc = Object.getOwnPropertyDescriptor(globalThis, "FixedLengthStream");
    expect(desc?.configurable).toBe(true);
    expect(desc?.writable).toBe(true);

    const OriginalFls = g.FixedLengthStream;
    Object.defineProperty(globalThis, "FixedLengthStream", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    expect((globalThis as Record<string, unknown>)["FixedLengthStream"]).toBeUndefined();
    Object.defineProperty(globalThis, "FixedLengthStream", {
      value: OriginalFls,
      configurable: true,
      writable: true,
    });
    expect(g.FixedLengthStream).toBe(OriginalFls);

    // (b) Underflow: expected 10 bytes, wrote 4 then closed.
    const underflow = new g.FixedLengthStream(10);
    const underflowRead = drainStream(underflow.readable);
    const underflowWriter = underflow.writable.getWriter();
    const underflowWrite = (async () => {
      await underflowWriter.write(new Uint8Array([1, 2, 3, 4]));
      await underflowWriter.close();
    })();
    const [uWriteRes, uReadRes] = await Promise.allSettled([underflowWrite, underflowRead]);
    expect(uWriteRes.status === "rejected" || uReadRes.status === "rejected").toBe(true);

    // (c) Overflow: expected 5 bytes, wrote 8.
    const overflow = new g.FixedLengthStream(5);
    const overflowRead = drainStream(overflow.readable);
    const overflowWriter = overflow.writable.getWriter();
    const overflowWrite = overflowWriter.write(new Uint8Array(8));
    const [oWriteRes, oReadRes] = await Promise.allSettled([overflowWrite, overflowRead]);
    expect(oWriteRes.status === "rejected" || oReadRes.status === "rejected").toBe(true);

    // (d) Zero-length FixedLengthStream(0) closes cleanly with 0 bytes.
    const zero = new g.FixedLengthStream(0);
    const zeroRead = drainStream(zero.readable);
    const zeroWriter = zero.writable.getWriter();
    await zeroWriter.close();
    expect((await zeroRead).byteLength).toBe(0);
  });

  it("T2-A4: scheduler.wait handles pre-aborted signals, mid-wait aborts, and vi.spyOn", async () => {
    const { installGlobals } = await loadGlobalsApi();
    installGlobals();
    const g = workersGlobals();

    const schedDesc = Object.getOwnPropertyDescriptor(globalThis, "scheduler");
    expect(schedDesc?.configurable).toBe(true);
    expect(schedDesc?.writable).toBe(true);

    // (a) Pre-aborted signal rejects immediately with the abort reason.
    const preErr = new Error("pre");
    const preAc = new AbortController();
    preAc.abort(preErr);
    const t0 = performance.now();
    await expect(g.scheduler.wait(60_000, { signal: preAc.signal })).rejects.toBe(preErr);
    expect(performance.now() - t0).toBeLessThan(200);

    // (b) Mid-wait abort rejects promptly with custom reason and cancels timer.
    const midAc = new AbortController();
    const t1 = performance.now();
    const waitPromise = g.scheduler.wait(60_000, { signal: midAc.signal });
    setTimeout(() => midAc.abort("stop"), 10);
    await expect(waitPromise).rejects.toBe("stop");
    expect(performance.now() - t1).toBeLessThan(500);

    // (c) Spyable via vi.spyOn(scheduler, "wait").
    const spy = vi.spyOn(g.scheduler, "wait").mockResolvedValue(undefined);
    await g.scheduler.wait(5_000);
    expect(spy).toHaveBeenCalledWith(5_000);
    spy.mockRestore();
  });

  it("T2-A5: WebSocketPair buffers closedAtOnce and pre-accept messages in strict FIFO order", async () => {
    const { WebSocketPair } = await loadWebSocketsApi();

    // (a) Listener attached BEFORE client.accept() receives closedAtOnce.
    {
      const { 0: client, 1: server } = new WebSocketPair();
      server.accept();
      server.close(4004, "NotFound");

      const closePromise = waitForClose(client);
      client.accept();
      const ev = await closePromise;
      expect(ev.code).toBe(4004);
      expect(ev.reason).toBe("NotFound");
    }

    // (b) client.accept() called FIRST, listener attached synchronously immediately after.
    {
      const { 0: client, 1: server } = new WebSocketPair();
      server.accept();
      server.close(4004, "NotFound");

      client.accept();
      const closePromise = waitForClose(client);
      const ev = await closePromise;
      expect(ev.code).toBe(4004);
      expect(ev.reason).toBe("NotFound");
    }

    // (c) Two messages followed by close queued BEFORE client.accept() arrive in strict FIFO order.
    {
      const { 0: client, 1: server } = new WebSocketPair();
      server.accept();
      server.send("m1");
      server.send("m2");
      server.close(4001, "Reconnect");

      const log: string[] = [];
      client.addEventListener("message", (ev) => {
        log.push(`msg:${String(ev.data)}`);
      });
      const done = new Promise<void>((resolve) => {
        client.addEventListener(
          "close",
          (ev) => {
            log.push(`close:${ev.code}:${ev.reason}`);
            resolve();
          },
          { once: true },
        );
      });

      client.accept();
      await done;
      expect(log).toEqual(["msg:m1", "msg:m2", "close:4001:Reconnect"]);
    }
  });

  it("T2-A6: close() transitions readyState synchronously, is idempotent, and makes send() throw", async () => {
    const { WebSocketPair, NodeWebSocket } = await loadWebSocketsApi();
    const { 0: client, 1: server } = new WebSocketPair();
    client.accept();
    server.accept();

    const closeEvents: Array<{ code: number; reason: string }> = [];
    const firstClose = new Promise<void>((resolve) => {
      client.addEventListener("close", (ev) => {
        closeEvents.push({ code: ev.code, reason: ev.reason });
        resolve();
      });
    });

    server.close(4001, "Reconnect");
    // Synchronously (before awaiting any microtask), readyState is no longer OPEN.
    expect(server.readyState).not.toBe(NodeWebSocket.OPEN);
    expect(server.readyState).toBeGreaterThanOrEqual(NodeWebSocket.CLOSING);

    // Second close() is an idempotent no-op.
    expect(() => server.close(1000, "Again")).not.toThrow();

    // send() after close() throws synchronously.
    expect(() => server.send("after-close")).toThrow();

    await firstClose;
    // Allow any stray duplicate close event to flush if one existed.
    await new Promise((r) => setTimeout(r, 20));
    expect(closeEvents).toEqual([{ code: 4001, reason: "Reconnect" }]);
  });

  it("T2-A7: WebSocketPair delivers detached ArrayBuffer binary payloads for ArrayBuffer, subarray views, and 0-byte frames", async () => {
    const { WebSocketPair } = await loadWebSocketsApi();
    const { 0: client, 1: server } = new WebSocketPair();
    client.accept();
    server.accept();

    // (a) Raw ArrayBuffer mutated immediately after send.
    const rawBuf = new ArrayBuffer(4);
    const rawView = new Uint8Array(rawBuf);
    rawView.set([0x00, 0x01, 0xff, 0x7f]);
    const p1 = waitForMessage(server);
    client.send(rawBuf);
    rawView.fill(0xaa);
    const ev1 = await p1;
    expect(ev1.data instanceof ArrayBuffer).toBe(true);
    expect(Buffer.isBuffer(ev1.data)).toBe(false);
    expect(Array.from(new Uint8Array(ev1.data as ArrayBuffer))).toEqual([0x00, 0x01, 0xff, 0x7f]);

    // (b) Subarray Uint8Array view with non-zero byteOffset, mutated after send.
    const backing = new Uint8Array([10, 20, 30, 40, 50, 60, 70]);
    const slice = backing.subarray(2, 5); // [30, 40, 50]
    const p2 = waitForMessage(server);
    client.send(slice);
    backing.fill(99);
    const ev2 = await p2;
    expect(ev2.data instanceof ArrayBuffer).toBe(true);
    expect(Array.from(new Uint8Array(ev2.data as ArrayBuffer))).toEqual([30, 40, 50]);

    // (c) Empty 0-byte ArrayBuffer.
    const p3 = waitForMessage(server);
    client.send(new ArrayBuffer(0));
    const ev3 = await p3;
    expect(ev3.data instanceof ArrayBuffer).toBe(true);
    expect((ev3.data as ArrayBuffer).byteLength).toBe(0);

    client.close(1000, "done");
  });

  it("T2-A8: serializeAttachment and deserializeAttachment return null initially and structuredClone both ways", async () => {
    const { WebSocketPair } = await loadWebSocketsApi();
    const { 0: client, 1: server } = new WebSocketPair();
    client.accept();
    server.accept();

    // (a) Initial value before serialization is null.
    expect(server.deserializeAttachment()).toBeNull();

    // (b) Mutating input after serializeAttachment does not mutate stored copy.
    const input = { user: { id: "u1" }, tags: ["a"] };
    server.serializeAttachment(input);
    input.user.id = "mutated";
    input.tags.push("b");

    const out1 = server.deserializeAttachment() as { user: { id: string }; tags: string[] };
    expect(out1).toEqual({ user: { id: "u1" }, tags: ["a"] });

    // (c) Mutating deserialized output does not corrupt subsequent reads.
    out1.user.id = "corrupted";
    out1.tags.push("c");
    const out2 = server.deserializeAttachment();
    expect(out2).toEqual({ user: { id: "u1" }, tags: ["a"] });

    client.close(1000, "done");
  });

  it("T2-A9: WebSocket preserves WeakMap object identity, and double installGlobals + single uninstallGlobals restores Node defaults", async () => {
    const { WebSocketPair } = await loadWebSocketsApi();
    const { installGlobals, uninstallGlobals } = await loadGlobalsApi();

    // (a) WeakMap identity across message and close handlers.
    const { 0: client, 1: server } = new WebSocketPair();
    const map = new WeakMap<NodeWebSocketLike, number>();
    map.set(server, 777);

    client.accept();
    server.accept();

    const msgPromise = waitForMessage(server);
    client.send("identity");
    const msgEvent = await msgPromise;
    expect(msgEvent.target).toBe(server);
    expect(map.get(msgEvent.target as NodeWebSocketLike)).toBe(777);

    const closePromise = waitForClose(server);
    client.close(1000, "bye");
    const closeEvent = await closePromise;
    expect(closeEvent.target).toBe(server);
    expect(map.get(closeEvent.target as NodeWebSocketLike)).toBe(777);

    // (b) Double installGlobals() is idempotent so a single uninstallGlobals() restores Node defaults.
    installGlobals();
    installGlobals();
    const g = workersGlobals();
    const { 0: sock } = new g.WebSocketPair();
    expect(new g.Response(null, { status: 101, webSocket: sock }).status).toBe(101);

    uninstallGlobals();

    // Native Undici Response rejects status 101 with RangeError.
    expect(() => new Response(null, { status: 101 })).toThrow(RangeError);
    expect((globalThis as Record<string, unknown>)["WebSocketPair"]).toBeUndefined();
    expect((globalThis as Record<string, unknown>)["FixedLengthStream"]).toBeUndefined();
  });
});
