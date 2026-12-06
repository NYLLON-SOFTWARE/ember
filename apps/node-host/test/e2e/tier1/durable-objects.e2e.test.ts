import { afterEach, describe, expect, it } from "vitest";
import {
  loadDurableObjectApi,
  loadGlobalsApi,
  loadWebSocketsApi,
  workersGlobals,
  type NodeDurableObjectNamespace,
  type NodeDurableObjectState,
  type NodeWebSocketLike,
} from "../helpers/node-host-api.ts";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nextMessage(ws: NodeWebSocketLike): Promise<MessageEvent> {
  return new Promise<MessageEvent>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for WS message")), 3_000);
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

describe("Tier 1 Area C: Durable Object Runtime (KV, Alarms, Concurrency, Hibernation, RPC)", () => {
  const namespaces: Array<NodeDurableObjectNamespace<object>> = [];

  afterEach(async () => {
    while (namespaces.length > 0) {
      const ns = namespaces.pop();
      if (ns) {
        await ns.disposeAll();
      }
    }
    const { uninstallGlobals } = await loadGlobalsApi();
    uninstallGlobals();
  });

  it("T1-C1: DurableObject subclass supports RPC, fetch, and writable ctx/env via runInDurableObject", async () => {
    const doApi = await loadDurableObjectApi();
    interface TestEnv {
      LABEL: string;
    }

    class GreeterDo extends doApi.DurableObject<TestEnv> {
      async ping(name: string): Promise<string> {
        return `hello ${name} (${this.env.LABEL})`;
      }

      async fetch(request: Request): Promise<Response> {
        return new Response(`path:${new URL(request.url).pathname}`, { status: 200 });
      }
    }

    const env: TestEnv = { LABEL: "node-host" };
    const ns = new doApi.NodeDurableObjectNamespace<TestEnv, GreeterDo>({
      name: "GREETER",
      ctor: GreeterDo,
      getEnv: () => env,
    });
    namespaces.push(ns);

    const stub = ns.getByName("alpha");
    expect(await stub.ping("Ada")).toBe("hello Ada (node-host)");

    const res = await stub.fetch("https://ember.test/hi");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("path:/hi");

    await doApi.runInDurableObject(stub, (instance, state) => {
      expect(instance.ctx).toBe(state);
      expect(instance.env).toBe(env);
      const nextEnv: TestEnv = { LABEL: "updated" };
      instance.env = nextEnv;
      expect(instance.env.LABEL).toBe("updated");
    });
  });

  it("T1-C2: DurableObjectState.storage supports put, get, lexicographical list, prefix filter, and delete", async () => {
    const doApi = await loadDurableObjectApi();

    class KvDo extends doApi.DurableObject<Record<string, never>> {}

    const ns = new doApi.NodeDurableObjectNamespace({
      name: "KV_DO",
      ctor: KvDo,
      getEnv: () => ({}),
    });
    namespaces.push(ns);

    const stub = ns.getByName("kv-1");
    await doApi.runInDurableObject(stub, async (_inst, state) => {
      await state.storage.put("b", { count: 2 });
      await state.storage.put("a", "first");
      await state.storage.put("a:sub", 42);

      expect(await state.storage.get("a")).toBe("first");
      expect(await state.storage.get("b")).toEqual({ count: 2 });

      const all = await state.storage.list();
      expect(Array.from(all.keys())).toEqual(["a", "a:sub", "b"]);

      const prefixed = await state.storage.list({ prefix: "a" });
      expect(Array.from(prefixed.keys())).toEqual(["a", "a:sub"]);

      expect(await state.storage.delete("a")).toBe(true);
      expect(await state.storage.delete("a")).toBe(false);
      expect(await state.storage.get("a")).toBeUndefined();
    });
  });

  it("T1-C3: DurableObjectState alarms support setAlarm, getAlarm, and runDurableObjectAlarm", async () => {
    const doApi = await loadDurableObjectApi();

    class AlarmDo extends doApi.DurableObject<Record<string, never>> {
      async alarm(): Promise<void> {
        await this.ctx.storage.put("fired", true);
      }
    }

    const ns = new doApi.NodeDurableObjectNamespace({
      name: "ALARM_DO",
      ctor: AlarmDo,
      getEnv: () => ({}),
    });
    namespaces.push(ns);

    const stub = ns.getByName("alarm-1");
    const targetTime = Date.now() + 60_000;

    await doApi.runInDurableObject(stub, async (_inst, state) => {
      await state.storage.setAlarm(targetTime);
      expect(await state.storage.getAlarm()).toBe(targetTime);
    });

    const ran = await doApi.runDurableObjectAlarm(stub);
    expect(ran).toBe(true);

    await doApi.runInDurableObject(stub, async (_inst, state) => {
      expect(await state.storage.get("fired")).toBe(true);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("T1-C4: blockConcurrencyWhile in constructor gates incoming RPC calls until complete", async () => {
    const doApi = await loadDurableObjectApi();

    class InitDo extends doApi.DurableObject<Record<string, never>> {
      ready = false;

      constructor(ctx: NodeDurableObjectState, env: Record<string, never>) {
        super(ctx, env);
        void ctx.blockConcurrencyWhile(async () => {
          await delay(30);
          this.ready = true;
        });
      }

      async getReady(): Promise<boolean> {
        return this.ready;
      }
    }

    const ns = new doApi.NodeDurableObjectNamespace({
      name: "INIT_DO",
      ctor: InitDo,
      getEnv: () => ({}),
    });
    namespaces.push(ns);

    const stub = ns.getByName("cold-1");
    expect(await stub.getReady()).toBe(true);
  });

  it("T1-C5: WebSocket hibernation API supports acceptWebSocket, tags, webSocketMessage, and webSocketClose", async () => {
    const { installGlobals } = await loadGlobalsApi();
    installGlobals();
    const g = workersGlobals();
    const { WebSocketPair } = await loadWebSocketsApi();
    const doApi = await loadDurableObjectApi();

    const closedRecords: Array<{ code: number; reason: string; wasClean: boolean }> = [];
    let closedResolve: (() => void) | undefined;
    const closedPromise = new Promise<void>((resolve) => {
      closedResolve = resolve;
    });

    class SocketDo extends doApi.DurableObject<Record<string, never>> {
      async fetch(_request: Request): Promise<Response> {
        const { 0: client, 1: server } = new WebSocketPair();
        this.ctx.acceptWebSocket(server, ["user-1", "s:sess-1"]);
        return new g.Response(null, { status: 101, webSocket: client });
      }

      async webSocketMessage(ws: NodeWebSocketLike, message: string | ArrayBuffer): Promise<void> {
        ws.send(`echo:${String(message)}`);
      }

      async webSocketClose(
        _ws: NodeWebSocketLike,
        code: number,
        reason: string,
        wasClean: boolean,
      ): Promise<void> {
        closedRecords.push({ code, reason, wasClean });
        closedResolve?.();
      }
    }

    const ns = new doApi.NodeDurableObjectNamespace({
      name: "SOCKET_DO",
      ctor: SocketDo,
      getEnv: () => ({}),
    });
    namespaces.push(ns);

    const stub = ns.getByName("room-1");
    const res = await stub.fetch("https://ember.test/socket", {
      headers: { Upgrade: "websocket" },
    });
    expect(res.status).toBe(101);
    const client = (res as unknown as { webSocket: NodeWebSocketLike | null }).webSocket;
    expect(client).not.toBeNull();
    client!.accept();

    await doApi.runInDurableObject(stub, (_inst, state) => {
      const tagged = state.getWebSockets("user-1");
      expect(tagged).toHaveLength(1);
      expect(state.getTags(tagged[0]!)).toEqual(["user-1", "s:sess-1"]);
    });

    const echoPromise = nextMessage(client!);
    client!.send("hello");
    expect((await echoPromise).data).toBe("echo:hello");

    client!.close(1000, "done");
    await closedPromise;

    expect(closedRecords).toEqual([{ code: 1000, reason: "done", wasClean: true }]);

    await doApi.runInDurableObject(stub, (_inst, state) => {
      expect(state.getWebSockets()).toEqual([]);
    });
  });

  it("T1-C6: evictDurableObject resets JS memory while preserving KV, alarms, WebSockets, tags, and attachments", async () => {
    const { installGlobals } = await loadGlobalsApi();
    installGlobals();
    const g = workersGlobals();
    const { WebSocketPair } = await loadWebSocketsApi();
    const doApi = await loadDurableObjectApi();

    let constructorCount = 0;

    class HibernateDo extends doApi.DurableObject<Record<string, never>> {
      mem = 0;

      constructor(ctx: NodeDurableObjectState, env: Record<string, never>) {
        super(ctx, env);
        constructorCount += 1;
      }

      async fetch(_request: Request): Promise<Response> {
        const { 0: client, 1: server } = new WebSocketPair();
        this.ctx.acceptWebSocket(server, ["member-1"]);
        server.serializeAttachment({ role: "member" });
        this.mem = 99;
        await this.ctx.storage.put("k", "v");
        await this.ctx.storage.setAlarm(Date.now() + 60_000);
        return new g.Response(null, { status: 101, webSocket: client });
      }

      async webSocketMessage(ws: NodeWebSocketLike, message: string | ArrayBuffer): Promise<void> {
        const att = ws.deserializeAttachment() as { role: string } | null;
        ws.send(JSON.stringify({ mem: this.mem, role: att?.role ?? null, msg: String(message) }));
      }
    }

    const ns = new doApi.NodeDurableObjectNamespace({
      name: "HIBERNATE_DO",
      ctor: HibernateDo,
      getEnv: () => ({}),
    });
    namespaces.push(ns);

    const stub = ns.getByName("hib-1");
    const res = await stub.fetch("https://ember.test/ws", { headers: { Upgrade: "websocket" } });
    const client = (res as unknown as { webSocket: NodeWebSocketLike }).webSocket;
    client.accept();
    expect(constructorCount).toBe(1);

    const alarmBefore = await doApi.runInDurableObject(stub, (_i, s) => s.storage.getAlarm());
    expect(alarmBefore).not.toBeNull();

    await doApi.evictDurableObject(stub);

    const replyPromise = nextMessage(client);
    client.send("wake");
    const reply = JSON.parse(String((await replyPromise).data)) as {
      mem: number;
      role: string | null;
      msg: string;
    };

    expect(constructorCount).toBe(2);
    expect(reply).toEqual({ mem: 0, role: "member", msg: "wake" });

    await doApi.runInDurableObject(stub, async (_inst, state) => {
      expect(await state.storage.get("k")).toBe("v");
      expect(await state.storage.getAlarm()).toBe(alarmBefore);
      const socks = state.getWebSockets("member-1");
      expect(socks).toHaveLength(1);
      expect(state.getTags(socks[0]!)).toEqual(["member-1"]);
      expect(socks[0]!.deserializeAttachment()).toEqual({ role: "member" });
    });

    client.close(1000, "done");
  });

  it("T1-C7: DurableObjectNamespace IDs (idFromName, idFromString, newUniqueId) and listDurableObjectIds track invoked DOs", async () => {
    const doApi = await loadDurableObjectApi();

    class IdDo extends doApi.DurableObject<Record<string, never>> {
      async ping(): Promise<string> {
        return this.ctx.id.toString();
      }
    }

    const ns = new doApi.NodeDurableObjectNamespace({
      name: "ID_DO",
      ctor: IdDo,
      getEnv: () => ({}),
    });
    namespaces.push(ns);

    const id1 = ns.idFromName("lobby");
    const id2 = ns.idFromName("lobby");
    const id3 = ns.idFromString(id1.toString());
    const u1 = ns.newUniqueId();
    const u2 = ns.newUniqueId();

    expect(id1.equals(id2)).toBe(true);
    expect(id1.equals(id3)).toBe(true);
    expect(id1.toString()).toBe(id3.toString());
    expect(u1.equals(u2)).toBe(false);

    await ns.get(id1).ping();
    await ns.get(u1).ping();

    const listed = await doApi.listDurableObjectIds(ns);
    const listedStrings = listed.map((id) => id.toString());
    expect(listedStrings).toContain(id1.toString());
    expect(listedStrings).toContain(u1.toString());
    expect(listedStrings).not.toContain(u2.toString());
  });

  it("T1-C8: standalone waitUntil and ctx.waitUntil execute background promises to completion", async () => {
    const doApi = await loadDurableObjectApi();
    const completed: string[] = [];

    class WaitDo extends doApi.DurableObject<Record<string, never>> {
      async startBackground(): Promise<string> {
        doApi.waitUntil(
          delay(20).then(() => {
            completed.push("standalone");
          }),
        );
        this.ctx.waitUntil(
          delay(20).then(() => {
            completed.push("ctx");
          }),
        );
        return "returned-immediately";
      }
    }

    const ns = new doApi.NodeDurableObjectNamespace({
      name: "WAIT_DO",
      ctor: WaitDo,
      getEnv: () => ({}),
    });
    namespaces.push(ns);

    const stub = ns.getByName("wait-1");
    expect(await stub.startBackground()).toBe("returned-immediately");

    await ns.drainWaitUntil();
    // Allow standalone waitUntil timer to settle as well if drained separately.
    if (!completed.includes("standalone")) {
      await delay(50);
    }

    expect(completed).toContain("ctx");
    expect(completed).toContain("standalone");
  });
});
