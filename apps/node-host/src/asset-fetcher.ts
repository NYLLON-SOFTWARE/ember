import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AssetFetcher, AssetFetcherOptions } from "./types.ts";

const MIME_TYPES = new Map<string, string>([
  [".html", "text/html; charset=utf-8"],
  [".htm", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".cjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
  [".webmanifest", "application/manifest+json; charset=utf-8"],
  [".txt", "text/plain; charset=utf-8"],
  [".xml", "application/xml; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".avif", "image/avif"],
  [".ico", "image/x-icon"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".ttf", "font/ttf"],
  [".otf", "font/otf"],
  [".mp3", "audio/mpeg"],
  [".ogg", "audio/ogg"],
  [".wav", "audio/wav"],
  [".m4a", "audio/mp4"],
  [".mp4", "video/mp4"],
  [".webm", "video/webm"],
  [".wasm", "application/wasm"],
  [".pdf", "application/pdf"],
]);

const DEFAULT_CONTENT_TYPE = "application/octet-stream";
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const DOUBLE_ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c|00)/i;

type NormalizedInput =
  | {
      readonly ok: true;
      readonly method: string;
      readonly ifNoneMatch: string | null;
      readonly rawPathname: string;
      readonly search: string;
    }
  | {
      readonly ok: false;
      readonly method: string;
    };

interface ParsedPath {
  readonly segments: readonly string[];
  readonly trailingSlash: boolean;
}

// A file's real path, to read, and the path it was asked for, whose name types it: a symlink's
// target can be named anything.
type SafeFileResolution =
  | { readonly kind: "file"; readonly path: string; readonly requested: string }
  | { readonly kind: "forbidden" }
  | { readonly kind: "not-found" };

type SafeEntryResolution =
  | SafeFileResolution
  | { readonly kind: "dir"; readonly path: string };

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function isNotFoundFsCode(code: string | undefined): boolean {
  return (
    code === "ENOENT" ||
    code === "ENOTDIR" ||
    code === "EISDIR" ||
    code === "ENAMETOOLONG" ||
    code === "ELOOP"
  );
}

function isForbiddenFsCode(code: string | undefined): boolean {
  return code === "EACCES" || code === "EPERM";
}

function contentTypeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES.get(ext) ?? DEFAULT_CONTENT_TYPE;
}

function computeEtag(bytes: Uint8Array): string {
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 32);
  return `"${hash}"`;
}

function matchesIfNoneMatch(headerValue: string, etag: string): boolean {
  const trimmed = headerValue.trim();
  if (trimmed === "*") {
    return true;
  }

  let i = 0;
  const len = headerValue.length;

  while (i < len) {
    while (i < len && (headerValue[i] === " " || headerValue[i] === "\t" || headerValue[i] === ",")) {
      i++;
    }
    if (i >= len) {
      break;
    }

    if (headerValue.startsWith("W/", i)) {
      i += 2;
    }

    if (headerValue[i] === '"') {
      const close = headerValue.indexOf('"', i + 1);
      if (close === -1) {
        break;
      }
      const candidate = headerValue.slice(i, close + 1);
      i = close + 1;
      while (i < len && (headerValue[i] === " " || headerValue[i] === "\t")) {
        i++;
      }
      if ((i === len || headerValue[i] === ",") && candidate === etag) {
        return true;
      }
    }

    // Advance cleanly to the next comma outside quotes when skipping non-matching or malformed tokens.
    let inQuotes = false;
    while (i < len) {
      const ch = headerValue[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === "," && !inQuotes) {
        i++;
        break;
      }
      i++;
    }
  }

  return false;
}

/** The query that `rest`, the input from where its path ends, starts with: from "?" up to any "#". */
function searchOf(rest: string): string {
  if (!rest.startsWith("?")) {
    return "";
  }
  const hash = rest.indexOf("#");
  const search = hash === -1 ? rest : rest.slice(0, hash);
  return search === "?" ? "" : search;
}

