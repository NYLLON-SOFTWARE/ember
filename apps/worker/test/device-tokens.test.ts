import { MAX_DEVICE_TOKENS, type Bootstrap, type DeviceTokens, type Involvement, type NewWorkspace, type RoomId, type SavedDeviceToken } from "@ember/protocol";
import { MENTION_CONTENT_TYPE, mentionSgid } from "@ember/richtext";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomEvent } from "../src/room-log";
import { MAC_IN_USE_MS } from "../src/push/routing";
import type { MessagePush } from "../src/workspace-store";
import {
  api,
  apiWith,
  apnsService,
  connect,
  cookieOf,
  deviceTokenOf,
  freshDeploy,
  freshRoom,
  origin,
  post,
  registerDevice,
  shown,
  signIn,
  workspaceSql,
  withWorkspaceEnv,
  workspaceStub,
  type Session,
} from "./support";

// The ircX apps' devices: saving, listing and deleting them, when they're forgotten, and who is pushed
// what through APNs. apns.test.ts checks how each push is sent.

/** What `GET /api/device-tokens` answers `session`. */
const list = (session: Session | null) => api("/api/device-tokens", { headers: session ? { Cookie: session.cookie } : {} });

/** The tokens of `session`'s devices, as they're listed. */
async function tokensOf(session: Session): Promise<string[]> {
  const response = await list(session);
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return ((await response.json()) as DeviceTokens).deviceTokens.map(({ token }) => token);
}

/** What `POST /api/device-tokens` answers `session` for `body`. */
const save = (session: Session | null, body: unknown) =>
  api("/api/device-tokens", { method: "POST", headers: session ? { Cookie: session.cookie } : {}, body: typeof body === "string" ? body : JSON.stringify(body) });

/** What `DELETE /api/device-tokens/:id` answers `session`. */
const destroy = (session: Session | null, id: number | string) => api(`/api/device-tokens/${id}`, { method: "DELETE", headers: session ? { Cookie: session.cookie } : {} });

/** What `POST /api/device-tokens/:id/test-notifications` answers `session`. */
const sendTest = (session: Session | null, id: number | string) =>
  api(`/api/device-tokens/${id}/test-notifications`, { method: "POST", headers: session ? { Cookie: session.cookie } : {} });

/** What `PUT /api/device-tokens/:id/input` answers `session` for `body`. */
const sayInput = (session: Session | null, id: number | string, body: unknown) =>
  api(`/api/device-tokens/${id}/input`, { method: "PUT", headers: session ? { Cookie: session.cookie } : {}, body: typeof body === "string" ? body : JSON.stringify(body) });

/** Has `session`'s Mac `id` say it last had input `ago` milliseconds ago. */
async function inputAgo(session: Session, id: number, ago: number): Promise<void> {
  const response = await sayInput(session, id, { at: Date.now() - ago });
  expect(response.status, await response.clone().text()).toBe(204);
}

/** What the Workspace's own storage keeps under `key`. */
const workspaceStorage = (key: string) => runInDurableObject(workspaceStub(), (_instance, state) => state.storage.get(key));

/** How many devices are saved in all. */
const devicesSaved = async () => ((await workspaceSql("SELECT count(*) AS n FROM device_tokens")) as [{ n: number }])[0].n;

/** Signs in as each of `names`, in turn. */
async function people<Names extends string[]>(...names: Names): Promise<{ [K in keyof Names]: Session }> {
  const sessions: Session[] = [];
  for (const name of names) sessions.push(await signIn(name));
  return sessions as { [K in keyof Names]: Session };
}

/** Sets Ember up with Ada as its administrator, signed in. */
async function setUp(): Promise<Session> {
  const response = await api("/api/first_run", { method: "POST", body: JSON.stringify({ name: "Ada", emailAddress: "ada@example.com", password: "analytical engine" }) });
  expect(response.status).toBe(201);
  return { user: shown(((await response.json()) as NewWorkspace).user), cookie: cookieOf(response) };
}

