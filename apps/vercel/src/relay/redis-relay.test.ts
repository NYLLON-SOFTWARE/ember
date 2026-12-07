import http from "node:http";
import { describe, expect, it } from "vitest";
import {
  dedupKeyOf,
  headersToPairs,
  isBodylessStatus,
  isValidWireCloseCode,
  pairsToHeaders,
  truncateCloseReason,
  writeHeaderPairsToResponse,
  type ControlEnvelope,
  type RelayInEnvelope,
  type RelayOutEnvelope,
} from "./protocol.ts";
import {
  InMemoryRelay,
  PUBLISH_STREAM_LUA,
  compareStreamId,
  parsePubSubFrame,
  parseStreamEntry,
  resolveRedisUrl,
} from "./redis-relay.ts";

describe("relay/protocol", () => {
  it("preserves multiple Set-Cookie headers across round-trip serialization", () => {
    const original = new Headers();
    original.set("Content-Type", "application/json");
    original.append("Set-Cookie", "__Host-session_token=abc; Path=/; HttpOnly; Secure");
    original.append("Set-Cookie", "__Host-other=xyz; Path=/; HttpOnly; Secure");

    const pairs = headersToPairs(original);
    const cookiePairs = pairs.filter(([k]) => k.toLowerCase() === "set-cookie");
    expect(cookiePairs).toHaveLength(2);

    const rebuilt = pairsToHeaders(pairs);
    expect(rebuilt.get("content-type")).toBe("application/json");
    expect(rebuilt.getSetCookie()).toEqual([
      "__Host-session_token=abc; Path=/; HttpOnly; Secure",
      "__Host-other=xyz; Path=/; HttpOnly; Secure",
    ]);
  });

  it("writes distinct Set-Cookie headers and strips hop-by-hop headers on ServerResponse", async () => {
    const server = http.createServer((_req, res) => {
      writeHeaderPairsToResponse(res, 200, "OK", [
        ["Content-Type", "text/plain"],
        ["Connection", "keep-alive"],
        ["Transfer-Encoding", "chunked"],
        ["Set-Cookie", "a=1; Path=/"],
        ["Set-Cookie", "b=2; Path=/"],
        ["X-Custom", "line1\r\nInjected: bad"],
      ]);
      res.end("hello");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const response = await fetch(`http://127.0.0.1:${port}/`);
      expect(response.status).toBe(200);
      expect(response.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
      expect(response.headers.get("x-custom")).toBe("line1Injected: bad");
      expect(response.headers.get("injected")).toBeNull();
      expect(await response.text()).toBe("hello");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("validates RFC 6455 close codes and truncates multibyte UTF-8 close reasons safely", () => {
    expect(isValidWireCloseCode(1000)).toBe(true);
    expect(isValidWireCloseCode(1012)).toBe(true);
    expect(isValidWireCloseCode(4004)).toBe(true);
    expect(isValidWireCloseCode(1004)).toBe(false);
    expect(isValidWireCloseCode(1005)).toBe(false);
    expect(isValidWireCloseCode(1006)).toBe(false);
    expect(isValidWireCloseCode(1015)).toBe(false);
    expect(isValidWireCloseCode(999)).toBe(false);

    const emojiReason = "🔥".repeat(40); // 160 UTF-8 bytes
    const truncated = truncateCloseReason(emojiReason);
    expect(Buffer.byteLength(truncated, "utf8")).toBeLessThanOrEqual(123);
    expect(Buffer.byteLength(truncated, "utf8")).toBe(120); // 30 complete 4-byte emoji
    expect(isBodylessStatus(204)).toBe(true);
    expect(isBodylessStatus(304)).toBe(true);
    expect(isBodylessStatus(200)).toBe(false);
  });

  it("parses Redis Stream entries and Pub/Sub frames safely", () => {
    expect(parseStreamEntry<{ ok: boolean }>(["s", "42", "p", '{"ok":true}'])).toEqual({
      seq: 42,
      payload: { ok: true },
    });
    expect(parseStreamEntry(["s", "42", "p", "{bad"])).toBeNull();

    expect(parsePubSubFrame<{ ok: boolean }>("7\t170000-0\t{\"ok\":true}")).toEqual({
      seq: 7,
      id: "170000-0",
      payload: { ok: true },
    });
    expect(parsePubSubFrame("malformed")).toBeNull();
  });
});

describe("relay/InMemoryRelay", () => {
  it("enforces tail semantics on consumeIn and 0-0 replay semantics on consumeOut", async () => {
    const relay = new InMemoryRelay();
    const abort = new AbortController();

    // Publish before consumeIn starts — tail consumer must NOT replay old ember:in entries.
    await relay.publishIn({
      type: "http.req",
      reqId: "old-req",
      gatewayId: "gw-1",
      method: "GET",
      url: "https://example.test/old",
      headers: [],
      sentAt: Date.now(),
    });

    // Publish before consumeOut starts — gateway consumer MUST replay buffered replies.
    await relay.publishOut("gw-1", {
      type: "http.res",
      reqId: "early-reply",
      leaseGen: 1,
      status: 200,
      headers: [],
    });

    const receivedIn: RelayInEnvelope[] = [];
    const receivedOut: RelayOutEnvelope[] = [];
    const receivedControl: ControlEnvelope[] = [];

    const inReady = new Promise<void>((resolve) => {
      void relay.consumeIn(abort.signal, (msg) => {
        receivedIn.push(msg);
      }, { onReady: resolve });
    });
    const outReady = new Promise<void>((resolve) => {
      void relay.consumeOut("gw-1", abort.signal, (msg) => {
        receivedOut.push(msg);
      }, { onReady: resolve });
    });
    const controlReady = new Promise<void>((resolve) => {
      void relay.subscribeControl(abort.signal, (msg) => {
        receivedControl.push(msg);
      }, { onReady: resolve });
    });
    await Promise.all([inReady, outReady, controlReady]);

    // Simulate a Pub/Sub drop on seq 2, followed by delivery on seq 3 — gap must catch up both!
    relay.dropPubSubPredicate = (streamKey, seq) => streamKey === "ember:in" && seq === 2;
    await relay.publishIn({
      type: "http.req",
      reqId: "dropped-pubsub-req",
      gatewayId: "gw-1",
      method: "GET",
      url: "https://example.test/2",
      headers: [],
      sentAt: Date.now(),
    });
    await relay.publishIn({
      type: "http.req",
      reqId: "triggers-catchup-req",
      gatewayId: "gw-1",
      method: "GET",
      url: "https://example.test/3",
      headers: [],
      sentAt: Date.now(),
    });
    await relay.publishControl({
      type: "host.started",
      holder: "daemon-1",
      leaseGen: 2,
      deploymentId: "dpl-1",
      startedAt: Date.now(),
    });

    await new Promise((r) => setTimeout(r, 20));
    abort.abort();
    await relay.close();

    expect(receivedIn.map((m) => ("reqId" in m ? m.reqId : ""))).toEqual([
      "dropped-pubsub-req",
      "triggers-catchup-req",
    ]);
    expect(receivedOut.map((m) => ("reqId" in m ? m.reqId : ""))).toEqual(["early-reply"]);
    expect(receivedControl).toHaveLength(1);
    expect(receivedControl[0]?.leaseGen).toBe(2);
  });

  it("compares Redis stream IDs numerically so idle sequence-key expiries resync without dropping replies", () => {
    expect(compareStreamId("0-0", "1700000000000-0")).toBeLessThan(0);
    expect(compareStreamId("1700000000000-2", "1700000000000-10")).toBeLessThan(0);
    expect(compareStreamId("1700003600000-0", "1700000000000-99")).toBeGreaterThan(0);
    expect(compareStreamId("1700000000000-5", "1700000000000-5")).toBe(0);
  });

  it("guards PUBLISH_STREAM_LUA with an idempotent KEYS[4] dedup key and isolates sync control throws in InMemoryRelay", async () => {
    expect(dedupKeyOf("ember:in", "pub-1")).toBe("dedup:ember:in:pub-1");
    expect(PUBLISH_STREAM_LUA).toContain("redis.call('GET', KEYS[4])");
    expect(PUBLISH_STREAM_LUA).toContain("redis.call('SET', KEYS[4], id, 'EX', dedupTtl)");

    const relay = new InMemoryRelay();
    const abort = new AbortController();
    const seen: number[] = [];

    await new Promise<void>((resolve) => {
      void relay.subscribeControl(
        abort.signal,
        () => {
          throw new Error("synchronous listener boom");
        },
        { onReady: resolve },
      );
    });
    await new Promise<void>((resolve) => {
      void relay.subscribeControl(
        abort.signal,
        (msg) => {
          seen.push(msg.leaseGen);
        },
        { onReady: resolve },
      );
    });

    await relay.publishControl({
      type: "host.started",
      holder: "daemon-1",
      leaseGen: 7,
      deploymentId: "dpl-7",
      startedAt: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 20));
    abort.abort();
    await relay.close();

    expect(seen).toEqual([7]);
  });

  it("resolves REDIS_URL with Upstash Marketplace KV_URL fallback", () => {
    expect(resolveRedisUrl({ REDIS_URL: "rediss://primary.upstash.io:6379" })).toBe(
      "rediss://primary.upstash.io:6379",
    );
    expect(resolveRedisUrl({ KV_URL: "  rediss://kv.upstash.io:6379  " })).toBe(
      "rediss://kv.upstash.io:6379",
    );
    expect(
      resolveRedisUrl({
        REDIS_URL: "rediss://primary.upstash.io:6379",
        KV_URL: "rediss://kv.upstash.io:6379",
      }),
    ).toBe("rediss://primary.upstash.io:6379");
    expect(resolveRedisUrl({ REDIS_URL: "   ", KV_URL: "rediss://fallback.upstash.io:6379" })).toBe(
      "rediss://fallback.upstash.io:6379",
    );
    expect(() => resolveRedisUrl({})).toThrow(/REDIS_URL \(or KV_URL\)/);
  });
});
