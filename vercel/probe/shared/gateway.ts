import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { WebSocket, type WebSocketServer } from "ws";
import { isAuthorized, parseClientFrame, type RelayOutMessage, type SendTiming, type ServerFrame } from "./protocol.js";
import type { RelayTransport } from "./redis.js";

export interface GatewayOptions {
  gatewayId?: string;
  deploymentId?: string;
  region?: string;
  maxDurationSec?: number;
  cutoffLeadSec?: number;
  heartbeatIntervalMs?: number;
  authSecret?: string;
}

interface PendingSend {
  gwStart: number;
  expiresAt: number;
}

const PENDING_SEND_TTL_MS = 60_000;

export class ProbeGateway {
  readonly gatewayId: string;
  readonly deploymentId: string;
  readonly region: string;
  readonly bootAt = Date.now();
  readonly maxDurationSec: number;
  readonly cutoffLeadSec: number;

  private readonly sockets = new Map<string, WebSocket>();
  private readonly socketChannels = new Map<string, Set<string>>();
  private readonly socketCutoffTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingSendsBySocket = new Map<string, Map<string, PendingSend>>();
  private readonly abort = new AbortController();
  private readonly authSecret: string | undefined;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private started = false;
  /** Highest lease generation observed from the Daemon; older generations are fenced out. */
  private highestLeaseGen = 0;

  constructor(
    private readonly relay: RelayTransport,
    options: GatewayOptions = {},
  ) {
    this.deploymentId = options.deploymentId ?? process.env.VERCEL_DEPLOYMENT_ID ?? "local";
    this.region = options.region ?? process.env.VERCEL_REGION ?? "iad1";
    this.gatewayId = options.gatewayId ?? `gw-${this.deploymentId.slice(0, 8)}-${randomUUID().slice(0, 8)}`;
    this.maxDurationSec = options.maxDurationSec ?? Number(process.env.PROBE_MAX_DURATION_SEC ?? 800);
    // Default 75s gives 15s breathing room above Gate 0's 60s cutoff warning requirement.
    this.cutoffLeadSec = options.cutoffLeadSec ?? Number(process.env.PROBE_CUTOFF_LEAD_SEC ?? 75);
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 5_000;
    this.authSecret = options.authSecret;
  }

  private readonly heartbeatIntervalMs: number;

  get activeSockets(): number {
    return this.sockets.size;
  }

  start(): void {
    if (this.started) return;
    this.started = true;

    void this.relay
      .consumeOut(this.gatewayId, this.abort.signal, (msg) => {
        this.handleRelayOut(msg);
      })
      .catch((error) => {
        if (!this.abort.signal.aborted) {
          console.error("[gateway] consumeOut error:", error instanceof Error ? error.message : String(error));
        }
      });

    void this.publishHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      this.pruneExpiredPendingSends();
      void this.publishHeartbeat();
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  attach(wss: WebSocketServer): void {
    this.start();
    wss.on("connection", (ws, req) => {
      this.handleConnection(ws, req);
    });
  }

  handleConnection(ws: WebSocket, req: IncomingMessage): void {
    if (!isAuthorized(req.headers.authorization, req.url, this.authSecret)) {
      ws.close(4401, "Unauthorized");
      return;
    }

    this.start();
    const socketId = `sock-${randomUUID().slice(0, 12)}`;
    const connectedAt = Date.now();
    this.sockets.set(socketId, ws);
    this.socketChannels.set(socketId, new Set());
    this.pendingSendsBySocket.set(socketId, new Map());

    // Optional per-socket cutoff override via query param (?warnAfterSec=10) for M6 tests.
    let warnAfterMs = Math.max(1_000, (this.maxDurationSec - this.cutoffLeadSec) * 1_000);
    if (req.url) {
      try {
        const parsed = new URL(req.url, "http://localhost");
        const overrideSec = Number(parsed.searchParams.get("warnAfterSec"));
        if (Number.isFinite(overrideSec) && overrideSec > 0) warnAfterMs = overrideSec * 1_000;
      } catch {
        // ignore
      }
    }
    const cutoffWarnAt = connectedAt + warnAfterMs;

    this.sendFrame(ws, {
      type: "hello",
      gatewayId: this.gatewayId,
      socketId,
      deploymentId: this.deploymentId,
      region: this.region,
      instanceBootAt: this.bootAt,
      connectedAt,
      maxDurationSec: this.maxDurationSec,
      cutoffWarnAt,
      activeSocketsOnInstance: this.sockets.size,
    });

    const cutoffTimer = setTimeout(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const elapsedMs = Date.now() - connectedAt;
      const remainingMs = Math.max(0, this.maxDurationSec * 1_000 - elapsedMs);
      this.sendFrame(ws, {
        type: "cutoff",
        gatewayId: this.gatewayId,
        socketId,
        reason: "function_max_duration_approaching",
        remainingMs,
        tServer: Date.now(),
      });
    }, warnAfterMs);
    cutoffTimer.unref?.();
    this.socketCutoffTimers.set(socketId, cutoffTimer);

    ws.on("message", (raw, isBinary) => {
      if (isBinary) {
        this.sendFrame(ws, { type: "error", message: "Binary frames are not supported by probe protocol" });
        return;
      }
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      const frame = parseClientFrame(text);
      if (!frame) {
        this.sendFrame(ws, { type: "error", message: "Unrecognized frame" });
        return;
      }
      void this.handleClientFrame(socketId, ws, frame).catch((error) => {
        if (frame.type === "send") this.pendingSendsBySocket.get(socketId)?.delete(frame.id);
        this.sendFrame(ws, {
          type: "error",
          ...(frame.type === "send" ? { id: frame.id } : {}),
          message: error instanceof Error ? error.message : "Relay operation failed",
        });
      });
    });

    const cleanup = () => {
      void this.cleanupSocket(socketId);
    };

    ws.on("close", cleanup);
    ws.on("error", cleanup);
  }

