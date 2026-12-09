import type { DevicePushData } from "@ember/protocol";
import { eachAtMost, PUSHES_AT_ONCE } from "../at-once";
import { fromBase64, toBase64url } from "../encoding";
import type { Env } from "../env";
import type { DeviceDelivery, InvitationPush, MessagePush, PushAbout } from "../workspace-store";
import { jsonBytes, truncated, type PushPayload } from "./payload";

// Pushes to the ircX apps' devices through APNs, beside Web Push's to browsers: each signed with a token
// from the deployment's APNs key (token-based provider authentication), sent to the host the device's
// token was issued by, a few at a time, once it's checked again that it may still go. Nothing is retried
// but a push whose token APNs says has expired, once. A device APNs says is gone is forgotten, and any
// other failure is logged.

/** Why native push is off. */
export const APNS_SETTINGS_MISSING = "APNS_KEY_ID, APNS_TEAM_ID, APNS_PRIVATE_KEY and APNS_TOPIC aren't all set";
export const INVALID_APNS_KEY = "APNS_PRIVATE_KEY isn't a P-256 private key in PKCS #8";

/** APNs's hosts, by the environment a device's token was issued for. */
export const APNS_HOSTS = { development: "api.sandbox.push.apple.com", production: "api.push.apple.com" } as const;

/** The most a push's JSON may take, in bytes. */
export const MAX_APNS_PAYLOAD_BYTES = 4096;

/**
 * How long a provider token is used, in seconds: APNs refuses one more than an hour old, and one made
 * again sooner than every 20 minutes.
 */
export const PROVIDER_TOKEN_SECONDS = 50 * 60;

/** How long APNs keeps a message's push for a device that's away: four weeks, as Web Push's push services do. */
const MESSAGE_TTL_SECONDS = 4 * 7 * 24 * 60 * 60;

/** How long a push may take in all, however slowly APNs answers. */
const DEADLINE_MS = 30_000;

export interface ApnsKeys {
  keyId: string;
  teamId: string;
  topic: string;
  /** Signs each provider token. */
  privateKey: CryptoKey;
}

/** Native push with this deployment's APNs key, or why it's off. */
export type Apns = { on: true; keys: ApnsKeys } | { on: false; reason: string };

/** The key last read, and the settings it was read from, so an isolate reads it and logs why push is off once. */
let read: { from: string; apns: Promise<Apns> } | undefined;

/**
 * Native push as the deployment's APNs settings allow it. Blank settings count as unset, which logs a
 * warning when any is missing and an error when the key doesn't read.
 */
export function apns(env: Env): Promise<Apns> {
  const settings = [env.APNS_KEY_ID, env.APNS_TEAM_ID, env.APNS_PRIVATE_KEY, env.APNS_TOPIC].map((value) => value?.trim() || undefined);
  const from = JSON.stringify(settings);
  if (read?.from !== from) read = { from, apns: readKey(settings).then(logged) };
  return read.apns;
}

function logged(apns: Apns): Apns {
  if (!apns.on) (apns.reason === APNS_SETTINGS_MISSING ? console.warn : console.error)(`APNs push is off: ${apns.reason}`);
  return apns;
}

async function readKey([keyId, teamId, pem, topic]: Array<string | undefined>): Promise<Apns> {
  if (keyId === undefined || teamId === undefined || pem === undefined || topic === undefined) return { on: false, reason: APNS_SETTINGS_MISSING };
  const der = fromBase64(
    pem
      .replace(/\\n/g, "\n")
      .replace(/-----(BEGIN|END) [A-Z ]+-----/g, "")
      .replace(/\s+/g, "")
      .replace(/=+$/, ""),
  );
  const privateKey = der && (await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]).catch(() => null));
  if (!privateKey) return { on: false, reason: INVALID_APNS_KEY };
  return { on: true, keys: { keyId, teamId, topic, privateKey } };
}

