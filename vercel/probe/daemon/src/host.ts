import type { Client } from "@libsql/client";
import {
  acquireLease,
  initProbeSchema,
  recordProbeEvent,
  releaseLease,
  renewLease,
  StaleLeaseError,
  writeProbeMessageFenced,
  type LeaseState,
} from "../../shared/db";
import type { RelayInMessage, RelayOutMessage } from "../../shared/protocol";
import type { RelayTransport } from "../../shared/redis";

interface ChannelBinding {
  gatewayId: string;
  socketId: string;
  nextSeq: number;
  /** Ring buffer of recent deliveries so handover replays anything missed after `lastSeq`. */
  history: { seq: number; msg: Extract<RelayOutMessage, { kind: "deliver" }> }[];
}

export interface ProbeHostOptions {
  holder: string;
  deploymentId: string;
  leaseTtlMs?: number;
  leaseRenewMs?: number;
  onLeaseLost?: (reason: string) => void;
}

const MAX_CHANNEL_HISTORY = 256;

export class ProbeHost {
  readonly bootAt = Date.now();
  private lease: LeaseState | null = null;
  private readonly channels = new Map<string, ChannelBinding>();
  private readonly channelQueues = new Map<string, Promise<void>>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly abort = new AbortController();
  private renewTimer: ReturnType<typeof setInterval> | null = null;
  private processedFrames = 0;
  private stopping = false;
  private acquiredAt = 0;

  private readonly leaseTtlMs: number;
  private readonly leaseRenewMs: number;

  constructor(
    private readonly db: Client,
    private readonly relay: RelayTransport,
    private readonly options: ProbeHostOptions,
  ) {
    this.leaseTtlMs = options.leaseTtlMs ?? 8_000;
    this.leaseRenewMs = options.leaseRenewMs ?? 2_000;
  }

  get currentLease(): LeaseState | null {
    return this.lease;
  }

  get isHealthy(): boolean {
    return !this.stopping && this.lease !== null;
  }

  /** Initializes schema, waits until it holds the single-writer lease, and starts consuming `probe:in`. */
  async start(options: { forceAcquire?: boolean; acquireRetryMs?: number } = {}): Promise<LeaseState> {
    await initProbeSchema(this.db);
    const retryMs = options.acquireRetryMs ?? 500;

    while (!this.stopping) {
      const acquired = await acquireLease(this.db, this.options.holder, this.leaseTtlMs, {
        force: options.forceAcquire,
      });
      if (acquired) {
        this.lease = acquired;
        this.acquiredAt = Date.now();
        break;
      }
      await new Promise((r) => setTimeout(r, retryMs));
    }

    if (!this.lease) throw new Error("Stopped before acquiring lease");

    await recordProbeEvent(this.db, {
      kind: "daemon.started",
      holder: this.lease.holder,
      generation: this.lease.generation,
      detail: {
        deploymentId: this.options.deploymentId,
        bootAt: this.bootAt,
        acquiredAt: this.acquiredAt,
        startupMs: this.acquiredAt - this.bootAt,
        leaseRenewMs: this.leaseRenewMs,
        leaseTtlMs: this.leaseTtlMs,
      },
    });
    await this.publishHostStatus();

    this.renewTimer = setInterval(() => {
      void this.tickRenew();
    }, this.leaseRenewMs);
    this.renewTimer.unref?.();

    void this.relay.consumeIn(this.abort.signal, (msg) => {
      if (this.stopping) return;
      const task = this.enqueueForChannel(this.channelKeyOf(msg), () => this.handleMessage(msg));
      this.trackInFlight(task);
    });

    return this.lease;
  }

