import type { Client } from "@libsql/client/web";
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
  private readonly knownSocketChannels = new Map<string, Set<string>>();
  private readonly channelQueues = new Map<string, Promise<void>>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly abort = new AbortController();
  private renewTimer: ReturnType<typeof setInterval> | null = null;
  private renewInFlight: Promise<void> | null = null;
  private processedFrames = 0;
  private accepting = true;
  private stopping = false;
  private leaseLost = false;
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
    return this.accepting && !this.stopping && !this.leaseLost && this.lease !== null;
  }

  /** Initializes schema, waits until it holds the single-writer lease, and starts consuming `probe:in`. */
  async start(options: { forceAcquire?: boolean; acquireRetryMs?: number } = {}): Promise<LeaseState> {
    await initProbeSchema(this.db);
    const retryMs = options.acquireRetryMs ?? 500;

    while (this.accepting && !this.stopping) {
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

    void this.relay
      .consumeIn(this.abort.signal, (msg) => {
        if (!this.accepting || this.leaseLost) return;
        const arrivedAt = performance.now();
        this.dispatchMessage(msg, arrivedAt);
      })
      .catch((error) => {
        if (!this.abort.signal.aborted) {
          console.error("[daemon] consumeIn error:", error instanceof Error ? error.message : String(error));
        }
      });

    return this.lease;
  }

  /** Routes an incoming relay message onto the appropriate per-channel serial queue(s). */
  private dispatchMessage(msg: RelayInMessage, arrivedAt: number): void {
    if (msg.kind === "socket.close") {
      const sockKey = this.socketKeyOf(msg.gatewayId, msg.socketId);
      const affected = new Set<string>(this.knownSocketChannels.get(sockKey) ?? []);
      for (const [channel, binding] of this.channels) {
        if (binding.socketId === msg.socketId && binding.gatewayId === msg.gatewayId) {
          affected.add(channel);
        }
      }
      this.knownSocketChannels.delete(sockKey);
      for (const channel of affected) {
        const task = this.enqueueForChannel(channel, () => this.closeSocketChannel(channel, msg.gatewayId, msg.socketId));
        this.trackInFlight(task);
      }
      return;
    }

    const sockKey = this.socketKeyOf(msg.gatewayId, msg.socketId);
    if (msg.kind === "channel.open" || msg.kind === "channel.handover" || msg.kind === "send") {
      let set = this.knownSocketChannels.get(sockKey);
      if (!set) {
        set = new Set();
        this.knownSocketChannels.set(sockKey, set);
      }
      set.add(msg.channel);
    }

    const task = this.enqueueForChannel(msg.channel, () => this.handleMessage(msg, arrivedAt));
    this.trackInFlight(task);
  }

  private async closeSocketChannel(channel: string, gatewayId: string, socketId: string): Promise<void> {
    if (!this.lease || this.leaseLost) return;
    const binding = this.channels.get(channel);
    if (binding && binding.socketId === socketId && binding.gatewayId === gatewayId) {
      this.channels.delete(channel);
    }
  }

  /** Processes one message directly (also exposed for deterministic unit tests). */
  async handleMessage(msg: RelayInMessage, arrivedAt = performance.now()): Promise<void> {
    const lease = this.lease;
    // Allow accepted frames queued before shutdown() to drain; abort immediately only on lease loss.
    if (!lease || this.leaseLost) return;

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
        this.knownSocketChannels.get(this.socketKeyOf(msg.gatewayId, msg.socketId))?.delete(msg.channel);
        return;
      }

      case "socket.close": {
        for (const [channel, binding] of this.channels) {
          if (binding.socketId === msg.socketId && binding.gatewayId === msg.gatewayId) {
            this.channels.delete(channel);
          }
        }
        this.knownSocketChannels.delete(this.socketKeyOf(msg.gatewayId, msg.socketId));
        return;
      }

      case "send": {
        const daemonStart = arrivedAt;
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

  /** Stops accepting frames, drains in-flight DB batches, waits for any active lease renewal, releases the lease, and logs timing (M9). */
  async shutdown(reason: string): Promise<{ drainMs: number }> {
    if (this.stopping) return { drainMs: 0 };
    const sigtermAt = Date.now();
    this.accepting = false;
    this.stopping = true;
    this.abort.abort();
    if (this.renewTimer) {
      clearInterval(this.renewTimer);
      this.renewTimer = null;
    }

    // Drain every accepted channel task AND wait for any in-flight renewal before releasing the lease
    // so a concurrent renewLease() cannot extend the lease after releaseLease().
    const pending: Promise<unknown>[] = [...this.inFlight];
    if (this.renewInFlight) pending.push(this.renewInFlight);
    await Promise.allSettled(pending);
    const drainMs = Date.now() - sigtermAt;

    if (this.lease && !this.leaseLost) {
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

  private socketKeyOf(gatewayId: string, socketId: string): string {
    return `${gatewayId}:${socketId}`;
  }

  private enqueueForChannel(key: string, work: () => Promise<void>): Promise<void> {
    const prev = this.channelQueues.get(key) ?? Promise.resolve();
    const run = async () => {
      try {
        await work();
      } catch (error) {
        console.error(`[daemon] channel task error (${key}):`, error instanceof Error ? error.message : String(error));
      }
    };
    const next = prev.then(run, run);
    const cleanup = next.finally(() => {
      if (this.channelQueues.get(key) === cleanup) this.channelQueues.delete(key);
    });
    this.channelQueues.set(key, cleanup);
    return next;
  }

  private trackInFlight(task: Promise<void>): void {
    this.inFlight.add(task);
    void task
      .catch(() => {})
      .finally(() => {
        this.inFlight.delete(task);
      });
  }

  private tickRenew(): Promise<void> {
    if (!this.accepting || this.stopping || this.leaseLost || !this.lease) return Promise.resolve();
    if (this.renewInFlight) return this.renewInFlight;
    const activeLease = this.lease;
    const p = (async () => {
      try {
        const renewed = await renewLease(this.db, activeLease, this.leaseTtlMs);
        if (!renewed) {
          await this.handleLeaseLost("lease renewal returned 0 rows");
          return;
        }
        if (!this.leaseLost) {
          this.lease = renewed;
          await this.publishHostStatus();
        }
      } catch (error) {
        console.error("[daemon] lease renewal error:", error instanceof Error ? error.message : String(error));
      }
    })();
    const tracked = p.finally(() => {
      if (this.renewInFlight === tracked) this.renewInFlight = null;
    });
    this.renewInFlight = tracked;
    return tracked;
  }

  private async handleLeaseLost(reason: string): Promise<void> {
    if (this.leaseLost) return;
    this.leaseLost = true;
    this.accepting = false;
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