function normalizeInput(input: Request | URL | string): NormalizedInput {
  if (input instanceof Request) {
    const method = input.method.toUpperCase();
    const ifNoneMatch = input.headers.get("If-None-Match");
    try {
      const parsed = new URL(input.url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { ok: false, method };
      }
      return { ok: true, method, ifNoneMatch, rawPathname: parsed.pathname, search: parsed.search };
    } catch {
      return { ok: false, method };
    }
  }

  if (input instanceof URL) {
    if (input.protocol !== "http:" && input.protocol !== "https:") {
      return { ok: false, method: "GET" };
    }
    return {
      ok: true,
      method: "GET",
      ifNoneMatch: null,
      rawPathname: input.pathname,
      search: input.search,
    };
  }

  if (typeof input === "string") {
    if (SCHEME_PREFIX_RE.test(input)) {
      let parsed: URL;
      try {
        parsed = new URL(input);
      } catch {
        return { ok: false, method: "GET" };
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { ok: false, method: "GET" };
      }
      const colonIndex = input.indexOf(":");
      if (colonIndex === -1 || !input.startsWith("://", colonIndex)) {
        return { ok: false, method: "GET" };
      }
      const authorityStart = colonIndex + 3;
      if (authorityStart >= input.length) {
        return { ok: false, method: "GET" };
      }
      const firstAuthChar = input[authorityStart];
      if (
        firstAuthChar === "/" ||
        firstAuthChar === "\\" ||
        firstAuthChar === "?" ||
        firstAuthChar === "#"
      ) {
        return { ok: false, method: "GET" };
      }
      let pathStart = -1;
      for (let i = authorityStart; i < input.length; i++) {
        const ch = input[i];
        if (ch === "/" || ch === "\\" || ch === "?" || ch === "#") {
          pathStart = i;
          break;
        }
      }
      const authority = input.slice(authorityStart, pathStart === -1 ? input.length : pathStart);
      if (authority.trim().length === 0 || /[\t\r\n]/.test(authority)) {
        return { ok: false, method: "GET" };
      }
      if (pathStart === -1 || input[pathStart] === "?" || input[pathStart] === "#") {
        return {
          ok: true,
          method: "GET",
          ifNoneMatch: null,
          rawPathname: "/",
          search: pathStart === -1 ? "" : searchOf(input.slice(pathStart)),
        };
      }
      let pathEnd = input.length;
      for (let i = pathStart; i < input.length; i++) {
        const ch = input[i];
        if (ch === "?" || ch === "#") {
          pathEnd = i;
          break;
        }
      }
      return {
        ok: true,
        method: "GET",
        ifNoneMatch: null,
        rawPathname: input.slice(pathStart, pathEnd),
        search: searchOf(input.slice(pathEnd)),
      };
    }

    // Relative string path: strip query/fragment directly so WHATWG URL never collapses `..` or `//host`.
    const cut = input.search(/[?#]/);
    const rawPathname = cut === -1 ? input : input.slice(0, cut);
    const search = cut === -1 ? "" : searchOf(input.slice(cut));
    return { ok: true, method: "GET", ifNoneMatch: null, rawPathname, search };
  }

  return { ok: false, method: "GET" };
}

function parseSafePath(rawPathname: string): ParsedPath | null {
  if (rawPathname.includes("\\") || rawPathname.includes("\0")) {
    return null;
  }

  const rawParts = rawPathname.split("/");
  const segments: string[] = [];
  let trailingSlash = rawPathname === "" || rawPathname.endsWith("/");

  for (let i = 0; i < rawParts.length; i++) {
    const rawSeg = rawParts[i]!;
    if (rawSeg === "") {
      continue;
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return null;
    }

    if (
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0") ||
      (decoded.includes("%") && DOUBLE_ENCODED_TRAVERSAL_RE.test(decoded))
    ) {
      return null;
    }

    if (decoded === ".") {
      if (i === rawParts.length - 1) {
        trailingSlash = true;
      }
      continue;
    }

    segments.push(decoded);
  }

  return { segments, trailingSlash };
}

function isWithinRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

function isWithinOrEqualRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

async function resolveSafeFile(
  realRoot: string,
  segments: readonly string[],
): Promise<SafeFileResolution> {
  const candidate = path.resolve(realRoot, ...segments);
  if (!isWithinRoot(realRoot, candidate)) {
    return { kind: "forbidden" };
  }

  let realCandidate: string;
  try {
    realCandidate = await fs.realpath(candidate);
  } catch (error) {
    const code = errorCodeOf(error);
    if (isForbiddenFsCode(code)) {
      return { kind: "forbidden" };
    }
    if (isNotFoundFsCode(code)) {
      return { kind: "not-found" };
    }
    return { kind: "not-found" };
  }

  if (!isWithinRoot(realRoot, realCandidate)) {
    return { kind: "forbidden" };
  }

  try {
    const stat = await fs.stat(realCandidate);
    if (stat.isFile()) {
      return { kind: "file", path: realCandidate, requested: candidate };
    }
    return { kind: "not-found" };
  } catch (error) {
    const code = errorCodeOf(error);
    if (isForbiddenFsCode(code)) {
      return { kind: "forbidden" };
    }
    return { kind: "not-found" };
  }
}

async function resolveSafeEntry(
  realRoot: string,
  segments: readonly string[],
): Promise<SafeEntryResolution> {
  const candidate = path.resolve(realRoot, ...segments);
  if (!isWithinRoot(realRoot, candidate)) {
    return { kind: "forbidden" };
  }

  let realCandidate: string;
  try {
    realCandidate = await fs.realpath(candidate);
  } catch (error) {
    const code = errorCodeOf(error);
    if (isForbiddenFsCode(code)) {
      return { kind: "forbidden" };
    }
    if (isNotFoundFsCode(code)) {
      return { kind: "not-found" };
    }
    return { kind: "not-found" };
  }

  if (!isWithinOrEqualRoot(realRoot, realCandidate)) {
    return { kind: "forbidden" };
  }

  try {
    const stat = await fs.stat(realCandidate);
    if (realCandidate === realRoot) {
      return stat.isDirectory() ? { kind: "dir", path: realCandidate } : { kind: "forbidden" };
    }
    if (stat.isFile()) {
      return { kind: "file", path: realCandidate, requested: candidate };
    }
    if (stat.isDirectory()) {
      return { kind: "dir", path: realCandidate };
    }
    return { kind: "not-found" };
  } catch (error) {
    const code = errorCodeOf(error);
    if (isForbiddenFsCode(code)) {
      return { kind: "forbidden" };
    }
    return { kind: "not-found" };
  }
}

function plainTextResponse(
  status: number,
  statusText: string,
  text: string,
  method: string,
  extraHeaders?: Record<string, string>,
): Response {
  const byteLength = Buffer.byteLength(text, "utf8");
  return new Response(method === "HEAD" ? null : text, {
    status,
    statusText,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": String(byteLength),
      ...extraHeaders,
    },
  });
}

function badRequest(method: string): Response {
  return plainTextResponse(400, "Bad Request", "Bad Request", method);
}

function forbidden(method: string): Response {
  return plainTextResponse(403, "Forbidden", "Forbidden", method);
}

function plainNotFound(method: string): Response {
  return plainTextResponse(404, "Not Found", "Not Found", method);
}

function methodNotAllowed(): Response {
  return plainTextResponse(405, "Method Not Allowed", "Method Not Allowed", "GET", {
    Allow: "GET, HEAD",
  });
}

async function serveNotFound(realRoot: string, method: string): Promise<Response> {
  const page = await resolveSafeFile(realRoot, ["404.html"]);
  if (page.kind === "file") {
    try {
      const raw = await fs.readFile(page.path);
      const bytes = new Uint8Array(raw);
      return new Response(method === "HEAD" ? null : bytes, {
        status: 404,
        statusText: "Not Found",
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": String(bytes.byteLength),
        },
      });
    } catch {
      return plainNotFound(method);
    }
  }
  return plainNotFound(method);
}