  private async cleanupSocket(socketId: string): Promise<void> {
    const timer = this.socketCutoffTimers.get(socketId);
    if (timer) {
      clearTimeout(timer);
      this.socketCutoffTimers.delete(socketId);
    }
    if (!this.sockets.delete(socketId)) return;
    this.socketChannels.delete(socketId);
    this.pendingSendsBySocket.delete(socketId);
    await this.relay
      .publishIn({
        kind: "socket.close",
        gatewayId: this.gatewayId,
        socketId,
        sentAt: Date.now(),
      })
      .catch(() => {});
  }

  private pruneExpiredPendingSends(): void {
    const now = Date.now();
    for (const map of this.pendingSendsBySocket.values()) {
      for (const [id, entry] of map) {
        if (entry.expiresAt <= now) map.delete(id);
      }
    }
  }

  private async handleClientFrame(socketId: string, ws: WebSocket, frame: NonNullable<ReturnType<typeof parseClientFrame>>): Promise<void> {
    switch (frame.type) {
      case "ping":
        // Answered immediately at the Gateway without touching Redis or the Daemon.
        this.sendFrame(ws, {
          type: "pong",
          ...(frame.t !== undefined ? { t: frame.t } : {}),
          tServer: Date.now(),
          gatewayId: this.gatewayId,
        });
        return;

      case "echo":
        // Measures maximum WebSocket frame size (M7) without logging or relaying payload text.
        this.sendFrame(ws, {
          type: "echo.ack",
          id: frame.id,
          bytes: Buffer.byteLength(frame.data, "utf8"),
          gatewayId: this.gatewayId,
          tServer: Date.now(),
        });
        return;

      case "channel.open":
        this.socketChannels.get(socketId)?.add(frame.channel);
        await this.relay.publishIn({
          kind: "channel.open",
          gatewayId: this.gatewayId,
          socketId,
          channel: frame.channel,
          sentAt: Date.now(),
        });
        return;

      case "channel.handover":
        this.socketChannels.get(socketId)?.add(frame.channel);
        await this.relay.publishIn({
          kind: "channel.handover",
          gatewayId: this.gatewayId,
          socketId,
          channel: frame.channel,
          fromSocketId: frame.fromSocketId,
          sentAt: Date.now(),
        });
        return;

      case "channel.close":
        this.socketChannels.get(socketId)?.delete(frame.channel);
        await this.relay.publishIn({
          kind: "channel.close",
          gatewayId: this.gatewayId,
          socketId,
          channel: frame.channel,
          sentAt: Date.now(),
        });
        return;

      case "send": {
        const gwStart = performance.now();
        this.pendingSendsBySocket.get(socketId)?.set(frame.id, { gwStart, expiresAt: Date.now() + PENDING_SEND_TTL_MS });
        const payloadBytes = frame.payloadBytes ?? (frame.pad ? Buffer.byteLength(frame.pad, "utf8") : 0);
        await this.relay.publishIn({
          kind: "send",
          gatewayId: this.gatewayId,
          socketId,
          id: frame.id,
          channel: frame.channel,
          payloadBytes,
          tClient: frame.tClient,
          sentAt: Date.now(),
        });
      }
    }
  }

