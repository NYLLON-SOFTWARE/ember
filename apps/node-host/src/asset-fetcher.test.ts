import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAssetFetcher } from "./asset-fetcher.ts";

describe("createAssetFetcher", () => {
  const tempDirs: string[] = [];
  let assetDir = "";
  let outsideDir = "";

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(async () => {
    assetDir = await makeTempDir("ember-asset-fetcher-");
    outsideDir = await makeTempDir("ember-asset-outside-");

    await fs.writeFile(path.join(outsideDir, "secret.txt"), "TOP_SECRET_OUTSIDE");
    await fs.writeFile(path.join(assetDir, "index.html"), "<!doctype html><h1>Home</h1>");
    await fs.writeFile(
      path.join(assetDir, "404.html"),
      "<!doctype html><p>Page isn\u2019t here</p>",
    );
    await fs.writeFile(path.join(assetDir, "robots.txt"), "User-agent: *\n");
    await fs.writeFile(path.join(assetDir, "assistant-avatar.svg"), "<svg></svg>");
    await fs.writeFile(path.join(assetDir, "file with spaces.txt"), "spaced");
    await fs.writeFile(path.join(assetDir, "café.txt"), "coffee");
    await fs.writeFile(path.join(assetDir, "100%.txt"), "percent");
    await fs.writeFile(path.join(assetDir, "foo..bar.txt"), "double-dot-ok");
    await fs.writeFile(path.join(assetDir, "empty.txt"), "");
    await fs.writeFile(path.join(assetDir, "LICENSE"), "MIT");

    const allBytes = new Uint8Array(256);
    for (let i = 0; i < 256; i++) {
      allBytes[i] = i;
    }
    await fs.writeFile(path.join(assetDir, "all-bytes.bin"), allBytes);

    await fs.mkdir(path.join(assetDir, "assets"), { recursive: true });
    await fs.writeFile(path.join(assetDir, "assets", "app.js"), "export const ok = true;\n");

    await fs.mkdir(path.join(assetDir, "sub"), { recursive: true });
    await fs.writeFile(path.join(assetDir, "sub", "index.html"), "<h1>Sub Index</h1>");
    await fs.mkdir(path.join(assetDir, "日本 docs"), { recursive: true });
    await fs.writeFile(path.join(assetDir, "日本 docs", "index.html"), "<h1>Docs</h1>");

    await fs.mkdir(path.join(assetDir, "no-index"), { recursive: true });
    await fs.writeFile(path.join(assetDir, "no-index", "data.txt"), "inside");
  });

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  describe("missing / omitted dir fallback", () => {
    it("returns clean 404 when dir is omitted, blank, nonexistent, a regular file, or later deleted", async () => {
      for (const fetcher of [
        createAssetFetcher(),
        createAssetFetcher({}),
        createAssetFetcher({ dir: "" }),
        createAssetFetcher({ dir: "   " }),
        createAssetFetcher({ dir: path.join(outsideDir, "does-not-exist") }),
        createAssetFetcher({ dir: path.join(outsideDir, "secret.txt") }),
      ]) {
        const getRes = await fetcher.fetch("/");
        expect(getRes.status).toBe(404);
        expect(await getRes.text()).toBe("Not Found");

        const headRes = await fetcher.fetch(new Request("https://ember.test/", { method: "HEAD" }));
        expect(headRes.status).toBe(404);
        expect(headRes.body).toBeNull();
      }

      const ephemeralDir = await makeTempDir("ember-asset-ephemeral-");
      await fs.writeFile(path.join(ephemeralDir, "index.html"), "hi");
      const fetcher = createAssetFetcher({ dir: ephemeralDir });
      expect((await fetcher.fetch("/")).status).toBe(200);

      await fs.rm(ephemeralDir, { recursive: true, force: true });
      const afterDelete = await fetcher.fetch("/");
      expect(afterDelete.status).toBe(404);
    });
  });

  describe("input normalization (Request | URL | string)", () => {
    it("normalizes relative strings, full URL strings, URL objects, Request objects, and encoded names", async () => {
      const fetcher = createAssetFetcher({ dir: assetDir });

      for (const input of [
        "/",
        "",
        "/index.html",
        "index.html",
        "//",
        "https://ember.test",
        "https://ember.test/",
        "https://ember.test?x=1",
        new URL("https://ember.test/"),
        new Request("https://ember.test/"),
      ]) {
        const res = await fetcher.fetch(input);
        expect(res.status).toBe(200);
        expect(await res.text()).toBe("<!doctype html><h1>Home</h1>");
      }

      const jsRes = await fetcher.fetch("https://ember.test/assets/app.js?v=2#frag");
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
      expect(await jsRes.text()).toBe("export const ok = true;\n");

      const relQueryRes = await fetcher.fetch("/assets/app.js?v=1#top");
      expect(relQueryRes.status).toBe(200);

      const httpLocalRes = await fetcher.fetch("http://127.0.0.1:8787/robots.txt");
      expect(httpLocalRes.status).toBe(200);
      expect(await httpLocalRes.text()).toBe("User-agent: *\n");

      const ipv6Res = await fetcher.fetch("http://[::1]:8080/robots.txt");
      expect(ipv6Res.status).toBe(200);
      expect(await ipv6Res.text()).toBe("User-agent: *\n");

      const svgRes = await fetcher.fetch(new URL("https://ember.test/assistant-avatar.svg"));
      expect(svgRes.status).toBe(200);
      expect(svgRes.headers.get("Content-Type")).toBe("image/svg+xml");

      // Double-slash relative string must NOT treat first segment as a host and fall back to index.html
      const doubleSlashRes = await fetcher.fetch("//etc/passwd");
      expect(doubleSlashRes.status).toBe(404);

      // Legitimate encoded filenames and names containing inner ".."
      expect(await (await fetcher.fetch("/file%20with%20spaces.txt")).text()).toBe("spaced");
      expect(await (await fetcher.fetch("/caf%C3%A9.txt")).text()).toBe("coffee");
      expect(await (await fetcher.fetch("/100%25.txt")).text()).toBe("percent");
      expect(await (await fetcher.fetch("/foo..bar.txt")).text()).toBe("double-dot-ok");

      // Invalid URLs, non-HTTP(S) schemes, schemeless-slash URLs with embedded "://", and empty-authority URLs return 400
      for (const bad of [
        "http://[::1",
        "file:///etc/passwd",
        new URL("file:///etc/passwd"),
        "http:ember.test/missing?a=://x/robots.txt",
        "http:ember.test/../../etc/passwd?a=://",
        "https:ember.test/foo://bar",
        "https:ember.test/index.html",
        "http:///robots.txt",
        "http:////robots.txt",
        "http://",
        "http://?a=1",
        "http://\n/robots.txt",
      ]) {
        const res = await fetcher.fetch(bad);
        expect(res.status, typeof bad === "string" ? bad : bad.href).toBe(400);
      }
    });
  });

  describe("index resolution, directories, 404.html, binary and boundary files", () => {
    it("resolves directory indexes, serves 404.html with 404 status, and handles special file cases", async () => {
      const fetcher = createAssetFetcher({ dir: assetDir });

      // /sub/ serves sub/index.html, and /sub sends a browser there, as Cloudflare's default
      // html_handling does, so the page's relative links resolve against /sub/
      const subRes = await fetcher.fetch("/sub/");
      expect(subRes.status).toBe(200);
      expect(await subRes.text()).toBe("<h1>Sub Index</h1>");
      for (const [target, location] of [
        ["/sub", "/sub/"],
        ["https://ember.test/sub?tab=2#top", "/sub/?tab=2"],
        [new Request("https://ember.test/sub?tab=3", { method: "HEAD" }), "/sub/?tab=3"],
        // Never a Location starting "//", which a browser takes for another host's
        [new Request("https://ember.test//sub"), "/sub/"],
        ["https://ember.test///sub?x", "/sub/?x"],
        ["/.//sub", "/sub/"],
        ["https://ember.test/%2e//sub?x", "/sub/?x"],
        // A header holds only bytes, so a path given raw is encoded as a URL would encode it
        ["/日本 docs?q=é ok", "/%E6%97%A5%E6%9C%AC%20docs/?q=%C3%A9%20ok"],
        ["/%E6%97%A5%E6%9C%AC%20docs", "/%E6%97%A5%E6%9C%AC%20docs/"],
        [new Request("https://ember.test/日本 docs"), "/%E6%97%A5%E6%9C%AC%20docs/"],
      ] as const) {
        const res = await fetcher.fetch(target);
        expect(res.status).toBe(307);
        expect(res.headers.get("Location")).toBe(location);
        expect(res.body).toBeNull();
      }

      // Directory without index.html -> 404.html with status 404 (no EISDIR)
      for (const p of ["/no-index", "/no-index/"]) {
        const res = await fetcher.fetch(p);
        expect(res.status).toBe(404);
        expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
        expect(res.headers.get("ETag")).toBeNull();
        expect(await res.text()).toContain("Page isn\u2019t here");
      }

      // Regular file with trailing slash or child segment -> 404 (no ENOTDIR)
      expect((await fetcher.fetch("/robots.txt/")).status).toBe(404);
      expect((await fetcher.fetch("/robots.txt/child")).status).toBe(404);

      // Missing path serves 404.html with exact UTF-8 Content-Length, no ETag, never 304, null body on HEAD
      const expected404Bytes = Buffer.byteLength(
        "<!doctype html><p>Page isn\u2019t here</p>",
        "utf8",
      );
      const missingGet = await fetcher.fetch("/missing-route");
      expect(missingGet.status).toBe(404);
      expect(missingGet.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
      expect(missingGet.headers.get("Content-Length")).toBe(String(expected404Bytes));
      expect(missingGet.headers.get("ETag")).toBeNull();
      expect(await missingGet.text()).toBe("<!doctype html><p>Page isn\u2019t here</p>");

      const missingHead = await fetcher.fetch(
        new Request("https://ember.test/missing-route", { method: "HEAD" }),
      );
      expect(missingHead.status).toBe(404);
      expect(missingHead.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
      expect(missingHead.headers.get("Content-Length")).toBe(String(expected404Bytes));
      expect(missingHead.body).toBeNull();

      // Explicit GET /404.html returns 200 OK with an ETag
      const direct404 = await fetcher.fetch("/404.html");
      expect(direct404.status).toBe(200);
      const direct404Etag = direct404.headers.get("ETag");
      expect(direct404Etag).not.toBeNull();

      // Missing path must NEVER return 304 even with If-None-Match: * or 404.html's ETag
      for (const inm of ["*", direct404Etag!]) {
        const res = await fetcher.fetch(
          new Request("https://ember.test/still-missing", {
            headers: { "If-None-Match": inm },
          }),
        );
        expect(res.status).toBe(404);
      }

      // Missing path when 404.html absent -> plain text 404
      await fs.unlink(path.join(assetDir, "404.html"));
      const plain404 = await fetcher.fetch("/no-404-page");
      expect(plain404.status).toBe(404);
      expect(plain404.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
      expect(await plain404.text()).toBe("Not Found");

      const plain404Head = await fetcher.fetch(
        new Request("https://ember.test/no-404-page", { method: "HEAD" }),
      );
      expect(plain404Head.status).toBe(404);
      expect(plain404Head.body).toBeNull();

      // 0-byte file
      const emptyRes = await fetcher.fetch("/empty.txt");
      expect(emptyRes.status).toBe(200);
      expect(emptyRes.headers.get("Content-Length")).toBe("0");
      expect(emptyRes.headers.get("ETag")).toMatch(/^"[0-9a-f]{32}"$/);

      // Binary 0x00..0xff file exact byte-for-byte integrity
      const binRes = await fetcher.fetch("/all-bytes.bin");
      expect(binRes.status).toBe(200);
      expect(binRes.headers.get("Content-Type")).toBe("application/octet-stream");
      const bytes = new Uint8Array(await binRes.arrayBuffer());
      expect(bytes.byteLength).toBe(256);
      for (let i = 0; i < 256; i++) {
        expect(bytes[i]).toBe(i);
      }

      // Overlong path (ENAMETOOLONG) -> clean 404
      const overlongRes = await fetcher.fetch(`/${"a".repeat(5000)}.txt`);
      expect(overlongRes.status).toBe(404);
    });
  });

  describe("MIME types", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["sample.html", "text/html; charset=utf-8"],
      ["sample.htm", "text/html; charset=utf-8"],
      ["sample.js", "text/javascript; charset=utf-8"],
      ["sample.mjs", "text/javascript; charset=utf-8"],
      ["sample.css", "text/css; charset=utf-8"],
      ["sample.json", "application/json; charset=utf-8"],
      ["sample.svg", "image/svg+xml"],
      ["sample.png", "image/png"],
      ["sample.jpg", "image/jpeg"],
      ["sample.jpeg", "image/jpeg"],
      ["sample.webp", "image/webp"],
      ["sample.gif", "image/gif"],
      ["sample.ico", "image/x-icon"],
      ["sample.woff", "font/woff"],
      ["sample.woff2", "font/woff2"],
      ["sample.txt", "text/plain; charset=utf-8"],
      ["sample.xml", "application/xml; charset=utf-8"],
      ["sample.webmanifest", "application/manifest+json; charset=utf-8"],
      ["sample.map", "application/json; charset=utf-8"],
      ["sample.mp3", "audio/mpeg"],
      ["sample.ogg", "audio/ogg"],
      ["sample.wav", "audio/wav"],
      ["UPPER.PNG", "image/png"],
      ["UPPER.HTML", "text/html; charset=utf-8"],
      ["UPPER.SVG", "image/svg+xml"],
      ["UPPER.JS", "text/javascript; charset=utf-8"],
      ["unknown.binxyz", "application/octet-stream"],
    ];

    it("maps all required extensions, case-insensitive extensions, and fallbacks", async () => {
      const mimeDir = await makeTempDir("ember-asset-mime-");
      for (const [name] of cases) {
        await fs.writeFile(path.join(mimeDir, name), "x");
      }
      await fs.writeFile(path.join(mimeDir, "LICENSE"), "MIT");

      const fetcher = createAssetFetcher({ dir: mimeDir });
      for (const [name, expected] of cases) {
        const res = await fetcher.fetch(`/${name}`);
        expect(res.status, name).toBe(200);
        expect(res.headers.get("Content-Type"), name).toBe(expected);
      }

      const extensionless = await fetcher.fetch("/LICENSE");
      expect(extensionless.status).toBe(200);
      expect(extensionless.headers.get("Content-Type")).toBe("application/octet-stream");
    });
  });

  describe("HTTP methods", () => {
    it("supports HEAD with matching headers and null body, and returns 405 with Allow for unsupported methods", async () => {
      const fetcher = createAssetFetcher({ dir: assetDir });

      const getRes = await fetcher.fetch(new Request("https://ember.test/robots.txt"));
      const headRes = await fetcher.fetch(
        new Request("https://ember.test/robots.txt", { method: "HEAD" }),
      );
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("Content-Type")).toBe(getRes.headers.get("Content-Type"));
      expect(headRes.headers.get("ETag")).toBe(getRes.headers.get("ETag"));
      expect(headRes.headers.get("Content-Length")).toBe(getRes.headers.get("Content-Length"));
      expect(headRes.body).toBeNull();
      expect(await headRes.text()).toBe("");

      for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
        const res = await fetcher.fetch(new Request("https://ember.test/index.html", { method }));
        expect(res.status, method).toBe(405);
        expect(res.headers.get("Allow"), method).toBe("GET, HEAD");
      }
    });
  });

  describe("deterministic ETag and RFC 9110 If-None-Match", () => {
    it("generates deterministic content-hashed ETags and evaluates If-None-Match properly", async () => {
      const fetcher = createAssetFetcher({ dir: assetDir });

      const r1 = await fetcher.fetch("/robots.txt");
      const r2 = await fetcher.fetch("/robots.txt");
      const etag = r1.headers.get("ETag");
      expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
      expect(r2.headers.get("ETag")).toBe(etag);

      // Strong, weak, comma-list, quoted-comma, wildcard, and HEAD matches -> 304
      for (const inm of [
        etag!,
        `W/${etag!}`,
        `"other", ${etag!}`,
        `"a", W/${etag!}, "b"`,
        `"foo,bar", ${etag!}`,
        "*",
        " * ",
      ]) {
        const res = await fetcher.fetch(
          new Request("https://ember.test/robots.txt", {
            headers: { "If-None-Match": inm },
          }),
        );
        expect(res.status, inm).toBe(304);
        expect(res.body).toBeNull();
        expect(res.headers.get("ETag"), inm).toBe(etag);
      }

      const head304 = await fetcher.fetch(
        new Request("https://ember.test/robots.txt", {
          method: "HEAD",
          headers: { "If-None-Match": etag! },
        }),
      );
      expect(head304.status).toBe(304);
      expect(head304.body).toBeNull();
      expect(head304.headers.get("ETag")).toBe(etag);

      // Non-matching ETag and lowercase weak prefix w/ -> 200 with full body
      for (const inm of ['"deadbeef"', `w/${etag!}`]) {
        const res = await fetcher.fetch(
          new Request("https://ember.test/robots.txt", {
            headers: { "If-None-Match": inm },
          }),
        );
        expect(res.status, inm).toBe(200);
        expect(await res.text()).toBe("User-agent: *\n");
      }

      // Changing file bytes (same length, same millisecond) immediately changes ETag
      await fs.writeFile(path.join(assetDir, "robots.txt"), "User-agent: !\n");
      const r3 = await fetcher.fetch("/robots.txt");
      const nextEtag = r3.headers.get("ETag");
      expect(nextEtag).toMatch(/^"[0-9a-f]{32}"$/);
      expect(nextEtag).not.toBe(etag);
    });
  });

  describe("security, path traversal, and symlink escape containment", () => {
    it("blocks raw, encoded, double-encoded, backslash, null-byte, and invalid percent-encoding paths", async () => {
      const fetcher = createAssetFetcher({ dir: assetDir });

      const blockedInputs: Array<Request | string> = [
        "/../secret.txt",
        "../secret.txt",
        "/sub/../../secret.txt",
        "https://ember.test/../secret.txt",
        "/%2e%2e/secret.txt",
        "/%2E%2E/secret.txt",
        "https://ember.test/%2e%2e/secret.txt",
        new Request("https://ember.test/..%2fsecret.txt"),
        new Request("https://ember.test/%2e%2e%2fsecret.txt"),
        new Request("https://ember.test/%2E%2E%2Fsecret.txt"),
        new Request("https://ember.test/%252e%252e/secret.txt"),
        new Request("https://ember.test/%252e%252e%252fsecret.txt"),
        "/..\\secret.txt",
        "/sub\\..\\secret.txt",
        "https://ember.test\\..\\secret.txt",
        new Request("https://ember.test/%5c..%5csecret.txt"),
        new Request("https://ember.test/%5C..%5Csecret.txt"),
        "/index.html\0.png",
        new Request("https://ember.test/index.html%00.png"),
        new Request("https://ember.test/foo%ZZbar"),
        new Request("https://ember.test/foo%2"),
        new Request("https://ember.test/sub/%c0%afsecret"),
        "/rooms/%FF",
      ];

      for (const input of blockedInputs) {
        const res = await fetcher.fetch(input);
        expect(res.status, typeof input === "string" ? input : input.url).toBe(400);
        expect(await res.text()).not.toContain("TOP_SECRET_OUTSIDE");
      }
    });

    it("types a symlinked file by the name asked for, not its target's", async () => {
      await fs.writeFile(path.join(assetDir, "home-page.txt"), "<!doctype html><h1>Linked</h1>");
      await fs.rm(path.join(assetDir, "index.html"));
      await fs.symlink(path.join(assetDir, "home-page.txt"), path.join(assetDir, "index.html"));
      await fs.writeFile(path.join(assetDir, "styles-source"), "body{}");
      await fs.symlink(path.join(assetDir, "styles-source"), path.join(assetDir, "app.css"));
      const fetcher = createAssetFetcher({ dir: assetDir });

      for (const [target, type] of [
        ["/", "text/html; charset=utf-8"],
        ["/index.html", "text/html; charset=utf-8"],
        ["/app.css", "text/css; charset=utf-8"],
      ]) {
        const res = await fetcher.fetch(target!);
        expect(res.status, target).toBe(200);
        expect(res.headers.get("Content-Type"), target).toBe(type);
      }
    });

    it("blocks sibling prefix collisions and symlink escapes while allowing internal symlinks and symlinked roots", async () => {
      // Sibling directory whose path starts with assetDir prefix (e.g. /tmp/ember-asset-fetcher-xxx-secret)
      const siblingPrefixDir = `${assetDir}-secret`;
      tempDirs.push(siblingPrefixDir);
      await fs.mkdir(siblingPrefixDir, { recursive: true });
      await fs.writeFile(path.join(siblingPrefixDir, "leak.txt"), "TOP_SECRET_OUTSIDE");

      await fs.symlink(
        path.join(outsideDir, "secret.txt"),
        path.join(assetDir, "escape.txt"),
      );
      await fs.symlink(
        path.join(siblingPrefixDir, "leak.txt"),
        path.join(assetDir, "sibling-escape.txt"),
      );
      await fs.symlink(outsideDir, path.join(assetDir, "escape-dir"));

      await fs.mkdir(path.join(assetDir, "sub-escape"), { recursive: true });
      await fs.symlink(
        path.join(outsideDir, "secret.txt"),
        path.join(assetDir, "sub-escape", "index.html"),
      );

      // Broken symlink and symlink loop
      await fs.symlink(
        path.join(assetDir, "nonexistent-target.txt"),
        path.join(assetDir, "broken-link.txt"),
      );
      await fs.symlink(path.join(assetDir, "loop-b"), path.join(assetDir, "loop-a"));
      await fs.symlink(path.join(assetDir, "loop-a"), path.join(assetDir, "loop-b"));

      // Valid internal symlinks (file alias and symlink pointing to assetDir itself)
      await fs.symlink(path.join(assetDir, "robots.txt"), path.join(assetDir, "alias.txt"));
      await fs.symlink(assetDir, path.join(assetDir, "sym-self"));

      const fetcher = createAssetFetcher({ dir: assetDir });

      for (const escapePath of [
        "/escape.txt",
        "/sibling-escape.txt",
        "/escape-dir",
        "/escape-dir/secret.txt",
        "/sub-escape",
        "/sub-escape/",
      ]) {
        const res = await fetcher.fetch(escapePath);
        expect(res.status, escapePath).toBe(403);
        expect(await res.text()).not.toContain("TOP_SECRET_OUTSIDE");
      }

      // Escaping 404.html symlink must fall back to plain 404 without leaking secret
      await fs.unlink(path.join(assetDir, "404.html"));
      await fs.symlink(path.join(outsideDir, "secret.txt"), path.join(assetDir, "404.html"));
      const missingRes = await fetcher.fetch("/does-not-exist");
      expect(missingRes.status).toBe(404);
      const missingBody = await missingRes.text();
      expect(missingBody).toBe("Not Found");
      expect(missingBody).not.toContain("TOP_SECRET_OUTSIDE");

      // Broken symlink and symlink loop -> clean 404 (no ELOOP crash)
      expect((await fetcher.fetch("/broken-link.txt")).status).toBe(404);
      expect((await fetcher.fetch("/loop-a")).status).toBe(404);

      // Internal symlinks (regular file and symlink-to-root) -> 200 OK consistently
      const aliasRes = await fetcher.fetch("/alias.txt");
      expect(aliasRes.status).toBe(200);
      expect(await aliasRes.text()).toBe("User-agent: *\n");

      const symSelfRes = await fetcher.fetch("/sym-self/");
      expect(symSelfRes.status).toBe(200);
      expect(await symSelfRes.text()).toBe("<!doctype html><h1>Home</h1>");
      const symSelfDir = await fetcher.fetch("/sym-self");
      expect(symSelfDir.status).toBe(307);
      expect(symSelfDir.headers.get("Location")).toBe("/sym-self/");
      const symSelfFile = await fetcher.fetch("/sym-self/robots.txt");
      expect(symSelfFile.status).toBe(200);
      expect(await symSelfFile.text()).toBe("User-agent: *\n");

      // Symlinked asset root -> serves contained files cleanly
      const symlinkRootParent = await makeTempDir("ember-asset-rootlink-");
      const symlinkRoot = path.join(symlinkRootParent, "linked-assets");
      await fs.symlink(assetDir, symlinkRoot);
      const rootLinkFetcher = createAssetFetcher({ dir: symlinkRoot });
      const rootLinkRes = await rootLinkFetcher.fetch("/robots.txt");
      expect(rootLinkRes.status).toBe(200);
      expect(await rootLinkRes.text()).toBe("User-agent: *\n");
      // Escapes from symlinked root are still blocked
      expect((await rootLinkFetcher.fetch("/escape.txt")).status).toBe(403);
    });
  });
});
