import { createHash, timingSafeEqual } from "node:crypto";

export interface SendTiming {
  tClient: number;
  /** Monotonic end-to-end server time measured on the Gateway (M1), ms. */
  serverTotalMs: number;
  /** Monotonic fenced Turso write-batch time measured on the Daemon (M2), ms. */
  dbMs: number;
  /** Monotonic total Daemon handler time (including dbMs), ms. */
  daemonTotalMs: number;
  /** Derived round-trip Redis Streams relay time (serverTotalMs - daemonTotalMs), ms. */
  relayRoundTripMs: number;
  /** Derived average one-way relay hop (relayRoundTripMs / 2) (M3), ms. */
  relayOneWayMs: number;
}

export type ClientFrame =
  | { type: "ping"; t?: number }
  | { type: "echo"; id: string; data: string }
  | { type: "channel.open"; channel: string }
  | { type: "channel.handover"; channel: string; fromSocketId: string }
  | { type: "channel.close"; channel: string }
  | { type: "send"; id: string; channel: string; payloadBytes?: number; pad?: string; tClient: number };

export type ServerFrame =
  | {
      type: "hello";
      gatewayId: string;
      socketId: string;
      deploymentId: string;
      region: string;
      instanceBootAt: number;
      connectedAt: number;
      maxDurationSec: number;
      cutoffWarnAt: number;
      activeSocketsOnInstance: number;
    }
  | { type: "pong"; t?: number; tServer: number; gatewayId: string }
  | { type: "cutoff"; gatewayId: string; socketId: string; reason: string; remainingMs: number; tServer: number }
  | { type: "channel.opened"; channel: string; socketId: string; gatewayId: string; leaseGen: number; tServer: number }
  | {
      type: "channel.handover_marker";
      channel: string;
      socketId: string;
      toSocketId: string;
      cutSeq: number;
      leaseGen: number;
      tServer: number;
    }
  | {
      type: "channel.handed_over";
      channel: string;
      socketId: string;
      gatewayId: string;
      leaseGen: number;
      fromSocketId: string;
      cutSeq: number;
      tServer: number;
    }
  | { type: "ack"; id: string; channel: string; seq: number; leaseGen: number; timing: SendTiming }
  | { type: "deliver"; id: string; channel: string; seq: number; leaseGen: number; payloadBytes: number; timing: SendTiming }
  | { type: "echo.ack"; id: string; bytes: number; gatewayId: string; tServer: number }
  | { type: "error"; message: string; id?: string };

/** Envelope pushed from a Gateway Function onto Redis Stream `probe:in`. */
export type RelayInMessage =
  | {
      kind: "channel.open";
      gatewayId: string;
      socketId: string;
      channel: string;
      sentAt: number;
    }
  | {
      kind: "channel.handover";
      gatewayId: string;
      socketId: string;
      channel: string;
      fromSocketId: string;
      sentAt: number;
    }
  | {
      kind: "channel.close";
      gatewayId: string;
      socketId: string;
      channel: string;
      sentAt: number;
    }
  | {
      kind: "socket.close";
      gatewayId: string;
      socketId: string;
      sentAt: number;
    }
  | {
      kind: "send";
      gatewayId: string;
      socketId: string;
      id: string;
      channel: string;
      payloadBytes: number;
      tClient: number;
      sentAt: number;
    };

/** Envelope pushed from the Daemon onto Redis Stream `probe:out:<gatewayId>`. */
export type RelayOutMessage =
  | {
      kind: "channel.opened";
      socketId: string;
      channel: string;
      leaseGen: number;
      tServer: number;
    }
  | {
      kind: "channel.handover_marker";
      socketId: string;
      channel: string;
      toSocketId: string;
      cutSeq: number;
      leaseGen: number;
      tServer: number;
    }
  | {
      kind: "channel.handed_over";
      socketId: string;
      channel: string;
      fromSocketId: string;
      cutSeq: number;
      leaseGen: number;
      tServer: number;
    }
  | {
      kind: "ack";
      socketId: string;
      id: string;
      channel: string;
      seq: number;
      leaseGen: number;
      tClient: number;
      dbMs: number;
      daemonTotalMs: number;
    }
  | {
      kind: "deliver";
      socketId: string;
      id: string;
      channel: string;
      seq: number;
      payloadBytes: number;
      leaseGen: number;
      tClient: number;
      dbMs: number;
      daemonTotalMs: number;
    }
  | {
      kind: "error";
      socketId: string;
      id?: string;
      leaseGen: number;
      message: string;
    };

export function parseClientFrame(raw: string): ClientFrame | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    switch (obj.type) {
      case "ping":
        return { type: "ping", ...(typeof obj.t === "number" ? { t: obj.t } : {}) };
      case "echo":
        if (typeof obj.id !== "string" || typeof obj.data !== "string") return null;
        return { type: "echo", id: obj.id, data: obj.data };
      case "channel.open":
        if (typeof obj.channel !== "string" || obj.channel.length === 0 || obj.channel.length > 128) return null;
        return { type: "channel.open", channel: obj.channel };
      case "channel.handover":
        if (typeof obj.channel !== "string" || typeof obj.fromSocketId !== "string") return null;
        return { type: "channel.handover", channel: obj.channel, fromSocketId: obj.fromSocketId };
      case "channel.close":
        if (typeof obj.channel !== "string") return null;
        return { type: "channel.close", channel: obj.channel };
      case "send":
        if (typeof obj.id !== "string" || typeof obj.channel !== "string" || typeof obj.tClient !== "number") return null;
        return {
          type: "send",
          id: obj.id,
          channel: obj.channel,
          tClient: obj.tClient,
          ...(typeof obj.payloadBytes === "number" ? { payloadBytes: obj.payloadBytes } : {}),
          ...(typeof obj.pad === "string" ? { pad: obj.pad } : {}),
        };
      default:
        return null;
    }
  } catch {
    return null;
  }
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export function constantTimeEqual(given: string, expected: string): boolean {
  return timingSafeEqual(sha256(given), sha256(expected));
}

export function extractBearerOrQueryToken(authHeader: string | undefined, url: string | undefined): string {
  if (authHeader) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match?.[1]) return match[1].trim();
  }
  if (url) {
    try {
      const parsed = new URL(url, "http://localhost");
      const token = parsed.searchParams.get("token");
      if (token) return token.trim();
    } catch {
      // ignore malformed URL
    }
  }
  return "";
}

export function isAuthorized(
  authHeader: string | undefined,
  url: string | undefined,
  expectedOverride?: string,
): boolean {
  const expected = (expectedOverride ?? process.env.PROBE_AUTH_SECRET)?.trim();
  if (!expected) return false;
  const given = extractBearerOrQueryToken(authHeader, url);
  if (!given) return false;
  return constantTimeEqual(given, expected);
}
