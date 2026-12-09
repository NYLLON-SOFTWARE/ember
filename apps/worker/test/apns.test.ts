import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fromBase64, urlsafeDecode64 } from "../src/encoding";
import type { Env } from "../src/env";
import {
  apns,
  APNS_SETTINGS_MISSING,
  apnsBody,
  INVALID_APNS_KEY,
  MAX_APNS_PAYLOAD_BYTES,
  PROVIDER_TOKEN_SECONDS,
  providerToken,
  sendDevicePushes,
  sendTestDevicePush,
  type ApnsKeys,
} from "../src/push/apns";
import { INVITATION_TTL_SECONDS, type PushPayload } from "../src/push/payload";
import type { DeviceDelivery, InvitationPush, MessagePush } from "../src/workspace-store";

// A push to an ircX device as APNs takes it: signed with a provider token from the deployment's key,
// sent to the host its token is for, and what APNs answers. device-tokens.test.ts checks who gets one.

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const suite = env as unknown as Env;

/** The suite's APNs keys. */
async function keys(): Promise<ApnsKeys> {
  const service = await apns(suite);
  if (!service.on) throw new Error(`APNs push is off: ${service.reason}`);
  return service.keys;
}

/** The suite's APNs key's public half, which verifies its provider tokens. */
async function publicKey(): Promise<CryptoKey> {
  const der = fromBase64(suite.APNS_PRIVATE_KEY!.replace(/-----(BEGIN|END) [A-Z ]+-----/g, "").replace(/\s+/g, ""))!;
  const jwk = (await crypto.subtle.exportKey("jwk", await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]))) as JsonWebKey;
  return crypto.subtle.importKey("jwk", { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
}

/** A provider token's header and claims, and whether the suite's key signed it. */
async function read(token: string) {
  const [header, claims, signature] = token.split(".") as [string, string, string];
  const signed = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, await publicKey(), urlsafeDecode64(signature)!, encoder.encode(`${header}.${claims}`));
  const json = (part: string) => JSON.parse(decoder.decode(urlsafeDecode64(part)!)) as Record<string, unknown>;
  return { header: json(header), claims: json(claims), signed };
}

/** Stands in for APNs, answering each push with what `answer` says, and keeps what was sent. */
function apnsStandIn(answer: (url: string, sent: number) => Response = () => new Response(null, { status: 200 })) {
  const send = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => answer(String(input), send.mock.calls.length));
  return { send: send as unknown as typeof fetch, sent: send.mock.calls as Array<[string, RequestInit]> };
}

const headersOf = (init: RequestInit) => init.headers as Record<string, string>;

const device = (deviceId: number, environment: DeviceDelivery["environment"] = "production"): DeviceDelivery => ({
  deviceId,
  token: deviceId.toString(16).padStart(64, "0"),
  environment,
  origin: "https://irc.example.com",
  userId: "ada",
  platform: "ios",
});

const PAYLOAD: PushPayload = { title: "Designers", body: "David: Hi", path: "/rooms/designers" };

const messagePush = (...devices: DeviceDelivery[]): MessagePush => ({
  payload: PAYLOAD,
  about: { roomId: "designers", messageId: "0b7d4d4e-5f3c-4b8e-9e1f-2a6c1d0e9f11" },
  deliveries: [],
  devices,
});

const always = async () => true;

afterEach(() => vi.restoreAllMocks());

describe("APNs settings", () => {
  it("is on with the suite's key, id, team and topic, and off, saying why, when any is missing or the key doesn't read", async () => {
    expect((await keys()).topic).toBe("ai.dxnd.ircX");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await apns({ ...suite, APNS_TOPIC: " " })).toEqual({ on: false, reason: APNS_SETTINGS_MISSING });
    expect(await apns({ ...suite, APNS_KEY_ID: undefined })).toEqual({ on: false, reason: APNS_SETTINGS_MISSING });
    expect(await apns({ ...suite, APNS_PRIVATE_KEY: "not a key" })).toEqual({ on: false, reason: INVALID_APNS_KEY });
  });

  it("reads a key whose lines were written as \\n, or run together without its PEM lines", async () => {
    const escaped = suite.APNS_PRIVATE_KEY!.replace(/\n/g, "\\n");
    expect((await apns({ ...suite, APNS_PRIVATE_KEY: escaped })).on).toBe(true);
    const bare = suite.APNS_PRIVATE_KEY!.replace(/-----(BEGIN|END) [A-Z ]+-----/g, "").replace(/\s+/g, "");
    expect((await apns({ ...suite, APNS_PRIVATE_KEY: bare })).on).toBe(true);
  });
});

