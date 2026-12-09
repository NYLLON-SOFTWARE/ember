import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { searchQuery, type RoomId, type SearchResults, type ServerFrame, type SharedRoom } from "@ember/protocol";
import type { RoomSocket, StressEmberClient, WorkspaceSocket } from "./client.ts";
import { createPatternBuffer, createSolidPng, paragraph, sha256Hex } from "./fixtures.ts";
import { openLiveBrowserObserver, type LiveBrowserObserver } from "./phase-browser.ts";
import type { SetupContext } from "./phase-setup.ts";
import {
  assert,
  roundMs,
  summarizeLatency,
  type BrowserUnderLoadMetrics,
  type CheckRunner,
  type LoadMetrics,
} from "./stats.ts";

export type LoadScale = "light" | "medium" | "heavy";

export interface LoadProfile {
  readonly scale: LoadScale;
  readonly users: number;
  readonly rooms: number;
  readonly socketStaggerMs: number;
  readonly fanoutMessages: number;
  readonly fanoutRatePerSec: number;
  readonly uploadCount: number;
  readonly largeUploadCount: number;
  readonly largeUploadBytes: number;
  readonly range206Count: number;
  readonly searchQueries: number;
  readonly searchConcurrency: number;
  readonly stormMessages: number;
  readonly soakDurationMs: number;
}

export const LOAD_PROFILES: Record<LoadScale, LoadProfile> = {
  light: {
    scale: "light",
    users: 20,
    rooms: 1,
    socketStaggerMs: 150,
    fanoutMessages: 100,
    fanoutRatePerSec: 10,
    uploadCount: 5,
    largeUploadCount: 1,
    largeUploadBytes: 6 * 1024 * 1024,
    range206Count: 10,
    searchQueries: 30,
    searchConcurrency: 6,
    stormMessages: 10,
    soakDurationMs: 20_000,
  },
  medium: {
    scale: "medium",
    users: 50,
    rooms: 3,
    socketStaggerMs: 150,
    fanoutMessages: 300,
    fanoutRatePerSec: 20,
    uploadCount: 10,
    largeUploadCount: 2,
    largeUploadBytes: 6 * 1024 * 1024,
    range206Count: 25,
    searchQueries: 100,
    searchConcurrency: 10,
    stormMessages: 20,
    soakDurationMs: 60_000,
  },
  heavy: {
    scale: "heavy",
    users: 100,
    rooms: 5,
    socketStaggerMs: 150,
    fanoutMessages: 500,
    fanoutRatePerSec: 25,
    uploadCount: 20,
    largeUploadCount: 4,
    largeUploadBytes: 6 * 1024 * 1024,
    range206Count: 50,
    searchQueries: 200,
    searchConcurrency: 12,
    stormMessages: 30,
    soakDurationMs: 180_000,
  },
};

async function waitForCondition(predicate: () => boolean, timeoutMs: number, pollMs = 25): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return true;
    await sleep(pollMs);
  }
  return predicate();
}

async function runPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  laneStaggerMs = 0,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  async function lane(laneIndex: number): Promise<void> {
    if (laneStaggerMs > 0 && laneIndex > 0) {
      await sleep(laneIndex * laneStaggerMs);
    }
    while (next < items.length) {
      const idx = next++;
      results[idx] = await worker(items[idx]!, idx);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, (_, laneIndex) => lane(laneIndex)),
  );
  return results;
}

