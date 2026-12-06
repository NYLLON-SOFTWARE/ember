import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  connectRoom,
  createRoom,
  htmlParagraph,
  joinWorkspace,
  setupWorkspace,
  waitForSearchHit,
  type E2eSearchResults,
} from "../helpers/ember-fixtures.ts";
import { createServerTracker } from "../helpers/server.ts";

interface HuddleChangeRpc {
  applyHuddleChanges(
    roomId: string,
    changes: Array<{
      messageId: string;
      over: { startedAt: string; endedAt: string; userIds: string[] } | null;
      replies: number;
    }>,
  ): Promise<void>;
}

async function queryCount(url: string, sql: string, args: Array<string | number> = []): Promise<number> {
  const client = createClient({ url, intMode: "number" });
  try {
    const res = await client.execute({ sql, args });
    return Number(res.rows[0]?.[0] ?? 0);
  } finally {
    client.close();
  }
}

async function listTableNames(url: string): Promise<string[]> {
  const client = createClient({ url, intMode: "number" });
  try {
    const res = await client.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    );
    return res.rows.map((row) => String(row[0]));
  } finally {
    client.close();
  }
}

describe("Tier 3 Pairwise 3: SearchIndex FTS5 + ChatRoom CRUD + 4 ON DELETE CASCADE Tables + Isolation", () => {
  const tracker = createServerTracker();

  afterEach(async () => {
    await tracker.cleanupAll();
  });

  it("T3-3.1: FTS5 Porter stemming, multi-word AND, CJK bigram/prefix, highlight() words[], private-room isolation, edit sync & recent searches", async () => {
    const server = await tracker.startServer({ persistent: true });
    const ada = await setupWorkspace(server, {
      headers: { "CF-Connecting-IP": "198.51.100.1" },
    });
    const bob = await joinWorkspace(
      server,
      ada.joinCode,
      {
        name: "Bob Searcher",
        emailAddress: "bob-search@example.com",
        password: "search bob password",
      },
      { "CF-Connecting-IP": "198.51.100.2" },
    );
    const carol = await joinWorkspace(
      server,
      ada.joinCode,
      {
        name: "Carol Outsider",
        emailAddress: "carol-search@example.com",
        password: "search carol password",
      },
      { "CF-Connecting-IP": "198.51.100.3" },
    );

    const townhall = await createRoom(ada.client, { name: "townhall", kind: "open" });
    const vault = await createRoom(ada.client, {
      name: "vault",
      kind: "closed",
      memberIds: [ada.user.id, bob.user.id],
    });

    const adaTownhall = await connectRoom(server, ada.client, townhall.id);
    const adaVault = await connectRoom(server, ada.client, vault.id);

    const deployMsg = await adaTownhall.postMessage(htmlParagraph("Deploying rockets rapidly"));
    const beaconMsg = await adaTownhall.postMessage(htmlParagraph("Lighthouse lantern beacon"));
    const cjkMsg = await adaTownhall.postMessage(htmlParagraph("東京都渋谷区ミーティング"));
    const secretMsg = await adaVault.postMessage(htmlParagraph("Classified obsidian protocol"));

    // Porter stemming + FTS5 highlight() words[].
    const deployHits = await waitForSearchHit(
      carol.client,
      "deploy",
      (res) => res.matches.some((m) => m.message.id === deployMsg.id),
    );
    const deployMatch = deployHits.matches.find((m) => m.message.id === deployMsg.id)!;
    expect(deployMatch.words.map((w) => w.toLowerCase())).toContain("deploying");

    // Multi-word AND in reversed word order.
    const andHits = await waitForSearchHit(
      carol.client,
      "beacon lighthouse",
      (res) => res.matches.some((m) => m.message.id === beaconMsg.id),
    );
    expect(andHits.matches).toHaveLength(1);
    expect(andHits.matches[0]!.message.id).toBe(beaconMsg.id);

    // CJK bigram ("東京") and single-char prefix ("東").
    const cjkBigram = await waitForSearchHit(
      carol.client,
      "東京",
      (res) => res.matches.some((m) => m.message.id === cjkMsg.id),
    );
    expect(cjkBigram.matches[0]!.message.id).toBe(cjkMsg.id);

    const cjkPrefix = await waitForSearchHit(
      carol.client,
      "東",
      (res) => res.matches.some((m) => m.message.id === cjkMsg.id),
    );
    expect(cjkPrefix.matches[0]!.message.id).toBe(cjkMsg.id);

    // Private room access isolation: Ada & Bob see vault message, Carol sees [].
    const adaSecret = await waitForSearchHit(
      ada.client,
      "obsidian",
      (res) => res.matches.some((m) => m.message.id === secretMsg.id),
    );
    expect(adaSecret.matches).toHaveLength(1);
    expect(adaSecret.matches[0]!.message.roomId).toBe(vault.id);

    const bobSecret = await bob.client.json<E2eSearchResults>("/api/searches?q=obsidian", {
      expectedStatus: 200,
    });
    expect(bobSecret.data.matches).toHaveLength(1);
    expect(bobSecret.data.matches[0]!.message.id).toBe(secretMsg.id);

    const carolSecret = await carol.client.json<E2eSearchResults>("/api/searches?q=obsidian", {
      expectedStatus: 200,
    });
    expect(carolSecret.data.matches).toEqual([]);

    // Edit sync: old word disappears from FTS5 index, new word appears.
    adaTownhall.ws.sendJson({
      type: "message.update",
      messageId: beaconMsg.id,
      body: htmlParagraph("Harbor signal updated"),
    });
    await adaTownhall.ws.nextJson(
      (m) =>
        m["type"] === "message.updated" &&
        (m["message"] as Record<string, unknown> | undefined)?.["id"] === beaconMsg.id,
    );

    await waitForSearchHit(carol.client, "lantern", (res) => res.matches.length === 0);
    const harborHits = await waitForSearchHit(
      carol.client,
      "harbor",
      (res) => res.matches.some((m) => m.message.id === beaconMsg.id),
    );
    expect(harborHits.matches[0]!.message.body).toContain("Harbor signal updated");

    // Recent searches lifecycle: POST records, GET returns, DELETE clears.
    const recorded = await ada.client.json<E2eSearchResults>("/api/searches", {
      method: "POST",
      json: { q: "deploy", in: townhall.id },
      expectedStatus: 200,
    });
    expect(recorded.data.matches.some((m) => m.message.id === deployMsg.id)).toBe(true);
    expect(recorded.data.recent[0]).toMatchObject({ q: "deploy", in: townhall.id });

    const fetchedRecent = await ada.client.json<E2eSearchResults>("/api/searches?q=", {
      expectedStatus: 200,
    });
    expect(fetchedRecent.data.recent[0]).toMatchObject({ q: "deploy", in: townhall.id });

    const cleared = await ada.client.delete("/api/searches");
    expect(cleared.status).toBe(204);
    await cleared.body?.cancel();

    const afterClear = await ada.client.json<E2eSearchResults>("/api/searches?q=", {
      expectedStatus: 200,
    });
    expect(afterClear.data.recent).toEqual([]);
  });

  it("T3-3.2: all 4 ON DELETE CASCADE tables (boosts, memberships, past_huddles, session_addresses), room delete + SearchIndex.forget, and search.db isolation", async () => {
    const server = await tracker.startServer({ persistent: true, trustProxy: "loopback" });
    const ada = await setupWorkspace(server, {
      headers: { "CF-Connecting-IP": "198.51.100.10" },
    });
    const bob = await joinWorkspace(
      server,
      ada.joinCode,
      {
        name: "Bob Cascade",
        emailAddress: "bob-cascade@example.com",
        password: "cascade test pass",
      },
      { "CF-Connecting-IP": "203.0.113.55" },
    );

    const townhall = await createRoom(ada.client, { name: "cascade-open", kind: "open" });
    const vault = await createRoom(ada.client, {
      name: "cascade-vault",
      kind: "closed",
      memberIds: [ada.user.id, bob.user.id],
    });

    // 1. Verify `boosts` ON DELETE CASCADE on message hard-delete.
    const adaTownhall = await connectRoom(server, ada.client, townhall.id);
    const boostedMsg = await adaTownhall.postMessage(htmlParagraph("Delete me with boost"));
    adaTownhall.ws.sendJson({
      type: "boost.create",
      messageId: boostedMsg.id,
      content: "🚀",
    });
    await adaTownhall.ws.nextType("boost.created");

    expect(
      await queryCount(server.dbUrl, "SELECT COUNT(*) FROM boosts WHERE message_id = ?", [
        boostedMsg.id,
      ]),
    ).toBe(1);

    adaTownhall.ws.sendJson({ type: "message.delete", messageId: boostedMsg.id });
    await adaTownhall.ws.nextJson(
      (m) => m["type"] === "message.deleted" && m["messageId"] === boostedMsg.id,
    );

    expect(
      await queryCount(server.dbUrl, "SELECT COUNT(*) FROM boosts WHERE message_id = ?", [
        boostedMsg.id,
      ]),
    ).toBe(0);

    // 2. Populate `session_addresses`, `memberships`, `past_huddles`, `messages`, `boosts`,
    // and FTS5 `search_messages` inside `vault`.
    const bobVault = await connectRoom(server, bob.client, vault.id, {
      headers: { "CF-Connecting-IP": "203.0.113.55" },
    });
    const vaultMsg = await bobVault.postMessage(htmlParagraph("Classified obsidian cascade token"));
    bobVault.ws.sendJson({ type: "boost.create", messageId: vaultMsg.id, content: "🔒" });
    await bobVault.ws.nextType("boost.created");

    await waitForSearchHit(
      ada.client,
      "obsidian",
      (res) => res.matches.some((m) => m.message.id === vaultMsg.id),
    );

    const workspaceStub = server.host.env.WORKSPACE.getByName(
      "workspace",
    ) as unknown as HuddleChangeRpc;
    const startedAt = new Date(Date.now() - 120_000).toISOString();
    const endedAt = new Date(Date.now() - 60_000).toISOString();
    await workspaceStub.applyHuddleChanges(vault.id, [
      {
        messageId: vaultMsg.id,
        over: { startedAt, endedAt, userIds: [ada.user.id, bob.user.id] },
        replies: 0,
      },
    ]);

    const huddlesBefore = await ada.client.json<{ huddles: Array<{ messageId: string }> }>(
      "/api/huddles",
      { expectedStatus: 200 },
    );
    expect(huddlesBefore.data.huddles.some((h) => h.messageId === vaultMsg.id)).toBe(true);

    expect(
      await queryCount(server.dbUrl, "SELECT COUNT(*) FROM memberships WHERE room_id = ?", [
        vault.id,
      ]),
    ).toBeGreaterThanOrEqual(2);
    expect(
      await queryCount(server.dbUrl, "SELECT COUNT(*) FROM past_huddles WHERE room_id = ?", [
        vault.id,
      ]),
    ).toBe(1);
    expect(
      await queryCount(
        server.dbUrl,
        "SELECT COUNT(*) FROM session_addresses WHERE ip_address = ?",
        ["203.0.113.55"],
      ),
    ).toBeGreaterThanOrEqual(1);

    // 3. Delete `vault` -> cascades rooms -> memberships + past_huddles, messages -> boosts,
    // and forgets room in SearchIndex.
    const deleteRes = await ada.client.delete(`/api/rooms/${encodeURIComponent(vault.id)}`);
    expect(deleteRes.status).toBe(204);
    await deleteRes.body?.cancel();

    const closeResult = await bobVault.ws.waitForClose(5_000);
    expect(closeResult.code).toBe(4004);

    // SearchIndex.forget ran inside ChatRoom.destroy -> immediate empty search.
    const searchAfterDelete = await ada.client.json<E2eSearchResults>(
      "/api/searches?q=obsidian",
      { expectedStatus: 200 },
    );
    expect(searchAfterDelete.data.matches).toEqual([]);

    expect(
      await queryCount(server.dbUrl, "SELECT COUNT(*) FROM rooms WHERE id = ?", [vault.id]),
    ).toBe(0);
    expect(
      await queryCount(server.dbUrl, "SELECT COUNT(*) FROM memberships WHERE room_id = ?", [
        vault.id,
      ]),
    ).toBe(0);
    expect(
      await queryCount(server.dbUrl, "SELECT COUNT(*) FROM past_huddles WHERE room_id = ?", [
        vault.id,
      ]),
    ).toBe(0);
    expect(
      await queryCount(server.dbUrl, "SELECT COUNT(*) FROM messages WHERE room_id = ?", [vault.id]),
    ).toBe(0);
    expect(
      await queryCount(server.dbUrl, "SELECT COUNT(*) FROM boosts WHERE message_id = ?", [
        vaultMsg.id,
      ]),
    ).toBe(0);

    // Verify search.db has 0 rows for deleted vault AND strict table isolation.
    expect(
      await queryCount(
        server.searchDbUrl,
        "SELECT COUNT(*) FROM search_messages WHERE room_id = ?",
        [vault.id],
      ),
    ).toBe(0);
    const searchTables = await listTableNames(server.searchDbUrl);
    expect(searchTables.length).toBeGreaterThan(0);
    for (const table of searchTables) {
      const allowed =
        table.startsWith("search_") || table === "d1_migrations" || table.startsWith("sqlite_");
      expect(allowed, `Unexpected non-search table "${table}" leaked into search.db`).toBe(true);
    }

    // 4. Bob signs out -> `session_addresses` ON DELETE CASCADE to 0.
    const signOutRes = await bob.client.delete("/api/session");
    expect(signOutRes.status).toBe(204);
    await signOutRes.body?.cancel();

    expect(
      await queryCount(
        server.dbUrl,
        "SELECT COUNT(*) FROM session_addresses WHERE ip_address = ?",
        ["203.0.113.55"],
      ),
    ).toBe(0);
  });
});
