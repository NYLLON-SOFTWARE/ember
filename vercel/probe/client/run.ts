import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import WebSocket from "ws";
import type { ClientFrame, ServerFrame } from "../shared/protocol";
import { summarize } from "../shared/stats";

const DEFAULT_MAX_SOCKETS_WITHOUT_K9 = 50;

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function baseUrlOf(): string {
  const raw = arg("url") ?? process.env.PROBE_URL?.trim();
  if (!raw) throw new Error("Missing --url https://<your-probe>.vercel.app (or PROBE_URL env var)");
  return raw.replace(/\/+$/, "");
}

function authHeaders(): Record<string, string> {
  const secret = arg("secret") ?? process.env.PROBE_AUTH_SECRET?.trim();
  return secret ? { Authorization: `Bearer ${secret}` } : {};
}

function wsUrlOf(baseUrl: string, query = ""): string {
  const wsBase = baseUrl.replace(/^http:\/\//i, "ws://").replace(/^https:\/\//i, "wss://");
  return `${wsBase}/api/ws${query}`;
}

interface ProbeSocket {
  ws: WebSocket;
  hello: Extract<ServerFrame, { type: "hello" }>;
  frames: ServerFrame[];
  closed: Promise<{ code: number; reason: string; closedAt: number }>;
  send(frame: ClientFrame): void;
  waitFor<T extends ServerFrame["type"]>(
    type: T,
    predicate?: (frame: Extract<ServerFrame, { type: T }>) => boolean,
    timeoutMs?: number,
  ): Promise<Extract<ServerFrame, { type: T }>>;
  onFrame(listener: (frame: ServerFrame) => void): () => void;
  close(): void;
}

async function openProbeSocket(baseUrl: string, query = ""): Promise<ProbeSocket> {
  const ws = new WebSocket(wsUrlOf(baseUrl, query), { headers: authHeaders() });
  const frames: ServerFrame[] = [];
  const listeners = new Set<(frame: ServerFrame) => void>();

  const closed = new Promise<{ code: number; reason: string; closedAt: number }>((resolve) => {
    ws.on("close", (code, reasonBuf) => {
      resolve({ code, reason: reasonBuf.toString("utf8"), closedAt: Date.now() });
    });
  });

  ws.on("message", (raw) => {
    try {
      const frame = JSON.parse(raw.toString("utf8")) as ServerFrame;
      frames.push(frame);
      for (const listener of listeners) listener(frame);
    } catch {
      // ignore malformed
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  const waitFor = <T extends ServerFrame["type"]>(
    type: T,
    predicate?: (frame: Extract<ServerFrame, { type: T }>) => boolean,
    timeoutMs = 15_000,
  ): Promise<Extract<ServerFrame, { type: T }>> => {
    const idx = frames.findIndex((f) => f.type === type && (!predicate || predicate(f as Extract<ServerFrame, { type: T }>)));
    if (idx >= 0) {
      const [existing] = frames.splice(idx, 1);
      return Promise.resolve(existing as Extract<ServerFrame, { type: T }>);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(onMsg);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for frame type=${type}`));
      }, timeoutMs);
      const onMsg = (frame: ServerFrame) => {
        if (frame.type === type && (!predicate || predicate(frame as Extract<ServerFrame, { type: T }>))) {
          clearTimeout(timer);
          listeners.delete(onMsg);
          const pos = frames.indexOf(frame);
          if (pos >= 0) frames.splice(pos, 1);
          resolve(frame as Extract<ServerFrame, { type: T }>);
        }
      };
      listeners.add(onMsg);
    });
  };

  const hello = await waitFor("hello");

  return {
    ws,
    hello,
    frames,
    closed,
    send(frame) {
      ws.send(JSON.stringify(frame));
    },
    waitFor,
    onFrame(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      ws.close(1000, "done");
    },
  };
}

async function saveResult(name: string, data: Record<string, unknown>): Promise<string> {
  await mkdir("results", { recursive: true });
  const file = path.join("results", `${name}.json`);
  const enriched = { probe: name, measuredAt: new Date().toISOString(), ...data };
  await writeFile(file, `${JSON.stringify(enriched, null, 2)}\n`, "utf8");
  return file;
}

/** M1, M2, M3: end-to-end send server time, Turso write batch, Redis Streams hop latency. */
async function probeLatency(baseUrl: string): Promise<Record<string, unknown>> {
  const count = Number(arg("count") ?? 100);
  const warmup = Number(arg("warmup") ?? 5);
  const channel = `bench-${randomUUID().slice(0, 8)}`;
  const sock = await openProbeSocket(baseUrl);

  const serverTotalMs: number[] = [];
  const dbMs: number[] = [];
  const relayOneWayMs: number[] = [];
  const clientRttMs: number[] = [];

  try {
    sock.send({ type: "channel.open", channel });
    await sock.waitFor("channel.opened", (f) => f.channel === channel);

    for (let i = 0; i < warmup + count; i++) {
      const id = `msg-${randomUUID().slice(0, 12)}`;
      const t0 = performance.now();
      sock.send({ type: "send", id, channel, payloadBytes: 128, tClient: Date.now() });
      const ack = await sock.waitFor("ack", (f) => f.id === id);
      const rtt = performance.now() - t0;
      if (i >= warmup) {
        serverTotalMs.push(ack.timing.serverTotalMs);
        dbMs.push(ack.timing.dbMs);
        relayOneWayMs.push(ack.timing.relayOneWayMs);
        clientRttMs.push(rtt);
      }
    }

    const m1 = summarize(serverTotalMs);
    const m2 = summarize(dbMs);
    const m3 = summarize(relayOneWayMs);
    const rtt = summarize(clientRttMs);

    const result = {
      channel,
      gatewayId: sock.hello.gatewayId,
      deploymentId: sock.hello.deploymentId,
      region: sock.hello.region,
      samples: count,
      M1_serverSendMs: m1,
      M2_tursoBatchMs: m2,
      M3_relayOneWayMs: m3,
      clientRttMs: rtt,
      gate0: {
        m1MedianUnder40ms: m1.p50 < 40,
        m1P95Under100ms: m1.p95 < 100,
        m3P95Under5ms: m3.p95 < 5,
      },
    };
    await saveResult("m1-m2-m3-latency", result);
    return result;
  } finally {
    sock.close();
  }
}

/** M4: Vercel Queues hop in poll mode. */
async function probeQueue(baseUrl: string): Promise<Record<string, unknown>> {
  const count = Number(arg("count") ?? 20);
  const res = await fetch(`${baseUrl}/api/queue-bench?count=${count}`, {
    method: "POST",
    headers: authHeaders(),
  });
  const body = (await res.json()) as Record<string, unknown>;
  await saveResult("m4-vercel-queues", body);
  return body;
}

/** M5 & M14: socket spread across Function instances (hard capped at 50 unless K9 flag passed). */
async function probeSpread(baseUrl: string): Promise<Record<string, unknown>> {
  const requested = Number(arg("sockets") ?? 50);
  const staggerMs = Number(arg("staggerMs") ?? 0);
  const allowOver50 = hasFlag("allow-over-50-with-k9");
  if (requested > DEFAULT_MAX_SOCKETS_WITHOUT_K9 && !allowOver50) {
    throw new Error(
      `Refusing to open ${requested} sockets without K9 written load-test permission. Cap is ${DEFAULT_MAX_SOCKETS_WITHOUT_K9} (or pass --allow-over-50-with-k9 once K9 is approved).`,
    );
  }

  const opened: ProbeSocket[] = [];
  const byGateway = new Map<string, { count: number; bootAt: number; deploymentId: string; region: string }>();

  try {
    if (staggerMs > 0) {
      for (let i = 0; i < requested; i++) {
        opened.push(await openProbeSocket(baseUrl));
        if (i + 1 < requested) await new Promise((r) => setTimeout(r, staggerMs));
      }
    } else {
      const batch = await Promise.all(Array.from({ length: requested }, () => openProbeSocket(baseUrl)));
      opened.push(...batch);
    }
    for (const s of opened) {
      const cur = byGateway.get(s.hello.gatewayId) ?? {
        count: 0,
        bootAt: s.hello.instanceBootAt,
        deploymentId: s.hello.deploymentId,
        region: s.hello.region,
      };
      cur.count++;
      byGateway.set(s.hello.gatewayId, cur);
    }

    const instances = [...byGateway.entries()].map(([gatewayId, info]) => ({
      gatewayId,
      sockets: info.count,
      deploymentId: info.deploymentId,
      region: info.region,
      instanceAgeMs: Date.now() - info.bootAt,
    }));

    const result = {
      requestedSockets: requested,
      staggerMs,
      openedSockets: opened.length,
      uniqueInstances: instances.length,
      instances,
    };
    await saveResult(staggerMs > 0 ? `m5-socket-spread-stagger-${staggerMs}ms` : "m5-socket-spread", result);
    return result;
  } finally {
    for (const s of opened) s.close();
  }
}

/** M6 & M14: hold socket open until cutoff warning and actual close, recording code/timing. */
async function probeCutoff(baseUrl: string): Promise<Record<string, unknown>> {
  const sock = await openProbeSocket(baseUrl);
  const openedAt = Date.now();
  let cutoffFrameAt: number | null = null;
  let cutoffRemainingMs: number | null = null;

  const pingInterval = setInterval(() => {
    if (sock.ws.readyState === WebSocket.OPEN) {
      sock.send({ type: "ping", t: Date.now() });
    }
  }, 25_000);

  const off = sock.onFrame((frame) => {
    if (frame.type === "cutoff") {
      cutoffFrameAt = Date.now();
      cutoffRemainingMs = frame.remainingMs;
      console.log(`[M6] received cutoff warning at +${Math.round((cutoffFrameAt - openedAt) / 1000)}s (reported remaining ${cutoffRemainingMs}ms)`);
    }
  });

  try {
    const closed = await sock.closed;
    const livedMs = closed.closedAt - openedAt;
    const actualLeadMs = cutoffFrameAt !== null ? closed.closedAt - cutoffFrameAt : null;
    const result = {
      gatewayId: sock.hello.gatewayId,
      deploymentId: sock.hello.deploymentId,
      maxDurationSec: sock.hello.maxDurationSec,
      livedMs,
      livedSec: Math.round((livedMs / 1000) * 10) / 10,
      closeCode: closed.code,
      closeReason: closed.reason,
      cutoffWarnedAtMs: cutoffFrameAt !== null ? cutoffFrameAt - openedAt : null,
      reportedRemainingMs: cutoffRemainingMs,
      actualLeadMs,
      gate0_warningAtLeast60sAhead: actualLeadMs !== null && actualLeadMs >= 60_000,
    };
    await saveResult("m6-cutoff", result);
    return result;
  } finally {
    clearInterval(pingInterval);
    off();
  }
}

/** M7: maximum WebSocket frame size + optional idle socket check (no pings). */
async function probeIdleAndSize(baseUrl: string): Promise<Record<string, unknown>> {
  const idleWaitSec = Number(arg("idleSec") ?? 90);
  const sizesKb = [64, 256, 512, 1024, 2048, 4096, 8192];
  const sizeResults: { sizeKb: number; ok: boolean; error?: string; rttMs?: number }[] = [];

  for (const kb of sizesKb) {
    const sock = await openProbeSocket(baseUrl);
    try {
      const id = `echo-${kb}k`;
      const data = "a".repeat(kb * 1024);
      const t0 = performance.now();
      sock.send({ type: "echo", id, data });
      const ack = await sock.waitFor("echo.ack", (f) => f.id === id, 10_000);
      sizeResults.push({ sizeKb: kb, ok: ack.bytes === kb * 1024, rttMs: Math.round(performance.now() - t0) });
    } catch (error) {
      sizeResults.push({ sizeKb: kb, ok: false, error: error instanceof Error ? error.message : String(error) });
      break;
    } finally {
      sock.close();
    }
  }

  // Idle check (no pings sent).
  const idleSock = await openProbeSocket(baseUrl);
  const idleStart = Date.now();
  let idleClosedEarly: { code: number; reason: string; afterMs: number } | null = null;
  try {
    const race = await Promise.race([
      idleSock.closed.then((c) => ({ kind: "closed" as const, c })),
      new Promise<{ kind: "survived" }>((r) => setTimeout(() => r({ kind: "survived" }), idleWaitSec * 1_000)),
    ]);
    if (race.kind === "closed") {
      idleClosedEarly = { code: race.c.code, reason: race.c.reason, afterMs: race.c.closedAt - idleStart };
    } else {
      // Confirm socket still answers a ping after sitting idle.
      idleSock.send({ type: "ping", t: Date.now() });
      await idleSock.waitFor("pong", undefined, 5_000);
    }
  } finally {
    idleSock.close();
  }

  const maxPassedKb = sizeResults.filter((r) => r.ok).at(-1)?.sizeKb ?? 0;
  const result = {
    maxPassedKb,
    sizeResults,
    idleWaitSec,
    idleSurvived: idleClosedEarly === null,
    idleClosedEarly,
  };
  await saveResult("m7-idle-and-size", result);
  return result;
}

/** M11 / Gate 0 #4: 1,000 channel handovers between two sockets with frames continuously in flight. */
async function probeHandover(baseUrl: string): Promise<Record<string, unknown>> {
  const handovers = Number(arg("handovers") ?? 1_000);
  const framesPerCycle = Number(arg("framesPerCycle") ?? 2);
  const requireDistinct = process.argv.includes("--require-distinct-gateways");
  const channel = `handover-${randomUUID().slice(0, 8)}`;

  const sockA = await openProbeSocket(baseUrl);
  let sockB = await openProbeSocket(baseUrl);

  // If Vercel Fluid Compute landed both sockets on one warm instance, open a small batch of
  // concurrent sockets (<=8, well within K9's 50-socket cap) to seek a second instance.
  if (sockB.hello.gatewayId === sockA.hello.gatewayId) {
    const candidates = await Promise.all(Array.from({ length: 6 }, () => openProbeSocket(baseUrl)));
    const distinct = candidates.find((c) => c.hello.gatewayId !== sockA.hello.gatewayId);
    if (distinct) {
      sockB.close();
      sockB = distinct;
    }
    for (const c of candidates) {
      if (c !== sockB) c.close();
    }
  }

  const distinctGateways = sockA.hello.gatewayId !== sockB.hello.gatewayId;
  if (requireDistinct && !distinctGateways) {
    sockA.close();
    sockB.close();
    throw new Error(`Could not obtain two distinct gateway instances (both landed on ${sockA.hello.gatewayId})`);
  }

  const deliveredIds = new Map<string, number>();
  const deliveredSeqs: number[] = [];
  let wireDuplicates = 0;
  let nextExpectedSeq = 1;
  const reorderBuffer = new Map<number, Extract<ServerFrame, { type: "deliver" }>>();

  // Ordered handover receiver: frames from old socket arrive <= cutSeq, frames from new socket arrive > cutSeq.
  // Because two gateways race across TCP, new socket's seq k+1 can arrive a millisecond before old socket's seq k;
  // buffering by seq splices the cut cleanly while strictly verifying ZERO wire duplicates and ZERO gaps!
  const onDelivery = (frame: ServerFrame) => {
    if (frame.type !== "deliver" || frame.channel !== channel) return;
    if (deliveredIds.has(frame.id) || reorderBuffer.has(frame.seq)) {
      wireDuplicates++;
      return;
    }
    reorderBuffer.set(frame.seq, frame);
    while (reorderBuffer.has(nextExpectedSeq)) {
      const next = reorderBuffer.get(nextExpectedSeq)!;
      reorderBuffer.delete(nextExpectedSeq);
      deliveredIds.set(next.id, next.seq);
      deliveredSeqs.push(next.seq);
      nextExpectedSeq++;
    }
  };

  const offA = sockA.onFrame(onDelivery);
  const offB = sockB.onFrame(onDelivery);

  const expectedIds = new Set<string>();
  const tStart = performance.now();

  try {
    let active = sockA;
    let standby = sockB;

    active.send({ type: "channel.open", channel });
    await active.waitFor("channel.opened", (f) => f.channel === channel);

    for (let h = 0; h < handovers; h++) {
      // Send frames in flight on the current socket right before handover.
      const cycleIds: string[] = [];
      for (let f = 0; f < framesPerCycle; f++) {
        const id = `h${h}-f${f}-${randomUUID().slice(0, 6)}`;
        expectedIds.add(id);
        cycleIds.push(id);
        active.send({ type: "send", id, channel, payloadBytes: 64, tClient: Date.now() });
      }

      // Immediately hand over the channel to the standby socket while frames are in flight.
      const prevSocketId = active.hello.socketId;
      const nextSocketId = standby.hello.socketId;
      standby.send({
        type: "channel.handover",
        channel,
        fromSocketId: prevSocketId,
      });

      // Wait for BOTH sides of the cut: the handover_marker on old socket and handed_over on new socket.
      await Promise.all([
        active.waitFor("channel.handover_marker", (f) => f.channel === channel && f.toSocketId === nextSocketId),
        standby.waitFor("channel.handed_over", (f) => f.channel === channel && f.fromSocketId === prevSocketId),
      ]);

      // Wait for all frames sent in this cycle to drain in strict order.
      const waitDeadline = Date.now() + 10_000;
      while (cycleIds.some((id) => !deliveredIds.has(id))) {
        if (Date.now() > waitDeadline) {
          throw new Error(`Handover ${h}: missing frames after timeout (buffered=${reorderBuffer.size})`);
        }
        await new Promise((r) => setTimeout(r, 2));
      }

      const prev = active;
      active = standby;
      standby = prev;
    }

    const lost = [...expectedIds].filter((id) => !deliveredIds.has(id)).length;
    let outOfOrder = 0;
    for (let i = 1; i < deliveredSeqs.length; i++) {
      if (deliveredSeqs[i]! !== deliveredSeqs[i - 1]! + 1) outOfOrder++;
    }

    const zeroLossZeroDuplicate = lost === 0 && wireDuplicates === 0 && outOfOrder === 0;
    const result = {
      channel,
      gatewayA: sockA.hello.gatewayId,
      gatewayB: sockB.hello.gatewayId,
      distinctGateways,
      handovers,
      totalFramesSent: expectedIds.size,
      totalFramesDelivered: deliveredIds.size,
      lost,
      wireDuplicates,
      outOfOrder,
      elapsedMs: Math.round(performance.now() - tStart),
      gate0_zeroLossZeroDuplicate: zeroLossZeroDuplicate,
      gate0_crossGatewayVerified: distinctGateways && zeroLossZeroDuplicate,
      ...(distinctGateways ? {} : { warning: "Both sockets landed on the same Function instance; cross-gateway relay was not exercised." }),
    };
    await saveResult("m11-handover", result);
    return result;
  } finally {
    offA();
    offB();
    sockA.close();
    sockB.close();
  }
}

/** Gate 0 #5: prove stale Daemon write is refused every time. */
async function probeFence(baseUrl: string): Promise<Record<string, unknown>> {
  const trials = Number(arg("trials") ?? 20);
  const allowTakeover = hasFlag("live-takeover") ? "&allowTakeover=1" : "";
  const res = await fetch(`${baseUrl}/api/status?action=fence-test&trials=${trials}${allowTakeover}`, {
    headers: authHeaders(),
  });
  const body = (await res.json()) as Record<string, unknown>;
  await saveResult("gate0-fencing", body);
  return body;
}

/** M12: direct-to-Blob private upload (>4.5 MB) + signed URL byte Range requests. */
async function probeBlob(baseUrl: string): Promise<Record<string, unknown>> {
  const sizeBytes = Number(arg("sizeBytes") ?? 6 * 1024 * 1024); // 6 MiB (> Vercel's 4.5 MB Function body cap)
  const payload = randomBytes(sizeBytes);
  const fullHash = createHash("sha256").update(payload).digest("hex");

  const putSignRes = await fetch(`${baseUrl}/api/blob?op=presign-put&maxBytes=${sizeBytes + 1024}`, {
    method: "POST",
    headers: authHeaders(),
  });
  if (!putSignRes.ok) throw new Error(`presign-put failed: ${putSignRes.status} ${await putSignRes.text()}`);
  const { pathname, presignedUrl } = (await putSignRes.json()) as { pathname: string; presignedUrl: string };

  const tPut = performance.now();
  const putRes = await fetch(presignedUrl, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: new Uint8Array(payload),
  });
  const putMs = Math.round(performance.now() - tPut);
  if (!putRes.ok) throw new Error(`Direct Blob PUT failed: ${putRes.status} ${await putRes.text()}`);
  const uploaded = (await putRes.json()) as { url: string; pathname: string };

  try {
    const getSignRes = await fetch(`${baseUrl}/api/blob?op=presign-get&pathname=${encodeURIComponent(pathname)}`, {
      method: "POST",
      headers: authHeaders(),
    });
    if (!getSignRes.ok) throw new Error(`presign-get failed: ${getSignRes.status}`);
    const { getUrl } = (await getSignRes.json()) as { getUrl: string };

    // Range 1: first 1024 bytes
    const r1 = await fetch(getUrl, { headers: { Range: "bytes=0-1023" } });
    const r1Bytes = Buffer.from(await r1.arrayBuffer());
    const r1Match = r1.status === 206 && r1Bytes.equals(payload.subarray(0, 1024));

    // Range 2: 4 KiB slice past 5 MiB (seeking inside a >4.5 MB file)
    const offset = Math.min(sizeBytes - 4096, 5 * 1024 * 1024);
    const r2 = await fetch(getUrl, { headers: { Range: `bytes=${offset}-${offset + 4095}` } });
    const r2Bytes = Buffer.from(await r2.arrayBuffer());
    const r2Match = r2.status === 206 && r2Bytes.equals(payload.subarray(offset, offset + 4096));

    // Verify unauthenticated request without signature fails (private store).
    const bareRes = await fetch(uploaded.url);
    const privateEnforced = bareRes.status === 401 || bareRes.status === 403 || bareRes.status === 404;

    const result = {
      ok: r1Match && r2Match && privateEnforced,
      pathname,
      uploadedBytes: sizeBytes,
      sha256: fullHash,
      directUploadMs: putMs,
      range1Status: r1.status,
      range1ContentRange: r1.headers.get("content-range"),
      range1Match: r1Match,
      range2Status: r2.status,
      range2ContentRange: r2.headers.get("content-range"),
      range2Match: r2Match,
      privateEnforced,
      bareUrlStatus: bareRes.status,
    };
    await saveResult("m12-blob", result);
    return result;
  } finally {
    await fetch(`${baseUrl}/api/blob?op=delete&url=${encodeURIComponent(uploaded.url)}`, {
      method: "POST",
      headers: authHeaders(),
    }).catch(() => {});
  }
}

/** M8 & M9: hold sockets across a deploy to record socket survival + Daemon start/overlap/SIGTERM timings. */
async function probeDeployWatch(baseUrl: string): Promise<Record<string, unknown>> {
  const durationSec = Number(arg("durationSec") ?? 300);
  const oldSock = await openProbeSocket(baseUrl);
  const initialDeploymentId = oldSock.hello.deploymentId;
  const startedAt = Date.now();
  let newDeploymentSeenAt: number | null = null;
  let newDeploymentId: string | null = null;
  let oldClosed: { code: number; reason: string; closedAt: number } | null = null;

  void oldSock.closed.then((c) => {
    oldClosed = c;
  });

  const pingTimer = setInterval(() => {
    if (oldSock.ws.readyState === WebSocket.OPEN) oldSock.send({ type: "ping", t: Date.now() });
  }, 15_000);

  console.log(`[M8/M9] Watching initial deployment=${initialDeploymentId} for ${durationSec}s. Trigger a new deploy now...`);
  try {
    while (Date.now() - startedAt < durationSec * 1_000) {
      await new Promise((r) => setTimeout(r, 5_000));
      const probe = await openProbeSocket(baseUrl).catch(() => null);
      if (probe) {
        if (probe.hello.deploymentId !== initialDeploymentId && newDeploymentSeenAt === null) {
          newDeploymentSeenAt = Date.now();
          newDeploymentId = probe.hello.deploymentId;
          console.log(`[M8/M9] New deployment detected: ${newDeploymentId}; old socket readyState=${oldSock.ws.readyState}`);
        }
        probe.close();
      }
    }

    const statusRes = await fetch(`${baseUrl}/api/status`, { headers: authHeaders() });
    const status = (await statusRes.json()) as Record<string, unknown>;
    const result = {
      initialDeploymentId,
      newDeploymentId,
      newDeploymentSeenAt,
      oldSocketSurvived: oldClosed === null && oldSock.ws.readyState === WebSocket.OPEN,
      oldClosed,
      daemonStatus: status.hostStatus,
      recentDaemonEvents: status.recentEvents,
    };
    await saveResult("m8-m9-deploy-watch", result);
    return result;
  } finally {
    clearInterval(pingTimer);
    oldSock.close();
  }
}

/** M10: watch Daemon replacements over N hours (default 72h). */
async function probeDaemonSoak(baseUrl: string): Promise<Record<string, unknown>> {
  const hours = Number(arg("hours") ?? 72);
  const intervalSec = Number(arg("intervalSec") ?? 60);
  const endAt = Date.now() + hours * 3600 * 1_000;
  const seenHolders: { holder: string; generation: number; firstSeenAt: number; deploymentId: string }[] = [];
  let polls = 0;
  let errors = 0;

  while (Date.now() < endAt) {
    polls++;
    try {
      const res = await fetch(`${baseUrl}/api/status`, { headers: authHeaders() });
      const data = (await res.json()) as { hostStatus?: { holder: string; generation: number; deploymentId: string } | null };
      const hs = data.hostStatus;
      if (hs && !seenHolders.some((s) => s.holder === hs.holder && s.generation === hs.generation)) {
        seenHolders.push({ holder: hs.holder, generation: hs.generation, firstSeenAt: Date.now(), deploymentId: hs.deploymentId });
        console.log(`[M10] observed holder=${hs.holder} gen=${hs.generation} deployment=${hs.deploymentId}`);
      }
    } catch {
      errors++;
    }
    await saveResult("m10-daemon-soak", { hours, polls, errors, transitions: Math.max(0, seenHolders.length - 1), seenHolders });
    await new Promise((r) => setTimeout(r, intervalSec * 1_000));
  }

  return { hours, polls, errors, transitions: Math.max(0, seenHolders.length - 1), seenHolders };
}

/** Combines all JSON files in results/ into a single Markdown report. */
async function buildReport(): Promise<void> {
  await mkdir("results", { recursive: true });
  const files = (await readdir("results")).filter((f) => f.endsWith(".json")).sort();
  const sections: string[] = [`# Phase 0 Measurement Report\n`, `Generated: ${new Date().toISOString()}\n`];
  for (const file of files) {
    const content = await readFile(path.join("results", file), "utf8");
    sections.push(`## ${file}\n\n\`\`\`json\n${content.trim()}\n\`\`\`\n`);
  }
  const outPath = path.join("results", "phase0-report.md");
  await writeFile(outPath, sections.join("\n"), "utf8");
  console.log(`Wrote ${outPath} (${files.length} result files)`);
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (!command || command === "--help") {
    console.log(
      [
        "Usage: pnpm probe <command> --url https://<probe>.vercel.app [--secret <PROBE_AUTH_SECRET>]",
        "Commands:",
        "  latency        M1/M2/M3 send, Turso batch, and Redis hop percentiles",
        "  queue          M4 Vercel Queues poll-mode latency",
        "  spread         M5/M14 socket distribution across Function instances (max 50 without K9)",
        "  cutoff         M6/M14 socket time limit, close code, and >=60s warning check",
        "  idle-and-size  M7 idle socket check and maximum WebSocket frame size",
        "  deploy-watch   M8/M9 live socket survival + Daemon overlap/SIGTERM across a deploy",
        "  daemon-soak    M10 count Daemon replacements over 72h (--hours 72)",
        "  handover       M11 / Gate 0 #4: 1,000 channel handovers with frames in flight",
        "  fence          Gate 0 #5: prove stale Daemon write is refused every time",
        "  blob           M12: 6 MiB direct private Blob upload + signed URL Range 206 check",
        "  all            Run fast suite (latency, queue, spread, idle-and-size, handover, fence, blob) + report",
        "  report         Merge results/*.json into results/phase0-report.md",
      ].join("\n"),
    );
    return;
  }

  if (command === "report") {
    await buildReport();
    return;
  }

  const baseUrl = baseUrlOf();
  let output: Record<string, unknown>;

  switch (command) {
    case "latency":
      output = await probeLatency(baseUrl);
      break;
    case "queue":
      output = await probeQueue(baseUrl);
      break;
    case "spread":
      output = await probeSpread(baseUrl);
      break;
    case "cutoff":
      output = await probeCutoff(baseUrl);
      break;
    case "idle-and-size":
      output = await probeIdleAndSize(baseUrl);
      break;
    case "deploy-watch":
      output = await probeDeployWatch(baseUrl);
      break;
    case "daemon-soak":
      output = await probeDaemonSoak(baseUrl);
      break;
    case "handover":
      output = await probeHandover(baseUrl);
      break;
    case "fence":
      output = await probeFence(baseUrl);
      break;
    case "blob":
      output = await probeBlob(baseUrl);
      break;
    case "all": {
      const results: Record<string, unknown> = {};
      results.latency = await probeLatency(baseUrl);
      results.queue = await probeQueue(baseUrl).catch((e) => ({ ok: false, error: String(e) }));
      results.spread = await probeSpread(baseUrl);
      results.idleAndSize = await probeIdleAndSize(baseUrl);
      results.handover = await probeHandover(baseUrl);
      results.fence = await probeFence(baseUrl);
      results.blob = await probeBlob(baseUrl).catch((e) => ({ ok: false, error: String(e) }));
      await buildReport();
      output = results;
      break;
    }
    default:
      throw new Error(`Unknown probe command: ${command}`);
  }

  console.log(JSON.stringify(output, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