export async function runLoadPhase(
  client: StressEmberClient,
  runner: CheckRunner,
  setup: SetupContext,
  profile: LoadProfile,
  tag: string,
  options: { readonly browser?: boolean } = {},
): Promise<LoadMetrics> {
  const activeUsers = setup.users.slice(0, Math.min(profile.users, setup.users.length));
  const userCount = activeUsers.length;

  // Create dedicated load-test open rooms
  const loadRooms: SharedRoom[] = [];
  for (let r = 0; r < profile.rooms; r++) {
    loadRooms.push(
      await client.createRoom(setup.admin, {
        name: `st-load-${r + 1}-${tag}`,
        kind: "open",
      }),
    );
  }

  const roomSockets: RoomSocket[] = [];
  const workspaceSockets: WorkspaceSocket[] = [];
  const openLatencies: number[] = [];
  let browserObserver: LiveBrowserObserver | null = null;
  let browserUnderLoad: BrowserUnderLoadMetrics | null = null;

  // Map each room to its member sockets (each user joins loadRooms[i % rooms])
  const roomGroups = new Map<RoomId, RoomSocket[]>();
  for (const room of loadRooms) roomGroups.set(room.id, []);

  try {
    // =========================================================================
    // 1. Staggered Concurrent Socket Ramp (Fluid Compute packing check)
    // =========================================================================
    await runner.check(
      "Phase 3",
      "Load: Socket Ramp",
      `Open ${userCount * 2} concurrent WS sockets (${userCount} room + ${userCount} workspace, ${profile.socketStaggerMs}ms stagger)`,
      async () => {
        const pending: Array<Promise<void>> = [];
        for (let i = 0; i < userCount; i++) {
          const user = activeUsers[i]!;
          const targetRoom = loadRooms[i % loadRooms.length]!;
          const delayMs = i * profile.socketStaggerMs;
          const halfStaggerMs = Math.floor(profile.socketStaggerMs / 2);
          pending.push(
            (async () => {
              if (delayMs > 0) await sleep(delayMs);
              await Promise.all([
                client.openWorkspaceSocket(user.session, 30_000).then((wsRes) => {
                  openLatencies.push(wsRes.openMs);
                  workspaceSockets.push(wsRes.socket);
                }),
                (async () => {
                  if (halfStaggerMs > 0) await sleep(halfStaggerMs);
                  const roomRes = await client.openRoomSocket(user.session, targetRoom.id, {
                    visible: true,
                    timeoutMs: 30_000,
                  });
                  openLatencies.push(roomRes.openMs);
                  roomSockets.push(roomRes.socket);
                  roomGroups.get(targetRoom.id)!.push(roomRes.socket);
                })(),
              ]);
            })(),
          );
        }
        await Promise.all(pending);
        assert(
          roomSockets.length === userCount && workspaceSockets.length === userCount,
          `opened ${roomSockets.length}/${userCount} room and ${workspaceSockets.length}/${userCount} workspace sockets`,
        );
        const s = summarizeLatency(openLatencies);
        return `p50=${s?.p50Ms ?? 0}ms, p95=${s?.p95Ms ?? 0}ms, max=${s?.maxMs ?? 0}ms`;
      },
    );

    // Let presence join broadcasts settle before measuring fanout
    await sleep(300);

    // Optional: mount 2 live Chromium tabs inside the hot room BEFORE the fanout storm starts
    if (options.browser) {
      browserObserver = await openLiveBrowserObserver(client.origin, {
        roomId: loadRooms[0]!.id,
        userA: setup.users[0]!.session,
        userB: setup.users[1]!.session,
        tag,
      });
      if (!browserObserver) {
        runner.skip(
          "Phase 3",
          "Load: Live Browser",
          "2 real Chromium tabs open during fanout storm (live WS, CSP Blob PUT, rAF smoothness)",
          "Playwright not installed (run `pnpm --filter @ember/e2e exec playwright install chromium`)",
        );
      }
    }

    // =========================================================================
    // 2. Broadcast Fanout Burst (with live Chromium observer running alongside)
    // =========================================================================
    const ackLatencies: number[] = [];
    const deliveryLatencies: number[] = [];
    const completionLatencies: number[] = [];
    let expectedDeliveries = 0;
    let receivedDeliveries = 0;
    let fanoutDeliveriesPerSec = 0;
    let fanoutOutOfOrder = 0;
    const burstTailMarker = `load-burst-${tag} final-tail`;
    const lastHotRoomIndex =
      profile.fanoutMessages - 1 - ((profile.fanoutMessages - 1) % loadRooms.length);

    let browserActionsPromise: Promise<void> | null = null;
    let browserActionsError: unknown = null;

    await runner.check(
      "Phase 3",
      "Load: Fanout Burst",
      `Send ${profile.fanoutMessages} messages @ ${profile.fanoutRatePerSec}/s across ${loadRooms.length} room(s) (0 lost, 0 out-of-order)`,
      async () => {
        const sentAt = new Map<string, { at: number; senderUserId: string; listeners: number; count: number; lastMs: number }>();

        for (const sock of roomSockets) {
          sock.onFrame = (frame: ServerFrame, at: number) => {
            if (frame.type !== "message.created") return;
            const info = sentAt.get(frame.message.clientMessageId);
            if (!info) return;
            const elapsed = at - info.at;
            if (sock.session.user.id === info.senderUserId) {
              ackLatencies.push(elapsed);
            } else {
              deliveryLatencies.push(elapsed);
              receivedDeliveries++;
              info.count++;
              if (elapsed > info.lastMs) info.lastMs = elapsed;
            }
          };
        }

        // Kick off real Chromium composer send + direct-Blob upload concurrently during the burst
        if (browserObserver) {
          const obs = browserObserver;
          browserActionsPromise = obs
            .verifyLiveActions()
            .then(() => {})
            .catch((err: unknown) => {
              browserActionsError = err;
            });
        }

        const burstStart = performance.now();
        const intervalMs = Math.max(1, 1000 / profile.fanoutRatePerSec);
        for (let i = 0; i < profile.fanoutMessages; i++) {
          const target = burstStart + i * intervalMs;
          const wait = target - performance.now();
          if (wait > 1) await sleep(wait);

          const room = loadRooms[i % loadRooms.length]!;
          const members = roomGroups.get(room.id)!;
          const sender = members[i % members.length]!;
          const listeners = Math.max(0, members.length - 1);
          expectedDeliveries += listeners;

          const cid = `load-fanout-${tag}-${i}-${randomUUID().slice(0, 8)}`;
          sentAt.set(cid, {
            at: performance.now(),
            senderUserId: sender.session.user.id,
            listeners,
            count: 0,
            lastMs: 0,
          });
          const bodyText =
            i === lastHotRoomIndex
              ? `${burstTailMarker} (#${i})`
              : `load-burst-${tag} msg #${i} fanout check`;
          sender.send({
            type: "message.create",
            clientMessageId: cid,
            body: paragraph(bodyText),
          });
        }

        const burstSettled = await waitForCondition(
          () => receivedDeliveries >= expectedDeliveries && ackLatencies.length >= profile.fanoutMessages,
          45_000,
        );
        const burstDurationMs = performance.now() - burstStart;
        for (const sock of roomSockets) sock.onFrame = null;

        for (const info of sentAt.values()) {
          if (info.listeners > 0 && info.count === info.listeners) {
            completionLatencies.push(info.lastMs);
          }
        }
        fanoutDeliveriesPerSec = Math.round((receivedDeliveries / Math.max(1, burstDurationMs)) * 1000);
        fanoutOutOfOrder = roomSockets.reduce((sum, s) => sum + s.outOfOrder, 0);
        const lost = expectedDeliveries - receivedDeliveries;

        assert(
          burstSettled && ackLatencies.length >= profile.fanoutMessages,
          `received only ${ackLatencies.length}/${profile.fanoutMessages} sender acks and ${receivedDeliveries}/${expectedDeliveries} deliveries`,
        );
        assert(lost === 0, `lost ${lost} of ${expectedDeliveries} fanout deliveries`);
        assert(fanoutOutOfOrder === 0, `observed ${fanoutOutOfOrder} out-of-order seq frames`);

        const deliv = summarizeLatency(deliveryLatencies);
        return `${receivedDeliveries} deliveries (${fanoutDeliveriesPerSec}/s), p50=${deliv?.p50Ms ?? 0}ms, p95=${deliv?.p95Ms ?? 0}ms`;
      },
    );

    if (browserObserver) {
      const obs = browserObserver;
      await runner.check(
        "Phase 3",
        "Load: Live Browser",
        "2 real Chromium tabs during fanout storm: live composer WS, browser CSP direct Blob PUT, burst tail rendered, rAF smoothness, 0 errors",
        async () => {
          if (browserActionsPromise) await browserActionsPromise;
          if (browserActionsError) throw browserActionsError;
          browserUnderLoad = await obs.finalizeAndVerify(burstTailMarker);
          return `send->render=${browserUnderLoad.liveSendReceiveMs}ms, directBlobPUT=${browserUnderLoad.browserDirectUploadMs}ms, rAF p95=${browserUnderLoad.p95FrameGapMs}ms (max ${browserUnderLoad.maxFrameGapMs}ms), 0 errors`;
        },
      );
      await obs.close();
      browserObserver = null;
    }

    // =========================================================================
    // 3. Concurrent Direct-to-Blob Uploads + Range 206 Downloads
    // =========================================================================
    const uploadLatencies: number[] = [];
    const rangeLatencies: number[] = [];
    let uploadedBytesTotal = 0;
    // Brief 25 ms ramp avoids same-millisecond cold TLS/SYN bursts while keeping HTTP lanes genuinely concurrent.
    const httpLaneRampMs = Math.min(25, profile.socketStaggerMs);

    await runner.check(
      "Phase 3",
      "Load: Blob & Range 206",
      `${profile.uploadCount} concurrent direct Blob uploads (incl. ${profile.largeUploadCount}x ${(profile.largeUploadBytes / (1024 * 1024)).toFixed(1)} MiB) + ${profile.range206Count} Range 206 downloads`,
      async () => {
        const filesToUpload = Array.from({ length: profile.uploadCount }, (_, i) => {
          const isLarge = i < profile.largeUploadCount;
          if (isLarge) {
            return {
              name: `load-big-${i}-${tag}.bin`,
              type: "application/octet-stream",
              bytes: createPatternBuffer(profile.largeUploadBytes, 0x1000 + i),
            };
          }
          return {
            name: `load-img-${i}-${tag}.png`,
            type: "image/png",
            bytes: createSolidPng(160, 120, (i * 41) % 255, (i * 73) % 255, 180),
          };
        });

        const uploadedRefs = await runPool(
          filesToUpload,
          Math.min(5, filesToUpload.length),
          async (file, i) => {
            const user = activeUsers[i % activeUsers.length]!;
            const room = loadRooms[i % loadRooms.length]!;
            const res = await client.uploadFile(user.session, room.id, file);
            uploadLatencies.push(res.durationMs);
            uploadedBytesTotal += file.bytes.byteLength;
            assert(res.message.attachment !== undefined, "uploaded file missing attachment");
            return {
              url: res.message.attachment.url,
              bytes: file.bytes,
              session: user.session,
            };
          },
          httpLaneRampMs,
        );

        // Pick large files (or all files) for Range 206 downloads
        const rangeJobs = Array.from({ length: profile.range206Count }, (_, i) => uploadedRefs[i % uploadedRefs.length]!);
        await runPool(
          rangeJobs,
          Math.min(8, rangeJobs.length),
          async (ref, i) => {
            const sliceLen = Math.min(4096, ref.bytes.byteLength);
            const maxOffset = Math.max(0, ref.bytes.byteLength - sliceLen);
            const start = maxOffset > 0 ? (i * 4096) % maxOffset : 0;
            const end = start + sliceLen - 1;
            const started = performance.now();
            const res = await client.request(ref.url, {
              method: "GET",
              session: ref.session,
              headers: { Range: `bytes=${start}-${end}` },
              expected: [206],
            });
            const body = new Uint8Array(await res.arrayBuffer());
            rangeLatencies.push(performance.now() - started);
            assert(
              sha256Hex(body) === sha256Hex(ref.bytes.subarray(start, end + 1)),
              `Range 206 SHA-256 mismatch at ${start}-${end}`,
            );
          },
          httpLaneRampMs,
        );

        const uStat = summarizeLatency(uploadLatencies);
        const rStat = summarizeLatency(rangeLatencies);
        return `upload p50=${uStat?.p50Ms ?? 0}ms, range206 p50=${rStat?.p50Ms ?? 0}ms, p95=${rStat?.p95Ms ?? 0}ms`;
      },
    );

    // =========================================================================
    // 4. Concurrent Turso FTS5 Search Stress
    // =========================================================================
    const searchLatencies: number[] = [];
    let searchCatchUpMs: number | null = null;

    await runner.check(
      "Phase 3",
      "Load: FTS5 Search",
      `Index catch-up + ${profile.searchQueries} concurrent FTS5 queries (concurrency=${profile.searchConcurrency})`,
      async () => {
        const loadSentinel = `loadfts${tag.replace(/[^a-z0-9]/gi, "").toLowerCase()}`;
        const postedAt = performance.now();
        await roomSockets[0]!.post(paragraph(`Concurrent search target ${loadSentinel} across Turso`));

        // Poll until indexed
        const searcher = activeUsers[activeUsers.length - 1]!.session;
        const deadline = performance.now() + 25_000;
        let indexed = false;
        while (performance.now() < deadline) {
          const { data } = await client.getJson<SearchResults>(
            `/api/searches?${searchQuery({ q: loadSentinel })}`,
            { session: searcher },
          );
          if (data.matches.length >= 1) {
            indexed = true;
            searchCatchUpMs = roundMs(performance.now() - postedAt);
            break;
          }
          await sleep(100);
        }
        assert(indexed, `FTS5 sentinel "${loadSentinel}" was not indexed within 25s`);

        const queries = Array.from({ length: profile.searchQueries }, (_, i) => ({
          q: i % 3 === 0 ? loadSentinel : i % 3 === 1 ? `load-burst-${tag}` : `nomatchload${i}`,
          expectMin: i % 3 === 2 ? 0 : 1,
          session: activeUsers[i % activeUsers.length]!.session,
        }));

        await runPool(
          queries,
          profile.searchConcurrency,
          async (job) => {
            const started = performance.now();
            const { data } = await client.getJson<SearchResults>(
              `/api/searches?${searchQuery({ q: job.q })}`,
              { session: job.session },
            );
            searchLatencies.push(performance.now() - started);
            if (job.expectMin > 0) {
              assert(data.matches.length >= job.expectMin, `search "${job.q}" returned 0 matches`);
            }
          },
          httpLaneRampMs,
        );

        const s = summarizeLatency(searchLatencies);
        return `catchUp=${searchCatchUpMs}ms, query p50=${s?.p50Ms ?? 0}ms, p95=${s?.p95Ms ?? 0}ms`;
      },
    );

    // =========================================================================
    // 5. Reconnect Storm (`?since=<seq>`) While Messages Are In Flight
    // =========================================================================
    const resumeLatencies: number[] = [];
    let stormMissed = 0;
    let stormDuplicates = 0;

    await runner.check(
      "Phase 3",
      "Load: Reconnect Storm",
      `Drop & resume ${roomSockets.length} sockets with ?since=<seq> while ${profile.stormMessages} messages land (0 missed, 0 duplicates)`,
      async () => {
        const primaryRoom = loadRooms[0]!;
        const primaryMembers = roomGroups.get(primaryRoom.id)!;
        const poster = primaryMembers[0]!;
        const stormTargets = roomSockets.filter((s) => s !== poster);

        // Snapshot lastSeq and disconnect all storm targets simultaneously
        const snapshots = stormTargets.map((s) => ({
          session: s.session,
          roomId: s.roomId,
          since: s.lastSeq,
          socket: s,
        }));
        for (const snap of snapshots) snap.socket.close();
        await Promise.all(snapshots.map((s) => s.socket.waitForClose(10_000).catch(() => {})));

        // Reset roomSockets to poster now so any reconnected socket registered below is always cleaned up.
        roomSockets.length = 0;
        roomSockets.push(poster);

        // Post stormMessages in primaryRoom while everyone else is disconnected
        const postedInStorm = new Set<string>();
        for (let i = 0; i < profile.stormMessages; i++) {
          const { message } = await poster.post(paragraph(`storm-msg-${i}-${tag}`));
          postedInStorm.add(message.id);
        }

        // Reconnect all storm targets in a staggered wave with ?since=<seq>
        let nonResumedCount = 0;
        await runPool(snapshots, Math.min(10, snapshots.length), async (snap, i) => {
          if (profile.socketStaggerMs > 0) {
            await sleep((i % 10) * Math.min(50, profile.socketStaggerMs));
          }
          const res = await client.openRoomSocket(snap.session, snap.roomId, {
            visible: true,
            since: snap.since,
            timeoutMs: 30_000,
          });
          resumeLatencies.push(res.openMs);
          roomSockets.push(res.socket);

          const frame = res.welcomeOrResumed;
          if (frame.type !== "resumed") {
            nonResumedCount++;
          }
          const seenIds = frame.messages.map((m) => m.id);
          const uniqueIds = new Set(seenIds);
          if (uniqueIds.size !== seenIds.length) {
            stormDuplicates += seenIds.length - uniqueIds.size;
          }
          if (snap.roomId === primaryRoom.id) {
            for (const id of postedInStorm) {
              if (!uniqueIds.has(id)) stormMissed++;
            }
          }
        });

        assert(
          nonResumedCount === 0,
          `${nonResumedCount}/${snapshots.length} reconnects received full welcome instead of ?since= resumed`,
        );
        assert(stormMissed === 0, `missed ${stormMissed} messages across reconnect storm`);
        assert(stormDuplicates === 0, `saw ${stormDuplicates} duplicate messages across reconnect storm`);
        const r = summarizeLatency(resumeLatencies);
        return `${snapshots.length} resumed, p50=${r?.p50Ms ?? 0}ms, p95=${r?.p95Ms ?? 0}ms`;
      },
    );

    // =========================================================================
    // 6. Sustained Mixed-Workload Soak
    // =========================================================================
    let soakMessagesSent = 0;
    let soakSearchesRun = 0;
    let soakErrors = 0;
    let soak5xxDelta = 0;
    let soakActualMs = 0;

    await runner.check(
      "Phase 3",
      "Load: Mixed Soak",
      `Sustained ${(profile.soakDurationMs / 1000).toFixed(0)}s mixed chat + search + ping soak (0 errors, 0 unexpected 5xx)`,
      async () => {
        const start5xx = client.unexpected5xxCount;
        const soakStart = performance.now();
        const soakEnd = soakStart + profile.soakDurationMs;

        const chatLoop = async () => {
          let i = 0;
          while (performance.now() < soakEnd) {
            const sock = roomSockets[i % roomSockets.length]!;
            try {
              await sock.post(paragraph(`soak-${tag}-${i}`));
              soakMessagesSent++;
            } catch {
              soakErrors++;
            }
            i++;
            await sleep(200);
          }
        };

        const searchLoop = async () => {
          let i = 0;
          while (performance.now() < soakEnd) {
            const user = activeUsers[i % activeUsers.length]!;
            try {
              await client.getJson<SearchResults>(
                `/api/searches?${searchQuery({ q: `soak-${tag}` })}`,
                { session: user.session },
              );
              soakSearchesRun++;
            } catch {
              soakErrors++;
            }
            i++;
            await sleep(450);
          }
        };

        const pingLoop = async () => {
          let i = 0;
          while (performance.now() < soakEnd) {
            const ws = workspaceSockets[i % workspaceSockets.length];
            if (!ws || ws.closedInfo) {
              soakErrors++;
            } else {
              try {
                await ws.ping();
              } catch {
                soakErrors++;
              }
            }
            i++;
            await sleep(1_000);
          }
        };

        await Promise.all([chatLoop(), searchLoop(), pingLoop()]);
        soakActualMs = roundMs(performance.now() - soakStart);
        soak5xxDelta = client.unexpected5xxCount - start5xx;
        const droppedWorkspace = workspaceSockets.filter((ws) => ws.closedInfo !== null).length;
        const droppedRoom = roomSockets.filter((s) => s.closedInfo !== null).length;

        assert(droppedWorkspace === 0, `${droppedWorkspace} workspace sockets dropped during soak`);
        assert(droppedRoom === 0, `${droppedRoom} room sockets dropped during soak`);
        assert(soakErrors === 0, `encountered ${soakErrors} errors during soak`);
        assert(soak5xxDelta === 0, `encountered ${soak5xxDelta} unexpected 5xx during soak`);
        return `${soakMessagesSent} msgs + ${soakSearchesRun} searches over ${(soakActualMs / 1000).toFixed(1)}s`;
      },
    );

    return {
      scale: profile.scale,
      users: userCount,
      concurrentSockets: userCount * 2,
      socketOpenLatency: summarizeLatency(openLatencies),
      fanout: {
        rooms: loadRooms.length,
        messagesSent: profile.fanoutMessages,
        expectedDeliveries,
        receivedDeliveries,
        lost: expectedDeliveries - receivedDeliveries,
        outOfOrder: fanoutOutOfOrder,
        ackLatency: summarizeLatency(ackLatencies),
        deliveryLatency: summarizeLatency(deliveryLatencies),
        completionLatency: summarizeLatency(completionLatencies),
        deliveriesPerSec: fanoutDeliveriesPerSec,
      },
      uploads: {
        count: profile.uploadCount,
        totalBytes: uploadedBytesTotal,
        uploadLatency: summarizeLatency(uploadLatencies),
        range206Count: profile.range206Count,
        range206Latency: summarizeLatency(rangeLatencies),
      },
      search: {
        queries: profile.searchQueries,
        queryLatency: summarizeLatency(searchLatencies),
        catchUpMs: searchCatchUpMs,
      },
      reconnectStorm: {
        sockets: Math.max(0, roomSockets.length - 1),
        missedMessages: stormMissed,
        duplicateMessages: stormDuplicates,
        resumeLatency: summarizeLatency(resumeLatencies),
      },
      soak: {
        durationMs: soakActualMs,
        messagesSent: soakMessagesSent,
        searchesRun: soakSearchesRun,
        errors: soakErrors,
        unexpected5xx: soak5xxDelta,
      },
      ...(browserUnderLoad ? { browserUnderLoad } : {}),
    };
  } finally {
    if (browserObserver) await browserObserver.close();
    for (const s of roomSockets) s.close();
    for (const w of workspaceSockets) w.close();
  }
}
