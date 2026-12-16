import type { RoomId, UserId } from "@ember/protocol";
import { OUTSIDE_APP_PROTOCOL, OUTSIDE_APP_TOKEN_PREFIX, OUTSIDE_SCOPES, type OutsideScope } from "@ember/protocol/outside";
import { toBase64url, toHex, urlsafeDecode64 } from "../encoding";
import { timingSafeEqual } from "../runtime";

// Short-lived, stateless embed session tokens for Ember's MCP App view: minted by the app-only
// `ember_app_session` tool over `/mcp`, sent by the sandboxed view in `Authorization: Bearer` for
// HTTP and `Sec-WebSocket-Protocol` for WebSockets, and verified on every request alongside live
// `outside_connections` state in the Workspace.

/** How long a minted MCP App embed token remains valid (15 minutes). */
export const OUTSIDE_APP_TOKEN_TTL_MS = 15 * 60_000;

/** Domain separator so embed tokens can never be confused with other HMAC signatures under SESSION_SECRET. */
const TOKEN_DOMAIN = "outside-app:";

/** How many bytes of its HMAC a file link's token keeps. */
const FILE_TOKEN_BYTES = 16;

const VALID_SCOPES = new Set<string>(OUTSIDE_SCOPES);

/** Claims carried inside a signed MCP App embed token. */
export interface OutsideAppClaims {
  /** The `outside_connections.id` this token was minted for. */
  cid: string;
  /** The Ember user id this connection acts as. */
  uid: UserId;
  /** The exact Ember origin (`https://...`) the token is bound to. */
  origin: string;
  /** The granted OAuth scopes of the connection at mint time. */
  scopes: OutsideScope[];
  /** Expiration timestamp in milliseconds since the Unix epoch. */
  exp: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Imports `secret` as an HMAC-SHA-256 key for signing and constant-time verification. */
async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(`${TOKEN_DOMAIN}${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/** Signs a short-lived MCP App embed token bound to `claims.cid`, `claims.uid`, `claims.origin`, and `claims.scopes`. */
export async function signOutsideAppToken(
  secret: string,
  claims: Omit<OutsideAppClaims, "exp">,
  now = Date.now(),
): Promise<{ token: string; expiresAt: number }> {
  const expiresAt = now + OUTSIDE_APP_TOKEN_TTL_MS;
  const full: OutsideAppClaims = { ...claims, exp: expiresAt };
  const payload = toBase64url(encoder.encode(JSON.stringify(full)));
  const key = await hmacKey(secret);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
  return { token: `${payload}.${toBase64url(sig)}`, expiresAt };
}

/**
 * Verifies `token` against `secret`, `expectedOrigin`, and `now`: returns the validated claims or null
 * if malformed, expired, signed with another secret, or bound to a different origin.
 */
export async function verifyOutsideAppToken(
  secret: string,
  token: string,
  expectedOrigin: string,
  now = Date.now(),
): Promise<OutsideAppClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, sigB64] = parts as [string, string];
  if (payload.length === 0 || sigB64.length === 0 || payload.length > 4_096) return null;
  const sigBytes = urlsafeDecode64(sigB64);
  if (!sigBytes || sigBytes.length !== 32) return null;
  const key = await hmacKey(secret);
  const valid = await crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(payload));
  if (!valid) return null;
  const payloadBytes = urlsafeDecode64(payload);
  if (!payloadBytes) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(payloadBytes));
  } catch {
    return null;
  }
  if (!isOutsideAppClaims(parsed)) return null;
  if (parsed.origin !== expectedOrigin || parsed.exp <= now) return null;
  return parsed;
}

function isOutsideAppClaims(value: unknown): value is OutsideAppClaims {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.cid !== "string" || record.cid.length === 0) return false;
  if (typeof record.uid !== "string" || record.uid.length === 0) return false;
  if (typeof record.origin !== "string" || record.origin.length === 0) return false;
  if (typeof record.exp !== "number" || !Number.isFinite(record.exp)) return false;
  if (!Array.isArray(record.scopes) || record.scopes.length === 0) return false;
  return record.scopes.every((scope) => typeof scope === "string" && VALID_SCOPES.has(scope));
}

/**
 * Extracts the embed token from a WebSocket upgrade's `Sec-WebSocket-Protocol` header: requires
 * `OUTSIDE_APP_PROTOCOL` (`"ember-app"`) and exactly one `token.<embedToken>` entry so tokens never
 * appear in query strings or access logs.
 */
export function outsideAppTokenFromProtocols(header: string | null): string | null {
  if (!header) return null;
  const entries = header.split(",").map((part) => part.trim()).filter((part) => part.length > 0);
  if (!entries.includes(OUTSIDE_APP_PROTOCOL)) return null;
  const tokens = entries.filter((entry) => entry.startsWith(OUTSIDE_APP_TOKEN_PREFIX));
  if (tokens.length !== 1) return null;
  const token = tokens[0]!.slice(OUTSIDE_APP_TOKEN_PREFIX.length);
  return token.length > 0 ? token : null;
}

/**
 * The token in the link an MCP App view loads room `roomId`'s file `key` from for connection
 * `connectionId` (`/api/outside-app/links/<connection>/<token>/files/…`), since the sandbox's `<img>`,
 * `<video>` and `<audio>` send no Bearer token and files open only for the people in their room: the
 * first 16 bytes of its HMAC, as hex. It opens that file alone, and only while the connection still
 * reaches the room, which the Workspace checks on every request.
 */
export async function outsideFileTokenOf(secret: string, connectionId: string, roomId: RoomId, key: string): Promise<string> {
  const signed = await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(JSON.stringify(["file", connectionId, roomId, key])));
  return toHex(new Uint8Array(signed, 0, FILE_TOKEN_BYTES));
}

/** Whether `given` is connection `connectionId`'s token for room `roomId`'s file `key` under `secret`. */
export async function isOutsideFileToken(secret: string, connectionId: string, roomId: RoomId, key: string, given: string): Promise<boolean> {
  return timingSafeEqual(encoder.encode(given), encoder.encode(await outsideFileTokenOf(secret, connectionId, roomId, key)));
}
