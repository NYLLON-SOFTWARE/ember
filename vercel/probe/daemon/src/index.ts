import { randomUUID } from "node:crypto";
import http from "node:http";
import { createClient } from "@libsql/client/web";
import { PollingQueueClient } from "@vercel/queue";
import { RedisStreamsRelay } from "../../shared/redis";
import { ProbeHost } from "./host";

const PORT = Number(process.env.PORT ?? 8080);
const REGION = process.env.VERCEL_REGION ?? "iad1";
const DEPLOYMENT_ID = process.env.VERCEL_DEPLOYMENT_ID ?? "local";
const HOLDER = `daemon-${DEPLOYMENT_ID.slice(0, 8)}-${randomUUID().slice(0, 8)}`;
const LEASE_RENEW_MS = Number(process.env.LEASE_RENEW_MS ?? 2_000);
const LEASE_TTL_MS = Number(process.env.LEASE_TTL_MS ?? Math.max(8_000, LEASE_RENEW_MS * 4));
const QUEUE_TOPIC_IN = process.env.PROBE_QUEUE_TOPIC ?? "probe-queue-in";
const QUEUE_GROUP = process.env.PROBE_QUEUE_GROUP ?? "probe-daemon";

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

async function runQueuePoller(relay: RedisStreamsRelay, signal: AbortSignal): Promise<void> {
  const region = REGION as "iad1";
  const queue = new PollingQueueClient({ region, deploymentId: null });
  console.log(`[daemon] M4 queue poller active on topic=${QUEUE_TOPIC_IN} region=${region}`);

  while (!signal.aborted) {
    try {
      const result = await queue.receive<{ id: string; tSent: number }>(
        QUEUE_TOPIC_IN,
        QUEUE_GROUP,
        async (message) => {
          const receivedAt = Date.now();
          await relay.setQueueReply(message.id, {
            id: message.id,
            holder: HOLDER,
            tSent: message.tSent,
            tDaemonReceived: receivedAt,
            tDaemonReplied: Date.now(),
          });
        },
        { limit: 10, cursorFallback: "earliest" },
      );
      if (!result.ok) {
        await new Promise((r) => setTimeout(r, 20));
      }
    } catch (error) {
      if (signal.aborted) break;
      console.error("[daemon:queue] poll error:", error instanceof Error ? error.message : String(error));
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

async function main(): Promise<void> {
  const tursoUrl = requireEnv("TURSO_DATABASE_URL");
  const tursoToken = process.env.TURSO_AUTH_TOKEN?.trim();
  const redisUrl = requireEnv("REDIS_URL");

  const db = createClient({
    url: tursoUrl,
    ...(tursoToken ? { authToken: tursoToken } : {}),
  });
  const relay = new RedisStreamsRelay(redisUrl);
  const queueAbort = new AbortController();

  const host = new ProbeHost(db, relay, {
    holder: HOLDER,
    deploymentId: DEPLOYMENT_ID,
    leaseTtlMs: LEASE_TTL_MS,
    leaseRenewMs: LEASE_RENEW_MS,
    onLeaseLost(reason) {
      console.error(`[daemon] lease lost (${reason}); exiting so supervisor restarts cleanly`);
      queueAbort.abort();
      process.exit(1);
    },
  });

  // Liveness endpoint for Vercel Daemons health check (localhost:8080/health).
  const healthServer = http.createServer((req, res) => {
    if (req.url === "/health") {
      const healthy = host.isHealthy;
      res.writeHead(healthy ? 200 : 503, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: healthy,
          holder: HOLDER,
          generation: host.currentLease?.generation ?? null,
          deploymentId: DEPLOYMENT_ID,
          uptimeMs: Date.now() - host.bootAt,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => healthServer.listen(PORT, "127.0.0.1", resolve));
  console.log(`[daemon] health server listening on 127.0.0.1:${PORT} holder=${HOLDER}`);

  const lease = await host.start();
  console.log(`[daemon] acquired lease holder=${lease.holder} gen=${lease.generation} startupMs=${Date.now() - host.bootAt}`);

  if (process.env.ENABLE_QUEUE_PROBE !== "false") {
    void runQueuePoller(relay, queueAbort.signal);
  }

  let shuttingDown = false;
  const onSignal = async (signalName: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[daemon] received ${signalName}; draining batches and releasing lease`);
    queueAbort.abort();
    const { drainMs } = await host.shutdown(signalName);
    await relay.close();
    db.close();
    await new Promise<void>((resolve) => healthServer.close(() => resolve()));
    console.log(`[daemon] shutdown complete in ${drainMs}ms`);
    process.exit(0);
  };

  process.on("SIGTERM", () => void onSignal("SIGTERM"));
  process.on("SIGINT", () => void onSignal("SIGINT"));
}

main().catch((error) => {
  console.error("[daemon] fatal error:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
