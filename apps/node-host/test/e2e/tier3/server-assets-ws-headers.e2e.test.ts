import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  createStaticAssetsFixture,
  roomSocketPath,
  setupWorkspace,
  workspaceSocketPath,
} from "../helpers/ember-fixtures.ts";
import { createServerTracker } from "../helpers/server.ts";
import { createTempTracker } from "../helpers/temp.ts";

async function listSessionIps(dbUrl: string): Promise<string[]> {
  const client = createClient({ url: dbUrl, intMode: "number" });
  try {
    const res = await client.execute("SELECT ip_address FROM session_addresses");
    return res.rows.map((row) => String(row[0]));
  } finally {
    client.close();
  }
}

describe("Tier 3 Pairwise 4: NodeServer + AssetFetcher + run_worker_first + Live WS + CLIENT_IP_HEADER + CSP", () => {
  const tracker = createServerTracker();
  const tempTracker = createTempTracker();

  afterEach(async () => {
    try {
      await tracker.cleanupAll();
    } finally {
      await tempTracker.cleanupAll();
    }
  });

  it("T3-4.1: run_worker_first static asset bypass vs Worker-wrapped SPA pages, inline script CSP hash, 404.html & path traversal refusal", async () => {
    const fixtureDir = await tempTracker.createDir("assets-headers");
    const fixture = await createStaticAssetsFixture(fixtureDir);

    const server = await tracker.startServer({
      persistent: false,
      assetsDir: fixture.dir,
      env: {
        CLIENT_IP_HEADER: "X-Custom-Client-IP",
        APP_VERSION: "1.2.3",
        GIT_REVISION: "deadbeef",
      },
    });
    const client = server.createClient();

    // 1. Paths excluded from run_worker_first bypass the Worker: static MIME, ETag/304, HEAD, NO X-Version/CSP.
    for (const staticPath of ["/assets/app.js", "/app-version.json", "/robots.txt"]) {
      const res = await client.get(staticPath);
      expect(res.status, `GET ${staticPath}`).toBe(200);
      const etag = res.headers.get("etag");
      expect(etag, `ETag on ${staticPath}`).toBeTruthy();
      expect(res.headers.get("x-version")).toBeNull();
      expect(res.headers.get("content-security-policy")).toBeNull();
      const body = await res.text();
      expect(body.length).toBeGreaterThan(0);

      const notMod = await client.get(staticPath, {
        headers: { "If-None-Match": etag! },
      });
      expect(notMod.status).toBe(304);
      expect((await notMod.arrayBuffer()).byteLength).toBe(0);

      const head = await client.head(staticPath);
      expect(head.status).toBe(200);
      expect((await head.arrayBuffer()).byteLength).toBe(0);
    }

    // 2. Worker-first SPA pages wrap index.html with Worker version, Rails headers, Link preload, Vary, and CSP.
    for (const spaPath of ["/", "/rooms/abc123"]) {
      const res = await client.get(spaPath);
      expect(res.status, `GET ${spaPath}`).toBe(200);
      expect(res.headers.get("x-version")).toBe("1.2.3");
      expect(res.headers.get("x-rev")).toBe("deadbeef");
      expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("x-xss-protection")).toBe("0");
      expect(res.headers.get("x-permitted-cross-domain-policies")).toBe("none");
      expect(res.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
      expect(res.headers.get("link") ?? "").toContain(
        "</api/bootstrap>; rel=preload; as=fetch; crossorigin",
      );
      expect(res.headers.get("vary") ?? "").toContain("Cookie");

      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toContain(`'sha256-${fixture.inlineScriptSha256}'`);
      expect(csp).toContain(`ws://127.0.0.1:${server.port}`);

      const html = await res.text();
      expect(html).toContain(fixture.inlineScriptContent);
    }

    // 3. Unknown non-app path serves 404.html with status 404 + Worker security headers.
    const missingRes = await client.get("/definitely-missing-page");
    expect(missingRes.status).toBe(404);
    expect(missingRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(missingRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(missingRes.headers.get("x-version")).toBe("1.2.3");
    expect(await missingRes.text()).toContain("404 Not Found (Ember E2E)");

    // 4. Path traversal attempts never escape assetsDir (percent-encoded dots survive client URL normalization).
    for (const traversalPath of [
      "/assets/%2e%2e/%2e%2e/package.json",
      "/%2e%2e/wrangler.jsonc",
    ]) {
      const res = await client.get(traversalPath);
      expect([400, 403, 404]).toContain(res.status);
      const body = await res.text();
      expect(body).not.toContain("@ember/node-host");
      expect(body).not.toContain("run_worker_first");
    }
  });

  it("T3-4.2: live TCP ws Origin/auth enforcement, closedAtOnce 4004, auto-response ping, and CLIENT_IP_HEADER extraction", async () => {
    const server = await tracker.startServer({
      persistent: true,
      withStaticAssets: true,
      trustProxy: ["loopback", "10.0.0.0/8"],
      env: {
        CLIENT_IP_HEADER: "X-Custom-Client-IP",
      },
    });

    // Missing Origin and cross-site Origin are rejected with HTTP 404 before upgrade.
    const missingOrigin = await server.expectRejectedWs(workspaceSocketPath(), {
      origin: null,
    });
    expect(missingOrigin.statusCode).toBe(404);

    const evilOrigin = await server.expectRejectedWs(workspaceSocketPath(), {
      origin: "http://evil.example",
    });
    expect(evilOrigin.statusCode).toBe(404);

    // Valid Origin without session cookie is rejected with HTTP 401.
    const unauthUpgrade = await server.expectRejectedWs(workspaceSocketPath());
    expect(unauthUpgrade.statusCode).toBe(401);

    // Setup admin sending custom IP header (client before trusted proxy hop 10.0.0.1) alongside bogus CF-Connecting-IP.
    const ipHeaders = {
      "X-Custom-Client-IP": "198.51.100.42, 10.0.0.1",
      "CF-Connecting-IP": "1.2.3.4",
    };
    const ada = await setupWorkspace(server, { headers: ipHeaders });

    // Connecting to a non-existent room upgrades and closes immediately via closedAtOnce with 4004 "NotFound".
    const ghostWs = await server.connectWs(roomSocketPath("nosuchroom"), {
      client: ada.client,
      headers: ipHeaders,
    });
    const ghostClose = await ghostWs.waitForClose(5_000);
    expect(ghostClose.code).toBe(4004);
    expect(ghostClose.reason).toBe("NotFound");

    // Connect to the real default room, verify welcome + auto-response ping/pong + recorded client IP.
    const roomWs = await server.connectWs(roomSocketPath(ada.room.id), {
      client: ada.client,
      headers: ipHeaders,
    });
    const welcome = await roomWs.nextType("welcome");
    expect(welcome["type"]).toBe("welcome");

    roomWs.sendRaw('{"type":"ping"}');
    expect((await roomWs.nextType("pong"))["type"]).toBe("pong");

    const ips = await listSessionIps(server.dbUrl);
    expect(ips).toContain("198.51.100.42");
    expect(ips).not.toContain("1.2.3.4");
  });
});