function temporaryRedirect(location: string): Response {
  return new Response(null, {
    status: 307,
    statusText: "Temporary Redirect",
    headers: { Location: location },
  });
}

async function serveFile(
  realRoot: string,
  file: { readonly path: string; readonly requested: string },
  method: string,
  ifNoneMatch: string | null,
): Promise<Response> {
  let raw: Buffer;
  try {
    raw = await fs.readFile(file.path);
  } catch (error) {
    const code = errorCodeOf(error);
    if (isForbiddenFsCode(code)) {
      return forbidden(method);
    }
    return serveNotFound(realRoot, method);
  }

  const bytes = new Uint8Array(raw);
  const etag = computeEtag(bytes);

  if (ifNoneMatch !== null && matchesIfNoneMatch(ifNoneMatch, etag)) {
    return new Response(null, {
      status: 304,
      statusText: "Not Modified",
      headers: { ETag: etag },
    });
  }

  return new Response(method === "HEAD" ? null : bytes, {
    status: 200,
    statusText: "OK",
    headers: {
      "Content-Type": contentTypeForPath(file.requested),
      ETag: etag,
      "Content-Length": String(bytes.byteLength),
    },
  });
}

async function resolveRealRoot(resolvedDir: string): Promise<string | null> {
  try {
    const realRoot = await fs.realpath(resolvedDir);
    const stat = await fs.stat(realRoot);
    return stat.isDirectory() ? realRoot : null;
  } catch {
    return null;
  }
}