/** Gives `session`'s person `involvement` in room `roomId`. */
async function involve(session: Session, roomId: RoomId, involvement: Involvement): Promise<void> {
  const response = await api(`/api/rooms/${roomId}/involvement`, { method: "PUT", headers: { Cookie: session.cookie }, body: JSON.stringify({ involvement }) });
  expect(response.status).toBe(200);
}

const mention = (session: Session) => `<action-text-attachment sgid="${mentionSgid(session.user.id)}" content-type="${MENTION_CONTENT_TYPE}"></action-text-attachment>`;

let seq = 0;

/** A new message by `author`, as its room's log sends it to the Workspace, mentioning `mentioned`. */
const message = (author: Session, text: string, ...mentioned: Session[]): RoomEvent => ({
  seq: ++seq,
  kind: "message",
  userId: author.user.id,
  at: new Date().toISOString(),
  message: { id: crypto.randomUUID(), plainText: text, mentionIds: mentioned.map(({ user }) => user.id) },
});

/** What the Workspace answers room `room` sending it `events`, with `viewers` viewing it: the pushes to send. */
const pushesFor = async (room: RoomId, events: RoomEvent[], viewers: Session[] = []): Promise<MessagePush[]> =>
  (await workspaceStub().applyRoomEvents(room, events, viewers.map(({ user }) => user.id))).pushes;

/** The devices a message's pushes go to, by the labels `registerDevice` gave them. */
const devicesOf = (pushes: MessagePush[]) => pushes.flatMap(({ devices }) => devices.map(({ token }) => parseInt(token, 16)));

beforeEach(() => {
  seq = 0;
  return freshDeploy();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Saving devices", () => {
  it("saves an app's token for you, answering the device, and lists only yours, oldest first", async () => {
    const [ada, grace] = await people("Ada", "Grace");
    const phone = await registerDevice(ada, 1, { deviceName: "Ada's iPhone" });
    expect(phone).toEqual({
      id: expect.any(Number) as number,
      token: deviceTokenOf(1),
      platform: "ios",
      environment: "production",
      origin,
      deviceName: "Ada's iPhone",
      updatedAt: expect.any(String) as string,
    } satisfies SavedDeviceToken);
    await registerDevice(ada, 2, { platform: "macos", environment: "development" });
    await registerDevice(grace, 3);
    expect(await tokensOf(ada)).toEqual([deviceTokenOf(1), deviceTokenOf(2)]);
    expect(await tokensOf(grace)).toEqual([deviceTokenOf(3)]);
  });

  it("saving a token again keeps one device, as it is now, and saving it as someone else moves it to them", async () => {
    const [ada, grace] = await people("Ada", "Grace");
    const first = await registerDevice(ada, 1);
    const again = await registerDevice(ada, 1, { environment: "development", origin: "https://irc.example.com" });
    expect(again).toMatchObject({ id: first.id, environment: "development", origin: "https://irc.example.com" });
    expect(await tokensOf(ada)).toEqual([deviceTokenOf(1)]);

    const moved = await registerDevice(grace, 1);
    expect(moved.id).not.toBe(first.id);
    expect(await tokensOf(ada)).toEqual([]);
    expect(await tokensOf(grace)).toEqual([deviceTokenOf(1)]);
  });

  it("saves a token in upper case as the same device, in lower case", async () => {
    const [ada] = await people("Ada");
    await registerDevice(ada, 1);
    expect((await save(ada, { token: deviceTokenOf(0xabc).toUpperCase(), platform: "ios", environment: "production", origin })).status).toBe(200);
    expect(await tokensOf(ada)).toEqual([deviceTokenOf(1), deviceTokenOf(0xabc)]);
  });

  it(`keeps the ${MAX_DEVICE_TOKENS} devices you saved most recently`, async () => {
    const [ada] = await people("Ada");
    for (let label = 1; label <= MAX_DEVICE_TOKENS + 1; label++) await registerDevice(ada, label);
    expect(await tokensOf(ada)).toEqual(Array.from({ length: MAX_DEVICE_TOKENS }, (_, i) => deviceTokenOf(i + 2)));
  });

  it("refuses what doesn't parse (422), and answers 401 without a session first", async () => {
    const [ada] = await people("Ada");
    const refused = await save(ada, { token: "nope", platform: "ios", environment: "production", origin });
    expect(refused.status).toBe(422);
    expect(await refused.json()).toEqual({ error: "A device token is 64 to 200 hexadecimal digits" });
    expect((await save(ada, "not JSON")).status).toBe(422);
    expect((await save(null, { token: "nope" })).status).toBe(401);
    expect((await save(null, { token: deviceTokenOf(1), platform: "ios", environment: "production", origin })).status).toBe(401);
    expect((await list(null)).status).toBe(401);
    expect(await devicesSaved()).toBe(0);
  });

  it("deletes only your own devices, answering 204 either way", async () => {
    const [ada, grace] = await people("Ada", "Grace");
    const adas = await registerDevice(ada, 1);
    const graces = await registerDevice(grace, 2);
    expect((await destroy(ada, graces.id)).status).toBe(204);
    expect((await destroy(ada, "not-a-number")).status).toBe(204);
    expect(await tokensOf(grace)).toEqual([deviceTokenOf(2)]);
    expect((await destroy(ada, adas.id)).status).toBe(204);
    expect(await tokensOf(ada)).toEqual([]);
    expect((await destroy(null, graces.id)).status).toBe(401);
  });
});

