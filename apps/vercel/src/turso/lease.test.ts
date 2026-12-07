import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createClient, type Client } from "@libsql/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LeaseManager,
  StaleLeaseError,
  acquireLease,
  ensureLeaseTable,
  executeFencedBatch,
  readLease,
  releaseLease,
  renewLease,
} from "./lease.ts";

const cleanupDirs: string[] = [];
const openClients: Client[] = [];

async function openTempDb(name = "lease.db"): Promise<{ client: Client; url: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ember-vercel-lease-"));
  cleanupDirs.push(dir);
  const url = pathToFileURL(path.join(dir, name)).href;
  const client = createClient({ url });
  openClients.push(client);
  return { client, url };
}

afterEach(async () => {
  while (openClients.length > 0) {
    openClients.pop()?.close();
  }
  while (cleanupDirs.length > 0) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Turso single-writer lease & atomic NOT NULL fencing", () => {
  it("acquires, prevents competing acquisition while unexpired, takes over after expiry, renews, and releases", async () => {
    const { client } = await openTempDb();
    await ensureLeaseTable(client);

    const t0 = 1_700_000_000_000;
    const lease1 = await acquireLease(client, "host-a", 10_000, { now: t0 });
    expect(lease1).toEqual({ holder: "host-a", generation: 1, expiresAt: t0 + 10_000 });

    // Competing host cannot acquire while host-a's lease is unexpired.
    expect(await acquireLease(client, "host-b", 10_000, { now: t0 + 5_000 })).toBeNull();

    // Renewal extends expiry and keeps the same generation.
    const renewed = await renewLease(client, lease1!, 10_000, t0 + 6_000);
    expect(renewed).toEqual({ holder: "host-a", generation: 1, expiresAt: t0 + 16_000 });

    // Once expired, host-b acquires with generation 2.
    const lease2 = await acquireLease(client, "host-b", 10_000, { now: t0 + 16_000 });
    expect(lease2).toEqual({ holder: "host-b", generation: 2, expiresAt: t0 + 26_000 });

    // Stale host-a renewal fails cleanly.
    expect(await renewLease(client, renewed!, 10_000, t0 + 17_000)).toBeNull();

    // Voluntary release expires host-b's lease immediately so host-c can acquire without waiting.
    expect(await releaseLease(client, lease2!, t0 + 18_000)).toBe(true);
    const current = await readLease(client);
    expect(current?.expiresAt).toBe(t0 + 17_999);

    const lease3 = await acquireLease(client, "host-c", 10_000, { now: t0 + 18_000 });
    expect(lease3).toEqual({ holder: "host-c", generation: 3, expiresAt: t0 + 28_000 });
  });

  it("atomically rolls back stale writes (0 leaked) while preserving genuine application NOT NULL errors", async () => {
    const { client } = await openTempDb();
    await ensureLeaseTable(client);
    await client.execute(
      `CREATE TABLE items (id TEXT PRIMARY KEY, body TEXT NOT NULL)`,
    );

    const t0 = 1_700_000_000_000;
    const leaseA = (await acquireLease(client, "host-a", 10_000, { now: t0 }))!;

    // Valid fenced batch commits.
    await executeFencedBatch(
      client,
      leaseA,
      [{ sql: "INSERT INTO items (id, body) VALUES (?, ?)", args: ["1", "ok"] }],
      t0 + 1_000,
    );

    // Genuine application NOT NULL violation must NOT be misclassified as StaleLeaseError.
    await expect(
      executeFencedBatch(
        client,
        leaseA,
        [{ sql: "INSERT INTO items (id, body) VALUES (?, ?)", args: ["2", null] }],
        t0 + 1_500,
      ),
    ).rejects.toSatisfy((err: unknown) => !(err instanceof StaleLeaseError));

    // Host B forces takeover (simulating split-brain failover).
    const leaseB = (await acquireLease(client, "host-b", 10_000, {
      force: true,
      now: t0 + 2_000,
    }))!;
    expect(leaseB.generation).toBe(2);

    // Stale host A attempts 10 fenced writes — 100% rejected, 0 leaked.
    for (let i = 0; i < 10; i++) {
      await expect(
        executeFencedBatch(
          client,
          leaseA,
          [{ sql: "INSERT INTO items (id, body) VALUES (?, ?)", args: [`stale-${i}`, "bad"] }],
          t0 + 2_100 + i,
        ),
      ).rejects.toBeInstanceOf(StaleLeaseError);
    }

    // Expired lease is also rejected even without a new holder.
    await expect(
      executeFencedBatch(
        client,
        leaseB,
        [{ sql: "INSERT INTO items (id, body) VALUES (?, ?)", args: ["expired", "bad"] }],
        t0 + 12_000,
      ),
    ).rejects.toBeInstanceOf(StaleLeaseError);

    const rows = await client.execute("SELECT id FROM items ORDER BY id");
    expect(rows.rows.map((r) => String(r[0]))).toEqual(["1"]);
  });

  it("LeaseManager retries during deploy handoff, mirrors lease to companion DB, and notifies onLeaseLost", async () => {
    const { url: mainUrl } = await openTempDb("main.db");
    const { url: searchUrl } = await openTempDb("search.db");

    const client1 = createClient({ url: mainUrl });
    const search1 = createClient({ url: searchUrl });
    const client2 = createClient({ url: mainUrl });
    const search2 = createClient({ url: searchUrl });
    openClients.push(client1, search1, client2, search2);

    const onLost1 = vi.fn();
    const mgr1 = new LeaseManager({
      client: client1,
      mirrorClients: [search1],
      holder: "daemon-1",
      ttlMs: 10_000,
      renewIntervalMs: 60_000,
      onLeaseLost: onLost1,
    });
    const lease1 = await mgr1.start();
    expect(lease1.generation).toBe(1);
    expect((await readLease(search1))?.generation).toBe(1);

    // Start daemon-2 while daemon-1 still holds the lease; release daemon-1 shortly after.
    const mgr2 = new LeaseManager({
      client: client2,
      mirrorClients: [search2],
      holder: "daemon-2",
      ttlMs: 10_000,
      renewIntervalMs: 60_000,
      acquireRetryMs: 25,
      acquireTimeoutMs: 5_000,
    });
    const acquiring = mgr2.start();
    setTimeout(() => {
      void mgr1.shutdown();
    }, 60);

    const lease2 = await acquiring;
    expect(lease2.holder).toBe("daemon-2");
    expect(lease2.generation).toBe(2);
    expect((await readLease(search2))?.generation).toBe(2);
    expect(onLost1).not.toHaveBeenCalled();

    // Force a takeover behind mgr2's back: next fenced write rejects and fires onLeaseLost.
    const onLost3 = vi.fn();
    const mgr2WithCallback = new LeaseManager({
      client: client2,
      mirrorClients: [search2],
      holder: "daemon-2",
      ttlMs: 10_000,
      renewIntervalMs: 60_000,
      onLeaseLost: onLost3,
    });
    await mgr2.shutdown();
    await mgr2WithCallback.start();
    await acquireLease(client1, "daemon-3", 10_000, { force: true });

    await expect(
      mgr2WithCallback.executeFencedBatch([{ sql: "SELECT 1", args: [] }]),
    ).rejects.toBeInstanceOf(StaleLeaseError);
    expect(onLost3).toHaveBeenCalledTimes(1);
    expect(mgr2WithCallback.isLost).toBe(true);
    expect(mgr2WithCallback.isHealthy).toBe(false);
    await mgr2WithCallback.shutdown();
  });
});