export function createAssetFetcher(options?: AssetFetcherOptions): AssetFetcher {
  const trimmedDir = options?.dir?.trim();
  const resolvedDir = trimmedDir ? path.resolve(trimmedDir) : null;

  return {
    async fetch(input: Request | URL | string): Promise<Response> {
      const normalized = normalizeInput(input);
      const { method } = normalized;

      if (method !== "GET" && method !== "HEAD") {
        return methodNotAllowed();
      }
      if (!normalized.ok) {
        return badRequest(method);
      }

      const parsedPath = parseSafePath(normalized.rawPathname);
      if (!parsedPath) {
        return badRequest(method);
      }

      if (resolvedDir === null) {
        return plainNotFound(method);
      }
      const realRoot = await resolveRealRoot(resolvedDir);
      if (realRoot === null) {
        return plainNotFound(method);
      }

      const { segments, trailingSlash } = parsedPath;

      if (segments.length === 0) {
        const indexResult = await resolveSafeFile(realRoot, ["index.html"]);
        if (indexResult.kind === "file") {
          return serveFile(realRoot, indexResult, method, normalized.ifNoneMatch);
        }
        if (indexResult.kind === "forbidden") {
          return forbidden(method);
        }
        return serveNotFound(realRoot, method);
      }

      if (trailingSlash) {
        const indexResult = await resolveSafeFile(realRoot, [...segments, "index.html"]);
        if (indexResult.kind === "file") {
          return serveFile(realRoot, indexResult, method, normalized.ifNoneMatch);
        }
        if (indexResult.kind === "forbidden") {
          return forbidden(method);
        }
        return serveNotFound(realRoot, method);
      }

      const directResult = await resolveSafeEntry(realRoot, segments);
      if (directResult.kind === "file") {
        return serveFile(realRoot, directResult, method, normalized.ifNoneMatch);
      }
      if (directResult.kind === "forbidden") {
        return forbidden(method);
      }
      if (directResult.kind === "dir") {
        const indexResult = await resolveSafeFile(realRoot, [...segments, "index.html"]);
        if (indexResult.kind === "file") {
          // Cloudflare's default html_handling sends /folder to /folder/, so the index page's
          // relative links resolve inside the folder. One leading slash: "//folder/" would name a
          // host, and the parser's dropping a "." segment, as in "/.//folder", can leave two. A
          // header holds only bytes, so the URL parser encodes a path given raw, as "/日本".
          const folder = normalized.rawPathname.replace(/^\/+/, "");
          const location = new URL(`/${folder}/${normalized.search}`, "http://assets.invalid");
          return temporaryRedirect(`${location.pathname.replace(/^\/+/, "/")}${location.search}`);
        }
        if (indexResult.kind === "forbidden") {
          return forbidden(method);
        }
      }
      return serveNotFound(realRoot, method);
    },
  };
}