describe("Forgetting devices", () => {
  it("forgets the devices saved in a session as it signs out, and keeps those of your other sessions", async () => {
    const ada = await setUp();
    const password = await api("/api/session", { method: "POST", body: JSON.stringify({ emailAddress: "ada@example.com", password: "analytical engine" }) });
    expect(password.status).toBe(201);
    const otherSession = { user: ada.user, cookie: cookieOf(password) };
    await registerDevice(ada, 1);
    await registerDevice(otherSession, 2);

    expect((await api("/api/session", { method: "DELETE", headers: { Cookie: ada.cookie } })).status).toBe(204);
    expect(await tokensOf(otherSession)).toEqual([deviceTokenOf(2)]);
  });

  it("forgets all of someone's devices when they're removed", async () => {
    const ada = await setUp();
    const [grace] = await people("Grace");
    await registerDevice(ada, 1);
    await registerDevice(grace, 2);
    expect((await api(`/api/account/users/${grace.user.id}`, { method: "DELETE", headers: { Cookie: ada.cookie } })).status).toBe(200);
    expect(await workspaceSql("SELECT token FROM device_tokens")).toEqual([{ token: deviceTokenOf(1) }]);
  });
});

describe("Whether devices can be pushed to", () => {
  it("says so in the bootstrap while APNs's settings are all given and the key reads", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const apnsPush = async (response: Response) => ((await response.json()) as Bootstrap).apnsPush;
    expect(await apnsPush(await api("/api/bootstrap"))).toBe(true);
    expect(await apnsPush(await apiWith({ APNS_PRIVATE_KEY: undefined }, "/api/bootstrap"))).toBe(false);
  });
});

