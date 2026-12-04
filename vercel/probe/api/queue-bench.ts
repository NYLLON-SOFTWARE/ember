import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PollingQueueClient } from "@vercel/queue";
import { isAuthorized } from "../shared/protocol.js";
import { RedisStreamsRelay } from "../shared/redis.js";
import { summarize } from "../shared/stats.js";

const REGION = (process.env.VERCEL_REGION ?? "iad1") as "iad1";
const QUEUE_TOPIC_IN = process.env.PROBE_QUEUE_TOPIC ?? "probe-queue-in";

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

/**
 * M4 probe: measures one relay hop from a Vercel Function to the Daemon through
 * Vercel Queues in poll mode. The Daemon receives from `probe-queue-in` and posts
 * an immediate acknowledgement in Redis so this Function measures monotonic RTT.
 */
export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!isAuthorized(req.headers.authorization, req.url)) {
    return sendJson(res, 401, { error: "Unauthorized" });
  }

  const redisUrl = process.env.REDIS_URL?.trim();
  if (!redisUrl) return sendJson(res, 500, { error: "Missing REDIS_URL" });

  const parsed = new URL(req.url ?? "/api/queue-bench", "http://localhost");
  const count = Math.min(50, Math.max(1, Number(parsed.searchParams.get("count") ?? 20)));
  const timeoutMs = Math.min(10_000, Math.max(500, Number(parsed.searchParams.get("timeoutMs") ?? 5_000)));

  const queue = new PollingQueueClient({ region: REGION, deploymentId: null });
  const relay = new RedisStreamsRelay(redisUrl);

  const sendMs: number[] = [];
  const roundTripMs: number[] = [];
  let timeouts = 0;

  try {
    for (let i = 0; i < count; i++) {
      const id = `q-${randomUUID().slice(0, 12)}`;
      const t0 = performance.now();
      await queue.send(QUEUE_TOPIC_IN, { id, tSent: Date.now() });
      const tSent = performance.now();
      sendMs.push(tSent - t0);

      const reply = await relay.waitQueueReply(id, timeoutMs);
      if (!reply) {
        timeouts++;
        continue;
      }
      roundTripMs.push(performance.now() - t0);
    }

    return sendJson(res, 200, {
      ok: timeouts === 0 && roundTripMs.length === count,
      region: REGION,
      topic: QUEUE_TOPIC_IN,
      count,
      completed: roundTripMs.length,
      timeouts,
      sendPublishMs: summarize(sendMs),
      endToEndWithPollMs: summarize(roundTripMs),
    });
  } catch (error) {
    return sendJson(res, 500, { error: error instanceof Error ? error.message : "Queue probe failed" });
  } finally {
    await relay.close();
  }
}
