import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installGlobals, uninstallGlobals } from "./globals.ts";
import type {
  DurableObjectClass,
  NodeDurableObjectId,
  NodeDurableObjectInstance,
  NodeDurableObjectNamespace,
  NodeDurableObjectNamespaceOptions,
  NodeDurableObjectState,
  NodeHost,
  NodeHostEnv,
  NodeWebSocketLike,
  WebSocketBridge,
  WebSocketHibernationController,
  WorkerModule,
} from "./types.ts";
import {
  NodeCloseEvent,
  NodeWebSocket,
  WebSocketPair,
  attachWebSocketBridge,
  attachWebSocketController,
  disposeWebSocket,
  getNodeWebSocketAcceptMode,
  isNodeWebSocket,
  simulateWebSocketAbnormalClose,
  simulateWebSocketError,
} from "./websockets.ts";

function flushMicrotasks(rounds = 4): Promise<void> {
  let promise = Promise.resolve();
  for (let i = 0; i < rounds; i += 1) {
    promise = promise.then(() => undefined);
  }
  return promise;
}

function closeOf(ws: NodeWebSocket): Promise<CloseEvent> {
  return new Promise((resolve) => {
    ws.addEventListener("close", (ev) => resolve(ev), { once: true });
  });
}

function nextMessage(ws: NodeWebSocket): Promise<MessageEvent> {
  return new Promise((resolve) => {
    ws.addEventListener("message", (ev) => resolve(ev), { once: true });
  });
}

afterEach(() => {
  uninstallGlobals();
  vi.restoreAllMocks();
});

describe("WebSocketPair & NodeWebSocket basics", () => {
  it("exposes enumerable 0 and 1 endpoints, iterable pair, constants, and WeakMap-stable identity", () => {
    const pair = new WebSocketPair();
    expect(Object.keys(pair)).toEqual(["0", "1"]);

    const { 0: client, 1: server } = pair;
    const [iterClient, iterServer] = pair;
    expect(iterClient).toBe(client);
    expect(iterServer).toBe(server);
    expect(client).not.toBe(server);

    expect(isNodeWebSocket(client)).toBe(true);
    expect(isNodeWebSocket(server)).toBe(true);
    expect(isNodeWebSocket({})).toBe(false);

    expect(client.readyState).toBe(NodeWebSocket.OPEN);
    expect(server.readyState).toBe(NodeWebSocket.OPEN);
    expect(client.url).toBeNull();
    expect(client.protocol).toBe("");
    expect(client.extensions).toBe("");
    expect(client.bufferedAmount).toBe(0);
    expect(client.binaryType).toBe("arraybuffer");

    expect(NodeWebSocket.CONNECTING).toBe(0);
    expect(NodeWebSocket.OPEN).toBe(1);
    expect(NodeWebSocket.CLOSING).toBe(2);
    expect(NodeWebSocket.CLOSED).toBe(3);
    expect(NodeWebSocket.READY_STATE_CONNECTING).toBe(0);
    expect(NodeWebSocket.READY_STATE_OPEN).toBe(1);
    expect(NodeWebSocket.READY_STATE_CLOSING).toBe(2);
    expect(NodeWebSocket.READY_STATE_CLOSED).toBe(3);
    expect(client.CONNECTING).toBe(0);
    expect(client.OPEN).toBe(1);
    expect(client.CLOSING).toBe(2);
    expect(client.CLOSED).toBe(3);
    expect(client.READY_STATE_CONNECTING).toBe(0);
    expect(client.READY_STATE_OPEN).toBe(1);
    expect(client.READY_STATE_CLOSING).toBe(2);
    expect(client.READY_STATE_CLOSED).toBe(3);

    // Ready-state constants live on prototype/constructor as immutable descriptors (no leaked own keys).
    expect(Object.keys(client)).toEqual([]);
    expect(() => {
      (client as { OPEN: number }).OPEN = 999;
    }).toThrow(TypeError);
    expect(() => {
      (NodeWebSocket as unknown as { OPEN: number }).OPEN = 999;
    }).toThrow(TypeError);

    const map = new WeakMap<NodeWebSocketLike, string>();
    map.set(client, "client-meta");
    map.set(server, "server-meta");
    expect(map.get(pair[0])).toBe("client-meta");
    expect(map.get(pair[1])).toBe("server-meta");
  });

  it("ignores invalid binaryType assignments", () => {
    const { 0: client } = new WebSocketPair();
    expect(client.binaryType).toBe("arraybuffer");
    client.binaryType = "blob";
    expect(client.binaryType).toBe("blob");
    client.binaryType = "invalid" as "arraybuffer";
    expect(client.binaryType).toBe("blob");
  });
});

describe("accept() and pre-accept FIFO buffering", () => {
  it("buffers messages and close before accept() and drains asynchronously in FIFO order for listeners attached before accept()", async () => {
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    server.send("first");
    server.send("second");
    server.close(4001, "Reconnect");

    const events: string[] = [];
    client.addEventListener("message", (ev) => events.push(`msg:${String(ev.data)}`));
    client.addEventListener("close", (ev) =>
      events.push(`close:${ev.code}:${ev.reason}:${ev.wasClean}`),
    );

    client.accept();
    // Must not drain synchronously during accept()
    expect(events).toEqual([]);

    await flushMicrotasks();
    expect(events).toEqual(["msg:first", "msg:second", "close:4001:Reconnect:true"]);
  });

  it("drains pre-buffered frames to listeners attached synchronously after accept()", async () => {
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    server.send("welcome");
    server.close(4004, "Not found");

    client.accept();
    const events: string[] = [];
    client.addEventListener("message", (ev) => events.push(`msg:${String(ev.data)}`));
    const closed = closeOf(client);

    const closeEvent = await closed;
    expect(events).toEqual(["msg:welcome"]);
    expect(closeEvent.code).toBe(4004);
    expect(closeEvent.reason).toBe("Not found");
    expect(closeEvent.wasClean).toBe(true);
  });

  it("makes repeated accept() idempotent and forbids send/close before accept()", () => {
    const { 0: client } = new WebSocketPair();
    expect(() => client.send("hello")).toThrow(TypeError);
    expect(() => client.close(1000)).toThrow(TypeError);

    client.accept();
    expect(() => client.accept()).not.toThrow();
  });

  it("forbids mixing accept(), attachWebSocketController(), and attachWebSocketBridge()", () => {
    const controller: WebSocketHibernationController = {
      onMessage() {},
      onClose() {},
      onError() {},
    };
    const bridge: WebSocketBridge = {
      send() {},
      close() {},
    };

    const { 0: a, 1: b } = new WebSocketPair();
    a.accept();
    expect(() => attachWebSocketController(a, controller)).toThrow();
    expect(() => attachWebSocketBridge(a, bridge)).toThrow();

    attachWebSocketController(b, controller);
    expect(() => b.accept()).toThrow(TypeError);
    expect(() => attachWebSocketController(b, controller)).toThrow();
    expect(() => attachWebSocketBridge(b, bridge)).toThrow();

    const { 0: c } = new WebSocketPair();
    attachWebSocketBridge(c, bridge);
    expect(() => c.accept()).toThrow(TypeError);
    expect(() => attachWebSocketController(c, controller)).toThrow();
    expect(() => attachWebSocketBridge(c, bridge)).toThrow();
  });

  it("recovers drain loop when a controller throws synchronously without wedging future deliveries", () => {
    const queued: Array<() => void> = [];
    vi.spyOn(globalThis, "queueMicrotask").mockImplementation((cb) => {
      queued.push(cb);
    });

    const { 0: client, 1: server } = new WebSocketPair();
    client.accept();

    const received: Array<string | ArrayBuffer> = [];
    attachWebSocketController(server, {
      onMessage(_ws, data) {
        if (data === "boom") {
          throw new Error("boom");
        }
        received.push(data);
      },
      onClose() {},
      onError() {},
    });

    client.send("boom");
    client.send("two");
    expect(queued).toHaveLength(1);

    const firstDrain = queued.shift()!;
    expect(() => firstDrain()).toThrow("boom");

    // finally block must reset #drainScheduled and reschedule remaining frames.
    expect(queued).toHaveLength(1);
    queued.shift()!();
    expect(received).toEqual(["two"]);

    // Subsequent messages must still schedule and deliver normally.
    client.send("three");
    expect(queued).toHaveLength(1);
    queued.shift()!();
    expect(received).toEqual(["two", "three"]);
  });

  it("rejects non-NodeWebSocket objects passed to internal hook functions", () => {
    const fake = new EventTarget() as unknown as NodeWebSocketLike;
    const controller: WebSocketHibernationController = {
      onMessage() {},
      onClose() {},
      onError() {},
    };
    const bridge: WebSocketBridge = { send() {}, close() {} };

    expect(() => attachWebSocketController(fake, controller)).toThrow(TypeError);
    expect(() => attachWebSocketBridge(fake, bridge)).toThrow(TypeError);
    expect(() => simulateWebSocketAbnormalClose(fake)).toThrow(TypeError);
    expect(() => simulateWebSocketError(fake, new Error("x"))).toThrow(TypeError);
    expect(() => disposeWebSocket(fake)).toThrow(TypeError);
  });
});