describe("Provider tokens", () => {
  it("signs an ES256 token naming the key and the team, as of now, with the deployment's key", async () => {
    const token = await providerToken(await keys(), 1_800_000_000);
    expect(await read(token)).toEqual({ header: { alg: "ES256", kid: "TESTKEY123" }, claims: { iss: "TESTTEAM12", iat: 1_800_000_000 }, signed: true });
  });

  it(`uses one token for ${PROVIDER_TOKEN_SECONDS / 60} minutes, under APNs's hour, and makes another after`, async () => {
    const given = await keys();
    const first = await providerToken(given, 1_900_000_000);
    expect(await providerToken(given, 1_900_000_000 + PROVIDER_TOKEN_SECONDS - 1)).toBe(first);
    const next = await providerToken(given, 1_900_000_000 + PROVIDER_TOKEN_SECONDS);
    expect(next).not.toBe(first);
    expect((await read(next)).claims).toEqual({ iss: "TESTTEAM12", iat: 1_900_000_000 + PROVIDER_TOKEN_SECONDS });
  });
});

describe("What a push to a device says", () => {
  it("is an alert with the default sound, grouped by its room, carrying the server's origin, the page and the room and message, and no badge", () => {
    const about = { roomId: "designers", messageId: "m2", parentId: "m1" };
    expect(JSON.parse(apnsBody({ ...PAYLOAD, path: "/rooms/designers/threads/m1/@m2" }, about, "https://irc.example.com"))).toEqual({
      aps: { alert: { title: "Designers", body: "David: Hi" }, sound: "default", "thread-id": "designers" },
      origin: "https://irc.example.com",
      path: "/rooms/designers/threads/m1/@m2",
      roomId: "designers",
      messageId: "m2",
      parentId: "m1",
    });
    expect(JSON.parse(apnsBody(PAYLOAD, undefined, "https://irc.example.com"))).toEqual({
      aps: { alert: { title: "Designers", body: "David: Hi" }, sound: "default" },
      origin: "https://irc.example.com",
      path: "/rooms/designers",
    });
  });

  it(`cuts the text short, with an ellipsis, so the push takes no more than APNs's ${MAX_APNS_PAYLOAD_BYTES} bytes`, () => {
    const origin = `https://${"o".repeat(240)}.example`;
    const body = apnsBody({ title: "t".repeat(256), body: "é".repeat(2000), path: "/rooms/designers" }, { roomId: "designers", messageId: crypto.randomUUID() }, origin);
    expect(encoder.encode(body).length).toBeLessThanOrEqual(MAX_APNS_PAYLOAD_BYTES);
    expect(encoder.encode(body).length).toBeGreaterThan(MAX_APNS_PAYLOAD_BYTES - 4);
    expect((JSON.parse(body) as { aps: { alert: { body: string } } }).aps.alert.body).toMatch(/^é+…$/);
  });
});