  private handleRelayOut(msg: RelayOutMessage): void {
    // Fence out outbound frames from any stale Daemon with a lower lease generation.
    if (msg.leaseGen < this.highestLeaseGen) return;
    if (msg.leaseGen > this.highestLeaseGen) this.highestLeaseGen = msg.leaseGen;

    const pendingMap = this.pendingSendsBySocket.get(msg.socketId);
    const pending = (msg.kind === "ack" || (msg.kind === "error" && msg.id)) && pendingMap ? pendingMap.get(msg.id!) : undefined;
    if (pendingMap && (msg.kind === "ack" || (msg.kind === "error" && msg.id))) {
      pendingMap.delete(msg.id!);
    }

    const ws = this.sockets.get(msg.socketId);
    if (!ws || ws.readyState !== WebSocket.OPEN) return;

    switch (msg.kind) {
      case "channel.opened":
        this.sendFrame(ws, {
          type: "channel.opened",
          channel: msg.channel,
          socketId: msg.socketId,
          gatewayId: this.gatewayId,
          leaseGen: msg.leaseGen,
          tServer: msg.tServer,
        });
        return;

      case "channel.handover_marker":
        this.socketChannels.get(msg.socketId)?.delete(msg.channel);
        this.sendFrame(ws, {
          type: "channel.handover_marker",
          channel: msg.channel,
          socketId: msg.socketId,
          toSocketId: msg.toSocketId,
          cutSeq: msg.cutSeq,
          leaseGen: msg.leaseGen,
          tServer: msg.tServer,
        });
        return;

      case "channel.handed_over":
        this.sendFrame(ws, {
          type: "channel.handed_over",
          channel: msg.channel,
          socketId: msg.socketId,
          gatewayId: this.gatewayId,
          leaseGen: msg.leaseGen,
          fromSocketId: msg.fromSocketId,
          cutSeq: msg.cutSeq,
          tServer: msg.tServer,
        });
        return;

      case "ack": {
        const timing = this.buildTiming(msg.tClient, msg.dbMs, msg.daemonTotalMs, pending?.gwStart);
        this.sendFrame(ws, {
          type: "ack",
          id: msg.id,
          channel: msg.channel,
          seq: msg.seq,
          leaseGen: msg.leaseGen,
          timing,
        });
        return;
      }

      case "deliver": {
        const timing = this.buildTiming(msg.tClient, msg.dbMs, msg.daemonTotalMs, undefined);
        this.sendFrame(ws, {
          type: "deliver",
          id: msg.id,
          channel: msg.channel,
          seq: msg.seq,
          leaseGen: msg.leaseGen,
          payloadBytes: msg.payloadBytes,
          timing,
        });
        return;
      }

      case "error":
        this.sendFrame(ws, {
          type: "error",
          message: msg.message,
          ...(msg.id ? { id: msg.id } : {}),
        });
    }
  }

  private buildTiming(tClient: number, dbMs: number, daemonTotalMs: number, gwStart: number | undefined): SendTiming {
    const serverTotalMs = gwStart !== undefined ? Math.max(daemonTotalMs, performance.now() - gwStart) : daemonTotalMs;
    const relayRoundTripMs = Math.max(0, serverTotalMs - daemonTotalMs);
    return {
      tClient,
      serverTotalMs: round2(serverTotalMs),
      dbMs: round2(dbMs),
      daemonTotalMs: round2(daemonTotalMs),
      relayRoundTripMs: round2(relayRoundTripMs),
      relayOneWayMs: round2(relayRoundTripMs / 2),
    };
  }

  private sendFrame(ws: WebSocket, frame: ServerFrame): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      // socket closed mid-write
    }
  }

  private async publishHeartbeat(): Promise<void> {
    await this.relay
      .setGatewayHeartbeat({
        gatewayId: this.gatewayId,
        deploymentId: this.deploymentId,
        region: this.region,
        bootAt: this.bootAt,
        activeSockets: this.sockets.size,
        lastSeenAt: Date.now(),
      })
      .catch(() => {});
  }

  async close(): Promise<void> {
    this.abort.abort();
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    const closing = [...this.sockets.entries()].map(async ([socketId, ws]) => {
      ws.close(1001, "Gateway shutting down");
      await this.cleanupSocket(socketId);
    });
    await Promise.allSettled(closing);
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