  /** Processes one message directly (also exposed for deterministic unit tests). */
  async handleMessage(msg: RelayInMessage): Promise<void> {
    const lease = this.lease;
    if (!lease || this.stopping) return;

    switch (msg.kind) {
      case "channel.open": {
        const existing = this.channels.get(msg.channel);
        if (existing) {
          existing.gatewayId = msg.gatewayId;
          existing.socketId = msg.socketId;
        } else {
          this.channels.set(msg.channel, {
            gatewayId: msg.gatewayId,
            socketId: msg.socketId,
            nextSeq: 0,
            history: [],
          });
        }
        await this.relay.publishOut(msg.gatewayId, {
          kind: "channel.opened",
          socketId: msg.socketId,
          channel: msg.channel,
          leaseGen: lease.generation,
          tServer: Date.now(),
        });
        return;
      }

      case "channel.handover": {
        const existing = this.channels.get(msg.channel);
        const prevGatewayId = existing?.gatewayId;
        const prevSocketId = existing?.socketId;
        const cutSeq = existing?.nextSeq ?? 0;

        if (!existing) {
          this.channels.set(msg.channel, {
            gatewayId: msg.gatewayId,
            socketId: msg.socketId,
            nextSeq: 0,
            history: [],
          });
        } else {
          // Atomically re-route the channel between frame `cutSeq` (sent only to prevSocketId)
          // and frame `cutSeq + 1` (sent only to msg.socketId).
          existing.gatewayId = msg.gatewayId;
          existing.socketId = msg.socketId;
        }

        const tServer = Date.now();
        const publishes: Promise<string>[] = [];
        if (prevGatewayId && prevSocketId) {
          publishes.push(
            this.relay.publishOut(prevGatewayId, {
              kind: "channel.handover_marker",
              socketId: prevSocketId,
              channel: msg.channel,
              toSocketId: msg.socketId,
              cutSeq,
              leaseGen: lease.generation,
              tServer,
            }),
          );
        }
        publishes.push(
          this.relay.publishOut(msg.gatewayId, {
            kind: "channel.handed_over",
            socketId: msg.socketId,
            channel: msg.channel,
            fromSocketId: msg.fromSocketId,
            cutSeq,
            leaseGen: lease.generation,
            tServer,
          }),
        );
        await Promise.all(publishes);
        return;
      }

      case "channel.close": {
        const binding = this.channels.get(msg.channel);
        if (binding && binding.socketId === msg.socketId && binding.gatewayId === msg.gatewayId) {
          this.channels.delete(msg.channel);
        }
        return;
      }

      case "socket.close": {
        for (const [channel, binding] of this.channels) {
          if (binding.socketId === msg.socketId && binding.gatewayId === msg.gatewayId) {
            this.channels.delete(channel);
          }
        }
        return;
      }

      case "send": {
        const daemonStart = performance.now();
        let binding = this.channels.get(msg.channel);
        if (!binding) {
          binding = {
            gatewayId: msg.gatewayId,
            socketId: msg.socketId,
            nextSeq: 0,
            history: [],
          };
          this.channels.set(msg.channel, binding);
        }

        const seq = binding.nextSeq + 1;
        try {
          const { dbMs } = await writeProbeMessageFenced(this.db, lease, {
            id: msg.id,
            channel: msg.channel,
            seq,
            payloadBytes: msg.payloadBytes,
            createdAt: Date.now(),
          });

          binding.nextSeq = seq;
          this.processedFrames++;
          const daemonTotalMs = performance.now() - daemonStart;

          const deliver: Extract<RelayOutMessage, { kind: "deliver" }> = {
            kind: "deliver",
            socketId: binding.socketId,
            id: msg.id,
            channel: msg.channel,
            seq,
            payloadBytes: msg.payloadBytes,
            leaseGen: lease.generation,
            tClient: msg.tClient,
            dbMs,
            daemonTotalMs,
          };
          binding.history.push({ seq, msg: deliver });
          if (binding.history.length > MAX_CHANNEL_HISTORY) {
            binding.history.splice(0, binding.history.length - MAX_CHANNEL_HISTORY);
          }

          // Deliver to the channel's current owner (even if handed over while the DB write ran!)
          // and send the ack back to the sender's gateway for M1/M3 timing.
          await Promise.all([
            this.relay.publishOut(msg.gatewayId, {
              kind: "ack",
              socketId: msg.socketId,
              id: msg.id,
              channel: msg.channel,
              seq,
              leaseGen: lease.generation,
              tClient: msg.tClient,
              dbMs,
              daemonTotalMs,
            }),
            this.relay.publishOut(binding.gatewayId, deliver),
          ]);
        } catch (error) {
          if (error instanceof StaleLeaseError) {
            await this.handleLeaseLost("fenced write rejected");
            return;
          }
          await this.relay.publishOut(msg.gatewayId, {
            kind: "error",
            socketId: msg.socketId,
            id: msg.id,
            leaseGen: lease.generation,
            message: error instanceof Error ? error.message : "Database write failed",
          });
        }
      }
    }
  }

