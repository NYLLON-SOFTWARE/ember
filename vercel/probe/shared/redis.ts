import Redis from "ioredis";
import type { RelayInMessage, RelayOutMessage } from "./protocol.js";

export const STREAM_IN = "probe:in";
export const streamOutOf = (gatewayId: string) => `probe:out:${gatewayId}`;
export const GATEWAY_HB_KEY = "probe:gw:hb";
export const HOST_STATUS_KEY = "probe:host:status";
export const QUEUE_REPLY_PREFIX = "probe:qreply:";

export interface GatewayHeartbeat {
  gatewayId: string;
  deploymentId: string;
  region: string;
  bootAt: number;
  activeSockets: number;
  lastSeenAt: number;
}

export interface HostStatus {
  holder: string;
  generation: number;
  deploymentId: string;
  bootAt: number;
  acquiredAt: number;
  lastSeenAt: number;
  sigtermAt?: number;
  drainMs?: number;
  processedFrames: number;
  leaseRenewMs: number;
}

export interface RelayTransport {
  publishIn(msg: RelayInMessage): Promise<string>;
  publishOut(gatewayId: string, msg: RelayOutMessage): Promise<string>;
  consumeIn(signal: AbortSignal, onMessage: (msg: RelayInMessage, streamId: string) => Promise<void> | void): Promise<void>;
  consumeOut(gatewayId: string, signal: AbortSignal, onMessage: (msg: RelayOutMessage, streamId: string) => Promise<void> | void): Promise<void>;
  setGatewayHeartbeat(hb: GatewayHeartbeat): Promise<void>;
  getGatewayHeartbeats(): Promise<GatewayHeartbeat[]>;
  setHostStatus(status: HostStatus): Promise<void>;
  getHostStatus(): Promise<HostStatus | null>;
  setQueueReply(id: string, payload: Record<string, unknown>, ttlSec?: number): Promise<void>;
  waitQueueReply(id: string, timeoutMs: number): Promise<Record<string, unknown> | null>;
  close(): Promise<void>;
}

const STREAM_MAXLEN = 20_000;
const BLOCK_MS = 2_000;

function createRedisConnection(url: string, label: string): Redis {
  const client = new Redis(url, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    keepAlive: 15_000,
    retryStrategy(times) {
      return Math.min(2_000, 100 * times);
    },
  });
  client.on("error", (error) => {
    console.error(`[redis:${label}] error:`, error.message);
  });
  return client;
}

function parseStreamPayload<T>(fields: string[]): T | null {
  for (let i = 0; i < fields.length - 1; i += 2) {
    if (fields[i] === "p" && fields[i + 1]) {
      try {
        return JSON.parse(fields[i + 1]!) as T;
      } catch {
        return null;
      }
    }
  }
  return null;
}

export class RedisStreamsRelay implements RelayTransport {
  private readonly pub: Redis;
  private readonly subs = new Set<Redis>();

  constructor(private readonly redisUrl: string) {
    this.pub = createRedisConnection(redisUrl, "pub");
  }

  async publishIn(msg: RelayInMessage): Promise<string> {
    const id = await this.pub.xadd(STREAM_IN, "MAXLEN", "~", STREAM_MAXLEN, "*", "p", JSON.stringify(msg));
    return String(id);
  }

  async publishOut(gatewayId: string, msg: RelayOutMessage): Promise<string> {
    const key = streamOutOf(gatewayId);
    const id = await this.pub.xadd(key, "MAXLEN", "~", STREAM_MAXLEN, "*", "p", JSON.stringify(msg));
    void this.pub.expire(key, 3600).catch(() => {});
    return String(id);
  }

  async consumeIn(signal: AbortSignal, onMessage: (msg: RelayInMessage, streamId: string) => Promise<void> | void): Promise<void> {
    await this.consumeStream<RelayInMessage>(STREAM_IN, "$", signal, onMessage);
  }

  async consumeOut(
    gatewayId: string,
    signal: AbortSignal,
    onMessage: (msg: RelayOutMessage, streamId: string) => Promise<void> | void,
  ): Promise<void> {
    // Each gatewayId has a fresh random UUID, so its output stream starts empty; reading from "0-0"
    // guarantees replies published while the reader connects are never missed.
    await this.consumeStream<RelayOutMessage>(streamOutOf(gatewayId), "0-0", signal, onMessage);
  }

  private async resolveTailCursor(sub: Redis, streamKey: string): Promise<string> {
    const latest = (await sub.xrevrange(streamKey, "+", "-", "COUNT", 1)) as [string, string[]][] | null;
    return latest && latest.length > 0 ? latest[0]![0] : "0-0";
  }

