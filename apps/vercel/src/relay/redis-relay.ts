import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import {
  CONTROL_CHANNEL,
  STREAM_IN,
  dedupKeyOf,
  pubsubOf,
  seqKeyOf,
  streamOutOf,
  type ControlEnvelope,
  type RelayInEnvelope,
  type RelayOutEnvelope,
} from "./protocol.ts";

const STREAM_MAXLEN = 20_000;
const GATEWAY_OUT_TTL_SEC = 86_400;
const PUBLISH_DEDUP_TTL_SEC = 300;
const CLOSE_QUIT_TIMEOUT_MS = 2_000;

/**
 * Resolves the Redis TCP/TLS connection URL from `REDIS_URL`, falling back to
 * Upstash Marketplace's `KV_URL` alias when `REDIS_URL` is unset or empty.
 */
export function resolveRedisUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env["REDIS_URL"]?.trim() || env["KV_URL"]?.trim();
  if (!url) {
    throw new Error("Missing required environment variable: REDIS_URL (or KV_URL)");
  }
  return url;
}

/**
 * Compares two Redis Stream IDs (`"<ms>-<seq>"`) numerically.
 * Returns `< 0` if `a < b`, `0` if equal, `> 0` if `a > b`.
 */
export function compareStreamId(a: string, b: string): number {
  if (a === b) return 0;
  const aDash = a.indexOf("-");
  const bDash = b.indexOf("-");
  const aMs = Number(aDash === -1 ? a : a.slice(0, aDash));
  const bMs = Number(bDash === -1 ? b : b.slice(0, bDash));
  if (aMs !== bMs) return aMs < bMs ? -1 : 1;
  const aSeq = aDash === -1 ? 0 : Number(a.slice(aDash + 1));
  const bSeq = bDash === -1 ? 0 : Number(b.slice(bDash + 1));
  if (aSeq === bSeq) return 0;
  return aSeq < bSeq ? -1 : 1;
}

/**
 * Atomically appends to the durable Redis Stream with a monotonic sequence number AND
 * publishes the payload on Pub/Sub in one RTT, guarded by an idempotent per-publish
 * deduplication key (`KEYS[4]`) so ioredis retries after a lost reply never duplicate entries.
 */
export const PUBLISH_STREAM_LUA = `
local existing = redis.call('GET', KEYS[4])
if existing then
  return existing
end
local seq = redis.call('INCR', KEYS[3])
local id = redis.call('XADD', KEYS[1], 'MAXLEN', '~', ARGV[1], '*', 's', tostring(seq), 'p', ARGV[2])
local ttl = tonumber(ARGV[3])
if ttl and ttl > 0 then
  redis.call('EXPIRE', KEYS[1], ttl)
  redis.call('EXPIRE', KEYS[3], ttl)
end
local dedupTtl = tonumber(ARGV[4])
if dedupTtl and dedupTtl > 0 then
  redis.call('SET', KEYS[4], id, 'EX', dedupTtl)
end
redis.call('PUBLISH', KEYS[2], tostring(seq) .. '\\t' .. id .. '\\t' .. ARGV[2])
return id
`;

export interface ConsumeOptions {
  /** Invoked once the underlying subscription and initial stream cursor are established. */
  readonly onReady?: () => void;
}

export interface EmberRelay {
  publishIn(msg: RelayInEnvelope): Promise<string>;
  publishOut(gatewayId: string, msg: RelayOutEnvelope): Promise<string>;
  publishControl(msg: ControlEnvelope): Promise<void>;
  consumeIn(
    signal: AbortSignal,
    onMessage: (msg: RelayInEnvelope, streamId: string) => Promise<void> | void,
    options?: ConsumeOptions,
  ): Promise<void>;
  consumeOut(
    gatewayId: string,
    signal: AbortSignal,
    onMessage: (msg: RelayOutEnvelope, streamId: string) => Promise<void> | void,
    options?: ConsumeOptions,
  ): Promise<void>;
  subscribeControl(
    signal: AbortSignal,
    onMessage: (msg: ControlEnvelope) => Promise<void> | void,
    options?: ConsumeOptions,
  ): Promise<void>;
  close(): Promise<void>;
}

interface ParsedStreamEntry<T> {
  readonly seq: number;
  readonly payload: T;
}

interface ParsedPubSubFrame<T> {
  readonly seq: number;
  readonly id: string;
  readonly payload: T;
}