describe("binary frames and copy-on-send isolation", () => {
  it("copies ArrayBuffer, Uint8Array, subarray, DataView, and Buffer into isolated ArrayBuffers", async () => {
    const { 0: client, 1: server } = new WebSocketPair();
    client.accept();
    server.accept();

    const received: ArrayBuffer[] = [];
    server.addEventListener("message", (ev) => {
      expect(ev.data).toBeInstanceOf(ArrayBuffer);
      received.push(ev.data as ArrayBuffer);
    });

    const ab = new Uint8Array([1, 2, 3]).buffer;
    client.send(ab);
    new Uint8Array(ab).fill(99);

    const backing = new Uint8Array([10, 20, 30, 40, 50]);
    const sub = backing.subarray(1, 4);
    client.send(sub);
    backing.fill(0);

    const dvBacking = new Uint8Array([5, 6, 7, 8, 9]);
    const dv = new DataView(dvBacking.buffer, 2, 2);
    client.send(dv);
    dvBacking.fill(255);

    const buf = Buffer.from("abcdef").subarray(2, 5);
    client.send(buf);
    buf.fill(0x78);

    await flushMicrotasks();
    expect(received).toHaveLength(4);
    expect([...new Uint8Array(received[0]!)]).toEqual([1, 2, 3]);
    expect([...new Uint8Array(received[1]!)]).toEqual([20, 30, 40]);
    expect([...new Uint8Array(received[2]!)]).toEqual([7, 8]);
    expect([...new Uint8Array(received[3]!)]).toEqual([0x63, 0x64, 0x65]);
  });

  it("delivers Blob in local mode when binaryType is blob, but always delivers ArrayBuffer to hibernation and bridge", async () => {
    const { 0: client, 1: server } = new WebSocketPair();
    client.accept();
    server.accept();
    server.binaryType = "blob";

    const msgPromise = nextMessage(server);
    client.send(new Uint8Array([4, 5, 6]));
    const ev = await msgPromise;
    expect(ev.data).toBeInstanceOf(Blob);
    expect([...new Uint8Array(await (ev.data as Blob).arrayBuffer())]).toEqual([4, 5, 6]);

    // Hibernation controller always gets ArrayBuffer even if binaryType is set to "blob".
    const { 0: hClient, 1: hServer } = new WebSocketPair();
    hClient.accept();
    hServer.binaryType = "blob";
    const hReceived: Array<string | ArrayBuffer> = [];
    attachWebSocketController(hServer, {
      onMessage(_ws, data) {
        hReceived.push(data);
      },
      onClose() {},
      onError() {},
    });
    hClient.send(new Uint8Array([7, 8]));
    await flushMicrotasks();
    expect(hReceived).toHaveLength(1);
    expect(hReceived[0]).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(hReceived[0] as ArrayBuffer)]).toEqual([7, 8]);

    // Bridge sink always gets ArrayBuffer even if binaryType is set to "blob".
    const { 0: bClient, 1: bServer } = new WebSocketPair();
    bClient.binaryType = "blob";
    bServer.accept();
    const bReceived: Array<string | ArrayBuffer> = [];
    attachWebSocketBridge(bClient, {
      send(data) {
        bReceived.push(data);
      },
      close() {},
    });
    bServer.send(new Uint8Array([9, 10]));
    await flushMicrotasks();
    expect(bReceived).toHaveLength(1);
    expect(bReceived[0]).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(bReceived[0] as ArrayBuffer)]).toEqual([9, 10]);
  });

  it("copies cross-realm ArrayBuffers accurately via both ws.send() and bridge.deliverMessage() with mutation isolation", async () => {
    const foreignSendView = vm.runInNewContext("new Uint8Array([10, 20, 30, 40])") as Uint8Array;
    const foreignSendAb = foreignSendView.buffer as ArrayBuffer;
    expect(foreignSendAb instanceof ArrayBuffer).toBe(false);

    const { 0: client, 1: server } = new WebSocketPair();
    client.accept();
    server.accept();

    let gotSend: unknown;
    server.addEventListener("message", (ev) => {
      gotSend = ev.data;
    });
    client.send(foreignSendAb);
    foreignSendView.fill(0);

    const foreignBridgeView = vm.runInNewContext("new Uint8Array([50, 60, 70, 80])") as Uint8Array;
    const foreignBridgeAb = foreignBridgeView.buffer as ArrayBuffer;
    expect(foreignBridgeAb instanceof ArrayBuffer).toBe(false);

    const { 0: bridgeClient, 1: bridgeServer } = new WebSocketPair();
    bridgeServer.accept();
    let gotBridge: unknown;
    bridgeServer.addEventListener("message", (ev) => {
      gotBridge = ev.data;
    });
    const handle = attachWebSocketBridge(bridgeClient, { send() {}, close() {} });
    handle.deliverMessage(foreignBridgeAb);
    foreignBridgeView.fill(0);

    await flushMicrotasks();
    expect(gotSend).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(gotSend as ArrayBuffer)]).toEqual([10, 20, 30, 40]);

    expect(gotBridge).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(gotBridge as ArrayBuffer)]).toEqual([50, 60, 70, 80]);

    // Detached ArrayBuffer still throws TypeError.
    const detached = new ArrayBuffer(4);
    structuredClone(detached, { transfer: [detached] });
    expect(() => client.send(detached)).toThrow(TypeError);
  });
});