  private async consumeStream<T>(
    streamKey: string,
    startId: string,
    signal: AbortSignal,
    onMessage: (msg: T, streamId: string) => Promise<void> | void,
  ): Promise<void> {
    const sub = createRedisConnection(this.redisUrl, `sub:${streamKey}`);
    this.subs.add(sub);
    // Resolve "$" once to a concrete stream ID before blocking reads; passing "$" repeatedly across
    // empty XREAD timeouts would skip messages written between calls.
    let cursor: string | null = startId === "$" ? null : startId;

    const onAbort = () => {
      sub.disconnect();
    };
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      while (!signal.aborted) {
        try {
          if (cursor === null) {
            cursor = await this.resolveTailCursor(sub, streamKey);
          }
          const reply = (await sub.xread("COUNT", 64, "BLOCK", BLOCK_MS, "STREAMS", streamKey, cursor)) as
            | [string, [string, string[]][]][]
            | null;
          if (!reply) continue;
          for (const [, entries] of reply) {
            for (const [id, fields] of entries) {
              cursor = id;
              const parsed = parseStreamPayload<T>(fields);
              if (parsed) await onMessage(parsed, id);
            }
          }
        } catch (error) {
          if (signal.aborted) break;
          console.error(`[redis:xread:${streamKey}] retrying:`, error instanceof Error ? error.message : String(error));
          await new Promise((r) => setTimeout(r, 250));
        }
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      this.subs.delete(sub);
      sub.disconnect();
    }
  }

  async setGatewayHeartbeat(hb: GatewayHeartbeat): Promise<void> {
    await this.pub.hset(GATEWAY_HB_KEY, hb.gatewayId, JSON.stringify(hb));
    await this.pub.expire(GATEWAY_HB_KEY, 3600);
  }

  async getGatewayHeartbeats(): Promise<GatewayHeartbeat[]> {
    const all = await this.pub.hgetall(GATEWAY_HB_KEY);
    const out: GatewayHeartbeat[] = [];
    for (const raw of Object.values(all)) {
      try {
        out.push(JSON.parse(raw) as GatewayHeartbeat);
      } catch {
        // ignore malformed entry
      }
    }
    return out.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  async setHostStatus(status: HostStatus): Promise<void> {
    await this.pub.set(HOST_STATUS_KEY, JSON.stringify(status), "EX", 3600);
  }

  async getHostStatus(): Promise<HostStatus | null> {
    const raw = await this.pub.get(HOST_STATUS_KEY);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as HostStatus;
    } catch {
      return null;
    }
  }

  async setQueueReply(id: string, payload: Record<string, unknown>, ttlSec = 120): Promise<void> {
    await this.pub.set(`${QUEUE_REPLY_PREFIX}${id}`, JSON.stringify(payload), "EX", ttlSec);
  }

  async waitQueueReply(id: string, timeoutMs: number): Promise<Record<string, unknown> | null> {
    const key = `${QUEUE_REPLY_PREFIX}${id}`;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const raw = await this.pub.get(key);
      if (raw) {
        void this.pub.del(key).catch(() => {});
        try {
          return JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return null;
        }
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    return null;
  }

  async close(): Promise<void> {
    for (const sub of this.subs) sub.disconnect();
    this.subs.clear();
    await this.pub.quit().catch(() => this.pub.disconnect());
  }
}

/** In-memory RelayTransport for local unit and handover verification tests. */
export class InMemoryRelay implements RelayTransport {
  private seq = 0;
  private inListeners = new Set<(msg: RelayInMessage, id: string) => Promise<void> | void>();
  private outListeners = new Map<string, Set<(msg: RelayOutMessage, id: string) => Promise<void> | void>>();
  private gateways = new Map<string, GatewayHeartbeat>();
  private hostStatus: HostStatus | null = null;
  private queueReplies = new Map<string, Record<string, unknown>>();

  async publishIn(msg: RelayInMessage): Promise<string> {
    const id = `${Date.now()}-${++this.seq}`;
    const copy = structuredClone(msg);
    queueMicrotask(() => {
      for (const listener of this.inListeners) void listener(copy, id);
    });
    return id;
  }

  async publishOut(gatewayId: string, msg: RelayOutMessage): Promise<string> {
    const id = `${Date.now()}-${++this.seq}`;
    const copy = structuredClone(msg);
    queueMicrotask(() => {
      const listeners = this.outListeners.get(gatewayId);
      if (!listeners) return;
      for (const listener of listeners) void listener(copy, id);
    });
    return id;
  }

  async consumeIn(signal: AbortSignal, onMessage: (msg: RelayInMessage, streamId: string) => Promise<void> | void): Promise<void> {
    this.inListeners.add(onMessage);
    await new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    this.inListeners.delete(onMessage);
  }

  async consumeOut(
    gatewayId: string,
    signal: AbortSignal,
    onMessage: (msg: RelayOutMessage, streamId: string) => Promise<void> | void,
  ): Promise<void> {
    let set = this.outListeners.get(gatewayId);
    if (!set) {
      set = new Set();
      this.outListeners.set(gatewayId, set);
    }
    set.add(onMessage);
    await new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    set.delete(onMessage);
  }

  async setGatewayHeartbeat(hb: GatewayHeartbeat): Promise<void> {
    this.gateways.set(hb.gatewayId, hb);
  }

  async getGatewayHeartbeats(): Promise<GatewayHeartbeat[]> {
    return [...this.gateways.values()];
  }

  async setHostStatus(status: HostStatus): Promise<void> {
    this.hostStatus = status;
  }

  async getHostStatus(): Promise<HostStatus | null> {
    return this.hostStatus;
  }

  async setQueueReply(id: string, payload: Record<string, unknown>): Promise<void> {
    this.queueReplies.set(id, payload);
  }

  async waitQueueReply(id: string, timeoutMs: number): Promise<Record<string, unknown> | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.queueReplies.get(id);
      if (found) {
        this.queueReplies.delete(id);
        return found;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    return null;
  }

  async close(): Promise<void> {
    this.inListeners.clear();
    this.outListeners.clear();
  }
}
