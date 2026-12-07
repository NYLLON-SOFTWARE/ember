import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import type { HeaderPair } from "../relay/protocol.ts";

/**
 * Trusted internal client-IP header set exclusively by Vercel Fluid Compute Gateways
 * and read by Ember via `env.CLIENT_IP_HEADER`. Any client-supplied value is stripped.
 */
export const INTERNAL_CLIENT_IP_HEADER = "x-ember-client-ip";

const INVALID_HOST_RE = /[\s/\\@?#\x00-\x1f\x7f]/;

const BASE_HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const STRIPPED_INTERNAL_HEADERS = new Set([
  INTERNAL_CLIENT_IP_HEADER,
  "cf-connecting-ip",
  "x-vercel-oidc-token",
]);

export interface GatewayRequestOptions {
  /** Default scheme when `x-forwarded-proto` is absent (Vercel edge always terminates HTTPS). */
  readonly defaultProto?: "http" | "https";
  /**
   * When true (for local test harnesses without Vercel Edge in front), fall back to
   * `req.socket.remoteAddress` if `x-vercel-forwarded-for` is absent.
   * Keep `false` in production so only Vercel's trusted edge header supplies client IP.
   */
  readonly trustSocketRemoteAddress?: boolean;
  /** Preserve WebSocket upgrade headers (`Upgrade`, `Connection`, `Sec-WebSocket-*`). */
  readonly isWebSocket?: boolean;
}

function firstHeaderString(value: string | string[] | undefined): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0) return value.join(", ");
  return null;
}

/**
 * Normalizes an IP address string and unwraps IPv4-mapped IPv6 (`::ffff:a.b.c.d`) to IPv4.
 * Returns `null` if the input is not a valid IP literal.
 */
export function normalizeIpAddress(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null;
  let candidate = raw.trim();
  if (candidate.length === 0) return null;

  // Strip IPv6 bracket wrapper `[::1]` if present.
  if (candidate.startsWith("[") && candidate.endsWith("]")) {
    candidate = candidate.slice(1, -1);
  }
  // Strip IPv6 zone suffix (`fe80::1%eth0`).
  const zoneIdx = candidate.indexOf("%");
  if (zoneIdx !== -1) {
    candidate = candidate.slice(0, zoneIdx);
  }

  const version = isIP(candidate);
  if (version === 4) {
    return candidate;
  }
  if (version === 6) {
    const lower = candidate.toLowerCase();
    if (lower.startsWith("::ffff:")) {
      const mapped = lower.slice(7);
      if (isIP(mapped) === 4) {
        return mapped;
      }
    }
    return lower;
  }
  return null;
}

/**
 * Extracts the trusted client IP from Vercel's `x-vercel-forwarded-for` edge header
 * (taking the first valid address). Never trusts `x-ember-client-ip` or `cf-connecting-ip`.
 */
export function extractTrustedClientIp(
  req: IncomingMessage,
  options?: Pick<GatewayRequestOptions, "trustSocketRemoteAddress">,
): string | null {
  const vercelHeader = firstHeaderString(req.headers["x-vercel-forwarded-for"]);
  if (vercelHeader !== null) {
    for (const part of vercelHeader.split(",")) {
      const ip = normalizeIpAddress(part);
      if (ip !== null) return ip;
    }
  }
  if (options?.trustSocketRemoteAddress === true) {
    return normalizeIpAddress(req.socket?.remoteAddress);
  }
  return null;
}

/**
 * Reconstructs the canonical request URL using `x-forwarded-proto` + validated `x-forwarded-host`/`host`
 * so Ember's HTTPS checks, `__Host-` session cookies, and same-origin checks work consistently on
 * both `*.vercel.app` and custom domains. Rejects malformed hosts or host-hijack targets.
 */