describe("Sending to devices", () => {
  it("posts each push to the host its token is for, signed for the deployment's topic, as an urgent alert kept four weeks, replacing a copy of the same message", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-19T12:00:00Z"), toFake: ["Date"] });
    const { send, sent } = apnsStandIn();
    await sendDevicePushes(suite, [messagePush(device(1), device(2, "development"))], always, send);
    expect(sent.map(([url]) => url)).toEqual([`https://api.push.apple.com/3/device/${device(1).token}`, `https://api.sandbox.push.apple.com/3/device/${device(2).token}`]);
    const [[, init]] = sent as [[string, RequestInit]];
    const { authorization, ...headers } = headersOf(init);
    expect(headers).toEqual({
      "apns-topic": "ai.dxnd.ircX",
      "apns-push-type": "alert",
      "apns-priority": "10",
      "apns-expiration": String(Date.parse("2026-11-19T12:00:00Z") / 1000 + 28 * 24 * 60 * 60),
      "apns-collapse-id": "0b7d4d4e-5f3c-4b8e-9e1f-2a6c1d0e9f11",
      "content-type": "application/json",
    });
    expect(init.method).toBe("POST");
    const { claims, signed } = await read(authorization!.replace(/^bearer /, ""));
    expect({ claims, signed }).toEqual({ claims: { iss: "TESTTEAM12", iat: Date.parse("2026-11-19T12:00:00Z") / 1000 }, signed: true });
    expect(JSON.parse(init.body as string)).toEqual(JSON.parse(apnsBody(PAYLOAD, messagePush().about, "https://irc.example.com")));
    vi.useRealTimers();
  });

  it("has APNs keep an invitation's push as long as the invitation says, a minute", async () => {
    const { send, sent } = apnsStandIn();
    const invitation: InvitationPush = { payload: PAYLOAD, about: { roomId: "designers" }, deliveries: [], devices: [device(1)], ttl: INVITATION_TTL_SECONDS };
    const before = Math.floor(Date.now() / 1000);
    await sendDevicePushes(suite, [invitation], always, send);
    const expiration = Number(headersOf(sent[0]![1])["apns-expiration"]);
    expect(expiration - before).toBeGreaterThanOrEqual(INVITATION_TTL_SECONDS);
    expect(expiration - before).toBeLessThanOrEqual(INVITATION_TTL_SECONDS + 1);
    expect(headersOf(sent[0]![1])["apns-collapse-id"]).toBeUndefined();
  });

  it("answers the devices to forget: those APNs says are unregistered, or whose tokens are bad or for another app", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const answers: Record<string, Response> = {
      [device(1).token]: Response.json({ reason: "Unregistered", timestamp: 1 }, { status: 410 }),
      [device(2).token]: Response.json({ reason: "BadDeviceToken" }, { status: 400 }),
      [device(3).token]: Response.json({ reason: "DeviceTokenNotForTopic" }, { status: 400 }),
      [device(4).token]: Response.json({ reason: "PayloadTooLarge" }, { status: 413 }),
      [device(5).token]: Response.json({ reason: "TooManyRequests" }, { status: 429 }),
      [device(6).token]: new Response("down", { status: 503, statusText: "Service Unavailable" }),
      [device(7).token]: Response.json({ reason: "BadTopic" }, { status: 400 }),
    };
    const { send } = apnsStandIn((url) => answers[url.split("/").at(-1)!]!);
    const gone = await sendDevicePushes(suite, [messagePush(...[1, 2, 3, 4, 5, 6, 7].map((id) => device(id)))], always, send);
    expect(gone.sort()).toEqual([1, 2, 3]);
  });

  it("logs any other refusal with APNs's reason, and tries nothing again", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { send, sent } = apnsStandIn(() => Response.json({ reason: "TooManyRequests" }, { status: 429 }));
    expect(await sendDevicePushes(suite, [messagePush(device(1))], always, send)).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(errors).toHaveBeenCalledWith("Error in APNs delivery: TooManyRequests host: api.push.apple.com, status: 429");
  });

  it("sends a push once more with a new provider token when APNs says its token expired, and only once", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const expired = () => Response.json({ reason: "ExpiredProviderToken" }, { status: 403 });
    const { send, sent } = apnsStandIn((_, n) => (n === 1 ? expired() : new Response(null, { status: 200 })));
    await sendDevicePushes(suite, [messagePush(device(1))], always, send);
    expect(sent).toHaveLength(2);
    expect(headersOf(sent[1]![1]).authorization).not.toBe(headersOf(sent[0]![1]).authorization);

    const again = apnsStandIn(expired);
    expect(await sendDevicePushes(suite, [messagePush(device(1))], always, again.send)).toEqual([]);
    expect(again.sent).toHaveLength(2);
  });

  it("asks whether each device may still have its push as its turn comes, sending none it's told no or can't be told about", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { send, sent } = apnsStandIn();
    const pushable = async (id: number) => {
      if (id === 3) throw new Error("Workspace unreachable");
      return id === 1;
    };
    await sendDevicePushes(suite, [messagePush(device(1), device(2), device(3))], pushable, send);
    expect(sent.map(([url]) => url)).toEqual([`https://api.push.apple.com/3/device/${device(1).token}`]);
  });

  it("sends nothing while APNs push is off", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { send, sent } = apnsStandIn();
    expect(await sendDevicePushes({ ...suite, APNS_KEY_ID: "" }, [messagePush(device(1))], always, send)).toEqual([]);
    expect(sent).toEqual([]);
    await expect(sendTestDevicePush({ ...suite, APNS_KEY_ID: "" }, PAYLOAD, device(1), send)).rejects.toThrow(`APNs push is off: ${APNS_SETTINGS_MISSING}`);
  });

  it("throws APNs's reason for a test push it refuses", async () => {
    const { send } = apnsStandIn(() => Response.json({ reason: "BadDeviceToken" }, { status: 400 }));
    await expect(sendTestDevicePush(suite, PAYLOAD, device(1), send)).rejects.toThrow("BadDeviceToken host: api.push.apple.com, status: 400");
  });
});