/** The provider token in use, for the keys it was made with, when it was made, in seconds since the epoch, and, once it's signed, itself. */
let issued: { keys: ApnsKeys; at: number; token: Promise<string>; signed?: string } | undefined;

/**
 * The provider token pushes signed with `keys` carry at `now`, in seconds since the epoch: an ES256 JWT
 * naming the key and the team, made again once it's `PROVIDER_TOKEN_SECONDS` old.
 */
export function providerToken(keys: ApnsKeys, now: number): Promise<string> {
  // A clock that went back makes one too, since APNs refuses a token issued in its future.
  if (issued?.keys !== keys || now - issued.at >= PROVIDER_TOKEN_SECONDS || now < issued.at) {
    const made: NonNullable<typeof issued> = { keys, at: now, token: signedToken(keys, now) };
    made.token = made.token.then((signed) => (made.signed = signed));
    issued = made;
  }
  return issued.token;
}

/** Stops using provider token `token`, which APNs said has expired, so the next push makes another, unless one has been made since. */
function forgetProviderToken(token: string): void {
  if (issued?.signed === token) issued = undefined;
}

const encoder = new TextEncoder();

async function signedToken({ keyId, teamId, privateKey }: ApnsKeys, now: number): Promise<string> {
  const segment = (value: object) => toBase64url(encoder.encode(JSON.stringify(value)));
  const unsigned = `${segment({ alg: "ES256", kid: keyId })}.${segment({ iss: teamId, iat: now })}`;
  // WebCrypto's ECDSA signature is r and s, 32 bytes each, as JWS has it.
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, encoder.encode(unsigned));
  return `${unsigned}.${toBase64url(new Uint8Array(signature))}`;
}

/**
 * A push's JSON for a device that knows this server as `origin`: its title and text as an alert, with
 * the default sound, grouped by the room it's about, carrying back the origin, the page to open, and the
 * room and message, where there's one (`DevicePushData`). No badge: the app counts its own, across its
 * servers. Text that would take the JSON past `MAX_APNS_PAYLOAD_BYTES` is cut short, with an ellipsis.
 */
export function apnsBody(payload: PushPayload, about: PushAbout | undefined, origin: string): string {
  const data: DevicePushData = { origin, path: payload.path, ...about };
  const written = (body: string) =>
    JSON.stringify({ aps: { alert: { title: payload.title, body }, sound: "default", ...(about && { "thread-id": about.roomId }) }, ...data });
  const json = written(payload.body);
  const over = encoder.encode(json).length - MAX_APNS_PAYLOAD_BYTES;
  return over > 0 ? written(truncated(payload.body, jsonBytes(payload.body) - over)) : json;
}

/** Whether a device may still have pushes: still saved, for someone still active. */
export type DevicePushable = (deviceId: number) => Promise<boolean>;

/**
 * Sends `pushes` to their devices, as long as native push is on, and answers the devices to forget:
 * those APNs said are gone (410), or whose tokens it said are bad or for another app. Any other failure
 * is logged. A device `pushable` says may no longer have pushes, or can't say about, asked just before
 * each is sent, gets none. APNs keeps an invitation's push as long as the invitation says, and a
 * message's for weeks. `send` stands in for `fetch` in tests.
 */
export async function sendDevicePushes(env: Env, pushes: Array<MessagePush | InvitationPush>, pushable: DevicePushable, send: typeof fetch = fetch): Promise<number[]> {
  const service = await apns(env);
  if (!service.on) return [];
  const now = Math.floor(Date.now() / 1000);
  const deliveries = pushes.flatMap((pushed) => {
    const expiration = now + ("ttl" in pushed ? pushed.ttl : MESSAGE_TTL_SECONDS);
    // A room on code from before devices were pushed to, as it may be for some minutes after an update, names none.
    return (pushed.devices ?? []).map((device) => ({ json: apnsBody(pushed.payload, pushed.about, device.origin), device, expiration, collapseId: pushed.about?.messageId }));
  });
  const gone: number[] = [];
  await eachAtMost(deliveries, PUSHES_AT_ONCE, async ({ json, device, expiration, collapseId }) => {
    if (!(await mayPush(pushable, device.deviceId))) return;
    try {
      await deliver(json, device, expiration, collapseId, service.keys, send);
    } catch (error) {
      if (!(error instanceof ApnsFailure)) throw error;
      if (error.gone) gone.push(device.deviceId);
      else console.error(`Error in APNs delivery: ${error.message}`);
    }
  });
  return gone;
}