describe("close() validation, readyState transitions, and handshakes", () => {
  it("accepts valid RFC 6455 and Ember close codes including 1009 and omitted close()", async () => {
    const validCodes = [1000, 1001, 1009, 3000, 4001, 4003, 4004, 4005, 4006, 4007, 4999];
    for (const code of validCodes) {
      const { 0: client, 1: server } = new WebSocketPair();
      client.accept();
      server.accept();
      const closed = closeOf(client);
      server.close(code, `code-${code}`);
      expect(server.readyState).toBe(NodeWebSocket.CLOSING);
      const ev = await closed;
      expect(ev.code).toBe(code);
      expect(ev.reason).toBe(`code-${code}`);
      expect(ev.wasClean).toBe(true);
      await flushMicrotasks();
      expect(client.readyState).toBe(NodeWebSocket.CLOSED);
      expect(server.readyState).toBe(NodeWebSocket.CLOSED);
    }

    // Omitted arguments deliver 1005 / "" / true.
    const { 0: c, 1: s } = new WebSocketPair();
    c.accept();
    s.accept();
    const closed = closeOf(s);
    c.close();
    expect(c.readyState).toBe(NodeWebSocket.CLOSING);
    const ev = await closed;
    expect(ev.code).toBe(1005);
    expect(ev.reason).toBe("");
    expect(ev.wasClean).toBe(true);
  });

  it("rejects invalid close codes, reason without code, and > 123 UTF-8 byte reasons even after close", async () => {
    const invalidCodes = [999, 1004, 1005, 1006, 1015, 1016, 2999, 5000, Number.NaN, 1000.5];
    for (const code of invalidCodes) {
      const { 0: ws } = new WebSocketPair();
      ws.accept();
      expect(() => ws.close(code)).toThrow(DOMException);
      try {
        ws.close(code);
      } catch (err) {
        expect((err as DOMException).name).toBe("InvalidAccessError");
      }
    }

    const { 0: ws } = new WebSocketPair();
    ws.accept();
    expect(() => ws.close(undefined, "reason without code")).toThrow(DOMException);
    try {
      ws.close(undefined, "reason without code");
    } catch (err) {
      expect((err as DOMException).name).toBe("InvalidAccessError");
    }

    // 124 ASCII bytes and 42 x 3-byte euro signs (126 UTF-8 bytes) fail with SyntaxError.
    for (const tooLong of ["a".repeat(124), "€".repeat(42)]) {
      expect(() => ws.close(1000, tooLong)).toThrow(DOMException);
      try {
        ws.close(1000, tooLong);
      } catch (err) {
        expect((err as DOMException).name).toBe("SyntaxError");
      }
    }

    // Exactly 123 UTF-8 bytes (41 x 3-byte euro signs) succeeds.
    ws.close(1000, "€".repeat(41));
    expect(ws.readyState).toBe(NodeWebSocket.CLOSING);

    // Invalid close arguments STILL throw even when already CLOSING / CLOSED.
    expect(() => ws.close(1006)).toThrow(DOMException);
    expect(() => ws.close(1000, "a".repeat(124))).toThrow(DOMException);
  });

  it("transitions readyState synchronously, throws on send() after close(), and makes repeated close() idempotent", async () => {
    const { 0: client, 1: server } = new WebSocketPair();
    client.accept();
    server.accept();

    let closeCount = 0;
    client.addEventListener("close", () => {
      closeCount += 1;
    });

    server.close(4001, "Reconnect");
    expect(server.readyState).toBe(NodeWebSocket.CLOSING);
    expect(() => server.send("too late")).toThrow(TypeError);

    // Repeated close is a no-op.
    expect(() => server.close(1000, "Second")).not.toThrow();

    await flushMicrotasks();
    expect(server.readyState).toBe(NodeWebSocket.CLOSED);
    expect(client.readyState).toBe(NodeWebSocket.CLOSED);
    expect(closeCount).toBe(1);
    expect(() => server.close(1000)).not.toThrow();
    expect(() => server.send("still closed")).toThrow(TypeError);
    // Peer-initiated close: client never called close(), so send() silently drops (matching workerd/WHATWG).
    expect(() => client.send("sent before hearing close")).not.toThrow();
    // Explicit local close() on client then makes client.send() throw.
    client.close(1000);
    expect(() => client.send("after own close")).toThrow(TypeError);
  });

  it("supports close(1000) called synchronously inside a message listener and simultaneous closes", async () => {
    // Support.ts outcome() pattern: close inside message handler.
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    server.send("hello");

    client.accept();
    const received: string[] = [];
    client.addEventListener("message", (ev) => {
      received.push(String(ev.data));
      client.close(1000);
    });
    const closed = closeOf(client);
    const ev = await closed;
    expect(received).toEqual(["hello"]);
    expect(ev.code).toBe(1000);
    expect(client.readyState).toBe(NodeWebSocket.CLOSED);
    expect(server.readyState).toBe(NodeWebSocket.CLOSED);

    // Simultaneous close from both sides in the same tick.
    const { 0: a, 1: b } = new WebSocketPair();
    a.accept();
    b.accept();
    const aEvents: number[] = [];
    const bEvents: number[] = [];
    a.addEventListener("close", (e) => aEvents.push(e.code));
    b.addEventListener("close", (e) => bEvents.push(e.code));

    a.close(4001, "from-a");
    b.close(4003, "from-b");
    await flushMicrotasks();

    expect(aEvents).toEqual([4003]);
    expect(bEvents).toEqual([4001]);
    expect(a.readyState).toBe(NodeWebSocket.CLOSED);
    expect(b.readyState).toBe(NodeWebSocket.CLOSED);
  });

  it("respects accept({ allowHalfOpen: true }) and delivers in-flight messages while CLOSING", async () => {
    const { 0: client, 1: server } = new WebSocketPair();
    client.accept({ allowHalfOpen: true });
    server.accept();

    const serverMessages: string[] = [];
    server.addEventListener("message", (ev) => serverMessages.push(String(ev.data)));

    const clientClosed = closeOf(client);
    server.close(1000, "done");
    // In-flight message sent by client before client processes server's close.
    client.send("in-flight");

    const ev = await clientClosed;
    expect(ev.code).toBe(1000);
    expect(serverMessages).toEqual(["in-flight"]);
    // Because allowHalfOpen is true, client stays CLOSING until it explicitly closes.
    expect(client.readyState).toBe(NodeWebSocket.CLOSING);
    expect(server.readyState).toBe(NodeWebSocket.CLOSING);

    client.close(1000, "ack");
    expect(client.readyState).toBe(NodeWebSocket.CLOSED);
    await flushMicrotasks();
    expect(server.readyState).toBe(NodeWebSocket.CLOSED);
  });

  it("dispatches CloseEvent matching globalThis.CloseEvent when globals are installed", async () => {
    installGlobals();
    const { 0: client, 1: server } = new WebSocketPair();
    client.accept();
    server.accept();
    const closed = closeOf(client);
    server.close(1000, "bye");
    const ev = await closed;
    expect(ev).toBeInstanceOf(globalThis.CloseEvent);
    expect(ev).toBeInstanceOf(Event);
  });
});

describe("serializeAttachment & deserializeAttachment", () => {
  it("isolates attachments with structuredClone across all readyStates and preserves null vs undefined", async () => {
    const { 0: client, 1: server } = new WebSocketPair();

    // Unset returns null (even before accept).
    expect(server.deserializeAttachment()).toBeNull();

    const original = { user: { id: "u1" }, count: 1 };
    server.serializeAttachment(original);
    original.user.id = "mutated";
    const copy1 = server.deserializeAttachment() as { user: { id: string }; count: number };
    expect(copy1).toEqual({ user: { id: "u1" }, count: 1 });
    copy1.count = 999;
    expect(server.deserializeAttachment()).toEqual({ user: { id: "u1" }, count: 1 });

    // Remains readable in CLOSING and CLOSED states.
    client.accept();
    server.accept();
    server.close(1000);
    expect(server.readyState).toBe(NodeWebSocket.CLOSING);
    expect(server.deserializeAttachment()).toEqual({ user: { id: "u1" }, count: 1 });
    await flushMicrotasks();
    expect(server.readyState).toBe(NodeWebSocket.CLOSED);
    expect(server.deserializeAttachment()).toEqual({ user: { id: "u1" }, count: 1 });

    // null vs undefined distinction.
    server.serializeAttachment(null);
    expect(server.deserializeAttachment()).toBeNull();
    server.serializeAttachment(undefined);
    expect(server.deserializeAttachment()).toBeUndefined();

    // Non-cloneable value throws DataCloneError.
    expect(() => server.serializeAttachment(() => {})).toThrow();
  });
});

