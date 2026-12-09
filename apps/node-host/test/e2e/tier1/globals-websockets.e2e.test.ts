import { afterEach, describe, expect, it } from "vitest";
import {
  loadGlobalsApi,
  loadWebSocketsApi,
  workersGlobals,
  type NodeWebSocketLike,
} from "../helpers/node-host-api.ts";

async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<{
  text: string;
  byteLength: number;
}> {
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
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    text: new TextDecoder().decode(combined),
    byteLength: total,
  };
}

function nextEvent<T extends Event>(target: NodeWebSocketLike, type: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for WebSocket "${type}" event`));
    }, 3_000);
    timer.unref?.();
    target.addEventListener(
      type,
      (ev) => {
        clearTimeout(timer);
        resolve(ev as T);
      },
      { once: true },
    );
  });
}

describe("Tier 1 Area A: Node 22 Web/Workers Globals & WebSocketPair", () => {
  afterEach(async () => {
    const { uninstallGlobals } = await loadGlobalsApi();
    uninstallGlobals();
  });

  it("T1-A1: Response supports status 101 + webSocket, standard 200 responses, and static factories", async () => {
    const { installGlobals } = await loadGlobalsApi();
    installGlobals();

    const g = workersGlobals();
    const { 0: client } = new g.WebSocketPair();

    const upgradeRes = new g.Response(null, { status: 101, webSocket: client });
    expect(upgradeRes instanceof Response).toBe(true);
    expect(upgradeRes.status).toBe(101);
    expect(upgradeRes.webSocket).toBe(client);

    const okRes = new g.Response("ok", { status: 200, headers: { "X-Test": "1" } });
    expect(okRes.status).toBe(200);
    expect(okRes.webSocket).toBeNull();
    expect(okRes.headers.get("X-Test")).toBe("1");
    expect(await okRes.text()).toBe("ok");

    const jsonRes = Response.json({ ok: true });
    expect(jsonRes.status).toBe(200);
    expect(await jsonRes.json()).toEqual({ ok: true });

    const redirectRes = Response.redirect("https://ember.test/", 302);
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.get("location")).toBe("https://ember.test/");
  });

  it("T1-A2: FixedLengthStream streams exact byte length cleanly", async () => {
    const { installGlobals } = await loadGlobalsApi();
    installGlobals();

    const g = workersGlobals();
    const encoder = new TextEncoder();
    const fls = new g.FixedLengthStream(11);

    const readPromise = readStreamText(fls.readable);
    const writer = fls.writable.getWriter();
    await writer.write(encoder.encode("hello "));
    await writer.write(encoder.encode("ember"));
    await writer.close();

    const result = await readPromise;
    expect(result.text).toBe("hello ember");
    expect(result.byteLength).toBe(11);
  });

  it("T1-A3: scheduler.wait, CloseEvent, and WebSocketRequestResponsePair follow Workers semantics", async () => {
    const { installGlobals } = await loadGlobalsApi();
    installGlobals();

    const g = workersGlobals();
    const started = performance.now();
    const waitResult = await g.scheduler.wait(25);
    const elapsed = performance.now() - started;

    expect(waitResult).toBeUndefined();
    expect(elapsed).toBeGreaterThanOrEqual(15);

    const closeEvent = new g.CloseEvent("close", {
      code: 4001,
      reason: "Reconnect",
      wasClean: true,
    });
    expect(closeEvent.code).toBe(4001);
    expect(closeEvent.reason).toBe("Reconnect");
    expect(closeEvent.wasClean).toBe(true);

    const pair = new g.WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}');
    expect(pair.request).toBe('{"type":"ping"}');
    expect(pair.response).toBe('{"type":"pong"}');
  });

  it("T1-A4: Request accepts a ReadableStream body without requiring duplex", async () => {
    const { installGlobals } = await loadGlobalsApi();
    installGlobals();

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("part1-"));
        controller.enqueue(encoder.encode("part2"));
        controller.close();
      },
    });

    const req = new Request("https://ember.test/upload", {
      method: "POST",
      body: stream,
    });

    expect(await req.text()).toBe("part1-part2");
  });

  it("T1-A5: WebSocketPair supports { 0, 1 } and iterable destructuring with bidirectional FIFO messaging", async () => {
    const { WebSocketPair } = await loadWebSocketsApi();

    const pair = new WebSocketPair();
    const { 0: client, 1: server } = pair;
    const [a, b] = pair;
    expect(a).toBe(client);
    expect(b).toBe(server);

    const serverMessages: unknown[] = [];
    const clientMessages: unknown[] = [];
    server.addEventListener("message", (ev) => serverMessages.push(ev.data));
    client.addEventListener("message", (ev) => clientMessages.push(ev.data));

    client.accept();
    server.accept();

    const serverFirst = nextEvent<MessageEvent>(server, "message");
    client.send("hello");
    expect((await serverFirst).data).toBe("hello");

    const serverSecond = nextEvent<MessageEvent>(server, "message");
    client.send("second");
    expect((await serverSecond).data).toBe("second");

    const clientFirst = nextEvent<MessageEvent>(client, "message");
    server.send("world");
    expect((await clientFirst).data).toBe("world");

    expect(serverMessages).toEqual(["hello", "second"]);
    expect(clientMessages).toEqual(["world"]);

    client.close(1000, "done");
  });

  it("T1-A6: NodeWebSocket serializeAttachment and deserializeAttachment store and overwrite structured values", async () => {
    const { WebSocketPair } = await loadWebSocketsApi();
    const { 0: client, 1: server } = new WebSocketPair();
    client.accept();
    server.accept();

    server.serializeAttachment({ userId: "u1", roomId: "r1", visible: true });
    expect(server.deserializeAttachment()).toEqual({
      userId: "u1",
      roomId: "r1",
      visible: true,
    });

    server.serializeAttachment({ userId: "u1", roomId: "r2", visible: false });
    expect(server.deserializeAttachment()).toEqual({
      userId: "u1",
      roomId: "r2",
      visible: false,
    });

    client.close(1000, "done");
  });

  it("T1-A7: NodeWebSocket honors removeEventListener and delivers close code/reason to peer", async () => {
    const { WebSocketPair, NodeWebSocket } = await loadWebSocketsApi();
    const { 0: client, 1: server } = new WebSocketPair();
    client.accept();
    server.accept();

    let removedHandlerCalls = 0;
    const removedHandler = () => {
      removedHandlerCalls += 1;
    };
    server.addEventListener("message", removedHandler);
    server.removeEventListener("message", removedHandler);

    const serverAck = nextEvent<MessageEvent>(server, "message");
    client.send("ignored");
    expect((await serverAck).data).toBe("ignored");
    expect(removedHandlerCalls).toBe(0);

    const clientClosePromise = nextEvent<CloseEvent>(client, "close");
    server.close(4001, "Reconnect");

    const closeEvent = await clientClosePromise;
    expect(closeEvent.code).toBe(4001);
    expect(closeEvent.reason).toBe("Reconnect");
    expect(client.readyState).toBe(NodeWebSocket.CLOSED);

    // Allow microtask reciprocation to complete on the server end too.
    await Promise.resolve();
    await Promise.resolve();
    expect(server.readyState).toBe(NodeWebSocket.CLOSED);
  });
});
