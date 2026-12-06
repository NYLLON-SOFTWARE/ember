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

async function queryCount(
  url: string,
  sql: string,
  args: Array<string | number> = [],
): Promise<number> {
  const client = createClient({ url, intMode: "number" });
  try {
    const res = await client.execute({ sql, args });
    return Number(res.rows[0]?.[0] ?? 0);
  } finally {
    client.close();
  }
}

async function listTables(url: string): Promise<string[]> {
  const client = createClient({ url, intMode: "number" });
  try {
    const res = await client.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    );
    return res.rows.map((r) => String(r[0]));
  } finally {
    client.close();
  }
}

describe("Tier 4 Scenario 3: Multi-Room FTS5 Search, Access Control, Room Deletion & Cascade Integrity Across Restarts", () => {
  const tracker = createServerTracker();

  afterEach(async () => {
    await tracker.cleanupAll();
  });

  it("T4-3: FTS5 Porter/AND/CJK search, private isolation, edits/deletes, 2 cold restarts & zero-orphan DB audit", async () => {
    const server = await tracker.startServer({
      persistent: true,
      fileStore: "disk",
    });

    // 1. Setup Ada (admin) and join Bob & Carol from distinct IPs.
    const ada = await setupWorkspace(server, {
      headers: { "CF-Connecting-IP": "198.51.100.1" },
    });
    const bob = await joinWorkspace(
      server,
      ada.joinCode,
      {
        name: "Bob Vault",
        emailAddress: "bob-vault@example.com",
        password: "vault member pass",
      },
      { "CF-Connecting-IP": "198.51.100.2" },
    );
    const carol = await joinWorkspace(
      server,
      ada.joinCode,
      {
        name: "Carol Public",
        emailAddress: "carol-public@example.com",
        password: "public member pass",
      },
      { "CF-Connecting-IP": "198.51.100.3" },
    );

    const publicForum = await createRoom(ada.client, { name: "public-forum", kind: "open" });
    const execVault = await createRoom(ada.client, {
      name: "executive-vault",
      kind: "closed",
      memberIds: [ada.user.id, bob.user.id],
    });

    // 2. Seed rich searchable content + boosts in both rooms.
    const adaPublic = await connectRoom(server, ada.client, publicForum.id);
    const pubMsg1 = await adaPublic.postMessage(
      htmlParagraph("Observability pipelines are running cleanly"),
    );
    const pubMsg2 = await adaPublic.postMessage(htmlParagraph("Compass azimuth telemetry"));
    const pubMsg3 = await adaPublic.postMessage(htmlParagraph("京都大学の量子研究"));
    adaPublic.ws.sendJson({ type: "boost.create", messageId: pubMsg2.id, content: "⭐" });
    await adaPublic.ws.nextType("boost.created");

    const bobVault = await connectRoom(server, bob.client, execVault.id);
    const vaultMsg = await bobVault.postMessage(
      htmlParagraph("Topsecret titanium blueprint zeta99"),
    );
    bobVault.ws.sendJson({ type: "boost.create", messageId: vaultMsg.id, content: "🔒" });
    await bobVault.ws.nextType("boost.created");

    // 3. FTS5 search, Porter stemming + highlight(), multi-word AND, CJK, and private isolation.
    const stemHits = await waitForSearchHit(
      carol.client,
      "run",
      (res) => res.matches.some((m) => m.message.id === pubMsg1.id),
    );
    const stemMatch = stemHits.matches.find((m) => m.message.id === pubMsg1.id)!;
    expect(stemMatch.words.map((w) => w.toLowerCase())).toContain("running");

    const andHits = await waitForSearchHit(
      carol.client,
      "telemetry compass",
      (res) => res.matches.some((m) => m.message.id === pubMsg2.id),
    );
    expect(andHits.matches[0]!.message.id).toBe(pubMsg2.id);

    const cjk2 = await waitForSearchHit(
      carol.client,
      "京都",
      (res) => res.matches.some((m) => m.message.id === pubMsg3.id),
    );
    expect(cjk2.matches[0]!.message.id).toBe(pubMsg3.id);

    const cjk1 = await waitForSearchHit(
      carol.client,
      "京",
      (res) => res.matches.some((m) => m.message.id === pubMsg3.id),
    );
    expect(cjk1.matches[0]!.message.id).toBe(pubMsg3.id);

    // Private room access isolation.
    const adaVaultHits = await waitForSearchHit(
      ada.client,
      "zeta99",
      (res) => res.matches.some((m) => m.message.id === vaultMsg.id),
    );
    expect(adaVaultHits.matches).toHaveLength(1);
    expect(adaVaultHits.matches[0]!.message.roomId).toBe(execVault.id);

    const bobVaultHits = await bob.client.json<E2eSearchResults>("/api/searches?q=zeta99", {
      expectedStatus: 200,
    });
    expect(bobVaultHits.data.matches).toHaveLength(1);

    const carolVaultHits = await carol.client.json<E2eSearchResults>("/api/searches?q=zeta99", {
      expectedStatus: 200,
    });
    expect(carolVaultHits.data.matches).toEqual([]);

    // Persist a recent search for Ada via POST /api/searches.
    const recorded = await ada.client.json<E2eSearchResults>("/api/searches", {
      method: "POST",
      json: { q: "zeta99", in: execVault.id },
      expectedStatus: 200,
    });
    expect(recorded.data.matches).toHaveLength(1);
    expect(recorded.data.recent[0]).toMatchObject({ q: "zeta99", in: execVault.id });

    // Edit & delete in public-forum update FTS5 and cascade boosts.
    adaPublic.ws.sendJson({
      type: "message.update",
      messageId: pubMsg2.id,
      body: htmlParagraph("Sextant bearing calibrated"),
    });
    await adaPublic.ws.nextJson(
      (m) =>
        m["type"] === "message.updated" &&
        (m["message"] as Record<string, unknown> | undefined)?.["id"] === pubMsg2.id,
    );

    await waitForSearchHit(carol.client, "azimuth", (res) => res.matches.length === 0);
    await waitForSearchHit(
      carol.client,
      "calibrated",
      (res) => res.matches.some((m) => m.message.id === pubMsg2.id),
    );

    adaPublic.ws.sendJson({ type: "message.delete", messageId: pubMsg2.id });
    await adaPublic.ws.nextJson(
      (m) => m["type"] === "message.deleted" && m["messageId"] === pubMsg2.id,
    );
    await waitForSearchHit(carol.client, "calibrated", (res) => res.matches.length === 0);
    expect(
      await queryCount(server.dbUrl, "SELECT COUNT(*) FROM boosts WHERE message_id = ?", [
        pubMsg2.id,
      ]),
    ).toBe(0);

    // 4. First cold restart across file: main.db + search.db.
    await server.restart();

    const adaAfterR1 = await ada.client.json<E2eSearchResults>("/api/searches?q=zeta99", {
      expectedStatus: 200,
    });
    expect(adaAfterR1.data.matches).toHaveLength(1);
    expect(adaAfterR1.data.recent[0]).toMatchObject({ q: "zeta99", in: execVault.id });

    const bobAfterR1 = await bob.client.json<E2eSearchResults>("/api/searches?q=zeta99", {
      expectedStatus: 200,
    });
    expect(bobAfterR1.data.matches).toHaveLength(1);

    const carolAfterR1 = await carol.client.json<E2eSearchResults>("/api/searches?q=zeta99", {
      expectedStatus: 200,
    });
    expect(carolAfterR1.data.matches).toEqual([]);

    // 5. Room deletion with live Bob socket, immediate FTS5 purge, second cold restart & direct DB audit.
    const bobVaultR1 = await connectRoom(server, bob.client, execVault.id);
    const delVault = await ada.client.delete(`/api/rooms/${encodeURIComponent(execVault.id)}`);
    expect(delVault.status).toBe(204);
    await delVault.body?.cancel();

    const bobClose = await bobVaultR1.ws.waitForClose(5_000);
    expect(bobClose.code).toBe(4004);

    const adaAfterDel = await ada.client.json<E2eSearchResults>("/api/searches?q=zeta99", {
      expectedStatus: 200,
    });
    expect(adaAfterDel.data.matches).toEqual([]);
    const bobAfterDel = await bob.client.json<E2eSearchResults>("/api/searches?q=zeta99", {
      expectedStatus: 200,
    });
    expect(bobAfterDel.data.matches).toEqual([]);

    // Second cold restart confirms purge persisted cleanly.
    await server.restart();

    const adaAfterR2 = await ada.client.json<E2eSearchResults>("/api/searches?q=zeta99", {
      expectedStatus: 200,
    });
    expect(adaAfterR2.data.matches).toEqual([]);

    // Direct @libsql/client zero-orphan audit on main.db and search.db.
    expect(
      await queryCount(server.dbUrl, "SELECT COUNT(*) FROM rooms WHERE id = ?", [execVault.id]),
    ).toBe(0);
    expect(
      await queryCount(server.dbUrl, "SELECT COUNT(*) FROM memberships WHERE room_id = ?", [
        execVault.id,
      ]),
    ).toBe(0);
    expect(
      await queryCount(server.dbUrl, "SELECT COUNT(*) FROM past_huddles WHERE room_id = ?", [
        execVault.id,
      ]),
    ).toBe(0);
    expect(
      await queryCount(server.dbUrl, "SELECT COUNT(*) FROM messages WHERE room_id = ?", [
        execVault.id,
      ]),
    ).toBe(0);
    expect(
      await queryCount(server.dbUrl, "SELECT COUNT(*) FROM boosts WHERE message_id = ?", [
        vaultMsg.id,
      ]),
    ).toBe(0);

    expect(
      await queryCount(
        server.searchDbUrl,
        "SELECT COUNT(*) FROM search_messages WHERE room_id = ?",
        [execVault.id],
      ),
    ).toBe(0);
    const searchTables = await listTables(server.searchDbUrl);
    expect(searchTables.length).toBeGreaterThan(0);
    for (const table of searchTables) {
      const allowed =
        table.startsWith("search_") || table === "d1_migrations" || table.startsWith("sqlite_");
      expect(allowed, `Non-search table "${table}" leaked into search.db`).toBe(true);
    }
  });
});