  /** Stops accepting frames, drains in-flight DB batches, releases the lease, and logs timing (M9). */
  async shutdown(reason: string): Promise<{ drainMs: number }> {
    if (this.stopping) return { drainMs: 0 };
    const sigtermAt = Date.now();
    this.stopping = true;
    this.abort.abort();
    if (this.renewTimer) {
      clearInterval(this.renewTimer);
      this.renewTimer = null;
    }

    await Promise.allSettled([...this.inFlight]);
    const drainMs = Date.now() - sigtermAt;

    if (this.lease) {
      const lease = this.lease;
      await releaseLease(this.db, lease).catch(() => {});
      await recordProbeEvent(this.db, {
        kind: "daemon.stopped",
        holder: lease.holder,
        generation: lease.generation,
        detail: {
          reason,
          deploymentId: this.options.deploymentId,
          sigtermAt,
          drainMs,
          processedFrames: this.processedFrames,
        },
      }).catch(() => {});
      await this.relay
        .setHostStatus({
          holder: lease.holder,
          generation: lease.generation,
          deploymentId: this.options.deploymentId,
          bootAt: this.bootAt,
          acquiredAt: this.acquiredAt,
          lastSeenAt: Date.now(),
          sigtermAt,
          drainMs,
          processedFrames: this.processedFrames,
          leaseRenewMs: this.leaseRenewMs,
        })
        .catch(() => {});
    }

    return { drainMs };
  }

  private channelKeyOf(msg: RelayInMessage): string {
    return msg.kind === "socket.close" ? `__socket__:${msg.gatewayId}:${msg.socketId}` : msg.channel;
  }

  private enqueueForChannel(key: string, work: () => Promise<void>): Promise<void> {
    const prev = this.channelQueues.get(key) ?? Promise.resolve();
    const next = prev.then(work, work);
    const cleanup = next.finally(() => {
      if (this.channelQueues.get(key) === cleanup) this.channelQueues.delete(key);
    });
    this.channelQueues.set(key, cleanup);
    return next;
  }

  private trackInFlight(task: Promise<void>): void {
    this.inFlight.add(task);
    void task.finally(() => this.inFlight.delete(task));
  }

  private async tickRenew(): Promise<void> {
    if (this.stopping || !this.lease) return;
    try {
      const renewed = await renewLease(this.db, this.lease, this.leaseTtlMs);
      if (!renewed) {
        await this.handleLeaseLost("lease renewal returned 0 rows");
        return;
      }
      this.lease = renewed;
      await this.publishHostStatus();
    } catch (error) {
      console.error("[daemon] lease renewal error:", error instanceof Error ? error.message : String(error));
    }
  }

  private async handleLeaseLost(reason: string): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.abort.abort();
    if (this.renewTimer) {
      clearInterval(this.renewTimer);
      this.renewTimer = null;
    }
    const lost = this.lease;
    this.lease = null;
    if (lost) {
      await recordProbeEvent(this.db, {
        kind: "daemon.lease_lost",
        holder: lost.holder,
        generation: lost.generation,
        detail: { reason, deploymentId: this.options.deploymentId },
      }).catch(() => {});
    }
    this.options.onLeaseLost?.(reason);
  }

  private async publishHostStatus(): Promise<void> {
    if (!this.lease) return;
    await this.relay
      .setHostStatus({
        holder: this.lease.holder,
        generation: this.lease.generation,
        deploymentId: this.options.deploymentId,
        bootAt: this.bootAt,
        acquiredAt: this.acquiredAt,
        lastSeenAt: Date.now(),
        processedFrames: this.processedFrames,
        leaseRenewMs: this.leaseRenewMs,
      })
      .catch(() => {});
  }
}
