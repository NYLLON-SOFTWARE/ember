import { STATUS_CODES, type ServerResponse } from "node:http";

/**
 * Maximum raw byte size per relay chunk (192 KiB → ~256 KiB base64 JSON envelope),
 * staying well within Upstash Redis command size comfort limits.
 */
export const RELAY_CHUNK_BYTES = 192 * 1024;

/** Maximum HTTP request body accepted by the Fluid Compute HTTP gateway (4.5 MB). */
export const MAX_GATEWAY_BODY_BYTES = 4_500_000;

export const STREAM_IN = "ember:in";
export const CONTROL_CHANNEL = "ember:control";

export function streamOutOf(gatewayId: string): string {
  return `ember:out:${gatewayId}`;
}

export function pubsubOf(streamKey: string): string {
  return `ps:${streamKey}`;
}

export function seqKeyOf(streamKey: string): string {
  return `seq:${streamKey}`;
}

export function dedupKeyOf(streamKey: string, publishId: string): string {
  return `dedup:${streamKey}:${publishId}`;
}

export type HeaderPair = readonly [name: string, value: string];

export type RelayInEnvelope =
  | {
      readonly type: "http.req";
      readonly reqId: string;
      readonly gatewayId: string;
      readonly method: string;
      readonly url: string;
      readonly headers: readonly HeaderPair[];
      readonly bodyB64?: string;
      readonly sentAt: number;
    }
  | {
      readonly type: "http.req.start";
      readonly reqId: string;
      readonly gatewayId: string;
      readonly method: string;
      readonly url: string;
      readonly headers: readonly HeaderPair[];
      readonly sentAt: number;
    }
  | {
      readonly type: "http.req.chunk";
      readonly reqId: string;
      readonly gatewayId: string;
      readonly seq: number;
      readonly dataB64: string;
    }
  | {
      readonly type: "http.req.end";
      readonly reqId: string;
      readonly gatewayId: string;
      readonly seq: number;
    }
  | {
      readonly type: "http.req.abort";
      readonly reqId: string;
      readonly gatewayId: string;
      readonly reason?: string;
    }
  | {
      readonly type: "ws.open";
      readonly socketId: string;
      readonly gatewayId: string;
      readonly url: string;
      readonly headers: readonly HeaderPair[];
      readonly sentAt: number;
    }
  | {
      readonly type: "ws.frame";
      readonly socketId: string;
      readonly gatewayId: string;
      readonly encoding: "utf8" | "base64";
      readonly data: string;
    }
  | {
      readonly type: "ws.close";
      readonly socketId: string;
      readonly gatewayId: string;
      readonly code: number;
      readonly reason: string;
      readonly wasClean: boolean;
    }
  | {
      readonly type: "ws.heartbeat";
      readonly gatewayId: string;
      readonly socketIds: readonly string[];
    };

export type RelayOutEnvelope =
  | {
      readonly type: "http.res";
      readonly reqId: string;
      readonly leaseGen: number;
      readonly status: number;
      readonly statusText?: string;
      readonly headers: readonly HeaderPair[];
      readonly bodyB64?: string;
    }
  | {
      readonly type: "http.res.blob";
      readonly reqId: string;
      readonly leaseGen: number;
      readonly status: number;
      readonly statusText?: string;
      readonly headers: readonly HeaderPair[];
      readonly blobUrl: string;
      readonly rangeHeader?: string;
      readonly contentLength: number;
    }
  | {
      readonly type: "http.res.start";
      readonly reqId: string;
      readonly leaseGen: number;
      readonly status: number;
      readonly statusText?: string;
      readonly headers: readonly HeaderPair[];
    }
  | {
      readonly type: "http.res.chunk";
      readonly reqId: string;
      readonly leaseGen: number;
      readonly seq: number;
      readonly dataB64: string;
    }
  | {
      readonly type: "http.res.end";
      readonly reqId: string;
      readonly leaseGen: number;
      readonly seq: number;
    }
  | {
      readonly type: "http.res.abort";
      readonly reqId: string;
      readonly leaseGen: number;
      readonly reason?: string;
    }
  | {
      readonly type: "ws.opened";
      readonly socketId: string;
      readonly leaseGen: number;
      readonly headers?: readonly HeaderPair[];
    }
  | {
      readonly type: "ws.rejected";
      readonly socketId: string;
      readonly leaseGen: number;
      readonly status: number;
      readonly statusText?: string;
      readonly headers: readonly HeaderPair[];
      readonly bodyB64?: string;
    }
  | {
      readonly type: "ws.frame";
      readonly socketId: string;
      readonly leaseGen: number;
      readonly encoding: "utf8" | "base64";
      readonly data: string;
    }
  | {
      readonly type: "ws.close";
      readonly socketId: string;
      readonly leaseGen: number;
      readonly code: number;
      readonly reason: string;
      readonly wasClean: boolean;
    };

