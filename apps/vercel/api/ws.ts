import http from "node:http";
import {
  DEFAULT_WS_CUTOFF_MAX_MS,
  DEFAULT_WS_CUTOFF_MIN_MS,
  EmberWsGateway,
} from "../src/gateway/ws-gateway.ts";
import { RedisRelay } from "../src/relay/redis-relay.ts";

let gateway: EmberWsGateway | null = null;

function parseEnvSeconds(name: string, fallbackMs: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallbackMs;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed * 1_000) : fallbackMs;
}

function getGateway(): EmberWsGateway {
  if (gateway !== null) return gateway;
  const redisUrl = process.env["REDIS_URL"]?.trim();
  if (!redisUrl) {
    throw new Error("Missing required environment variable: REDIS_URL");
  }
  const relay = new RedisRelay(redisUrl);
  gateway = new EmberWsGateway({
    relay,
    cutoffMinMs: parseEnvSeconds("WS_CUTOFF_MIN_SEC", DEFAULT_WS_CUTOFF_MIN_MS),
    cutoffMaxMs: parseEnvSeconds("WS_CUTOFF_MAX_SEC", DEFAULT_WS_CUTOFF_MAX_MS),
  });
  return gateway;
}

const server = http.createServer((_req, res) => {
  res.writeHead(426, {
    "Content-Type": "text/plain; charset=utf-8",
    Upgrade: "websocket",
    "Cache-Control": "no-store",
  });
  res.end("Upgrade Required");
});

server.on("upgrade", (req, socket, head) => {
  try {
    void getGateway().handleUpgrade(req, socket, head);
  } catch {
    socket.on("error", () => {});
    if (!socket.destroyed) {
      socket.write("HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n");
      socket.destroy();
    }
  }
});

export default server;