describe("Who a device is pushed", () => {
  it("pushes a new message to the devices of its room's members who aren't viewing it, by the same rules as browsers", async () => {
    const room = await freshRoom("Designers");
    const [ada, grace, lin, hopper, joan, kay] = await people("Ada", "Grace", "Lin", "Hopper", "Joan", "Kay");
    for (const [session, label] of [[ada, 1], [grace, 2], [grace, 3], [lin, 4], [hopper, 5], [joan, 6], [kay, 7]] as const) await registerDevice(session, label);
    for (const session of [grace, kay]) await involve(session, room, "everything");
    await involve(hopper, room, "nothing");
    await involve(joan, room, "invisible");

    // Kay is viewing the room; Lin and Hopper are mentioned, and Lin at @mentions, Hopper at nothing.
    const [push] = await pushesFor(room, [message(ada, "Hi", lin, hopper)], [kay]);
    expect(devicesOf([push!])).toEqual([2, 3, 4]);
    expect(push!.about).toEqual({ roomId: room, messageId: expect.any(String) as string });
    expect(push!.deliveries).toEqual([]);
  });

  it("pushes nothing for a message nobody's device is to hear of, and a reply only to its thread's followers", async () => {
    const room = await freshRoom("Designers");
    const [ada, grace] = await people("Ada", "Grace");
    await registerDevice(grace, 2);
    expect(await pushesFor(room, [message(ada, "Hi")])).toEqual([]);

    const reply: RoomEvent = { ...message(ada, "In the thread"), threadOnly: true };
    reply.message = { ...reply.message!, parentId: "parent", followerIds: [grace.user.id] };
    const [push] = await pushesFor(room, [reply]);
    expect(devicesOf([push!])).toEqual([2]);
    expect(push!.about).toEqual({ roomId: room, messageId: reply.message.id, parentId: "parent" });
    expect(push!.payload.path).toBe(`/rooms/${room}/threads/parent/@${reply.message.id}`);
  });

  it("pushes no device of someone no longer active, nor of a guest while EMBER_GUEST_SIGN_IN doesn't let guests stay signed in", async () => {
    const ada = await setUp();
    const room = await freshRoom("Designers");
    const [grace] = await people("Grace");
    await registerDevice(grace, 2);
    await involve(grace, room, "everything");
    expect(devicesOf(await pushesFor(room, [message(ada, "Hi")]))).toEqual([2]);
    await withWorkspaceEnv({ EMBER_GUEST_SIGN_IN: "false" }, async () => {
      expect(devicesOf(await pushesFor(room, [message(ada, "Guests away")]))).toEqual([]);
    });
    // Deactivated, as removing someone leaves them, should their device remain.
    await workspaceSql("UPDATE users SET status = 1 WHERE id = ?", grace.user.id);
    expect(devicesOf(await pushesFor(room, [message(ada, "Hi again")]))).toEqual([]);
  });

  it("pushes devices while Web Push is off, and browsers' subscriptions aren't found then", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const room = await freshRoom("Designers");
    const [ada, grace] = await people("Ada", "Grace");
    await registerDevice(grace, 2);
    await involve(grace, room, "everything");
    await withWorkspaceEnv({ VAPID_PUBLIC_KEY: undefined }, async () => {
      expect(devicesOf(await pushesFor(room, [message(ada, "Hi")]))).toEqual([2]);
    });
  });

  describe("through the room", () => {
    it("sends a new message's push to APNs as the room tells the Workspace of it, carrying the server's origin, room, message and thread id", async () => {
      const pushed = apnsService();
      const room = await freshRoom("Designers");
      const [grace, lin] = await people("Grace", "Lin");
      await registerDevice(grace, 2, { environment: "development", origin: "https://irc.example.com" });
      await registerDevice(lin, 3);
      await involve(grace, room, "everything");
      const ada = await connect(room, "Ada", { visible: true });

      const sent = await post(ada, `<p>Hi ${mention(lin)}</p>`);
      await vi.waitFor(() => expect(pushed).toHaveLength(2), { timeout: 5_000 });
      const toGrace = pushed.find(({ token }) => token === deviceTokenOf(2))!;
      expect(toGrace.host).toBe("api.sandbox.push.apple.com");
      expect(toGrace.headers["apns-topic"]).toBe("ai.dxnd.ircX");
      expect(toGrace.headers["apns-collapse-id"]).toBe(sent.id);
      expect(toGrace.body).toEqual({
        aps: { alert: { title: "Designers", body: "Ada: Hi @Lin" }, sound: "default", "thread-id": room },
        origin: "https://irc.example.com",
        path: `/rooms/${room}`,
        roomId: room,
        messageId: sent.id,
      });
      expect(pushed.find(({ token }) => token === deviceTokenOf(3))).toMatchObject({ host: "api.push.apple.com", body: { origin } });
    });

    it("forgets a device APNs says is unregistered or whose token is bad, and keeps one it couldn't reach", async () => {
      const logs = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
      const answers: Record<string, { status: number; reason: string }> = {
        [deviceTokenOf(1)]: { status: 410, reason: "Unregistered" },
        [deviceTokenOf(2)]: { status: 400, reason: "BadDeviceToken" },
        [deviceTokenOf(3)]: { status: 503, reason: "ServiceUnavailable" },
      };
      const pushed = apnsService((token) => answers[token]!);
      const room = await freshRoom("Designers");
      const [grace] = await people("Grace");
      const [unregistered, bad] = [await registerDevice(grace, 1), await registerDevice(grace, 2)];
      await registerDevice(grace, 3);
      await involve(grace, room, "everything");
      const ada = await connect(room, "Ada", { visible: true });

      await post(ada, "<p>Hi</p>");
      await vi.waitFor(async () => expect(await workspaceSql("SELECT token FROM device_tokens")).toEqual([{ token: deviceTokenOf(3) }]), { timeout: 5_000 });
      expect(pushed).toHaveLength(3);
      expect(logs).toHaveBeenCalledWith(`Destroying device token: ${unregistered.id}`);
      expect(logs).toHaveBeenCalledWith(`Destroying device token: ${bad.id}`);
    });
  });
});