export function parseStreamEntry<T>(fields: readonly string[]): ParsedStreamEntry<T> | null {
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

export function parsePubSubFrame<T>(message: string): ParsedPubSubFrame<T> | null {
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
    dedupKey: string,
    maxLen: string,
    payload: string,
    ttlSec: string,
    dedupTtlSec: string,
  ): Promise<string>;
};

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
    console.error(`[ember:redis:${label}] error:`, error.message);
  });
  return client;
}

/**
 * Production Upstash Redis Lua hybrid relay: 1-RTT idempotent Lua `INCR + XADD + PUBLISH`,
 * Pub/Sub fast path, monotonic sequence gap detection with on-demand `XREAD` catch-up,
 * and automatic post-reconnect stream drain.
 */
export class RedisRelay implements EmberRelay {
  readonly #redisUrl: string;
  readonly #pub: RedisWithPublish;
  readonly #subs = new Set<Redis>();

  constructor(redisUrl: string) {
    this.#redisUrl = redisUrl;
    const pub = createRedisConnection(redisUrl, "pub") as RedisWithPublish;
    pub.defineCommand("publishStream", {
      numberOfKeys: 4,
      lua: PUBLISH_STREAM_LUA,
    });
    this.#pub = pub;
  }

  async #publishStream(streamKey: string, payload: unknown, ttlSec = 0): Promise<string> {
    const publishId = randomUUID();
    const id = await this.#pub.publishStream(
      streamKey,
      pubsubOf(streamKey),
      seqKeyOf(streamKey),
      dedupKeyOf(streamKey, publishId),
      String(STREAM_MAXLEN),
      JSON.stringify(payload),
      String(ttlSec),
      String(PUBLISH_DEDUP_TTL_SEC),
    );
    return String(id);
  }

  async publishIn(msg: RelayInEnvelope): Promise<string> {
    return this.#publishStream(STREAM_IN, msg, 0);
  }

  async publishOut(gatewayId: string, msg: RelayOutEnvelope): Promise<string> {
    return this.#publishStream(streamOutOf(gatewayId), msg, GATEWAY_OUT_TTL_SEC);
  }

  async publishControl(msg: ControlEnvelope): Promise<void> {
    await this.#pub.publish(CONTROL_CHANNEL, JSON.stringify(msg));
  }

  async consumeIn(
    signal: AbortSignal,
    onMessage: (msg: RelayInEnvelope, streamId: string) => Promise<void> | void,
    options?: ConsumeOptions,
  ): Promise<void> {
    await this.#consumeStream<RelayInEnvelope>(STREAM_IN, "$", signal, onMessage, options);
  }

  async consumeOut(
    gatewayId: string,
    signal: AbortSignal,
    onMessage: (msg: RelayOutEnvelope, streamId: string) => Promise<void> | void,
    options?: ConsumeOptions,
  ): Promise<void> {
    // Each gatewayId has a fresh random UUID, so reading from "0-0" ensures replies
    // published while SUBSCRIBE establishes are never missed.
    await this.#consumeStream<RelayOutEnvelope>(
      streamOutOf(gatewayId),
      "0-0",
      signal,
      onMessage,
      options,
    );
  }

  async subscribeControl(
    signal: AbortSignal,
    onMessage: (msg: ControlEnvelope) => Promise<void> | void,
    options?: ConsumeOptions,
  ): Promise<void> {
    if (signal.aborted) {
      options?.onReady?.();
      return;
    }

    const sub = createRedisConnection(this.#redisUrl, "control");
    this.#subs.add(sub);

    let deliverChain: Promise<void> = Promise.resolve();
    sub.on("message", (ch: string, raw: string) => {
      if (signal.aborted || ch !== CONTROL_CHANNEL) return;
      let parsed: ControlEnvelope;
      try {
        parsed = JSON.parse(raw) as ControlEnvelope;
      } catch {
        return;
      }
      deliverChain = deliverChain
        .then(async () => {
          if (!signal.aborted) {
            await onMessage(parsed);
          }
        })
        .catch((error) => {
          if (!signal.aborted) {
            console.error(
              "[ember:redis:control] handler error:",
              error instanceof Error ? error.message : String(error),
            );
          }
        });
    });

    let sawReady = false;
    sub.on("ready", () => {
      if (signal.aborted) return;
      if (sawReady) {
        void sub.subscribe(CONTROL_CHANNEL).catch(() => {});
      }
      sawReady = true;
    });

    await new Promise<void>((resolve) => {
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        this.#subs.delete(sub);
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
          await sub.subscribe(CONTROL_CHANNEL);
          if (!signal.aborted) {
            options?.onReady?.();
          }
        } catch (error) {
          if (!signal.aborted) {
            console.error(
              "[ember:redis:control] subscribe error:",
              error instanceof Error ? error.message : String(error),
            );
            options?.onReady?.();
          }
        }
      })();
    });
  }

  async #consumeStream<T>(
    streamKey: string,
    startId: "$" | "0-0",
    signal: AbortSignal,
    onMessage: (msg: T, streamId: string) => Promise<void> | void,
    options?: ConsumeOptions,
  ): Promise<void> {
    if (signal.aborted) {
      options?.onReady?.();
      return;
    }

    const sub = createRedisConnection(this.#redisUrl, `ps:${streamKey}`);
    this.#subs.add(sub);
    const channel = pubsubOf(streamKey);

    let cursor = "0-0";
    let expectedSeq = 1;
    let initialized = false;
    let drainRunning = false;
    let drainAgain = false;

    let deliverChain: Promise<void> = Promise.resolve();
    const enqueueDelivery = (fn: () => Promise<void>) => {
      deliverChain = deliverChain.then(fn, fn).catch((error) => {
        if (!signal.aborted) {
          console.error(
            `[ember:redis:deliver:${streamKey}] error:`,
            error instanceof Error ? error.message : String(error),
          );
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
              const reply = (await this.#pub.xread("COUNT", 128, "STREAMS", streamKey, cursor)) as
                | [string, [string, string[]][]][]
                | null;
              if (!reply || reply.length === 0) break;
              let readCount = 0;
              for (const [, entries] of reply) {
                for (const [id, fields] of entries) {
                  readCount += 1;
                  if (compareStreamId(id, cursor) <= 0) continue;
                  cursor = id;
                  const parsed = parseStreamEntry<T>(fields);
                  if (!parsed) continue;
                  // XREAD only yields entries with id > cursor; always resync expectedSeq so
                  // a sequence key that expired after an idle period and restarted at 1 never drops replies.
                  if (parsed.seq > 0) expectedSeq = parsed.seq + 1;
                  try {
                    await onMessage(parsed.payload, id);
                  } catch (error) {
                    if (!signal.aborted) {
                      console.error(
                        `[ember:redis:onMessage:${streamKey}] error:`,
                        error instanceof Error ? error.message : String(error),
                      );
                    }
                  }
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
        return;
      }
      const frame = parsePubSubFrame<T>(raw);
      if (!frame) {
        drainStream();
        return;
      }
      enqueueDelivery(async () => {
        if (signal.aborted) return;
        // Strictly ignore already-delivered or older stream entries.
        if (compareStreamId(frame.id, cursor) <= 0) return;
        // Fast path: exact expected next seq, OR clean seq=1 restart after idle key expiry
        // (guaranteed newer than cursor by the check above).
        if ((frame.seq === expectedSeq || frame.seq === 1) && !drainRunning) {
          cursor = frame.id;
          expectedSeq = frame.seq + 1;
          try {
            await onMessage(frame.payload, frame.id);
          } catch (error) {
            if (!signal.aborted) {
              console.error(
                `[ember:redis:onMessage:${streamKey}] error:`,
                error instanceof Error ? error.message : String(error),
              );
            }
          }
          return;
        }
        // Sequence gap, expiry-reset gap (seq > 1), or concurrent drain — catch up strictly from Stream.
        drainStream();
      });
    });

    let sawReady = false;
    sub.on("ready", () => {
      if (signal.aborted) return;
      if (sawReady) {
        void sub
          .subscribe(channel)
          .then(() => drainStream())
          .catch(() => {});
      }
      sawReady = true;
    });

    await new Promise<void>((resolve) => {
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        this.#subs.delete(sub);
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
          // Anchor tail cursor BEFORE subscribing so any publish during SUBSCRIBE
          // is captured by the initial drainStream() with zero race window.
          if (startId === "$") {
            const latest = (await this.#pub.xrevrange(streamKey, "+", "-", "COUNT", 1)) as
              | [string, string[]][]
              | null;
            if (latest && latest.length > 0) {
              const [id, fields] = latest[0]!;
              cursor = id;
              const parsed = parseStreamEntry<T>(fields);
              if (parsed && parsed.seq > 0) {
                expectedSeq = parsed.seq + 1;
              }
            } else {
              const currentSeq = Number((await this.#pub.get(seqKeyOf(streamKey))) ?? 0);
              expectedSeq = currentSeq + 1;
              cursor = "0-0";
            }
          }
          if (signal.aborted) return;

          await sub.subscribe(channel);
          if (signal.aborted) return;

          initialized = true;
          options?.onReady?.();
          drainStream();
        } catch (error) {
          if (!signal.aborted) {
            console.error(
              `[ember:redis:init:${streamKey}] error:`,
              error instanceof Error ? error.message : String(error),
            );
            options?.onReady?.();
          }
        }
      })();
    });
  }

  async close(): Promise<void> {
    for (const sub of this.#subs) {
      sub.disconnect();
    }
    this.#subs.clear();
    if (this.#pub.status !== "ready") {
      this.#pub.disconnect();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        this.#pub.quit(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Redis quit timeout")), CLOSE_QUIT_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } catch {
      this.#pub.disconnect();
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }
}

interface StoredStreamEntry<T> {
  readonly seq: number;
  readonly id: string;
  readonly payload: T;
}

interface StreamConsumer<T> {
  expectedSeq: number;
  chain: Promise<void>;
  readonly signal: AbortSignal;
  readonly onMessage: (msg: T, streamId: string) => Promise<void> | void;
}

/**
 * Deterministic in-memory `EmberRelay` for local unit & E2E tests.
 * Replicates Redis Stream sequence ordering, `"$"` tail vs `"0-0"` replay semantics,
 * optional Pub/Sub drop simulation (to test gap catch-up), and `ember:control` Pub/Sub.
 */
export class InMemoryRelay implements EmberRelay {
  #inSeq = 0;
  readonly #inStream: StoredStreamEntry<RelayInEnvelope>[] = [];
  readonly #inConsumers = new Set<StreamConsumer<RelayInEnvelope>>();

  readonly #outSeqs = new Map<string, number>();
  readonly #outStreams = new Map<string, StoredStreamEntry<RelayOutEnvelope>[]>();
  readonly #outConsumers = new Map<string, Set<StreamConsumer<RelayOutEnvelope>>>();

  readonly #controlListeners = new Set<(msg: ControlEnvelope) => Promise<void> | void>();

  /** Optional test hook: drop direct Pub/Sub notification for selected seqs so stream catch-up runs. */
  dropPubSubPredicate: ((streamKey: string, seq: number) => boolean) | null = null;

  /** Inspect raw published envelopes in tests. */
  readonly publishedIn: RelayInEnvelope[] = [];
  readonly publishedOut: Array<{ gatewayId: string; msg: RelayOutEnvelope }> = [];
  readonly publishedControl: ControlEnvelope[] = [];

  async publishIn(msg: RelayInEnvelope): Promise<string> {
    const seq = ++this.#inSeq;
    const id = `${Date.now()}-${seq}`;
    const entry: StoredStreamEntry<RelayInEnvelope> = { seq, id, payload: msg };
    this.#inStream.push(entry);
    if (this.#inStream.length > STREAM_MAXLEN) {
      this.#inStream.splice(0, this.#inStream.length - STREAM_MAXLEN);
    }
    this.publishedIn.push(msg);

    const dropped = this.dropPubSubPredicate?.(STREAM_IN, seq) === true;
    if (!dropped) {
      for (const consumer of this.#inConsumers) {
        this.#deliverFromStream(this.#inStream, consumer);
      }
    }
    return id;
  }

  async publishOut(gatewayId: string, msg: RelayOutEnvelope): Promise<string> {
    const seq = (this.#outSeqs.get(gatewayId) ?? 0) + 1;
    this.#outSeqs.set(gatewayId, seq);
    const id = `${Date.now()}-${seq}`;
    let stream = this.#outStreams.get(gatewayId);
    if (!stream) {
      stream = [];
      this.#outStreams.set(gatewayId, stream);
    }
    stream.push({ seq, id, payload: msg });
    if (stream.length > STREAM_MAXLEN) {
      stream.splice(0, stream.length - STREAM_MAXLEN);
    }
    this.publishedOut.push({ gatewayId, msg });

    const streamKey = streamOutOf(gatewayId);
    const dropped = this.dropPubSubPredicate?.(streamKey, seq) === true;
    if (!dropped) {
      const consumers = this.#outConsumers.get(gatewayId);
      if (consumers) {
        for (const consumer of consumers) {
          this.#deliverFromStream(stream, consumer);
        }
      }
    }
    return id;
  }

  async publishControl(msg: ControlEnvelope): Promise<void> {
    this.publishedControl.push(msg);
    for (const listener of [...this.#controlListeners]) {
      queueMicrotask(() => {
        void Promise.resolve()
          .then(() => listener(msg))
          .catch(() => {});
      });
    }
  }

  async consumeIn(
    signal: AbortSignal,
    onMessage: (msg: RelayInEnvelope, streamId: string) => Promise<void> | void,
    options?: ConsumeOptions,
  ): Promise<void> {
    if (signal.aborted) {
      options?.onReady?.();
      return;
    }
    const consumer: StreamConsumer<RelayInEnvelope> = {
      // Tail semantics ("$"): only receive entries published after subscription starts.
      expectedSeq: this.#inSeq + 1,
      chain: Promise.resolve(),
      signal,
      onMessage,
    };
    this.#inConsumers.add(consumer);
    options?.onReady?.();

    await new Promise<void>((resolve) => {
      const cleanup = () => {
        this.#inConsumers.delete(consumer);
        resolve();
      };
      if (signal.aborted) {
        cleanup();
        return;
      }
      signal.addEventListener("abort", cleanup, { once: true });
    });
  }

  async consumeOut(
    gatewayId: string,
    signal: AbortSignal,
    onMessage: (msg: RelayOutEnvelope, streamId: string) => Promise<void> | void,
    options?: ConsumeOptions,
  ): Promise<void> {
    if (signal.aborted) {
      options?.onReady?.();
      return;
    }
    const consumer: StreamConsumer<RelayOutEnvelope> = {
      // "0-0" semantics: replay any replies published before consumer attached.
      expectedSeq: 1,
      chain: Promise.resolve(),
      signal,
      onMessage,
    };
    let set = this.#outConsumers.get(gatewayId);
    if (!set) {
      set = new Set();
      this.#outConsumers.set(gatewayId, set);
    }
    set.add(consumer);
    options?.onReady?.();

    const stream = this.#outStreams.get(gatewayId);
    if (stream && stream.length > 0) {
      this.#deliverFromStream(stream, consumer);
    }

    await new Promise<void>((resolve) => {
      const cleanup = () => {
        set.delete(consumer);
        if (set.size === 0) {
          this.#outConsumers.delete(gatewayId);
        }
        resolve();
      };
      if (signal.aborted) {
        cleanup();
        return;
      }
      signal.addEventListener("abort", cleanup, { once: true });
    });
  }

  async subscribeControl(
    signal: AbortSignal,
    onMessage: (msg: ControlEnvelope) => Promise<void> | void,
    options?: ConsumeOptions,
  ): Promise<void> {
    if (signal.aborted) {
      options?.onReady?.();
      return;
    }
    this.#controlListeners.add(onMessage);
    options?.onReady?.();
    await new Promise<void>((resolve) => {
      const cleanup = () => {
        this.#controlListeners.delete(onMessage);
        resolve();
      };
      if (signal.aborted) {
        cleanup();
        return;
      }
      signal.addEventListener("abort", cleanup, { once: true });
    });
  }

  /** Forces catch-up delivery of any buffered entries (e.g. after a simulated Pub/Sub drop). */
  flushAll(): void {
    for (const consumer of this.#inConsumers) {
      this.#deliverFromStream(this.#inStream, consumer);
    }
    for (const [gatewayId, consumers] of this.#outConsumers) {
      const stream = this.#outStreams.get(gatewayId);
      if (!stream) continue;
      for (const consumer of consumers) {
        this.#deliverFromStream(stream, consumer);
      }
    }
  }

  async close(): Promise<void> {
    this.#inConsumers.clear();
    this.#outConsumers.clear();
    this.#controlListeners.clear();
  }

  #deliverFromStream<T>(
    stream: readonly StoredStreamEntry<T>[],
    consumer: StreamConsumer<T>,
  ): void {
    consumer.chain = consumer.chain
      .then(async () => {
        if (consumer.signal.aborted) return;
        for (const entry of [...stream]) {
          if (consumer.signal.aborted) return;
          if (entry.seq < consumer.expectedSeq) continue;
          consumer.expectedSeq = entry.seq + 1;
          try {
            await consumer.onMessage(entry.payload, entry.id);
          } catch {
            // Isolate handler errors so subsequent stream entries still deliver.
          }
        }
      })
      .catch(() => {});
  }
}