describe("EventTarget listeners and on* handler properties", () => {
  it("supports addEventListener({ once }), removeEventListener, and onmessage/onclose/onerror assignment and clearing", async () => {
    const { 0: client, 1: server } = new WebSocketPair();
    client.accept();
    server.accept();

    const onceSeen: string[] = [];
    client.addEventListener(
      "message",
      (ev) => onceSeen.push(String(ev.data)),
      { once: true },
    );

    const removableSeen: string[] = [];
    const onMsg = (ev: MessageEvent) => removableSeen.push(String(ev.data));
    client.addEventListener("message", onMsg);

    const signalled = new AbortController();
    const signalledSeen: string[] = [];
    client.addEventListener("message", (ev) => signalledSeen.push(String(ev.data)), {
      signal: signalled.signal,
    });

    const propSeen: string[] = [];
    const handler1 = (ev: MessageEvent) => propSeen.push(`h1:${String(ev.data)}`);
    const handler2 = (ev: MessageEvent) => propSeen.push(`h2:${String(ev.data)}`);
    client.onmessage = handler1;
    expect(client.onmessage).toBe(handler1);

    server.send("m1");
    await flushMicrotasks();

    client.removeEventListener("message", onMsg);
    signalled.abort();
    client.onmessage = handler2;
    expect(client.onmessage).toBe(handler2);

    server.send("m2");
    await flushMicrotasks();

    client.onmessage = null;
    expect(client.onmessage).toBeNull();

    server.send("m3");
    await flushMicrotasks();

    expect(onceSeen).toEqual(["m1"]);
    expect(removableSeen).toEqual(["m1"]);
    expect(signalledSeen).toEqual(["m1"]);
    expect(propSeen).toEqual(["h1:m1", "h2:m2"]);

    const errors: unknown[] = [];
    client.onerror = (ev) => errors.push((ev as Event & { error?: unknown }).error);
    const boom = new Error("boom");
    simulateWebSocketError(client, boom);
    await flushMicrotasks();
    expect(errors).toEqual([boom]);

    const closes: number[] = [];
    client.onclose = (ev) => closes.push(ev.code);
    server.close(4001, "bye");
    await flushMicrotasks();
    expect(closes).toEqual([4001]);
  });

  it("logs a listener's error, thrown or rejected, without crashing Node or skipping the other listeners", async () => {
    const crashes: unknown[] = [];
    const onCrash = (error: unknown): void => {
      crashes.push(error);
    };
    process.on("uncaughtException", onCrash);
    process.on("unhandledRejection", onCrash);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { 0: client, 1: server } = new WebSocketPair();
      client.accept();
      server.accept();
      const thrown = new Error("thrown");
      const rejected = new Error("rejected");
      const fromHandler = new Error("from onmessage");
      const seen: string[] = [];
      const throwing = (): void => {
        throw thrown;
      };
      client.addEventListener("message", throwing);
      client.addEventListener("message", async () => {
        throw rejected;
      });
      client.addEventListener("message", {
        handleEvent: (ev: Event) => seen.push(String((ev as MessageEvent).data)),
      });
      client.onmessage = () => {
        throw fromHandler;
      };

      server.send("m1");
      await new Promise<void>((resolve) => setImmediate(resolve));
      client.removeEventListener("message", throwing);
      server.send("m2");
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(seen).toEqual(["m1", "m2"]);
      expect(crashes).toEqual([]);
      const reported = logged.mock.calls.map((call) => call.at(-1));
      expect(reported.filter((error) => error === thrown)).toHaveLength(1);
      expect(reported.filter((error) => error === rejected)).toHaveLength(2);
      expect(reported.filter((error) => error === fromHandler)).toHaveLength(2);
    } finally {
      process.off("uncaughtException", onCrash);
      process.off("unhandledRejection", onCrash);
    }
  });

  it("preserves WHATWG EventHandler listener slot ordering on reassignment across onmessage/onclose/onerror/onopen", async () => {
    const { 0: client, 1: server } = new WebSocketPair();
    client.accept();
    server.accept();

    // onmessage reassignment keeps original slot before later addEventListener; clearing moves a new assignment after it.
    const msgOrder: string[] = [];
    client.onmessage = () => msgOrder.push("prop1");
    client.addEventListener("message", () => msgOrder.push("add1"));
    client.onmessage = () => msgOrder.push("prop2");
    server.send("first");
    await flushMicrotasks();
    expect(msgOrder).toEqual(["prop2", "add1"]);

    msgOrder.length = 0;
    client.onmessage = null;
    client.onmessage = () => msgOrder.push("prop3");
    server.send("second");
    await flushMicrotasks();
    expect(msgOrder).toEqual(["add1", "prop3"]);

    // onopen reassignment preserves slot ordering.
    const openOrder: string[] = [];
    client.onopen = () => openOrder.push("prop1");
    client.addEventListener("open", () => openOrder.push("add1"));
    client.onopen = () => openOrder.push("prop2");
    client.dispatchEvent(new Event("open"));
    expect(openOrder).toEqual(["prop2", "add1"]);

    // onerror reassignment preserves slot ordering.
    const errOrder: string[] = [];
    client.onerror = () => errOrder.push("prop1");
    client.addEventListener("error", () => errOrder.push("add1"));
    client.onerror = () => errOrder.push("prop2");
    simulateWebSocketError(client, new Error("err"));
    await flushMicrotasks();
    expect(errOrder).toEqual(["prop2", "add1"]);

    // onclose reassignment preserves slot ordering.
    const closeOrder: string[] = [];
    client.onclose = () => closeOrder.push("prop1");
    client.addEventListener("close", () => closeOrder.push("add1"));
    client.onclose = () => closeOrder.push("prop2");
    server.close(1000, "done");
    await flushMicrotasks();
    expect(closeOrder).toEqual(["prop2", "add1"]);
  });
});

describe("M3 hibernation controller hook (attachWebSocketController)", () => {
  it("drains pre-buffered frames FIFO and supports synchronous auto-response replies", async () => {
    const { 0: client, 1: server } = new WebSocketPair();
    client.accept();
    client.send('{"type":"ping"}');
    client.send('{"type":"hello"}');

    const wokeWith: Array<string | ArrayBuffer> = [];
    attachWebSocketController(server, {
      onMessage(ws, data) {
        if (data === '{"type":"ping"}') {
          ws.send('{"type":"pong"}');
          return;
        }
        wokeWith.push(data);
      },
      onClose() {},
      onError() {},
    });

    const clientMessages: string[] = [];
    client.addEventListener("message", (ev) => clientMessages.push(String(ev.data)));

    await flushMicrotasks();
    expect(wokeWith).toEqual(['{"type":"hello"}']);
    expect(clientMessages).toEqual(['{"type":"pong"}']);
  });

  it("delivers consecutive frames synchronously in FIFO order without awaiting async handler work", async () => {
    const { 0: client, 1: server } = new WebSocketPair();
    client.accept();

    const started: string[] = [];
    const resolvers: Array<() => void> = [];
    attachWebSocketController(server, {
      onMessage(_ws, data) {
        const label = String(data);
        started.push(label);
        void new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
      },
      onClose() {},
      onError() {},
    });

    client.send("audio");
    client.send("video");
    await flushMicrotasks();
    // Both frames must have entered onMessage even while the first promise is still unresolved.
    expect(started).toEqual(["audio", "video"]);
    expect(resolvers).toHaveLength(2);
    for (const resolve of resolvers) {
      resolve();
    }
  });

  it("completes server-initiated 1009 close via client reciprocation without recursion when webSocketClose echoes close()", async () => {
    const { 0: client, 1: server } = new WebSocketPair();
    client.accept();

    const onCloseCalls: Array<{ code: number; reason: string; wasClean: boolean; state: number }> =
      [];
    attachWebSocketController(server, {
      onMessage() {},
      onClose(ws, code, reason, wasClean) {
        onCloseCalls.push({ code, reason, wasClean, state: ws.readyState });
        // Mirrors ChatRoom.webSocketClose / Workspace.webSocketClose echoing ws.close().
        ws.close(code, "Closing");
      },
      onError() {},
    });

    const clientClosed = closeOf(client);
    server.close(1009, "Message too big");
    expect(server.readyState).toBe(NodeWebSocket.CLOSING);

    const ev = await clientClosed;
    expect(ev.code).toBe(1009);
    expect(ev.reason).toBe("Message too big");
    expect(ev.wasClean).toBe(true);

    await flushMicrotasks();
    expect(onCloseCalls).toEqual([
      {
        code: 1009,
        reason: "Message too big",
        wasClean: true,
        state: NodeWebSocket.CLOSED,
      },
    ]);
    expect(server.readyState).toBe(NodeWebSocket.CLOSED);
  });

  it("delivers client-initiated close() (1005) and close(1000) with server in CLOSING until DO echoes ws.close()", async () => {
    for (const [callArgs, expectedIncoming] of [
      [[], 1005],
      [[1000], 1000],
    ] as const) {
      const { 0: client, 1: server } = new WebSocketPair();
      client.accept();

      let stateOnEntry = -1;
      let receivedCode = -1;
      attachWebSocketController(server, {
        onMessage() {},
        onClose(ws, code) {
          stateOnEntry = ws.readyState;
          receivedCode = code;
          ws.close(code === 1005 ? 1000 : code, "Closing");
          expect(ws.readyState).toBe(NodeWebSocket.CLOSED);
        },
        onError() {},
      });

      const clientClosed = closeOf(client);
      if (callArgs.length === 0) {
        client.close();
      } else {
        client.close(callArgs[0]);
      }

      const ev = await clientClosed;
      expect(stateOnEntry).toBe(NodeWebSocket.CLOSING);
      expect(receivedCode).toBe(expectedIncoming);
      expect(ev.code).toBe(1000);
      expect(ev.reason).toBe("Closing");
      expect(ev.wasClean).toBe(true);
      expect(client.readyState).toBe(NodeWebSocket.CLOSED);
    }
  });

  it("supports simulateWebSocketAbnormalClose, simulateWebSocketError, and silent disposeWebSocket", async () => {
    const { 0: client, 1: server } = new WebSocketPair();
    client.accept();

    const errors: unknown[] = [];
    const closes: Array<{ code: number; reason: string; wasClean: boolean }> = [];
    attachWebSocketController(server, {
      onMessage() {},
      onClose(_ws, code, reason, wasClean) {
        closes.push({ code, reason, wasClean });
      },
      onError(_ws, error) {
        errors.push(error);
      },
    });

    const err = new Error("transport failed");
    simulateWebSocketError(server, err);
    await flushMicrotasks();
    expect(errors).toEqual([err]);

    const clientClosed = closeOf(client);
    simulateWebSocketAbnormalClose(server, 1006, "dropped");
    const ev = await clientClosed;
    await flushMicrotasks();

    expect(ev.code).toBe(1006);
    expect(ev.reason).toBe("dropped");
    expect(ev.wasClean).toBe(false);
    expect(closes).toEqual([{ code: 1006, reason: "dropped", wasClean: false }]);
    expect(server.readyState).toBe(NodeWebSocket.CLOSED);
    expect(client.readyState).toBe(NodeWebSocket.CLOSED);

    // Silent disposal tears down queued frames without firing callbacks.
    const { 0: c2, 1: s2 } = new WebSocketPair();
    c2.accept();
    let fired = false;
    attachWebSocketController(s2, {
      onMessage() {
        fired = true;
      },
      onClose() {
        fired = true;
      },
      onError() {
        fired = true;
      },
    });
    c2.send("pending");
    disposeWebSocket(s2);
    expect(s2.readyState).toBe(NodeWebSocket.CLOSED);
    await flushMicrotasks();
    expect(fired).toBe(false);
  });

  it("defers hibernation -> local close past microtasks even after same-tick send() while keeping pre-accept closedAtOnce immediate", async () => {
    const { 0: client, 1: server } = new WebSocketPair();
    client.accept();
    attachWebSocketController(server, {
      onMessage() {},
      onClose() {},
      onError() {},
    });

    const order: string[] = [];
    client.addEventListener("message", (ev) => order.push(`msg:${String(ev.data)}`));
    const clientClosed = new Promise<void>((resolve) => {
      client.addEventListener("close", (ev) => {
        order.push(`close:${ev.code}:${ev.reason}`);
        resolve();
      });
    });

    server.send("final");
    server.close(1000, "done");
    void Promise.resolve().then(() => order.push("microtask"));

    await flushMicrotasks();
    expect(order).toEqual(["msg:final", "microtask"]);

    await clientClosed;
    expect(order).toEqual(["msg:final", "microtask", "close:1000:done"]);

    // Pre-accept closedAtOnce (peer.#acceptMode === "none") still delivers on microtasks once accepted.
    const { 0: lateClient, 1: lateServer } = new WebSocketPair();
    attachWebSocketController(lateServer, {
      onMessage() {},
      onClose() {},
      onError() {},
    });
    lateServer.close(4004, "Not found");

    const lateEvents: string[] = [];
    lateClient.addEventListener("close", (ev) =>
      lateEvents.push(`close:${ev.code}:${ev.reason}`),
    );
    lateClient.accept();
    await flushMicrotasks();
    expect(lateEvents).toEqual(["close:4004:Not found"]);
  });
});