export function reconstructRequestUrl(
  req: IncomingMessage,
  options?: Pick<GatewayRequestOptions, "defaultProto">,
): URL | null {
  const rawTarget = req.url ?? "/";
  if (!rawTarget.startsWith("/") || rawTarget.includes("\0") || rawTarget.includes("\\")) {
    return null;
  }

  const rawProto = firstHeaderString(req.headers["x-forwarded-proto"]);
  let proto: "http" | "https" = options?.defaultProto ?? "https";
  if (rawProto !== null) {
    const first = rawProto.split(",")[0]?.trim().toLowerCase();
    if (first === "http" || first === "https") {
      proto = first;
    }
  }

  const rawForwardedHost = firstHeaderString(req.headers["x-forwarded-host"]);
  const forwardedHost = rawForwardedHost?.split(",")[0]?.trim() || null;
  const directHost = firstHeaderString(req.headers.host)?.trim() || null;
  const host = forwardedHost ?? directHost;

  if (!host || INVALID_HOST_RE.test(host)) {
    return null;
  }

  let origin: string;
  try {
    const originUrl = new URL(`${proto}://${host}`);
    if (
      (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") ||
      originUrl.username !== "" ||
      originUrl.password !== "" ||
      originUrl.hostname === ""
    ) {
      return null;
    }
    origin = originUrl.origin;
  } catch {
    return null;
  }

  // Concatenating `origin + rawTarget` prevents protocol-relative host hijack (`//evil.com`)
  // while preserving double-slash paths (`//rooms/1`) for Ember's 307 normalizer.
  let parsed: URL;
  try {
    parsed = new URL(`${origin}${rawTarget}`);
  } catch {
    return null;
  }
  if (parsed.origin !== origin) {
    return null;
  }
  return parsed;
}

/**
 * Builds sanitized `[name, value]` request headers for relay forwarding:
 * - strips hop-by-hop headers (plus any tokens listed in `Connection`)
 * - strips client-supplied `x-ember-client-ip`, `cf-connecting-ip`, and platform `x-vercel-oidc-token`
 * - attaches verified `x-ember-client-ip` when available
 * - sets `Upgrade: websocket` cleanly for WebSocket upgrade requests.
 */
export function buildForwardHeaders(
  req: IncomingMessage,
  options?: GatewayRequestOptions,
): HeaderPair[] {
  const isWs = options?.isWebSocket === true;

  // Collect custom hop-by-hop header names declared in `Connection`.
  const connectionTokens = new Set<string>();
  const rawConn = firstHeaderString(req.headers.connection);
  if (rawConn !== null) {
    for (const token of rawConn.split(",")) {
      const trimmed = token.trim().toLowerCase();
      if (trimmed.length > 0) connectionTokens.add(trimmed);
    }
  }

  const pairs: HeaderPair[] = [];
  const rawHeaders = req.rawHeaders;
  if (Array.isArray(rawHeaders) && rawHeaders.length >= 2) {
    for (let i = 0; i < rawHeaders.length - 1; i += 2) {
      const name = rawHeaders[i]!;
      const value = rawHeaders[i + 1]!;
      const lower = name.toLowerCase();
      if (STRIPPED_INTERNAL_HEADERS.has(lower)) continue;
      if (BASE_HOP_BY_HOP.has(lower)) continue;
      if (connectionTokens.has(lower) && !(isWs && lower === "upgrade")) continue;
      pairs.push([name, value]);
    }
  } else {
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      const lower = name.toLowerCase();
      if (STRIPPED_INTERNAL_HEADERS.has(lower)) continue;
      if (BASE_HOP_BY_HOP.has(lower)) continue;
      if (connectionTokens.has(lower) && !(isWs && lower === "upgrade")) continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          pairs.push([name, item]);
        }
      } else {
        pairs.push([name, value]);
      }
    }
  }

  if (isWs) {
    pairs.push(["Upgrade", "websocket"]);
    pairs.push(["Connection", "Upgrade"]);
  }

  const trustedIp = extractTrustedClientIp(req, options);
  if (trustedIp !== null) {
    pairs.push([INTERNAL_CLIENT_IP_HEADER, trustedIp]);
  }

  return pairs;
}
