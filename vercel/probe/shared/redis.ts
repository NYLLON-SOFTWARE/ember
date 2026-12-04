import Redis from "ioredis";
import type { RelayInMessage, RelayOutMessage } from "./protocol.js";

export const STREAM_IN = "probe:{in}";
export const streamOutOf = (gatewayId: string) => `probe:{out:${gatewayId}}`;
const pubsubOf = (streamKey: string) => `${streamKey}:ps`;
const seqKeyOf = (streamKey: string) => `${streamKey}:seq`;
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

/**
 * Atomically appends to the durable Redis Stream with a monotonic sequence number AND
 * publishes the payload on Pub/Sub in one RTT. Avoids Upstash's ~16-50ms XREAD BLOCK
 * internal polling penalty (~1.6ms Pub/Sub wakeup) while preserving full Streams replay.
 */
const PUBLISH_STREAM_LUA = `
local seq = redis.call('INCR', KEYS[3])
local id = redis.call('XADD', KEYS[1], 'MAXLEN', '~', ARGV[1], '*', 's', tostring(seq), 'p', ARGV[2])
local ttl = tonumber(ARGV[3])
if ttl and ttl > 0 then
  redis.call('EXPIRE', KEYS[1], ttl)
  redis.call('EXPIRE', KEYS[3], ttl)
end
redis.call('PUBLISH', KEYS[2], tostring(seq) .. '\\t' .. id .. '\\t' .. ARGV[2])
return id
`;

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

function parseStreamEntry<T>(fields: string[]): { seq: number; payload: T } | null {
  let seq = 0;
  let raw: string | null = null;
  for (let i = 0; i < fields.length - 1; i += 2) {
    if (fields[i] === "s" && fields[i + 1]) seq = Number(fields[i + 1]);
    if (fields[i] === "p" && fields[i + 1]) raw = fields[i + 1]!;
  }
  if (!raw) return null;
  try {
    return { seq, payload: JSON.parse(raw) as T };
  } catch {
    return null;
  }
}

function parsePubSubFrame<T>(message: string): { seq: number; id: string; payload: T } | null {
  const tab1 = message.indexOf("\t");
  if (tab1 <= 0) return null;
  const tab2 = message.indexOf("\t", tab1 + 1);
  if (tab2 <= tab1 + 1) return null;
  const seq = Number(message.slice(0, tab1));
  const id = message.slice(tab1 + 1, tab2);
  if (!Number.isFinite(seq) || !id) return null;
  try {
    return { seq, id, payload: JSON.parse(message.slice(tab2 + 1)) as T };
  } catch {
    return null;
  }
}

type RedisWithPublish = Redis & {
  publishStream(
    streamKey: string,
    pubsubChannel: string,
    seqKey: string,
    maxLen: string,
    payload: string,
    ttlSec: string,
  ): Promise<string>;
};

export class RedisStreamsRelay implements RelayTransport {
  private readonly pub: RedisWithPublish;
  private readonly subs = new Set<Redis>();

  constructor(private readonly redisUrl: string) {
    const pub = createRedisConnection(redisUrl, "pub") as RedisWithPublish;
    pub.defineCommand("publishStream", {
      numberOfKeys: 3,
      lua: PUBLISH_STREAM_LUA,
    });
    this.pub = pub;
  }

  private async publishStream(streamKey: string, payload: unknown, ttlSec = 0): Promise<string> {
    const id = await this.pub.publishStream(
      streamKey,
      pubsubOf(streamKey),
      seqKeyOf(streamKey),
      String(STREAM_MAXLEN),
      JSON.stringify(payload),
      String(ttlSec),
    );
    return String(id);
  }

  async publishIn(msg: RelayInMessage): Promise<string> {
    return this.publishStream(STREAM_IN, msg, 0);
  }