describe("M5 external bridge hook (attachWebSocketBridge)", () => {
  it("drains pre-buffered welcome and closedAtOnce frames asynchronously to the bridge", async () => {
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    server.send("welcome");
    server.close(4004, "Not found");

    const sent: Array<string | ArrayBuffer> = [];
    const closed: Array<{ code: number; reason: string; wasClean: boolean }> = [];
    attachWebSocketBridge(client, {
      send(data) {
        sent.push(data);
      },
      close(code, reason, wasClean) {
        closed.push({ code, reason, wasClean });
      },
    });

    // Must not drain synchronously inside attachWebSocketBridge().
    expect(sent).toEqual([]);
    expect(closed).toEqual([]);

    await flushMicrotasks();
    expect(sent).toEqual(["welcome"]);
    expect(closed).toEqual([{ code: 4004, reason: "Not found", wasClean: true }]);
    // Bridge mode does NOT auto-reciprocate Close frames.
    expect(client.readyState).toBe(NodeWebSocket.CLOSING);
    expect(server.readyState).toBe(NodeWebSocket.CLOSING);
  });

  it("forwards deliverMessage, deliverClose (including 1005), terminate, and deliverError cleanly", async () => {
    const { 0: client, 1: server } = new WebSocketPair();
    const serverMessages: Array<string | ArrayBuffer> = [];
    const serverCloses: Array<{ code: number; reason: string; wasClean: boolean }> = [];
    const serverErrors: unknown[] = [];

    attachWebSocketController(server, {
      onMessage(_ws, data) {
        serverMessages.push(data);
      },
      onClose(ws, code, reason, wasClean) {
        serverCloses.push({ code, reason, wasClean });
        ws.close(code === 1005 ? 1000 : code, "Closing");
      },
      onError(_ws, error) {
        serverErrors.push(error);
      },
    });

    const bridgeCloses: Array<{ code: number; reason: string; wasClean: boolean }> = [];
    const handle = attachWebSocketBridge(client, {
      send() {},
      close(code, reason, wasClean) {
        bridgeCloses.push({ code, reason, wasClean });
      },
    });

    const sub = new Uint8Array([1, 2, 3, 4]).subarray(1, 3);
    handle.deliverMessage("hi");
    handle.deliverMessage(sub);
    sub.fill(0);
    const err = new Error("socket hiccup");
    handle.deliverError(err);
    handle.deliverClose(1005, "");

    await flushMicrotasks();
    expect(serverMessages[0]).toBe("hi");
    expect([...new Uint8Array(serverMessages[1] as ArrayBuffer)]).toEqual([2, 3]);
    expect(serverErrors).toEqual([err]);
    expect(serverCloses).toEqual([{ code: 1005, reason: "", wasClean: true }]);
    expect(bridgeCloses).toEqual([{ code: 1000, reason: "Closing", wasClean: true }]);
    expect(client.readyState).toBe(NodeWebSocket.CLOSED);
    expect(server.readyState).toBe(NodeWebSocket.CLOSED);

    // Messages delivered after close are ignored.
    handle.deliverMessage("ignored");
    await flushMicrotasks();
    expect(serverMessages).toHaveLength(2);

    // terminate() delivers abnormal close (wasClean: false) without handshake.
    const { 0: c2, 1: s2 } = new WebSocketPair();
    const s2Closes: Array<{ code: number; reason: string; wasClean: boolean }> = [];
    attachWebSocketController(s2, {
      onMessage() {},
      onClose(_ws, code, reason, wasClean) {
        s2Closes.push({ code, reason, wasClean });
      },
      onError() {},
    });
    const h2 = attachWebSocketBridge(c2, { send() {}, close() {} });
    h2.terminate(1006, "tcp reset");
    await flushMicrotasks();
    expect(s2Closes).toEqual([{ code: 1006, reason: "tcp reset", wasClean: false }]);
    expect(c2.readyState).toBe(NodeWebSocket.CLOSED);
    expect(s2.readyState).toBe(NodeWebSocket.CLOSED);
  });
});