/**
 * Sends a test push to a device at once, and throws if native push is off or the push fails, naming
 * APNs's reason, leaving a device APNs says is gone.
 */
export async function sendTestDevicePush(env: Env, payload: PushPayload, device: DeviceDelivery, send: typeof fetch = fetch): Promise<void> {
  const service = await apns(env);
  if (!service.on) throw new Error(`APNs push is off: ${service.reason}`);
  await deliver(apnsBody(payload, undefined, device.origin), device, Math.floor(Date.now() / 1000) + MESSAGE_TTL_SECONDS, undefined, service.keys, send);
}

/** Whether `pushable` says device `id` may still have pushes, which fails closed: no when it can't say, logging why. */
async function mayPush(pushable: DevicePushable, id: number): Promise<boolean> {
  try {
    return await pushable(id);
  } catch (error) {
    console.warn(`push authorization failed for device ${id}: ${error}`);
    return false;
  }
}

/** Why a push to a device failed, as APNs's reason names it, and whether the device is gone for good. */
export class ApnsFailure extends Error {
  constructor(
    detail: string,
    readonly gone: boolean,
  ) {
    super(detail);
  }
}

/**
 * Sends `json` to a device, at the host its token is for, for APNs to keep until `expiration` while the
 * device is away, replacing any push of its with the same `collapseId`. It throws an `ApnsFailure` if
 * it fails, sending once more with a new provider token when APNs says the one it carried has expired.
 */
async function deliver(json: string, device: DeviceDelivery, expiration: number, collapseId: string | undefined, keys: ApnsKeys, send: typeof fetch, retried = false): Promise<void> {
  const host = APNS_HOSTS[device.environment];
  const token = await providerToken(keys, Math.floor(Date.now() / 1000));
  let response: Response;
  try {
    response = await send(`https://${host}/3/device/${device.token}`, {
      method: "POST",
      headers: {
        authorization: `bearer ${token}`,
        "apns-topic": keys.topic,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-expiration": String(expiration),
        ...(collapseId !== undefined && { "apns-collapse-id": collapseId }),
        "content-type": "application/json",
      },
      body: json,
      redirect: "manual",
      signal: AbortSignal.timeout(DEADLINE_MS),
    });
  } catch (error) {
    throw new ApnsFailure(`${error instanceof Error ? error.message : String(error)} host: ${host}`, false);
  }
  if (response.status === 200) {
    await response.body?.cancel();
    return;
  }
  const reason = await reasonOf(response);
  if (response.status === 403 && reason === "ExpiredProviderToken" && !retried) {
    forgetProviderToken(token);
    return deliver(json, device, expiration, collapseId, keys, send, true);
  }
  const gone = response.status === 410 || (response.status === 400 && (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic"));
  throw new ApnsFailure(`${reason} host: ${host}, status: ${response.status}`, gone);
}

/** The reason APNs gives for refusing a push, in its JSON answer, or its status's text when it gives none. */
async function reasonOf(response: Response): Promise<string> {
  const text = await response.text();
  try {
    const { reason } = JSON.parse(text) as { reason?: unknown };
    if (typeof reason === "string") return reason;
  } catch {
    // Not JSON: the status says what there is to say.
  }
  return response.statusText || `HTTP ${response.status}`;
}