  async publishOut(gatewayId: string, msg: RelayOutMessage): Promise<string> {
    return this.publishStream(streamOutOf(gatewayId), msg, 3600);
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

  private async consumeStream<T>(
    streamKey: string,
    startId: string,
    signal: AbortSignal,
    onMessage: (msg: T, streamId: string) => Promise<void> | void,
  ): Promise<void> {
    const sub = createRedisConnection(this.redisUrl, `ps:${streamKey}`);
    this.subs.add(sub);
    const channel = pubsubOf(streamKey);

    let cursor = startId === "$" ? "0-0" : startId;
    let expectedSeq = 1;
    let initialized = false;
    let sawMessageBeforeInit = false;
    let drainRunning = false;
    let drainAgain = false;

    // All deliveries (fast-path Pub/Sub + XREAD catch-up) run sequentially through `deliverChain`.
    let deliverChain: Promise<void> = Promise.resolve();
    const enqueueDelivery = (fn: () => Promise<void>) => {
      deliverChain = deliverChain.then(fn, fn).catch((error) => {
        if (!signal.aborted) {
          console.error(`[redis:deliver:${streamKey}] error:`, error instanceof Error ? error.message : String(error));
        }
      });
    };

    const drainStream = () => {
      if (signal.aborted || !initialized) return;
      if (drainRunning) {
        drainAgain = true;
        return;
      }
      drainRunning = true;
      enqueueDelivery(async () => {
        try {
          do {
            drainAgain = false;
            while (!signal.aborted) {
              const reply = (await this.pub.xread("COUNT", 128, "STREAMS", streamKey, cursor)) as
                | [string, [string, string[]][]][]
                | null;
              if (!reply || reply.length === 0) break;
              let readCount = 0;
              for (const [, entries] of reply) {
                for (const [id, fields] of entries) {
                  readCount++;
                  cursor = id;
                  const parsed = parseStreamEntry<T>(fields);
                  if (!parsed) continue;
                  if (parsed.seq > 0 && parsed.seq < expectedSeq) continue;
                  if (parsed.seq > 0) expectedSeq = parsed.seq + 1;
                  await onMessage(parsed.payload, id);
                }
              }
              if (readCount < 128) break;
            }
          } while (drainAgain && !signal.aborted);
        } finally {
          drainRunning = false;
        }
      });
    };

    sub.on("message", (ch: string, raw: string) => {
      if (signal.aborted || ch !== channel) return;
      if (!initialized) {
        sawMessageBeforeInit = true;
        return;
      }
      const frame = parsePubSubFrame<T>(raw);
      if (!frame) {
        drainStream();
        return;
      }
      enqueueDelivery(async () => {
        if (signal.aborted) return;
        if (frame.seq < expectedSeq) return;
        if (frame.seq === expectedSeq && !drainRunning) {
          cursor = frame.id;
          expectedSeq = frame.seq + 1;
          await onMessage(frame.payload, frame.id);
          return;
        }
        // Gap detected (or drain active) — replay strictly from the durable Redis Stream.
        drainStream();
      });
    });

    let sawReady = false;
    sub.on("ready", () => {
      if (signal.aborted) return;
      if (sawReady) {
        // Reconnected after transient drop: re-subscribe and catch up any missed stream entries.
        void sub.subscribe(channel).then(() => drainStream()).catch(() => {});
      }
      sawReady = true;
    });

    await new Promise<void>((resolve) => {
      const cleanup = () => {
        this.subs.delete(sub);
        sub.disconnect();
        resolve();
      };
      if (signal.aborted) {
        cleanup();
        return;
      }
      signal.addEventListener("abort", cleanup, { once: true });

      void (async () => {
        try {
          await sub.subscribe(channel);
          if (signal.aborted) return;
          if (startId === "$") {
            const latest = (await this.pub.xrevrange(streamKey, "+", "-", "COUNT", 1)) as [string, string[]][] | null;
            if (latest && latest.length > 0) {
              const [id, fields] = latest[0]!;
              cursor = id;
              const parsed = parseStreamEntry<T>(fields);
              if (parsed && parsed.seq > 0) expectedSeq = parsed.seq + 1;
            } else {
              const currentSeq = Number((await this.pub.get(seqKeyOf(streamKey))) ?? 0);
              expectedSeq = currentSeq + 1;
              cursor = "0-0";
            }
            initialized = true;
            if (sawMessageBeforeInit) drainStream();
          } else {
            initialized = true;
            // Drain anything published while SUBSCRIBE was establishing.
            drainStream();
          }
        } catch (error) {
          if (!signal.aborted) {
            console.error(`[redis:init:${streamKey}] error:`, error instanceof Error ? error.message : String(error));
          }
        }
      })();
    });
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
