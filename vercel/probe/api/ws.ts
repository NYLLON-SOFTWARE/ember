import http from "node:http";
import { WebSocketServer } from "ws";
import { ProbeGateway } from "../shared/gateway.js";
import { isAuthorized } from "../shared/protocol.js";
import { RedisStreamsRelay } from "../shared/redis.js";

let gateway: ProbeGateway | null = null;

function getGateway(): ProbeGateway {
  if (gateway) return gateway;
  const redisUrl = process.env.REDIS_URL?.trim();
  if (!redisUrl) throw new Error("Missing required environment variable: REDIS_URL");
  const relay = new RedisStreamsRelay(redisUrl);
  gateway = new ProbeGateway(relay);
  gateway.start();
  return gateway;
}

const server = http.createServer((req, res) => {
  if (!isAuthorized(req.headers.authorization, req.url)) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Unauthorized" }));
    return;
  }
  try {
    const gw = getGateway();
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(
      JSON.stringify({
        ok: true,
        gatewayId: gw.gatewayId,
        deploymentId: gw.deploymentId,
        region: gw.region,
        instanceBootAt: gw.bootAt,
        uptimeMs: Date.now() - gw.bootAt,
        activeSockets: gw.activeSockets,
        maxDurationSec: gw.maxDurationSec,
      }),
    );
  } catch (error) {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: error instanceof Error ? error.message : "Gateway init error" }));
  }
});

const wss = new WebSocketServer({ server });

wss.on("connection", (ws, req) => {
  try {
    getGateway().handleConnection(ws, req);
  } catch (error) {
    ws.close(1011, error instanceof Error ? error.message.slice(0, 100) : "Gateway error");
  }
});

export default server;
