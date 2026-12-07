import type { IncomingMessage, ServerResponse } from "node:http";
import { EmberHttpGateway } from "../src/gateway/http-gateway.ts";
import { RedisRelay } from "../src/relay/redis-relay.ts";

let gateway: EmberHttpGateway | null = null;

function getGateway(): EmberHttpGateway {
  if (gateway !== null) return gateway;
  const redisUrl = process.env["REDIS_URL"]?.trim();
  if (!redisUrl) {
    throw new Error("Missing required environment variable: REDIS_URL");
  }
  const relay = new RedisRelay(redisUrl);
  const blobToken = process.env["BLOB_READ_WRITE_TOKEN"]?.trim();
  const extraBlobOrigin = process.env["VERCEL_BLOB_API_URL"]?.trim();
  const allowedBlobOrigins = extraBlobOrigin
    ? ["https://*.blob.vercel-storage.com", "https://vercel.com", new URL(extraBlobOrigin).origin]
    : undefined;

  gateway = new EmberHttpGateway({
    relay,
    ...(blobToken ? { blobToken } : {}),
    ...(allowedBlobOrigins ? { allowedBlobOrigins } : {}),
  });
  return gateway;
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    await getGateway().handleRequest(req, res);
  } catch (error) {
    console.error(
      "[ember:http-gateway] unhandled error:",
      error instanceof Error ? error.message : String(error),
    );
    if (res.destroyed || res.writableEnded) return;
    if (!res.headersSent) {
      res.writeHead(500, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end("Internal Server Error");
    } else {
      res.destroy();
    }
  }
}