describe("cross-reload interoperability & brand validation (R2-C1-2)", () => {
  it("recognizes and bridges NodeWebSocket instances across vi.resetModules() + installGlobals() while rejecting forged objects", async () => {
    const brandSym = Symbol.for("@ember/node-host/ws-brand");
    const brandDesc = Object.getOwnPropertyDescriptor(NodeWebSocket.prototype, brandSym);
    expect(brandDesc).toEqual({
      value: true,
      writable: false,
      enumerable: false,
      configurable: false,
    });

    installGlobals();
    const origPair = new WebSocketPair();

    vi.resetModules();
    const reloadedWs = await import("./websockets.ts");
    const reloadedGlobals = await import("./globals.ts");
    reloadedGlobals.installGlobals();

    expect(reloadedWs.NodeWebSocket).not.toBe(NodeWebSocket);

    const GlobalWebSocketPair = (
      globalThis as unknown as { WebSocketPair: new () => { 0: NodeWebSocketLike; 1: NodeWebSocketLike } }
    ).WebSocketPair;
    const reloadedPair = new GlobalWebSocketPair();

    // Cross-reload instances are NOT instanceof the pre-reload class, yet pass bidirectional guards.
    expect(reloadedPair[0] instanceof NodeWebSocket).toBe(false);
    expect(reloadedPair[1] instanceof NodeWebSocket).toBe(false);
    expect(isNodeWebSocket(reloadedPair[0])).toBe(true);
    expect(isNodeWebSocket(reloadedPair[1])).toBe(true);
    expect(reloadedWs.isNodeWebSocket(origPair[0])).toBe(true);
    expect(reloadedWs.isNodeWebSocket(origPair[1])).toBe(true);

    // Pre-reload controller, error, abnormal-close, and dispose hooks operate on reloaded sockets.
    const seenMessages: Array<string | ArrayBuffer> = [];
    const seenErrors: unknown[] = [];
    const seenCloses: Array<{ code: number; reason: string; wasClean: boolean }> = [];
    attachWebSocketController(reloadedPair[1], {
      onMessage(ws, data) {
        seenMessages.push(data);
        ws.send(`ack:${String(data)}`);
      },
      onClose(_ws, code, reason, wasClean) {
        seenCloses.push({ code, reason, wasClean });
      },
      onError(_ws, err) {
        seenErrors.push(err);
      },
    });

    const clientReplies: string[] = [];
    reloadedPair[0].addEventListener("message", (ev) => clientReplies.push(String(ev.data)));
    reloadedPair[0].accept();
    reloadedPair[0].send("cross-reload");
    const err = new Error("cross-err");
    simulateWebSocketError(reloadedPair[1], err);
    await flushMicrotasks();

    expect(seenMessages).toEqual(["cross-reload"]);
    expect(clientReplies).toEqual(["ack:cross-reload"]);
    expect(seenErrors).toEqual([err]);

    simulateWebSocketAbnormalClose(reloadedPair[1], 1006, "cross-drop");
    await flushMicrotasks();

    expect(seenCloses).toEqual([{ code: 1006, reason: "cross-drop", wasClean: false }]);
    expect(reloadedPair[0].readyState).toBe(NodeWebSocket.CLOSED);

    // Pre-reload attachWebSocketBridge & disposeWebSocket operate on reloaded sockets.
    const reloadedBridgePair = new GlobalWebSocketPair();
    const bridged: Array<string | ArrayBuffer> = [];
    const handle = attachWebSocketBridge(reloadedBridgePair[0], {
      send(data) {
        bridged.push(data);
      },
      close() {},
    });
    const serverInbox: string[] = [];
    reloadedBridgePair[1].addEventListener("message", (ev) => serverInbox.push(String(ev.data)));
    reloadedBridgePair[1].accept();
    reloadedBridgePair[1].send("to-bridge");
    handle.deliverMessage("from-bridge");
    await flushMicrotasks();
    expect(bridged).toEqual(["to-bridge"]);
    expect(serverInbox).toEqual(["from-bridge"]);

    disposeWebSocket(reloadedBridgePair[0]);
    expect(reloadedBridgePair[0].readyState).toBe(NodeWebSocket.CLOSED);

    // Forged plain objects (even with spoofed brand/hook symbols), prototypes, and Object.create must still fail.
    const forgedPlain = {} as unknown as NodeWebSocketLike;
    const forgedSpoofed = {
      [brandSym]: true,
      [Symbol.for("@ember/node-host/ws-attach-controller")]: () => {},
      [Symbol.for("@ember/node-host/ws-attach-bridge")]: () => {},
      [Symbol.for("@ember/node-host/ws-simulate-abnormal-close")]: () => {},
      [Symbol.for("@ember/node-host/ws-simulate-error")]: () => {},
      [Symbol.for("@ember/node-host/ws-dispose")]: () => {},
    } as unknown as NodeWebSocketLike;
    const protoFake = NodeWebSocket.prototype as unknown as NodeWebSocketLike;
    const unconstructedFake = Object.create(NodeWebSocket.prototype) as unknown as NodeWebSocketLike;

    const controller: WebSocketHibernationController = {
      onMessage() {},
      onClose() {},
      onError() {},
    };
    const bridge: WebSocketBridge = { send() {}, close() {} };

    for (const fake of [forgedPlain, forgedSpoofed, protoFake, unconstructedFake]) {
      expect(isNodeWebSocket(fake)).toBe(false);
      expect(() => attachWebSocketController(fake, controller)).toThrow(TypeError);
      expect(() => attachWebSocketBridge(fake, bridge)).toThrow(TypeError);
      expect(() => simulateWebSocketAbnormalClose(fake)).toThrow(TypeError);
      expect(() => simulateWebSocketError(fake, new Error("x"))).toThrow(TypeError);
      expect(() => disposeWebSocket(fake)).toThrow(TypeError);
    }

    reloadedGlobals.uninstallGlobals();
  });

  it("rejects prototype-stripped/swapped/proxied real NodeWebSockets and prevents own-property Symbol.for hook hijacking both same-module and cross-reload (R4-C1-1)", async () => {
    const brandSym = Symbol.for("@ember/node-host/ws-brand");
    const hookSyms = {
      attachController: Symbol.for("@ember/node-host/ws-attach-controller"),
      attachBridge: Symbol.for("@ember/node-host/ws-attach-bridge"),
      simulateAbnormalClose: Symbol.for("@ember/node-host/ws-simulate-abnormal-close"),
      simulateError: Symbol.for("@ember/node-host/ws-simulate-error"),
      dispose: Symbol.for("@ember/node-host/ws-dispose"),
    };

    // Only the immutable brand symbol lives on NodeWebSocket.prototype; zero hook or peer-link symbols leak.
    expect(Object.getOwnPropertySymbols(NodeWebSocket.prototype)).toEqual([brandSym]);

    vi.resetModules();
    const reloadedWs = await import("./websockets.ts");
    const reloadedGlobals = await import("./globals.ts");

    const noopController: WebSocketHibernationController = {
      onMessage() {},
      onClose() {},
      onError() {},
    };
    const noopBridge: WebSocketBridge = { send() {}, close() {} };

    type WsApi = {
      readonly NodeWebSocket: typeof NodeWebSocket;
      readonly WebSocketPair: typeof WebSocketPair;
      readonly isNodeWebSocket: typeof isNodeWebSocket;
      readonly attachWebSocketController: typeof attachWebSocketController;
      readonly attachWebSocketBridge: typeof attachWebSocketBridge;
      readonly simulateWebSocketAbnormalClose: typeof simulateWebSocketAbnormalClose;
      readonly simulateWebSocketError: typeof simulateWebSocketError;
      readonly disposeWebSocket: typeof disposeWebSocket;
    };

    const preApi: WsApi = {
      NodeWebSocket,
      WebSocketPair,
      isNodeWebSocket,
      attachWebSocketController,
      attachWebSocketBridge,
      simulateWebSocketAbnormalClose,
      simulateWebSocketError,
      disposeWebSocket,
    };
    const postApi: WsApi = {
      NodeWebSocket: reloadedWs.NodeWebSocket,
      WebSocketPair: reloadedWs.WebSocketPair,
      isNodeWebSocket: reloadedWs.isNodeWebSocket,
      attachWebSocketController: reloadedWs.attachWebSocketController,
      attachWebSocketBridge: reloadedWs.attachWebSocketBridge,
      simulateWebSocketAbnormalClose: reloadedWs.simulateWebSocketAbnormalClose,
      simulateWebSocketError: reloadedWs.simulateWebSocketError,
      disposeWebSocket: reloadedWs.disposeWebSocket,
    };

    let hijackedHookCalls = 0;
    const makeSpoofedHook = () => (): unknown => {
      hijackedHookCalls += 1;
      return "HIJACKED";
    };

    const attachSpoofedHookSymbols = (target: object): void => {
      for (const sym of Object.values(hookSyms)) {
        Object.defineProperty(target, sym, {
          value: makeSpoofedHook(),
          writable: true,
          configurable: true,
        });
      }
    };

    try {
      // 1. Forgery & tampering vectors created from real NodeWebSocket instances must be rejected
      //    by BOTH pre-reload and post-reload guards and all 5 internal hooks.
      for (const producer of [preApi, postApi]) {
        const strippedPlain = new producer.WebSocketPair()[0];
        Object.setPrototypeOf(strippedPlain, null);

        const strippedSpoofed = new producer.WebSocketPair()[0];
        Object.setPrototypeOf(strippedSpoofed, null);
        Object.defineProperty(strippedSpoofed, brandSym, { value: true, configurable: true });
        attachSpoofedHookSymbols(strippedSpoofed);

        const swappedSpoofed = new producer.WebSocketPair()[0];
        Object.setPrototypeOf(swappedSpoofed, {
          [brandSym]: true,
          [hookSyms.attachController]: makeSpoofedHook(),
          [hookSyms.attachBridge]: makeSpoofedHook(),
          [hookSyms.simulateAbnormalClose]: makeSpoofedHook(),
          [hookSyms.simulateError]: makeSpoofedHook(),
          [hookSyms.dispose]: makeSpoofedHook(),
        });

        const tamperedBrand = new producer.WebSocketPair()[0];
        Object.defineProperty(tamperedBrand, brandSym, { value: false, configurable: true });

        const realForWrappers = new producer.WebSocketPair()[0];
        const derived = Object.create(realForWrappers) as NodeWebSocketLike;
        const plainProxy = new Proxy(realForWrappers, {}) as NodeWebSocketLike;
        const protoProxy = new Proxy(realForWrappers, {
          getPrototypeOf() {
            return producer.NodeWebSocket.prototype;
          },
        }) as NodeWebSocketLike;

        const invalidCandidates: NodeWebSocketLike[] = [
          strippedPlain,
          strippedSpoofed,
          swappedSpoofed,
          tamperedBrand,
          derived,
          plainProxy,
          protoProxy,
        ];

        for (const consumer of [preApi, postApi]) {
          for (const candidate of invalidCandidates) {
            expect(consumer.isNodeWebSocket(candidate)).toBe(false);
            expect(() => consumer.attachWebSocketController(candidate, noopController)).toThrow(
              TypeError,
            );
            expect(() => consumer.attachWebSocketBridge(candidate, noopBridge)).toThrow(TypeError);
            expect(() => consumer.simulateWebSocketAbnormalClose(candidate)).toThrow(TypeError);
            expect(() => consumer.simulateWebSocketError(candidate, new Error("boom"))).toThrow(
              TypeError,
            );
            expect(() => consumer.disposeWebSocket(candidate)).toThrow(TypeError);
          }
        }
      }

      expect(hijackedHookCalls).toBe(0);

      // 2. Own-property Symbol.for hook shadowing on intact real NodeWebSocket instances must NOT
      //    hijack any of the 5 internal hooks (both same-module and cross-reload).
      const pairsToTest: Array<{ producer: WsApi; consumer: WsApi }> = [
        { producer: preApi, consumer: preApi },
        { producer: postApi, consumer: preApi },
        { producer: preApi, consumer: postApi },
      ];

      for (const { producer, consumer } of pairsToTest) {
        // Controller + error + abnormal close + dispose path
        const pairA = new producer.WebSocketPair();
        attachSpoofedHookSymbols(pairA[1]);
        expect(consumer.isNodeWebSocket(pairA[1])).toBe(true);

        const messages: Array<string | ArrayBuffer> = [];
        const errors: unknown[] = [];
        const closes: Array<{ code: number; reason: string; wasClean: boolean }> = [];
        consumer.attachWebSocketController(pairA[1], {
          onMessage(ws, data) {
            messages.push(data);
            ws.send(`ok:${String(data)}`);
          },
          onClose(_ws, code, reason, wasClean) {
            closes.push({ code, reason, wasClean });
          },
          onError(_ws, err) {
            errors.push(err);
          },
        });

        const clientInbox: string[] = [];
        pairA[0].addEventListener("message", (ev) => clientInbox.push(String(ev.data)));
        pairA[0].accept();
        pairA[0].send("hello");
        const err = new Error("real-err");
        consumer.simulateWebSocketError(pairA[1], err);
        await flushMicrotasks();

        expect(messages).toEqual(["hello"]);
        expect(clientInbox).toEqual(["ok:hello"]);
        expect(errors).toEqual([err]);

        consumer.simulateWebSocketAbnormalClose(pairA[1], 1006, "real-drop");
        await flushMicrotasks();
        expect(closes).toEqual([{ code: 1006, reason: "real-drop", wasClean: false }]);
        expect(pairA[0].readyState).toBe(NodeWebSocket.CLOSED);

        // Bridge + dispose path
        const pairB = new producer.WebSocketPair();
        attachSpoofedHookSymbols(pairB[0]);
        expect(consumer.isNodeWebSocket(pairB[0])).toBe(true);

        const bridgedOut: Array<string | ArrayBuffer> = [];
        const handle = consumer.attachWebSocketBridge(pairB[0], {
          send(data) {
            bridgedOut.push(data);
          },
          close() {},
        });
        const peerInbox: string[] = [];
        pairB[1].addEventListener("message", (ev) => peerInbox.push(String(ev.data)));
        pairB[1].accept();
        pairB[1].send("from-peer");
        handle.deliverMessage("from-bridge");
        await flushMicrotasks();

        expect(bridgedOut).toEqual(["from-peer"]);
        expect(peerInbox).toEqual(["from-bridge"]);

        consumer.disposeWebSocket(pairB[0]);
        expect(pairB[0].readyState).toBe(NodeWebSocket.CLOSED);
      }

      expect(hijackedHookCalls).toBe(0);
    } finally {
      reloadedGlobals.uninstallGlobals();
    }
  });

  it("rejects disposed sockets with shadowed readyState in attachWebSocketController, returns tamper-proof hibernation teardown handles, and tracks getNodeWebSocketAcceptMode (R5-C1-2 & R5-C2-1)", async () => {
    const wsBrand = Symbol.for("@ember/node-host/ws-brand");
    const noopController: WebSocketHibernationController = {
      onMessage() {},
      onClose() {},
      onError() {},
    };
    const noopBridge: WebSocketBridge = {
      send() {},
      close() {},
    };

    vi.resetModules();
    const reloaded = await import("./websockets.ts");

    const preReadyStateGet = Object.getOwnPropertyDescriptor(
      NodeWebSocket.prototype,
      "readyState",
    )!.get!;
    const postReadyStateGet = Object.getOwnPropertyDescriptor(
      reloaded.NodeWebSocket.prototype,
      "readyState",
    )!.get!;

    const directions = [
      {
        label: "same-module",
        PairCtor: WebSocketPair,
        attachController: attachWebSocketController,
        attachBridge: attachWebSocketBridge,
        dispose: disposeWebSocket,
        getMode: getNodeWebSocketAcceptMode,
        readyStateGet: preReadyStateGet,
      },
      {
        label: "pre-pair-post-helpers",
        PairCtor: WebSocketPair,
        attachController: reloaded.attachWebSocketController,
        attachBridge: reloaded.attachWebSocketBridge,
        dispose: reloaded.disposeWebSocket,
        getMode: reloaded.getNodeWebSocketAcceptMode,
        readyStateGet: preReadyStateGet,
      },
      {
        label: "post-pair-pre-helpers",
        PairCtor: reloaded.WebSocketPair,
        attachController: attachWebSocketController,
        attachBridge: attachWebSocketBridge,
        dispose: disposeWebSocket,
        getMode: getNodeWebSocketAcceptMode,
        readyStateGet: postReadyStateGet,
      },
    ] as const;

    for (const dir of directions) {
      // 1. Disposed socket with shadowed readyState: 1 is rejected with TypeError before acceptMode changes.
      const disposedPair = new dir.PairCtor();
      dir.dispose(disposedPair[1]);
      Object.defineProperty(disposedPair[1], "readyState", { value: 1, configurable: true });
      expect(() => dir.attachController(disposedPair[1], noopController)).toThrow(TypeError);
      expect(dir.getMode(disposedPair[1])).toBe("none");

      // 2. Returned hibernation handle closes peer & disposes server socket even after prototype strip or ws-brand:false.
      const strippedPair = new dir.PairCtor();
      const strippedCloses: Array<{ code: number; reason: string; wasClean: boolean }> = [];
      strippedPair[0].accept();
      strippedPair[0].addEventListener("close", (ev) => {
        const ce = ev as CloseEvent;
        strippedCloses.push({ code: ce.code, reason: ce.reason, wasClean: ce.wasClean });
      });
      const strippedHandle = dir.attachController(strippedPair[1], noopController);
      expect(dir.getMode(strippedPair[1])).toBe("hibernation");
      Object.setPrototypeOf(strippedPair[1], null);
      expect(dir.getMode(strippedPair[1])).toBeUndefined();

      strippedHandle.simulateAbnormalClose(1006, `evicted-${dir.label}`);
      await flushMicrotasks();
      expect(strippedCloses).toEqual([
        { code: 1006, reason: `evicted-${dir.label}`, wasClean: false },
      ]);
      expect(strippedPair[0].readyState).toBe(NodeWebSocket.CLOSED);

      strippedHandle.dispose();
      expect(dir.readyStateGet.call(strippedPair[1])).toBe(NodeWebSocket.CLOSED);

      const brandFalsePair = new dir.PairCtor();
      const brandFalseHandle = dir.attachController(brandFalsePair[1], noopController);
      Object.defineProperty(brandFalsePair[1], wsBrand, { value: false, configurable: true });
      expect(dir.getMode(brandFalsePair[1])).toBeUndefined();
      brandFalseHandle.dispose();
      expect(brandFalsePair[1].readyState).toBe(NodeWebSocket.CLOSED);

      // 3. getNodeWebSocketAcceptMode tracks none -> local / hibernation / bridge and rejects tampered candidates.
      const modeLocal = new dir.PairCtor();
      expect(dir.getMode(modeLocal[0])).toBe("none");
      modeLocal[0].accept();
      expect(dir.getMode(modeLocal[0])).toBe("local");

      const modeBridge = new dir.PairCtor();
      expect(dir.getMode(modeBridge[0])).toBe("none");
      dir.attachBridge(modeBridge[0], noopBridge);
      expect(dir.getMode(modeBridge[0])).toBe("bridge");

      const base = new dir.PairCtor()[0];
      expect(dir.getMode(Object.create(base))).toBeUndefined();
      expect(dir.getMode(new Proxy(base, {}))).toBeUndefined();
      expect(dir.getMode({})).toBeUndefined();
      expect(dir.getMode(null)).toBeUndefined();
    }
  });
});

