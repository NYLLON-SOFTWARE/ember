import { afterEach, describe, expect, it, vi } from "vitest";
import { WORKER_MIGRATIONS_DIR } from "../helpers/ember-fixtures.ts";
import {
  loadDbApi,
  loadDurableObjectApi,
  loadGlobalsApi,
  loadWebSocketsApi,
  workersGlobals,
  type LibsqlDbDriverHandle,
  type NodeDbDriver,
  type NodeDurableObjectNamespace,
  type NodeDurableObjectState,
  type NodeWebSocketLike,
} from "../helpers/node-host-api.ts";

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

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Tier 2 Area C: Durable Object Runtime Boundary & Corner Cases", () => {
  const namespaces: Array<NodeDurableObjectNamespace<object>> = [];
  const dbHandles: LibsqlDbDriverHandle[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (namespaces.length > 0) {
      const ns = namespaces.pop();
      if (ns) {
        await ns.disposeAll();
      }
    }
    while (dbHandles.length > 0) {
      const handle = dbHandles.pop();
      if (handle) {
        await handle.close();
      }
    }
    const { uninstallGlobals } = await loadGlobalsApi();
    uninstallGlobals();
  });

  it("T2-C1: DurableObjectState.storage structuredClones values on both write and read", async () => {
    const doApi = await loadDurableObjectApi();

    class CloneDo extends doApi.DurableObject<Record<string, never>> {}
    const ns = new doApi.NodeDurableObjectNamespace({
      name: "CLONE_DO",
      ctor: CloneDo,
      getEnv: () => ({}),
    });
    namespaces.push(ns);

    const stub = ns.getByName("clone-1");
    await doApi.runInDurableObject(stub, async (_inst, state) => {
      const src = { nested: { arr: [1, 2] } };
      await state.storage.put("k", src);
      src.nested.arr.push(3);

      const got = (await state.storage.get<{ nested: { arr: number[] } }>("k"))!;
      expect(got).toEqual({ nested: { arr: [1, 2] } });
      got.nested.arr.push(4);

      expect(await state.storage.get("k")).toEqual({ nested: { arr: [1, 2] } });
      expect((await state.storage.list()).get("k")).toEqual({ nested: { arr: [1, 2] } });
    });
  });

  it("T2-C2: storage.deleteAll() clears only that DO's KV, alarm, and local SQL without touching siblings or shared DB_DRIVER", async () => {
    const doApi = await loadDurableObjectApi();
    const dbApi = await loadDbApi();
    const migrations = await dbApi.readMigrationsFromDir(WORKER_MIGRATIONS_DIR);
    const dbHandle = await dbApi.createLibsqlDbDriver({
      url: ":memory:",
      migrations,
      autoMigrate: true,
    });
    dbHandles.push(dbHandle);

    interface ScopedEnv {
      DB_DRIVER: NodeDbDriver;
    }

    class ScopedDo extends doApi.DurableObject<ScopedEnv> {}

    const ns = new doApi.NodeDurableObjectNamespace<ScopedEnv, ScopedDo>({
      name: "SCOPED_DO",
      ctor: ScopedDo,
      getEnv: () => ({ DB_DRIVER: dbHandle.driver }),
      createSqlStorage: () => dbApi.createSyncSqlStorage(),
    });
    namespaces.push(ns);

    const roomA = ns.getByName("roomA");
    const roomB = ns.getByName("roomB");

    await doApi.runInDurableObject(roomA, async (inst, state) => {
      await state.storage.put("x", 1);
      await state.storage.setAlarm(Date.now() + 60_000);
      state.storage.sql.exec("CREATE TABLE local_notes (id TEXT PRIMARY KEY)");
      state.storage.sql.exec("INSERT INTO local_notes (id) VALUES (?)", "n1");
      await inst.env.DB_DRIVER.open("room").run(
        `INSERT INTO messages (id, room_id, client_message_id, creator_id, creator_name, body, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        "m-shared",
        "roomA",
        "c1",
        "u1",
        "Ada",
        "<p>keep</p>",
        "2026-12-05T00:00:00Z",
        "2026-12-05T00:00:00Z",
      );
    });

    await doApi.runInDurableObject(roomB, async (_inst, state) => {
      await state.storage.put("y", 2);
    });

    await doApi.runInDurableObject(roomA, async (_inst, state) => {
      await state.storage.deleteAll();
      expect(await state.storage.get("x")).toBeUndefined();
      expect(await state.storage.getAlarm()).toBeNull();
      const localTables = state.storage.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*'")
        .toArray();
      expect(localTables).toEqual([]);
    });

    await doApi.runInDurableObject(roomB, async (_inst, state) => {
      expect(await state.storage.get("y")).toBe(2);
    });

    const sharedRows = await dbHandle.driver
      .open("room")
      .all<{ id: string }>("SELECT id FROM messages WHERE id = ?", "m-shared");
    expect(sharedRows).toEqual([{ id: "m-shared" }]);
  });

  it("T2-C3: alarms handle no-alarm, overwrite, deleteAlarm, past timestamps, and Date objects", async () => {
    const doApi = await loadDurableObjectApi();
    let fired = 0;

    class AlarmEdgeDo extends doApi.DurableObject<Record<string, never>> {
      async alarm(): Promise<void> {
        fired += 1;
      }
    }

    const ns = new doApi.NodeDurableObjectNamespace({
      name: "ALARM_EDGE",
      ctor: AlarmEdgeDo,
      getEnv: () => ({}),
    });
    namespaces.push(ns);

    const stub = ns.getByName("edge-1");

    // (a) No alarm scheduled -> returns false.
    expect(await doApi.runDurableObjectAlarm(stub)).toBe(false);

    // (b) Overwrite replaces previous alarm timestamp.
    const t1 = Date.now() + 30_000;
    const t2 = Date.now() + 90_000;
    await doApi.runInDurableObject(stub, async (_i, state) => {
      await state.storage.setAlarm(t1);
      await state.storage.setAlarm(t2);
      expect(await state.storage.getAlarm()).toBe(t2);

      // (c) deleteAlarm clears alarm cleanly.
      await state.storage.deleteAlarm();
      expect(await state.storage.getAlarm()).toBeNull();
    });
    expect(await doApi.runDurableObjectAlarm(stub)).toBe(false);

    // (d) Past timestamp accepted & Date object normalized to epoch number.
    const past = Date.now() - 60_000;
    await doApi.runInDurableObject(stub, async (_i, state) => {
      await state.storage.setAlarm(past);
      expect(await state.storage.getAlarm()).toBe(past);
    });
    expect(await doApi.runDurableObjectAlarm(stub)).toBe(true);
    expect(fired).toBe(1);

    const futureDate = new Date(Date.now() + 60_000);
    await doApi.runInDurableObject(stub, async (_i, state) => {
      await state.storage.setAlarm(futureDate);
      const stored = await state.storage.getAlarm();
      expect(typeof stored).toBe("number");
      expect(stored).toBe(futureDate.getTime());
    });
  });

  it("T2-C4: alarm() sees cleared getAlarm(), preserves self-rescheduled alarm, and recovers after throw", async () => {
    const doApi = await loadDurableObjectApi();
    const nextTime = Date.now() + 120_000;
    let alarmSeenDuringRun: number | null | undefined;
    let runs = 0;

    class RescheduleDo extends doApi.DurableObject<Record<string, never>> {
      async alarm(): Promise<void> {
        runs += 1;
        alarmSeenDuringRun = await this.ctx.storage.getAlarm();
        if (runs === 1) {
          await this.ctx.storage.setAlarm(nextTime);
        }
      }
    }

    const ns1 = new doApi.NodeDurableObjectNamespace({
      name: "RESCHEDULE_DO",
      ctor: RescheduleDo,
      getEnv: () => ({}),
    });
    namespaces.push(ns1);

    const stub1 = ns1.getByName("resched-1");
    await doApi.runInDurableObject(stub1, (_i, s) => s.storage.setAlarm(Date.now() + 60_000));
    expect(await doApi.runDurableObjectAlarm(stub1)).toBe(true);
    expect(alarmSeenDuringRun).toBeNull();
    expect(await doApi.runInDurableObject(stub1, (_i, s) => s.storage.getAlarm())).toBe(nextTime);

    class ThrowingAlarmDo extends doApi.DurableObject<Record<string, never>> {
      async alarm(): Promise<void> {
        throw new Error("transient");
      }

      async healthy(): Promise<string> {
        return "ok";
      }
    }

    const ns2 = new doApi.NodeDurableObjectNamespace({
      name: "THROW_ALARM_DO",
      ctor: ThrowingAlarmDo,
      getEnv: () => ({}),
    });
    namespaces.push(ns2);

    const stub2 = ns2.getByName("throw-1");
    await doApi.runInDurableObject(stub2, (_i, s) => s.storage.setAlarm(Date.now() + 60_000));
    await expect(doApi.runDurableObjectAlarm(stub2)).rejects.toThrow("transient");
    expect(await doApi.runInDurableObject(stub2, (_i, s) => s.storage.getAlarm())).toBeNull();
    expect(await stub2.healthy()).toBe("ok");
  });

  it("T2-C5: chained blockConcurrencyWhile allows outbound DO RPC without deadlocking while serializing incoming calls", async () => {
    const doApi = await loadDurableObjectApi();
    const order: string[] = [];
    const gate = deferred<void>();

    class TargetRoomDo extends doApi.DurableObject<Record<string, never>> {
      async ping(): Promise<string> {
        order.push("outbound-room-ping");
        return "pong";
      }
    }

    interface ChainEnv {
      ROOMS: NodeDurableObjectNamespace<TargetRoomDo>;
    }

    class WorkspaceLikeDo extends doApi.DurableObject<ChainEnv> {
      constructor(ctx: NodeDurableObjectState, env: ChainEnv) {
        super(ctx, env);
        void ctx.blockConcurrencyWhile(async () => {
          order.push("block-1");
        });
        void ctx.blockConcurrencyWhile(async () => {
          const reply = await env.ROOMS.getByName("room1").ping();
          expect(reply).toBe("pong");
          await gate.promise;
          order.push("init-done");
        });
      }

      async call(tag: string): Promise<string> {
        order.push(`rpc:${tag}`);
        return tag;
      }
    }

    const roomsNs = new doApi.NodeDurableObjectNamespace({
      name: "ROOMS",
      ctor: TargetRoomDo,
      getEnv: () => ({}),
    });
    const workspaceNs = new doApi.NodeDurableObjectNamespace<ChainEnv, WorkspaceLikeDo>({
      name: "WORKSPACE",
      ctor: WorkspaceLikeDo,
      getEnv: () => ({ ROOMS: roomsNs }),
    });
    namespaces.push(workspaceNs, roomsNs);

    const stub = workspaceNs.getByName("main");
    const c1 = stub.call("first");
    const c2 = stub.call("second");

    // Wait briefly so constructor reaches gate after completing outbound RPC.
    await new Promise((r) => setTimeout(r, 30));
    expect(order).toEqual(["block-1", "outbound-room-ping"]);

    gate.resolve();
    expect(await Promise.all([c1, c2])).toEqual(["first", "second"]);
    expect(order.indexOf("init-done")).toBeGreaterThan(-1);
    expect(order.indexOf("rpc:first")).toBeGreaterThan(order.indexOf("init-done"));
    expect(order.indexOf("rpc:second")).toBeGreaterThan(order.indexOf("init-done"));
  });

  it("T2-C6: concurrent RPC and fetch to the SAME DO resolve immediately while alarm() is suspended mid-await", async () => {
    const doApi = await loadDurableObjectApi();
    const alarmStarted = deferred<void>();
    const gate = deferred<void>();

    class ConcurrentAlarmDo extends doApi.DurableObject<Record<string, never>> {
      value = 0;

      async alarm(): Promise<void> {
        alarmStarted.resolve();
        await gate.promise;
      }

      async updateValue(next: number): Promise<number> {
        this.value = next;
        return this.value;
      }

      async fetch(_request: Request): Promise<Response> {
        return new Response(`val=${this.value}`, { status: 200 });
      }
    }

    const ns = new doApi.NodeDurableObjectNamespace({
      name: "CONCURRENT_ALARM",
      ctor: ConcurrentAlarmDo,
      getEnv: () => ({}),
    });
    namespaces.push(ns);

    const stub = ns.getByName("same-do");
    await doApi.runInDurableObject(stub, (_i, s) => s.storage.setAlarm(Date.now() + 60_000));

    const alarmPromise = doApi.runDurableObjectAlarm(stub);
    await alarmStarted.promise;

    // While alarm() is paused at `await gate.promise`, both RPC and fetch MUST complete promptly.
    expect(await stub.updateValue(42)).toBe(42);
    const res = await stub.fetch("https://ember.test/check");
    expect(await res.text()).toBe("val=42");

    gate.resolve();
    expect(await alarmPromise).toBe(true);
  });

  it("T2-C7: getTags preserves exact tag order, getWebSockets preserves insertion order, and webSocketClose still sees tags & attachment", async () => {
    const { installGlobals } = await loadGlobalsApi();
    installGlobals();
    const g = workersGlobals();
    const { WebSocketPair } = await loadWebSocketsApi();
    const doApi = await loadDurableObjectApi();

    let closeSnapshot: { tags: string[]; attachment: unknown } | null = null;
    const closeDone = deferred<void>();

    class TagOrderDo extends doApi.DurableObject<Record<string, never>> {
      async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url);
        const tags = (url.searchParams.get("tags") ?? "").split(",").filter(Boolean);
        const att = url.searchParams.get("att");
        const { 0: client, 1: server } = new WebSocketPair();
        this.ctx.acceptWebSocket(server, tags);
        if (att) {
          server.serializeAttachment(JSON.parse(att));
        }
        return new g.Response(null, { status: 101, webSocket: client });
      }

      async webSocketClose(ws: NodeWebSocketLike): Promise<void> {
        closeSnapshot = {
          tags: this.ctx.getTags(ws),
          attachment: ws.deserializeAttachment(),
        };
        closeDone.resolve();
      }
    }

    const ns = new doApi.NodeDurableObjectNamespace({
      name: "TAG_ORDER",
      ctor: TagOrderDo,
      getEnv: () => ({}),
    });
    namespaces.push(ns);

    const stub = ns.getByName("tags-1");
    const open = async (tags: string[], att?: unknown) => {
      const q = new URLSearchParams({ tags: tags.join(",") });
      if (att !== undefined) {
        q.set("att", JSON.stringify(att));
      }
      const res = await stub.fetch(`https://ember.test/ws?${q.toString()}`, {
        headers: { Upgrade: "websocket" },
      });
      const ws = (res as unknown as { webSocket: NodeWebSocketLike }).webSocket;
      ws.accept();
      return ws;
    };

    const c1 = await open(["u-alice", "s:1", "notifying"], { n: 1 });
    const c2 = await open(["u-bob", "s:2"], { n: 2 });
    const c3 = await open(["u-alice", "s:3"], { n: 3 });

    await doApi.runInDurableObject(stub, (_inst, state) => {
      const all = state.getWebSockets();
      expect(all).toHaveLength(3);
      expect(all.map((ws) => (ws.deserializeAttachment() as { n: number }).n)).toEqual([1, 2, 3]);
      expect(state.getTags(all[0]!)).toEqual(["u-alice", "s:1", "notifying"]);

      const alice = state.getWebSockets("u-alice");
      expect(alice.map((ws) => (ws.deserializeAttachment() as { n: number }).n)).toEqual([1, 3]);
    });

    c1.close(1000, "bye");
    await closeDone.promise;

    expect(closeSnapshot).toEqual({
      tags: ["u-alice", "s:1", "notifying"],
      attachment: { n: 1 },
    });

    c2.close(1000, "bye");
    c3.close(1000, "bye");
  });

  it("T2-C8: WebSocket auto-response matches exact string, respects fake Date.now(), and forwards non-matching/binary frames", async () => {
    const { installGlobals } = await loadGlobalsApi();
    installGlobals();
    const g = workersGlobals();
    const { WebSocketPair } = await loadWebSocketsApi();
    const doApi = await loadDurableObjectApi();

    const receivedInHandler: Array<string | number[]> = [];
    let msgDeferred = deferred<void>();

    class AutoRespDo extends doApi.DurableObject<Record<string, never>> {
      constructor(ctx: NodeDurableObjectState, env: Record<string, never>) {
        super(ctx, env);
        ctx.setWebSocketAutoResponse(
          new g.WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'),
        );
      }

      async fetch(_request: Request): Promise<Response> {
        const { 0: client, 1: server } = new WebSocketPair();
        this.ctx.acceptWebSocket(server, ["u1"]);
        return new g.Response(null, { status: 101, webSocket: client });
      }

      async webSocketMessage(_ws: NodeWebSocketLike, message: string | ArrayBuffer): Promise<void> {
        receivedInHandler.push(
          typeof message === "string" ? message : Array.from(new Uint8Array(message)),
        );
        msgDeferred.resolve();
      }
    }

    const ns = new doApi.NodeDurableObjectNamespace({
      name: "AUTO_RESP",
      ctor: AutoRespDo,
      getEnv: () => ({}),
    });
    namespaces.push(ns);

    const stub = ns.getByName("ar-1");
    const res = await stub.fetch("https://ember.test/ws", { headers: { Upgrade: "websocket" } });
    const client = (res as unknown as { webSocket: NodeWebSocketLike }).webSocket;
    client.accept();

    // (a) Initial timestamp is null and getWebSocketAutoResponse returns the configured pair.
    await doApi.runInDurableObject(stub, (_i, state) => {
      const pair = state.getWebSocketAutoResponse();
      expect(pair?.request).toBe('{"type":"ping"}');
      expect(pair?.response).toBe('{"type":"pong"}');
      const serverWs = state.getWebSockets()[0]!;
      expect(state.getWebSocketAutoResponseTimestamp(serverWs)).toBeNull();
    });

    // (b) Non-matching text and binary frames invoke webSocketMessage and keep timestamp null.
    client.send('{"type":"ping","nonce":"x"}');
    await msgDeferred.promise;

    msgDeferred = deferred<void>();
    client.send(new Uint8Array([1, 2]));
    await msgDeferred.promise;

    expect(receivedInHandler).toEqual(['{"type":"ping","nonce":"x"}', [1, 2]]);
    await doApi.runInDurableObject(stub, (_i, state) => {
      expect(state.getWebSocketAutoResponseTimestamp(state.getWebSockets()[0]!)).toBeNull();
    });

    // (c) Exact match under fake Date replies '{"type":"pong"}' without waking webSocketMessage.
    vi.useFakeTimers({ toFake: ["Date"], now: 1_765_000_000_000 });
    const pongPromise = nextMessage(client);
    client.send('{"type":"ping"}');
    expect((await pongPromise).data).toBe('{"type":"pong"}');

    expect(receivedInHandler).toHaveLength(2);
    await doApi.runInDurableObject(stub, (_i, state) => {
      const ts = state.getWebSocketAutoResponseTimestamp(state.getWebSockets()[0]!);
      expect(ts).toBeInstanceOf(Date);
      expect(ts?.getTime()).toBe(1_765_000_000_000);
    });

    client.close(1000, "done");
  });

  it("T2-C9: auto-response replies while DO is evicted without constructing DO, and timestamp persists on later wake", async () => {
    const { installGlobals } = await loadGlobalsApi();
    installGlobals();
    const g = workersGlobals();
    const { WebSocketPair } = await loadWebSocketsApi();
    const doApi = await loadDurableObjectApi();

    let constructions = 0;
    const wokeMessages: string[] = [];
    const wokeDone = deferred<void>();

    class EvictAutoRespDo extends doApi.DurableObject<Record<string, never>> {
      constructor(ctx: NodeDurableObjectState, env: Record<string, never>) {
        super(ctx, env);
        constructions += 1;
        ctx.setWebSocketAutoResponse(
          new g.WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'),
        );
      }

      async fetch(_request: Request): Promise<Response> {
        const { 0: client, 1: server } = new WebSocketPair();
        this.ctx.acceptWebSocket(server, ["u1"]);
        return new g.Response(null, { status: 101, webSocket: client });
      }

      async webSocketMessage(_ws: NodeWebSocketLike, message: string | ArrayBuffer): Promise<void> {
        wokeMessages.push(String(message));
        wokeDone.resolve();
      }
    }

    const ns = new doApi.NodeDurableObjectNamespace({
      name: "EVICT_AR",
      ctor: EvictAutoRespDo,
      getEnv: () => ({}),
    });
    namespaces.push(ns);

    const stub = ns.getByName("evict-ar-1");
    const res = await stub.fetch("https://ember.test/ws", { headers: { Upgrade: "websocket" } });
    const client = (res as unknown as { webSocket: NodeWebSocketLike }).webSocket;
    client.accept();
    expect(constructions).toBe(1);

    await doApi.evictDurableObject(stub);

    // Ping while evicted MUST reply pong without constructing a new DO instance.
    const beforePing = Date.now();
    const pongPromise = nextMessage(client);
    client.send('{"type":"ping"}');
    expect((await pongPromise).data).toBe('{"type":"pong"}');
    expect(constructions).toBe(1);

    // Non-matching message wakes DO and sees the timestamp recorded while evicted.
    client.send('{"type":"hello"}');
    await wokeDone.promise;
    expect(constructions).toBe(2);
    expect(wokeMessages).toEqual(['{"type":"hello"}']);

    await doApi.runInDurableObject(stub, (_i, state) => {
      const ts = state.getWebSocketAutoResponseTimestamp(state.getWebSockets()[0]!);
      expect(ts).toBeInstanceOf(Date);
      expect(ts!.getTime()).toBeGreaterThanOrEqual(beforePing);
    });

    client.close(1000, "done");
  });

  it("T2-C10: DurableObjectNamespace RPC proxy Promisifies synchronous methods and converts sync throws to rejections", async () => {
    const doApi = await loadDurableObjectApi();

    class SyncRpcDo extends doApi.DurableObject<Record<string, never>> {
      probes = new Map<string, string>();
      emailsSent = 0;

      expectProbe(key: string, value: string): void {
        this.probes.set(key, value);
      }

      takeProbe(key: string): string | null {
        const value = this.probes.get(key) ?? null;
        this.probes.delete(key);
        return value;
      }

      emailJoinLink(): void {
        this.emailsSent += 1;
      }

      failSync(): void {
        throw new Error("boom");
      }
    }

    const ns = new doApi.NodeDurableObjectNamespace({
      name: "SYNC_RPC",
      ctor: SyncRpcDo,
      getEnv: () => ({}),
    });
    namespaces.push(ns);

    const stub = ns.getByName("sync-1");

    const p1 = stub.expectProbe("p", "ans");
    expect(typeof p1.then).toBe("function");
    expect(await p1).toBeUndefined();

    const p2 = stub.takeProbe("p");
    expect(typeof p2.then).toBe("function");
    expect(await p2).toBe("ans");

    expect(await stub.takeProbe("p")).toBeNull();
    expect(await stub.emailJoinLink()).toBeUndefined();

    // Sync throw inside RPC MUST return a rejected Promise rather than throwing synchronously.
    let failPromise: Promise<void> | undefined;
    expect(() => {
      failPromise = stub.failSync();
    }).not.toThrow();
    expect(typeof failPromise?.catch).toBe("function");
    await expect(failPromise).rejects.toThrow("boom");
  });

  it("T2-C11: RPC proxy passes Request/Response through intact while structured-cloning plain arguments", async () => {
    const doApi = await loadDurableObjectApi();

    class PassthroughDo extends doApi.DurableObject<Record<string, never>> {
      async answer(req: Request, meta: { tags: string[] }): Promise<Response> {
        const body = await req.text();
        meta.tags.push("inside");
        return new Response(`echo:${body}`, {
          status: 201,
          headers: { "X-DO": "ok" },
        });
      }
    }

    const ns = new doApi.NodeDurableObjectNamespace({
      name: "PASSTHROUGH",
      ctor: PassthroughDo,
      getEnv: () => ({}),
    });
    namespaces.push(ns);

    const stub = ns.getByName("mcp-1");
    const callerMeta = { tags: ["caller"] };
    const req = new Request("https://ember.test/mcp", { method: "POST", body: "hi" });
    const res = await stub.answer(req, callerMeta);

    expect(res instanceof Response).toBe(true);
    expect(res.status).toBe(201);
    expect(res.headers.get("x-do")).toBe("ok");
    expect(await res.text()).toBe("echo:hi");
    expect(callerMeta.tags).toEqual(["caller"]);
  });

  it("T2-C12: idFromString rejects invalid hex strings, and listDurableObjectIds lazily tracks only invoked DOs", async () => {
    const doApi = await loadDurableObjectApi();

    class LazyDo extends doApi.DurableObject<Record<string, never>> {
      async ping(): Promise<string> {
        return "ok";
      }
    }

    const ns = new doApi.NodeDurableObjectNamespace({
      name: "LAZY_DO",
      ctor: LazyDo,
      getEnv: () => ({}),
    });
    namespaces.push(ns);

    // (a) Invalid idFromString inputs throw.
    expect(() => ns.idFromString("")).toThrow();
    expect(() => ns.idFromString("not-hex!")).toThrow();
    expect(() => ns.idFromString("abc")).toThrow();

    // (b) Creating IDs and stubs without invoking does NOT register them.
    ns.idFromName("r1");
    ns.get(ns.idFromName("r2"));
    const r3Stub = ns.getByName("r3");
    expect(await doApi.listDurableObjectIds(ns)).toEqual([]);

    // (c) Invoking r3 registers ONLY r3.
    expect(await r3Stub.ping()).toBe("ok");
    const ids = await doApi.listDurableObjectIds(ns);
    expect(ids).toHaveLength(1);
    expect(ids[0]?.toString()).toBe(r3Stub.id.toString());
  });

  it("T2-C13: rejecting promises in standalone waitUntil and ctx.waitUntil never trigger unhandledRejection", async () => {
    const doApi = await loadDurableObjectApi();

    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", listener);

    try {
      class BgRejectDo extends doApi.DurableObject<Record<string, never>> {
        async trigger(): Promise<string> {
          doApi.waitUntil(Promise.reject(new Error("standalone-bg-fail")));
          this.ctx.waitUntil(Promise.reject(new Error("ctx-bg-fail")));
          return "foreground-ok";
        }
      }

      const ns = new doApi.NodeDurableObjectNamespace({
        name: "BG_REJECT",
        ctor: BgRejectDo,
        getEnv: () => ({}),
      });
      namespaces.push(ns);

      expect(await ns.getByName("bg-1").trigger()).toBe("foreground-ok");
      await ns.drainWaitUntil();
      await new Promise((r) => setTimeout(r, 30));
      await ns.disposeAll();
      namespaces.pop();

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });
});