export type ControlEnvelope = {
  readonly type: "host.started";
  readonly holder: string;
  readonly leaseGen: number;
  readonly deploymentId: string;
  readonly startedAt: number;
};

const CRLF_RE = /[\r\n]/g;
const INVALID_STATUS_MESSAGE_RE = /[^\t \x21-\x7e\x80-\xff]/g;

const RESPONSE_HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/**
 * Serializes Fetch `Headers` into ordered `[name, value]` pairs, preserving
 * multiple `Set-Cookie` headers via `getSetCookie()` so cookies never collapse.
 */
export function headersToPairs(headers: Headers): HeaderPair[] {
  const pairs: HeaderPair[] = [];
  for (const [name, value] of headers.entries()) {
    if (name.toLowerCase() === "set-cookie") continue;
    pairs.push([name, value]);
  }
  const setCookies =
    typeof headers.getSetCookie === "function"
      ? headers.getSetCookie()
      : (() => {
          const single = headers.get("set-cookie");
          return single ? [single] : [];
        })();
  for (const cookie of setCookies) {
    pairs.push(["set-cookie", cookie]);
  }
  return pairs;
}

/** Reconstructs Fetch `Headers` from serialized `[name, value]` pairs. */
export function pairsToHeaders(pairs: readonly HeaderPair[]): Headers {
  const headers = new Headers();
  for (const [name, value] of pairs) {
    try {
      headers.append(name, value);
    } catch {
      // Ignore malformed header pairs defensively.
    }
  }
  return headers;
}

export function isBodylessStatus(status: number): boolean {
  return (status >= 100 && status < 200) || status === 204 || status === 205 || status === 304;
}

export function sanitizeStatusMessage(raw: string | undefined, status: number): string {
  const candidate = (raw && raw.length > 0 ? raw : STATUS_CODES[status]) ?? "";
  return candidate.replace(INVALID_STATUS_MESSAGE_RE, "");
}

/**
 * Writes HTTP status and headers to a Node `ServerResponse`, stripping hop-by-hop
 * headers and preserving multiple `Set-Cookie` values as distinct header lines.
 */
export function writeHeaderPairsToResponse(
  res: ServerResponse,
  status: number,
  statusText: string | undefined,
  pairs: readonly HeaderPair[],
  skipHeaders?: ReadonlySet<string>,
): void {
  const setCookies: string[] = [];
  const otherHeaders = new Map<string, { name: string; values: string[] }>();

  for (const [rawName, rawValue] of pairs) {
    const cleanName = rawName.replace(CRLF_RE, "").trim();
    if (cleanName.length === 0) continue;
    const lower = cleanName.toLowerCase();
    if (RESPONSE_HOP_BY_HOP.has(lower) || skipHeaders?.has(lower)) continue;
    const cleanValue = rawValue.replace(CRLF_RE, "");
    if (lower === "set-cookie") {
      setCookies.push(cleanValue);
      continue;
    }
    const existing = otherHeaders.get(lower);
    if (existing) {
      existing.values.push(cleanValue);
    } else {
      otherHeaders.set(lower, { name: cleanName, values: [cleanValue] });
    }
  }

  for (const { name, values } of otherHeaders.values()) {
    res.setHeader(name, values.length === 1 ? values[0]! : values.join(", "));
  }
  if (setCookies.length > 0) {
    res.setHeader("Set-Cookie", setCookies);
  }
  res.writeHead(status, sanitizeStatusMessage(statusText, status));
}

export function isValidWireCloseCode(code: number): boolean {
  return (
    Number.isInteger(code) &&
    ((code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) ||
      (code >= 3000 && code <= 4999))
  );
}

/** Truncates a WebSocket close reason to RFC 6455's 123-byte UTF-8 limit without splitting code points. */
export function truncateCloseReason(reason: string): string {
  if (Buffer.byteLength(reason, "utf8") <= 123) {
    return reason;
  }
  let out = "";
  let byteLen = 0;
  for (const ch of reason) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (byteLen + chBytes > 123) break;
    out += ch;
    byteLen += chBytes;
  }
  return out;
}