describe("NodeCloseEvent direct construction", () => {
  it("applies WHATWG defaults, coercions, and read-only getters", () => {
    expect(() => new (NodeCloseEvent as unknown as new () => NodeCloseEvent)()).toThrow(TypeError);

    const def = new NodeCloseEvent("close");
    expect(def).toBeInstanceOf(Event);
    expect(def.type).toBe("close");
    expect(def.code).toBe(0);
    expect(def.reason).toBe("");
    expect(def.wasClean).toBe(false);
    expect(def.bubbles).toBe(false);
    expect(def.cancelable).toBe(false);
    expect(def.composed).toBe(false);

    const custom = new NodeCloseEvent("close", {
      code: 65536 + 1009,
      reason: "Message too big",
      wasClean: true,
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    expect(custom.code).toBe(1009);
    expect(custom.reason).toBe("Message too big");
    expect(custom.wasClean).toBe(true);
    expect(custom.bubbles).toBe(true);
    expect(custom.cancelable).toBe(true);
    expect(custom.composed).toBe(true);

    expect(() => {
      (custom as { code: number }).code = 1000;
    }).toThrow(TypeError);
  });
});

describe("Durable Object TypeScript contracts (types.ts)", () => {
  it("supports RPC-only DO classes, typed and untyped stubs, runInDurableObject overloads, listDurableObjectIds, and WorkerModule with zero casts", () => {
    class Counter {
      readonly ctx: NodeDurableObjectState;
      readonly env: NodeHostEnv;
      constructor(ctx: NodeDurableObjectState, env: NodeHostEnv) {
        this.ctx = ctx;
        this.env = env;
      }
      count(delta = 1): number {
        return delta;
      }
      async label(prefix: string): Promise<string> {
        return `${prefix}:${this.ctx.id.toString()}`;
      }
    }

    class LifecycleRoom implements NodeDurableObjectInstance {
      readonly ctx: NodeDurableObjectState;
      readonly env: NodeHostEnv;
      constructor(ctx: NodeDurableObjectState, env: NodeHostEnv) {
        this.ctx = ctx;
        this.env = env;
      }
      fetch(_request: Request): Response {
        return new Response("ok");
      }
      ping(tag: string): string {
        return `pong:${tag}`;
      }
    }

    // Compile-time verification exercised via a typed helper function (no runtime side effects).
    function verifyContracts(
      host: NodeHost,
      counterNs: NodeDurableObjectNamespace<Counter>,
      roomNs: NodeDurableObjectNamespace<LifecycleRoom>,
    ): void {
      const counterCtor: DurableObjectClass<NodeHostEnv, Counter> = Counter;
      const counterOpts: NodeDurableObjectNamespaceOptions<NodeHostEnv, Counter> = {
        name: "COUNTER",
        ctor: counterCtor,
        getEnv: () => host.env,
      };
      const roomOpts: NodeDurableObjectNamespaceOptions<NodeHostEnv, LifecycleRoom> = {
        name: "CHAT_ROOM",
        ctor: LifecycleRoom,
        getEnv: () => host.env,
      };

      // Typed namespaces are directly assignable to untyped NodeDurableObjectNamespace (NodeHostEnv).
      const asGeneric1: NodeDurableObjectNamespace = counterNs;
      const asGeneric2: NodeDurableObjectNamespace = roomNs;

      // WorkerModule accepts RPC-only DO classes (PasswordHasher, Unfurler, AppConnector, OutsideAi).
      const mod: WorkerModule<NodeHostEnv> = {
        default: { fetch: () => new Response("ok") },
        ChatRoom: LifecycleRoom,
        Workspace: LifecycleRoom,
        SearchIndex: Counter,
        PasswordHasher: Counter,
        Unfurler: Counter,
        AppConnector: Counter,
        OutsideAi: Counter,
      };

      // RPC stub methods wrap return types in Promise<Awaited<R>>.
      const typedStub = counterNs.getByName("default");
      const countPromise: Promise<number> = typedStub.count(2);
      const labelPromise: Promise<string> = typedStub.label("k");

      // Typed stub overload infers instance: Counter automatically.
      const runTyped: Promise<number> = host.runInDurableObject(typedStub, (inst, state) =>
        inst.count(state.id.toString().length),
      );

      // Untyped stub from host.env.<DO> allows explicit instance annotation (Ember test pattern).
      const runUntypedAnnotated: Promise<string> = host.runInDurableObject(
        host.env.WORKSPACE.getByName("default"),
        (inst: LifecycleRoom, state) => inst.ping(state.id.toString()),
      );
      const runUntypedRpc: Promise<number> = host.runInDurableObject(
        host.env.PASSWORD_HASHER.getByName("default"),
        (inst: Counter) => inst.count(3),
      );
      const runUntypedDefault: Promise<string> = host.runInDurableObject(
        host.env.CHAT_ROOM.getByName("lobby"),
        (_inst, state) => state.id.toString(),
      );

      // evictDurableObject, runDurableObjectAlarm, and listDurableObjectIds accept typed and untyped objects.
      const evicted: Promise<void> = host.evictDurableObject(typedStub);
      const alarmed: Promise<boolean> = host.runDurableObjectAlarm(typedStub);
      const typedIds: Promise<NodeDurableObjectId[]> = host.listDurableObjectIds(counterNs);
      const untypedIds: Promise<NodeDurableObjectId[]> = host.listDurableObjectIds(
        host.env.WORKSPACE,
      );

      void [
        counterOpts,
        roomOpts,
        asGeneric1,
        asGeneric2,
        mod,
        countPromise,
        labelPromise,
        runTyped,
        runUntypedAnnotated,
        runUntypedRpc,
        runUntypedDefault,
        evicted,
        alarmed,
        typedIds,
        untypedIds,
      ];
    }

    expect(typeof verifyContracts).toBe("function");
    expect(typeof Counter).toBe("function");
    expect(typeof LifecycleRoom).toBe("function");
  });
});