describe("A Mac's last input", () => {
  it("is kept for your own Mac, answering 204, and is 404 for someone else's device and 401 without a session", async () => {
    const [ada, grace] = await people("Ada", "Grace");
    const mac = await registerDevice(ada, 1, { platform: "macos" });
    expect((await sayInput(ada, mac.id, { at: Date.now() })).status).toBe(204);
    expect(await (await sayInput(grace, mac.id, { at: Date.now() })).json()).toEqual({ error: "Device not found" });
    expect((await sayInput(grace, mac.id, { at: Date.now() })).status).toBe(404);
    expect((await sayInput(ada, "not-a-number", { at: Date.now() })).status).toBe(404);
    expect((await sayInput(null, mac.id, { at: Date.now() })).status).toBe(401);
  });

  it("is refused (422) for a phone, and for a body whose time isn't a finite number", async () => {
    const [ada] = await people("Ada");
    const phone = await registerDevice(ada, 1);
    const mac = await registerDevice(ada, 2, { platform: "macos" });
    const refused = await sayInput(ada, phone.id, { at: Date.now() });
    expect(refused.status).toBe(422);
    expect(await refused.json()).toEqual({ error: "Only a Mac says when it last had input" });
    for (const body of ["not JSON", {}, { at: "now" }, '{"at":1e400}', { at: null }]) {
      const response = await sayInput(ada, mac.id, body);
      expect(response.status, JSON.stringify(body)).toBe(422);
      expect(((await response.json()) as { error: string }).error).toEqual(expect.any(String));
    }
  });
});

describe("Which of someone's devices a push goes to", () => {
  /** Grace, with Lin to write to her in room `room`, which she hears everything of. */
  async function setUpGrace() {
    const room = await freshRoom("Designers");
    const [lin, grace] = await people("Lin", "Grace");
    await involve(grace, room, "everything");
    return { room, lin, grace };
  }

  it("goes only to the Mac in use, and not to the phone", async () => {
    const { room, lin, grace } = await setUpGrace();
    await registerDevice(grace, 1);
    const mac = await registerDevice(grace, 2, { platform: "macos" });
    await registerDevice(grace, 3, { platform: "macos" });
    await inputAgo(grace, mac.id, 1_000);
    expect(devicesOf(await pushesFor(room, [message(lin, "Hi")]))).toEqual([2]);
  });

  it("goes to the Mac with the newest input, the later saved winning a tie", async () => {
    const { room, lin, grace } = await setUpGrace();
    await registerDevice(grace, 1);
    const [older, newer] = [await registerDevice(grace, 2, { platform: "macos" }), await registerDevice(grace, 3, { platform: "macos" })];
    await inputAgo(grace, older.id, 10_000);
    await inputAgo(grace, newer.id, 60_000);
    expect(devicesOf(await pushesFor(room, [message(lin, "Hi")]))).toEqual([2]);

    const at = Date.now() - 5_000;
    for (const { id } of [older, newer]) expect((await sayInput(grace, id, { at })).status).toBe(204);
    expect(devicesOf(await pushesFor(room, [message(lin, "Tied")]))).toEqual([3]);
  });

  it("takes a time to come as now, so a Mac can't hold its pushes with one", async () => {
    const { room, lin, grace } = await setUpGrace();
    const ahead = await registerDevice(grace, 1, { platform: "macos" });
    const now = await registerDevice(grace, 2, { platform: "macos" });
    expect((await sayInput(grace, ahead.id, { at: Date.now() + 3_600_000 })).status).toBe(204);
    await inputAgo(grace, now.id, 0);
    expect(devicesOf(await pushesFor(room, [message(lin, "Hi")]))).toEqual([2]);
  });

  it(`goes to the phones once no Mac has had input for ${MAC_IN_USE_MS / 1000} seconds`, async () => {
    const { room, lin, grace } = await setUpGrace();
    const mac = await registerDevice(grace, 1, { platform: "macos" });
    await registerDevice(grace, 2);
    await registerDevice(grace, 3);
    await inputAgo(grace, mac.id, MAC_IN_USE_MS + 60_000);
    expect(devicesOf(await pushesFor(room, [message(lin, "Hi")]))).toEqual([2, 3]);
  });

  it("goes to every Mac of someone with no phone and no Mac in use, and each person's devices are chosen apart", async () => {
    const { room, lin, grace } = await setUpGrace();
    await involve(lin, room, "everything");
    const stale = await registerDevice(grace, 1, { platform: "macos" });
    await registerDevice(grace, 2, { platform: "macos" });
    const linsMac = await registerDevice(lin, 3, { platform: "macos" });
    await registerDevice(lin, 4);
    await inputAgo(grace, stale.id, MAC_IN_USE_MS + 60_000);
    await inputAgo(lin, linsMac.id, 1_000);
    const [ada] = await people("Ada");
    expect(devicesOf(await pushesFor(room, [message(ada, "Hi")]))).toEqual([1, 2, 3]);
  });

  it("goes nowhere while its person has the room in view, however recently their Mac had input", async () => {
    const { room, lin, grace } = await setUpGrace();
    const mac = await registerDevice(grace, 1, { platform: "macos" });
    await registerDevice(grace, 2);
    await inputAgo(grace, mac.id, 1_000);
    expect(await pushesFor(room, [message(lin, "Hi")], [grace])).toEqual([]);
  });

  it("forgets a deleted Mac's input, which no longer chooses where pushes go", async () => {
    const { room, lin, grace } = await setUpGrace();
    const mac = await registerDevice(grace, 1, { platform: "macos" });
    await registerDevice(grace, 2);
    await inputAgo(grace, mac.id, 1_000);
    expect((await destroy(grace, mac.id)).status).toBe(204);
    expect(devicesOf(await pushesFor(room, [message(lin, "Hi")]))).toEqual([2]);
    expect(await workspaceStorage(`device-input:${mac.id}`)).toBeUndefined();
  });
});

describe("Test notifications to a device", () => {
  it('pushes "Ember Test" to one of your devices at once, with a new UUID, carrying its origin', async () => {
    const pushed = apnsService();
    const [ada] = await people("Ada");
    const phone = await registerDevice(ada, 1);
    expect((await sendTest(ada, phone.id)).status).toBe(204);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.body).toEqual({
      aps: { alert: { title: "Ember Test", body: expect.stringMatching(/^[0-9a-f-]{36}$/) as string }, sound: "default" },
      origin,
      path: "/users/me/push_subscriptions",
    });
  });

  it("answers 404 for a device that isn't yours, 401 without a session, and 500 naming APNs's reason when it refuses, keeping the device", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const pushed = apnsService(() => ({ status: 400, reason: "BadDeviceToken" }));
    const [ada, grace] = await people("Ada", "Grace");
    const phone = await registerDevice(ada, 1);
    expect((await sendTest(grace, phone.id)).status).toBe(404);
    expect((await sendTest(null, phone.id)).status).toBe(401);
    expect(pushed).toEqual([]);
    const refused = await sendTest(ada, phone.id);
    expect(refused.status).toBe(500);
    expect(await refused.json()).toEqual({ error: "BadDeviceToken host: api.push.apple.com, status: 400" });
    expect(await tokensOf(ada)).toEqual([deviceTokenOf(1)]);
  });
});
