import type { DirectRoom, LiveHang, Message, RoomSettings, ServerFrame, Sidebar, SidebarRoom, User } from "@ember/protocol";
import type { HangClientFrame, HangServerFrame, MessageHang, PastHang, PastHangs } from "@ember/protocol/hangs";
import type { APIRequestContext, Locator, Page, WebSocketRoute } from "@playwright/test";
import { changeTheWorkspace, cookieHeader, editorField, hangTilesKeepClear, isolateRoom, listing, makeAdministrator, openRoom, ROOM_SOCKET, signInAs, type Session, type Tells, type TestRoom } from "../../fixtures";
import { auditScreen } from "./audits";
import { expect, hasDrawerLayout, openKeyboard, SWITCHES, test } from "./fixtures";

// A hang on a phone: its button in the header of a room or a DM, its message in the room, the preview
// it starts from, the invitation into one, and the hang the tab is in, opened and as its bar, which
// switches between the phone's cameras, keeps its screen awake, invites people from the menu of its
// More button, and has reactions and stickers; the Hangs switch of a room's settings; Hang sounds on
// someone's profile; and the Hangs page, with its row in the sidebar. The main test server has no
// hangs, whose keys Cloudflare would be asked about, so these pages are told that hangs are on, and
// the hang a tab joins is the test's own, as are the message of one and the hangs that are over.

/** A hang's socket, for `page.routeWebSocket`. */
const HANG_SOCKET = /\/api\/rooms\/[^/]+\/huddle/;

// A microphone and a camera for the preview to open, which a page may use without asking anyone:
// Chromium's made-up ones, or WebKit's, which a page gets once it's granted them.
test.use(
  process.env.E2E_BROWSER === "webkit"
    ? { permissions: ["camera", "microphone"] }
    : { launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] } },
);

test.beforeEach(async ({ page, session }) => {
  // A phone's browser has no screen to share, which the desktop Chromium that stands in for it has.
  await page.addInitScript(() => Reflect.deleteProperty(MediaDevices.prototype, "getDisplayMedia"));
  await signInAs(page, session);
});

/**
 * Opens `room`, the only one its page lists, on a page told that hangs are on wherever the server
 * says whether they are, and that `hang`, given one, is going on in the room. Answers how to tell the
 * page what the Workspace would.
 */
async function openRoomWithHangsOn(page: Page, room: TestRoom, hang?: LiveHang): Promise<Tells> {
  await isolateRoom(page, room, { hang });
  const tell = await changeTheWorkspace(page, (account) => ({ ...account, huddles: true }), listing([room.id]));
  await openRoom(page, room);
  return tell;
}

/**
 * Opens the DM `session`'s person has with `other`, which its page lists after `room`, on a page told
 * that hangs are on, and that `hang`, given one, is going on in the DM.
 */
async function openDirectWithHangsOn(page: Page, request: APIRequestContext, room: TestRoom, session: Session, other: User, hang?: LiveHang): Promise<void> {
  const direct = await directWith(request, session, other);
  await listRoomAndDirect(page, room, direct, hang ? { [direct.id]: hang } : {});
  await page.goto(`/rooms/${direct.id}`);
  await expect(page.getByRole("log", { name: `Messages with ${other.name}` })).not.toHaveAttribute("aria-busy");
}

/** The DM `session`'s person has with `other`, which this starts. */
async function directWith(request: APIRequestContext, session: Session, other: User): Promise<DirectRoom> {
  const started = await request.post("/api/directs", { data: { userIds: [other.id] }, headers: { Cookie: cookieHeader(session) } });
  expect(started.status(), await started.text()).toBe(201);
  return ((await started.json()) as { room: DirectRoom }).room;
}

/** Has `page` list `room` and, after it, the DM `direct`, told that hangs are on and that `hangs` are going on, by room. */
async function listRoomAndDirect(page: Page, room: TestRoom, direct: DirectRoom, hangs: Sidebar["huddles"]): Promise<void> {
  const rooms: SidebarRoom[] = [
    { ...room, kind: "open", icon: null, unread: false, involvement: "mentions" },
    { ...direct, unread: false, involvement: "everything" },
  ];
  await page.route("**/api/sidebar", (route) => route.fulfill({ json: { rooms, favorites: { rooms: [], version: 0 }, sharedOrder: [], invitation: null, huddles: hangs, blocks: { userIds: [], version: 0 } } satisfies Sidebar }));
  await changeTheWorkspace(page, (account) => ({ ...account, huddles: true }), listing([room.id]));
}

/** The room's header. */
const header = (page: Page) => page.getByRole("navigation", { name: "Page" });

/**
 * Has the hang the page joins welcome its person, `you`, after `others`, tell the page of its own
 * reactions, as a room tells everyone in its hang, and say nothing more. Answers what the page says
 * to it, in order.
 */
async function standInHang(page: Page, you: User, others: User[] = []): Promise<HangClientFrame[]> {
  const people = [...others, you].map((user) => ({ user, muted: false, audio: false, video: false, screen: false }));
  const said: HangClientFrame[] = [];
  await page.routeWebSocket(HANG_SOCKET, (ws) => {
    ws.onMessage((message) => {
      const frame = JSON.parse(String(message)) as HangClientFrame;
      said.push(frame);
      if (frame.type === "huddle.react") ws.send(JSON.stringify({ type: "huddle.reacted", userId: you.id, emoji: frame.emoji } satisfies HangServerFrame));
    });
    ws.send(JSON.stringify({ type: "huddle.welcome", you, people, startedAt: new Date().toISOString() } satisfies HangServerFrame));
  });
  return said;
}

/**
 * Has `room` welcome the page with the message of a hang `starter` started, after its own messages,
 * which says `hang` of it. Answers how to have the message say something else of its hang.
 */
async function standInHangMessage(page: Page, room: TestRoom, starter: User, hang: MessageHang): Promise<(hang: MessageHang) => void> {
  const [text, at] = ["A hang started", hang.startedAt];
  const message: Message = { id: "z".repeat(16), clientMessageId: crypto.randomUUID(), roomId: room.id, creator: starter, body: `<p>${text}</p>`, plainText: text, mentions: [], createdAt: at, updatedAt: at, editedAt: null, boosts: [], huddle: hang };
  let tab: WebSocketRoute | undefined;
  let seq = 0;
  await page.routeWebSocket(ROOM_SOCKET, (ws) => {
    tab = ws;
    ws.connectToServer().onMessage((frame) => {
      const parsed = JSON.parse(String(frame)) as ServerFrame;
      if (parsed.type !== "welcome") return ws.send(frame);
      seq = parsed.seq;
      ws.send(JSON.stringify({ ...parsed, messages: [...parsed.messages, message] } satisfies ServerFrame));
    });
  });
  return (hang) => tab!.send(JSON.stringify({ type: "message.updated", message: { ...message, huddle: hang }, seq: ++seq } satisfies ServerFrame));
}

/** Has `room`'s settings answer the page that `members` are in the room and `others`, whom they list as well, aren't. */
async function listRoomPeople(page: Page, room: TestRoom, members: User[], others: User[] = []): Promise<void> {
  const people = [...members.map((user) => ({ ...user, member: true })), ...others.map((user) => ({ ...user, member: false }))];
  await page.route(`**/api/rooms/${room.id}/settings`, (route) => route.fulfill({ json: { room: { ...room, kind: "open", icon: null }, canAdminister: false, canChangeHuddles: false, canChangeChannelMentions: false, people, section: null, sections: [] } satisfies RoomSettings }));
}

/** The button Invite people opens from in the hang `page` has opened: More, or its own where the hang is beside the sidebar, as on the largest phone held on its side. */
const inviteOpener = (page: Page) => page.locator("#hang").getByRole("button", { name: hasDrawerLayout(page) ? "More" : "Invite people", exact: true });

/** Opens Invite people from the hang `page` has opened, by More's menu or its own button, and answers its list. */
async function openInvitePeople(page: Page): Promise<Locator> {
  await inviteOpener(page).tap();
  if (hasDrawerLayout(page)) await page.getByRole("menu", { name: "More", exact: true }).getByRole("menuitem", { name: "Invite people" }).tap();
  return page.getByRole("dialog", { name: "Invite people" });
}

/** The invitations the page has asked its hang to send, in order. */
const invitationsSent = (said: HangClientFrame[]) => said.filter(({ type }) => type === "huddle.invite");

/** Where a page keeps what its hang asked the browser's cameras for, and what the browser handed it for a screen it keeps awake. */
type PhoneWindow = Window & { camerasAsked?: MediaTrackConstraints[]; screensKept?: WakeLockSentinel[] };

/**
 * In the page, before it loads: has the browser be a phone's, with a camera over its screen and one on
 * its back, each of which says which way it faces, and of which it opens one at a time, as a phone
 * does. Each shows the picture of the browser's made-up camera. What the page asks of them is kept for
 * the test. Like the other stand-ins here, it's on the browser's prototype: WebKit can let go of what's
 * set on `navigator.mediaDevices` itself, once nothing else holds it, and hand the page a fresh one.
 */
function phoneCameras(): void {
  const cameras = [
    { deviceId: "front", label: "Front Camera", facingMode: "user" },
    { deviceId: "back", label: "Back Camera", facingMode: "environment" },
  ];
  const { getUserMedia, enumerateDevices } = MediaDevices.prototype;
  const media = () => navigator.mediaDevices;
  const [open, list] = [(constraints?: MediaStreamConstraints) => getUserMedia.call(media(), constraints), () => enumerateDevices.call(media())];
  const opened: MediaStreamTrack[] = [];
  const asked: MediaTrackConstraints[] = ((window as PhoneWindow).camerasAsked = []);
  const exactly = (constraint: ConstrainDOMString | undefined) => (constraint as { exact?: string } | undefined)?.exact;
  MediaDevices.prototype.getUserMedia = async (constraints) => {
    if (!constraints?.video) return open(constraints);
    const video = constraints.video === true ? {} : constraints.video;
    asked.push(video);
    const [facingMode, deviceId] = [exactly(video.facingMode), exactly(video.deviceId)];
    const camera = cameras.find((listed) => (facingMode ? listed.facingMode === facingMode : !deviceId || listed.deviceId === deviceId));
    if (!camera) throw new DOMException("No such camera", "OverconstrainedError");
    if (opened.some((track) => track.readyState === "live")) throw new DOMException("Could not start video source", "NotReadableError");
    const stream = await open({ video: { width: video.width, height: video.height } });
    const track = stream.getVideoTracks()[0]!;
    const settings = track.getSettings.bind(track);
    track.getSettings = () => ({ ...settings(), deviceId: camera.deviceId, facingMode: camera.facingMode });
    opened.push(track);
    return stream;
  };
  MediaDevices.prototype.enumerateDevices = async () => [
    ...(await list()).filter(({ kind }) => kind !== "videoinput"),
    ...cameras.map(({ deviceId, label }) => ({ kind: "videoinput", deviceId, label, groupId: "" }) as MediaDeviceInfo),
  ];
}

/** In the page, before it loads: keeps what the browser hands the page each time the page has it keep the screen awake, for the test. */
function keepWhatKeepsAwake(): void {
  const kept: WakeLockSentinel[] = ((window as PhoneWindow).screensKept = []);
  const { request } = WakeLock.prototype;
  WakeLock.prototype.request = async function (type) {
    const lock = await request.call(this, type);
    kept.push(lock);
    return lock;
  };
}

/**
 * Has the browser keep the screen awake for a page that asks it to, as a phone's does without asking
 * its person. The headless Chromium these tests run in on CI refuses a page it hasn't been told to let.
 * Telling it so refuses the page whatever isn't named, so the microphone and the camera are named
 * too, and it holds for as long as the session that said it, which is left to end with the page.
 * WebKit is told the same through Playwright's permissions.
 */
async function letScreenBeKeptAwake(page: Page): Promise<void> {
  if (page.context().browser()?.browserType().name() === "webkit") return page.context().grantPermissions(["screen-wake-lock"]);
  const cdp = await page.context().newCDPSession(page);
  const { targetInfo } = await cdp.send("Target.getTargetInfo");
  await cdp.send("Browser.grantPermissions", { permissions: ["wakeLockScreen", "audioCapture", "videoCapture"], browserContextId: targetInfo.browserContextId });
}

/** Where a page keeps the connection that stands in for the SFU's, which sends it the screens it watches, and the made-up camera they're pictures of. */
type SentScreens = Window & { screensSent?: RTCPeerConnection; screensPictured?: MediaStream };

/** In the page: ends what the connection that stands in for the SFU's sends it, and answers whether it had one. */
function endScreens(): boolean {
  const standIn = window as SentScreens;
  if (!standIn.screensSent) return false;
  standIn.screensSent.getSenders().forEach((sender) => sender.track?.stop());
  standIn.screensSent.close();
  standIn.screensPictured?.getTracks().forEach((track) => track.stop());
  return true;
}

// A page that closes while its stand-in still sends it screens crashes CI's WebKit on Linux more often
// than not, in its video encoder. So the screens end, and the page leaves the app, before a test's page
// closes, whether the test passed or not.
test.afterEach(async ({ page }) => {
  const sent = await page.evaluate(endScreens).catch(() => false);
  if (sent) await page.goto("about:blank").catch(() => {});
});

/**
 * In the page: a connection of its own that sends it `count` screens, as the SFU's would, each the
 * picture of its made-up camera. Answers its offer of them, which names an address of its own, as the
 * SFU's does, and the media section each is on. Asked again, as when the hang is opened again, it
 * stops sending on the connection it made before, as the SFU does on one the page has closed.
 *
 * It sends them the way that CI's WebKit on Linux, busy with both ends of them, went on playing. The
 * camera is asked for a size it has: asked for 640 by 360, WebKit's gave the sender half the frames,
 * and fewer each time the hang was opened. Each is sent as a screen's picture is, at one size however
 * busy the sender: sent as a camera's, which a busy sender makes smaller and larger again, 1280 by 720
 * crashed the page that showed it. And at half the camera's size, which asks the least of that page.
 */
async function offerScreens(count: number): Promise<{ sdp: string; mids: string[] }> {
  const standIn = window as SentScreens;
  standIn.screensSent?.getSenders().forEach((sender) => sender.track?.stop());
  standIn.screensSent?.close();
  const camera = (standIn.screensPictured ??= await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720 } }));
  const connection = new RTCPeerConnection();
  const sent = Array.from({ length: count }, () => {
    const screen = camera.getVideoTracks()[0]!.clone();
    screen.contentHint = "detail";
    return connection.addTransceiver(screen, { direction: "sendonly", sendEncodings: [{ scaleResolutionDownBy: 2 }] });
  });
  await connection.setLocalDescription(await connection.createOffer());
  if (!connection.localDescription!.sdp.includes("a=candidate:")) await new Promise((resolve) => connection.addEventListener("icecandidate", resolve, { once: true }));
  standIn.screensSent = connection;
  return { sdp: connection.localDescription!.sdp, mids: sent.map(({ mid }) => mid!) };
}

/**
 * Has the hang the page joins welcome its person, `you`, after `sharing`, each of whom shares a
 * screen, and `others`, who share none. It offers the page the screens when it asks to watch them on a
 * connection it has yet to make, as it does once it shows the hang opened, and whenever it shows it
 * opened again.
 */
async function standInHangWithScreens(page: Page, you: User, sharing: User[], others: User[] = []): Promise<void> {
  const people = [...sharing.map((user) => ({ user, screen: true })), ...[...others, you].map((user) => ({ user, screen: false }))].map((person) => ({ ...person, muted: false, audio: false, video: false }));
  await page.routeWebSocket(HANG_SOCKET, (ws) => {
    const say = (frame: HangServerFrame) => ws.send(JSON.stringify(frame));
    say({ type: "huddle.welcome", you, people, startedAt: new Date().toISOString() });
    ws.onMessage(async (message) => {
      const frame = JSON.parse(String(message)) as HangClientFrame;
      if (frame.type === "huddle.listen" && frame.kind === "screen" && frame.fresh && frame.watch?.length === sharing.length) {
        const { sdp, mids } = await page.evaluate(offerScreens, sharing.length);
        say({ type: "huddle.offer", kind: "screen", sdp, tracks: sharing.map(({ id }, index) => ({ mid: mids[index]!, kind: "screen", userId: id })) });
      } else if (frame.type === "huddle.answer" && frame.kind === "screen") {
        await page.evaluate((sdp) => (window as SentScreens).screensSent!.setRemoteDescription({ type: "answer", sdp }), frame.sdp);
        say({ type: "huddle.listening", kind: "screen" });
      } else if (frame.type === "huddle.listen" && frame.kind === "screen") {
        say({ type: "huddle.listening", kind: "screen" });
      }
    });
  });
}

test("a room's hang button fits the phone", async ({ page, room, screenIsFine }) => {
  await openRoomWithHangsOn(page, room);
  await expect(header(page).getByRole("button", { name: "Start hang", exact: true })).toBeVisible();
  // Under 430px the header has no room for Search as well, which the drawer's rail has too.
  await expect(header(page).getByRole("link", { name: "Search messages" })).toBeVisible({ visible: page.viewportSize()!.width >= 430 });
  // And the room's name keeps its first few letters even 320px wide.
  expect((await header(page).getByRole("heading", { level: 1 }).boundingBox())!.width).toBeGreaterThan(40);
  await screenIsFine();
});

test("the button of a hang going on, which says how many are in it, fits the phone", async ({ page, room, screenIsFine }) => {
  // As many as the header counts in two figures, which is as wide as its button gets. It only counts them.
  const userIds = Array.from({ length: 48 }, (_, index) => `someone-${index}`);
  await openRoomWithHangsOn(page, room, { startedAt: new Date().toISOString(), userIds });
  const join = header(page).getByRole("button", { name: "Join hang, 48 in it" });
  await expect(join).toBeVisible();
  // Under 360px only its green ring says so, and the room's name keeps its first few letters.
  await expect(join.getByText("48")).toBeVisible({ visible: page.viewportSize()!.width >= 360 });
  expect((await header(page).getByRole("heading", { level: 1 }).boundingBox())!.width).toBeGreaterThan(40);
  await screenIsFine();
});

test("the sidebar's row of a room with a hang going on, which ends with who's in it, fits the phone", async ({ page, room, participant, screenIsFine }) => {
  const userIds = await Promise.all(["Ada", "Grace", "Linus"].map(async (name) => (await participant(name)).session.user.id));
  await openRoomWithHangsOn(page, room, { startedAt: new Date().toISOString(), userIds });
  if (hasDrawerLayout(page)) await page.getByRole("button", { name: "Open conversations" }).tap();
  const row = page.getByRole("region", { name: "Rooms" }).getByRole("link", { name: room.name, exact: true });
  const mark = row.locator("[title]");
  await expect(mark).toHaveAttribute("title", "Ada, Grace, and Linus are in the hang");
  // The first two faces, the headphones and how many are in it, with the room's name before them.
  await expect(mark.locator("img")).toHaveCount(2);
  await expect(mark.getByText("3", { exact: true })).toBeVisible();
  expect((await row.getByText(room.name, { exact: true }).boundingBox())!.width).toBeGreaterThan(40);
  await screenIsFine();
});

test("a DM's hang button fits the phone, and so does its row in the sidebar, which ends with who's in its hang", async ({ page, request, room, session, participant, screenIsFine }) => {
  // With someone whose name is long, who's in the DM's hang.
  const grace = (await participant("Grace Brewster Murray Hopper, Rear Admiral")).session.user;
  await openDirectWithHangsOn(page, request, room, session, grace, { startedAt: new Date().toISOString(), userIds: [grace.id] });
  await expect(header(page).getByRole("button", { name: "Join hang, 1 in it" })).toBeVisible();
  // Under 430px the header has no room for Search as well, as a room's hasn't, and her name keeps its first few letters.
  await expect(header(page).getByRole("link", { name: "Search messages" })).toBeVisible({ visible: page.viewportSize()!.width >= 430 });
  expect((await header(page).getByRole("heading", { level: 1 }).boundingBox())!.width).toBeGreaterThan(40);
  await screenIsFine();

  if (hasDrawerLayout(page)) await page.getByRole("button", { name: "Open conversations" }).tap();
  const row = page.getByRole("region", { name: "DMs" }).getByRole("link", { name: `Direct message with ${grace.name}`, exact: true });
  const mark = row.locator("[title]");
  await expect(mark).toHaveAttribute("title", "Grace is in the hang");
  // Her face, the headphones and how many are in it, with her name before them.
  await expect(mark.locator("img")).toHaveCount(1);
  await expect(mark.getByText("1", { exact: true })).toBeVisible();
  expect((await row.getByText(grace.name).boundingBox())!.width).toBeGreaterThan(40);
  await screenIsFine();
});

test("a hang's message fits the phone, with who's in it and Join easy to tap while the hang goes on, and who was in it and for how long once it's over", async ({ page, room, participant, screenIsFine }) => {
  // With more people in it than it shows faces of, the first of them by a name that's one long word, which is the widest it says.
  const people = await Promise.all(["Wolfeschlegelsteinhausenbergerdorff", "Grace", "Linus", "Margaret", "Katherine"].map(async (name) => (await participant(name)).session.user));
  const startedAt = new Date(Date.now() - 24 * 60_000).toISOString();
  const say = await standInHangMessage(page, room, people[0]!, { startedAt });
  const tell = await openRoomWithHangsOn(page, room, { startedAt, userIds: people.map(({ id }) => id) });
  const message = page.getByRole("log").getByRole("article").filter({ has: page.getByRole("heading", { name: /^A hang / }) });
  await expect(message.getByRole("heading")).toContainText("A hang is happeningLIVE");
  await expect(message).toContainText("Wolfeschlegelsteinhausenbergerdorff, Grace, Linus, and 2 others are in the hang");
  await expect(message.locator("img")).toHaveCount(4);
  await screenIsFine();

  // Join opens the preview the hang is joined from.
  await message.getByRole("button", { name: "Join", exact: true }).tap();
  const preview = page.getByRole("dialog", { name: `Join the hang in ${room.name}` });
  await expect(preview.getByRole("button", { name: "Join Hang" })).toBeVisible();
  await preview.getByRole("button", { name: "Cancel", exact: true }).last().tap();
  await expect(preview).toHaveCount(0);

  // Everyone leaves: the Workspace says the hang is over, and the room what its message says of it now.
  tell({ type: "room.huddle", roomId: room.id, huddle: null });
  say({ startedAt, endedAt: new Date().toISOString(), people });
  await expect(message.getByRole("heading")).toContainText("A hang happened");
  await expect(message).toContainText("Wolfeschlegelsteinhausenbergerdorff, Grace, Linus, and 2 others were in the hang for 24 minutes");
  await expect(message.getByRole("button", { name: "Join", exact: true })).toHaveCount(0);
  await screenIsFine();
});

test("an invitation into a hang fits the phone, under the header of the page it came to, with Decline and Join easy to tap", async ({ page, room, participant, screenIsFine }) => {
  // From someone whose name is long, into a room's hang, which is the longer an invitation says.
  const grace = (await participant("Grace Brewster Murray Hopper, Rear Admiral")).session.user;
  const tell = await openRoomWithHangsOn(page, room);
  tell({ type: "huddle.invited", roomId: room.id, by: grace.id });
  const invitation = page.getByRole("group", { name: `${grace.name} invites you to a hang in ${room.name}`, exact: true });
  await expect(invitation).toBeInViewport({ ratio: 1 });
  const [under, shown] = [(await header(page).boundingBox())!, (await invitation.boundingBox())!];
  expect(shown.y).toBeGreaterThanOrEqual(under.y + under.height);
  await screenIsFine();
  // What's beside it is the page's still, where a tap goes through to it.
  await editorField(page, "Write a message").tap({ trial: true });

  await invitation.getByRole("button", { name: "Decline", exact: true }).tap();
  await expect(invitation).toHaveCount(0);
});

test("more invitations than the phone is tall enough for are a scroll away, under the header, whose buttons stay in reach", async ({ page, room, participant, safeArea, browserName }) => {
  const grace = (await participant("Grace Hopper")).session.user;
  // Into rooms of this page's own, more of them than any phone shows at once, the last into the room it has open.
  const names = Array.from({ length: 8 }, (_, index) => `Launch ${index + 1}`);
  const others = names.map((name, index): SidebarRoom => ({ id: `invited-${index + 1}`, name, kind: "open", icon: null, unread: false, involvement: "mentions" }));
  const rooms: SidebarRoom[] = [{ ...room, kind: "open", icon: null, unread: false, involvement: "mentions" }, ...others];
  await page.route("**/api/sidebar", (route) => route.fulfill({ json: { rooms, favorites: { rooms: [], version: 0 }, sharedOrder: [], invitation: null, huddles: {}, blocks: { userIds: [], version: 0 } } satisfies Sidebar }));
  const tell = await changeTheWorkspace(page, (account) => ({ ...account, huddles: true }), listing([room.id]));
  await openRoom(page, room);
  for (const { id } of [...others, room]) tell({ type: "huddle.invited", roomId: id, by: grace.id });
  const into = (name: string) => page.getByRole("group", { name: `${grace.name} invites you to a hang in ${name}`, exact: true });
  await expect(page.getByRole("region", { name: "Hang invitations" }).getByRole("group")).toHaveCount(rooms.length);
  const [first, last] = [into(names[0]!), into(room.name)];
  await expect(first).toBeInViewport({ ratio: 1 });
  await expect(last).not.toBeInViewport();
  // They cover the page under them for as long as they ring, so what's asked of the screen leaves out
  // that each of the page's controls is easy to tap: none of them is cut off where no scrolling reaches.
  const stacked = await auditScreen(page, safeArea);
  expect.soft(stacked.overflow, "Nothing is cut off or pushed off the side of the screen").toEqual([]);
  expect.soft(stacked.safeArea, "Nothing sits under the notch, rounded corners or home indicator").toEqual([]);
  const startHang = header(page).getByRole("button", { name: "Start hang", exact: true });
  await startHang.tap({ trial: true });

  // A wheel over one scrolls them, as a finger on one does, and under the header, not over it. Playwright
  // turns no wheel on WebKit's phones, so there the page scrolls them itself.
  await first.hover();
  if (browserName === "webkit") await page.getByRole("region", { name: "Hang invitations" }).evaluate((region) => region.scrollBy(0, 4000));
  else await page.mouse.wheel(0, 4000);
  await expect(last).toBeInViewport({ ratio: 1 });
  await expect(first).not.toBeInViewport();
  await startHang.tap({ trial: true });
  const scrolled = await auditScreen(page, safeArea);
  expect.soft(scrolled.overflow, "Nothing is cut off or pushed off the side of the screen").toEqual([]);
  expect.soft(scrolled.safeArea, "Nothing sits under the notch, rounded corners or home indicator").toEqual([]);
  await last.getByRole("button", { name: "Decline", exact: true }).tap();
  await expect(last).toHaveCount(0);
});

test("the preview a hang starts from, with its microphone and speaker to choose, and its camera once that's on, fits the phone", async ({ page, room, screenIsFine }) => {
  await openRoomWithHangsOn(page, room);
  await header(page).getByRole("button", { name: "Start hang", exact: true }).tap();
  const preview = page.getByRole("dialog", { name: `Start a hang in ${room.name}` });
  await expect(preview.getByRole("combobox", { name: "Microphone" })).toBeVisible();
  // Speaker, where the browser has speakers a page may play through, as Chromium's made-up ones are, and WebKit on Linux has none.
  const speakers = await page.evaluate(
    async () => "setSinkId" in HTMLMediaElement.prototype && (await navigator.mediaDevices.enumerateDevices()).some(({ kind, deviceId }) => kind === "audiooutput" && deviceId !== ""),
  );
  await expect(preview.getByRole("combobox", { name: "Speaker" })).toBeVisible({ visible: speakers });
  await expect(preview.getByRole("combobox", { name: "Camera" })).toHaveCount(0);
  await screenIsFine();

  await preview.getByRole("button", { name: "Turn on camera" }).tap();
  await expect(preview.getByLabel("Your camera")).toBeVisible();
  await expect(preview.getByRole("combobox", { name: "Camera" })).toBeVisible();
  await screenIsFine();
});

test("the preview of a hang going on, for someone with no microphone to use, fits the phone", async ({ page, room, participant, screenIsFine }) => {
  // As a browser answers once its person has said no.
  await page.addInitScript(() => {
    MediaDevices.prototype.getUserMedia = () => Promise.reject(new DOMException("Permission denied", "NotAllowedError"));
  });
  const userIds = await Promise.all(["Ada", "Grace", "Linus"].map(async (name) => (await participant(name)).session.user.id));
  await openRoomWithHangsOn(page, room, { startedAt: new Date().toISOString(), userIds });
  await header(page).getByRole("button", { name: "Join hang, 3 in it" }).tap();
  const preview = page.getByRole("dialog", { name: `Join the hang in ${room.name}` });
  await expect(preview).toContainText("Ada, Grace, and Linus are in it now.");
  await expect(preview.getByRole("status")).toContainText("Ember has no microphone to use, so you'll only listen.");
  await expect(preview.getByRole("button", { name: "Join Hang" })).toBeEnabled();
  await screenIsFine();
});

test("the hang you're in fits the phone, opened with a tile for each person and minimized to its bar", async ({ page, room, session, participant, screenIsFine }) => {
  const others = await Promise.all(["Ada", "Grace"].map(async (name) => (await participant(name)).session.user));
  await standInHang(page, session.user, others);
  await openRoomWithHangsOn(page, room);
  await header(page).getByRole("button", { name: "Start hang", exact: true }).tap();
  await page.getByRole("dialog", { name: `Start a hang in ${room.name}` }).getByRole("button", { name: "Start Hang" }).tap();
  // It opens over the page, with everyone in it in sight.
  const opened = page.locator("#hang");
  await expect(opened).toContainText("3 people");
  const tiles = opened.getByRole("list", { name: "In the hang" }).getByRole("listitem");
  await expect(tiles).toHaveCount(3);
  for (const tile of await tiles.all()) await expect(tile).toBeInViewport({ ratio: 1 });
  await screenIsFine();
  // Their own camera takes their tile.
  await opened.getByRole("button", { name: "Turn on camera" }).tap();
  await expect(tiles.last().getByLabel("Your camera")).toBeVisible();
  await screenIsFine();
  // Skip to main content, which leads to the hang, shows over it once it has the focus.
  const skip = page.getByRole("link", { name: "Skip to main content" });
  await skip.focus();
  expect(await skip.evaluate((link) => document.elementFromPoint(link.getBoundingClientRect().x + 4, link.getBoundingClientRect().y + 4) === link)).toBe(true);
  await opened.focus();

  // Minimized, it's a bar along the base of the page.
  await opened.getByRole("button", { name: "Minimize hang" }).tap();
  const bar = page.getByRole("region", { name: `Hang in ${room.name}` });
  await expect(bar).toContainText("Ada, Grace, and you are in the hang");
  await expect(bar.getByRole("button", { name: "Mute microphone" })).toBeVisible();
  await expect(header(page).getByRole("button", { name: "Leave hang", exact: true })).toBeVisible();
  await screenIsFine();

  // Opened again over a page of community settings, whose links have a row of their own on a phone, it fills the screen as before.
  await header(page).getByRole("link", { name: "Settings for this room" }).tap();
  await expect(page).toHaveURL(/\/edit$/);
  await bar.getByTitle("Open hang").first().tap();
  await expect(tiles).toHaveCount(3);
  expect((await opened.boundingBox())!.height).toBeCloseTo(page.viewportSize()!.height, 0);
  for (const tile of await tiles.all()) await expect(tile).toBeInViewport({ ratio: 1 });
  await screenIsFine();

  await opened.getByRole("button", { name: "Leave", exact: true }).tap();
  await expect(opened).toHaveCount(0);
  await expect(bar).toHaveCount(0);
});

test("the hang you're in switches between the phone's front camera and its back one, which shows as it is, and its button for that fits the phone", async ({ page, room, session, screenIsFine }) => {
  await page.addInitScript(phoneCameras);
  await standInHang(page, session.user);
  await openRoomWithHangsOn(page, room);
  await header(page).getByRole("button", { name: "Start hang", exact: true }).tap();
  await page.getByRole("dialog", { name: `Start a hang in ${room.name}` }).getByRole("button", { name: "Start Hang" }).tap();
  const opened = page.locator("#hang");
  const yours = opened.getByLabel("Your camera");
  /** Which of the phone's cameras the hang shows its person, once its picture plays, and whether as a mirror would. */
  const shown = () =>
    yours.evaluate((video: HTMLVideoElement) => ({
      camera: video.paused || video.videoWidth === 0 ? "none yet" : (video.srcObject as MediaStream).getVideoTracks()[0]!.getSettings().deviceId,
      mirrored: parseFloat(getComputedStyle(video).scale) < 0,
    }));
  const asked = () => page.evaluate(() => (window as PhoneWindow).camerasAsked!.map(({ facingMode, deviceId }) => facingMode ?? deviceId ?? "its own choice"));
  // The button is there in the place of the camera's arrow, which the hang has where it's beside the sidebar, as on the largest phone held on its side.
  const button = opened.getByRole("button", { name: "Switch camera" });
  const arrow = opened.getByRole("button", { name: "Camera", exact: true });
  const byButton = hasDrawerLayout(page);
  /** Switches to the camera called `label`: by the button, or from the arrow's menu. */
  const switchTo = async (label: string) => {
    if (byButton) return button.tap();
    await arrow.tap();
    await page.getByRole("menu", { name: "Camera", exact: true }).getByRole("menuitemradio", { name: label }).tap();
  };

  // With the camera off there's no camera to switch from.
  await expect(button).toBeHidden();
  await opened.getByRole("button", { name: "Turn on camera" }).tap();
  await expect.poll(shown).toEqual({ camera: "front", mirrored: true });
  await expect(button).toBeVisible({ visible: byButton });
  await expect(arrow).toBeVisible({ visible: !byButton });
  await screenIsFine();

  // The back camera's picture shows as it is. The phone would open neither camera while the other was open.
  await switchTo("Back Camera");
  await expect.poll(shown).toEqual({ camera: "back", mirrored: false });
  await screenIsFine();
  await switchTo("Front Camera");
  await expect.poll(shown).toEqual({ camera: "front", mirrored: true });
  expect(await asked()).toEqual(byButton ? ["its own choice", { exact: "environment" }, { exact: "user" }] : ["its own choice", { exact: "back" }, { exact: "front" }]);
  await expect(page.getByRole("alert")).toHaveCount(0);

  // The camera it's left on is the one its next hang starts with.
  await opened.getByRole("button", { name: "Leave", exact: true }).tap();
  await expect(opened).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("ember:huddle-camera"))).toBe("front");
});

test("a hang keeps the phone's screen awake from when you join it until you leave", async ({ page, room, session }) => {
  await page.addInitScript(keepWhatKeepsAwake);
  await letScreenBeKeptAwake(page);
  await standInHang(page, session.user);
  await openRoomWithHangsOn(page, room);
  /** What the page has had the browser keep awake, and whether each is kept awake still. */
  const kept = () => page.evaluate(() => (window as PhoneWindow).screensKept!.map(({ type, released }) => ({ type, released })));
  await header(page).getByRole("button", { name: "Start hang", exact: true }).tap();
  const preview = page.getByRole("dialog", { name: `Start a hang in ${room.name}` });
  await expect(preview.getByRole("combobox", { name: "Microphone" })).toBeVisible();
  // The preview keeps nothing awake.
  expect(await kept()).toEqual([]);

  await preview.getByRole("button", { name: "Start Hang" }).tap();
  const opened = page.locator("#hang");
  await expect(opened.getByRole("button", { name: "Leave", exact: true })).toBeVisible();
  await expect.poll(kept).toEqual([{ type: "screen", released: false }]);

  await opened.getByRole("button", { name: "Leave", exact: true }).tap();
  await expect(opened).toHaveCount(0);
  await expect.poll(kept).toEqual([{ type: "screen", released: true }]);
});

test("Invite people, from the More button of the hang you're in, lists the room's people to tick and fits the phone, and the hang's buttons take taps again once it closes", async ({ page, room, session, participant, screenIsFine }) => {
  const ada = (await participant("Ada")).session.user;
  // Two to invite, one of whose names is long, besides the phone's person and Ada, who are in the hang, and someone who isn't in the room.
  const [grace, linus, margaret] = [
    { id: "invite-grace", name: "Grace Brewster Murray Hopper, Rear Admiral" },
    { id: "invite-linus", name: "Linus Torvalds" },
    { id: "invite-margaret", name: "Margaret Hamilton" },
  ];
  await listRoomPeople(page, room, [session.user, ada, grace, linus], [margaret]);
  const said = await standInHang(page, session.user, [ada]);
  await openRoomWithHangsOn(page, room);
  await header(page).getByRole("button", { name: "Start hang", exact: true }).tap();
  await page.getByRole("dialog", { name: `Start a hang in ${room.name}` }).getByRole("button", { name: "Start Hang" }).tap();
  const opened = page.locator("#hang");
  await expect(opened).toContainText("2 people");

  // A phone's hang has More, the last of its buttons before Leave, whose menu has Invite people. Where
  // the hang is beside the sidebar, Invite people is a button of its own, the first of them.
  const byMenu = hasDrawerLayout(page);
  const opener = inviteOpener(page);
  const tools = opened.locator("footer").getByRole("button");
  await expect(opened.getByRole("button", { name: "More", exact: true })).toBeVisible({ visible: byMenu });
  await expect(opened.getByRole("button", { name: "Invite people", exact: true })).toBeVisible({ visible: !byMenu });
  await expect(byMenu ? tools.nth(-2) : tools.first()).toHaveAccessibleName(byMenu ? "More" : "Invite people");
  await screenIsFine();
  await opener.tap();
  if (byMenu) {
    const menu = page.getByRole("menu", { name: "More", exact: true });
    // The narrowest phone has React there too, which it has no room to give a button.
    await expect(menu.getByRole("menuitem")).toHaveText(page.viewportSize()!.width < 360 ? ["React", "Invite people"] : ["Invite people"]);
    await screenIsFine();
    await menu.getByRole("menuitem", { name: "Invite people" }).tap();
    await expect(menu).toHaveCount(0);
  }

  // The list opens once the menu has gone, at its title, with the two to invite by name, neither ticked.
  const inviting = page.getByRole("dialog", { name: "Invite people" });
  await expect(inviting.getByRole("heading", { name: "Invite people" })).toBeFocused();
  await expect(inviting.getByRole("listitem")).toHaveText([grace.name, linus.name]);
  // A long name wraps, so the list scrolls no way but down.
  expect(await inviting.getByRole("list", { name: "People" }).evaluate((list) => list.parentElement!.scrollWidth <= list.parentElement!.clientWidth)).toBe(true);
  await expect(inviting.getByRole("status")).toHaveText("Choose one or more people.");
  await expect(inviting.getByRole("button", { name: "Send Invite" })).toBeDisabled();
  await screenIsFine();
  await inviting.getByRole("checkbox", { name: grace.name }).tap();
  await expect(inviting.getByRole("status")).toHaveText("1 person selected.");
  await screenIsFine();

  // Cancel sends nothing, and gives the focus back to the button it opened from. The hang's buttons take taps again.
  await inviting.getByRole("button", { name: "Cancel", exact: true }).last().tap();
  await expect(inviting).toHaveCount(0);
  await expect(opener).toBeFocused();
  await opened.getByRole("button", { name: "Mute microphone" }).tap();
  await expect(opened.getByRole("button", { name: "Unmute microphone" })).toBeVisible();
  expect(invitationsSent(said)).toEqual([]);

  // Opened again, nobody is ticked. Send Invite asks the room to invite whoever is, and says so over the
  // hang, whose buttons take taps again.
  await expect(await openInvitePeople(page)).toBeVisible();
  await expect(inviting.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await inviting.getByRole("checkbox", { name: linus.name }).tap();
  await inviting.getByRole("button", { name: "Send Invite" }).tap();
  await expect(inviting).toHaveCount(0);
  const flash = page.getByRole("alert");
  await expect(flash).toHaveText("Linus is invited.");
  await expect(flash).toBeInViewport({ ratio: 1 });
  // It lets taps through to what's under it, so what's on top is asked while it takes them.
  expect(
    await flash.evaluate((alert: HTMLElement) => {
      alert.style.pointerEvents = "auto";
      const { x, y, width, height } = alert.getBoundingClientRect();
      const onTop = document.elementFromPoint(x + width / 2, y + height / 2);
      alert.style.pointerEvents = "";
      return alert.contains(onTop);
    }),
  ).toBe(true);
  await expect.poll(() => invitationsSent(said)).toEqual([{ type: "huddle.invite", userIds: [linus.id] }]);
  await expect(opener).toBeFocused();
  await opened.getByRole("button", { name: "Unmute microphone" }).tap();
  await expect(opened.getByRole("button", { name: "Mute microphone" })).toBeVisible();
});

test("a hang's reactions and stickers, from React among its buttons, or in More's menu on the narrowest phone, fit the phone and leave its keyboard down", async ({ page, room, session, participant, screenIsFine }) => {
  const ada = (await participant("Ada")).session.user;
  const said = await standInHang(page, session.user, [ada]);
  await openRoomWithHangsOn(page, room);
  await header(page).getByRole("button", { name: "Start hang", exact: true }).tap();
  await page.getByRole("dialog", { name: `Start a hang in ${room.name}` }).getByRole("button", { name: "Start Hang" }).tap();
  const opened = page.locator("#hang");
  await expect(opened).toContainText("2 people");
  const own = opened.getByRole("list", { name: "In the hang" }).getByRole("listitem").last();
  /** The picker's emoji, which are as close together as Slack's picker has them. */
  const EMOJI = "[data-slot=emoji-picker-emoji]";

  // React is among the hang's buttons, but on a phone too narrow to give it one, which has it in More's
  // menu. Raise hand isn't: a phone's stickers are in React's panel. Where the hang is beside the
  // sidebar, as on the largest phone held on its side, it has Raise hand and its arrow, as a computer does.
  const narrow = page.viewportSize()!.width < 360;
  const opener = opened.getByRole("button", { name: narrow ? "More" : "React", exact: true });
  await expect(opened.getByRole("button", { name: "React", exact: true })).toBeVisible({ visible: !narrow });
  for (const name of ["Raise hand", "Stickers"]) await expect(opened.getByRole("button", { name, exact: true })).toBeVisible({ visible: !hasDrawerLayout(page) });
  await screenIsFine();
  const open = async () => {
    await opener.tap();
    if (narrow) await page.getByRole("menu", { name: "More", exact: true }).getByRole("menuitem", { name: "React" }).tap();
  };
  await open();

  // The reactions and stickers open between the hang's header and its buttons, clear of both and of
  // the screen's sides, on Reactions, with the phone's keyboard left down: the cursor isn't in the
  // search. A phone held on its side is too short for their tabs over the emoji, which are beside them
  // there, and the shortest shows two rows of emoji at the least.
  const panel = page.getByRole("dialog", { name: "React" });
  /** The least room the panel leaves the hang's header over it, its buttons under it and the screen's sides, which is none or more where it's between them. */
  const roomAround = async () => {
    const [over, head, tool] = await Promise.all([panel, opened.locator(":scope > header"), opened.getByRole("button", { name: "Mute microphone" })].map(async (each) => (await each.boundingBox())!));
    return Math.min(over!.y - (head!.y + head!.height), tool!.y - (over!.y + over!.height), over!.x, page.viewportSize()!.width - (over!.x + over!.width));
  };
  await expect(panel.getByRole("tab", { selected: true })).toHaveText("Reactions");
  const grinning = panel.getByRole("gridcell", { name: "Grinning face", exact: true });
  await expect(grinning).toBeVisible();
  await expect(panel.getByLabel("Search all emoji")).not.toBeFocused();
  await expect.poll(roomAround).toBeGreaterThanOrEqual(0);
  const onItsSide = page.viewportSize()!.height < 500;
  await expect(panel.getByRole("tablist")).toHaveAttribute("aria-orientation", onItsSide ? "vertical" : "horizontal");
  await expect(panel.getByRole("gridcell", { name: "Upside-down face", exact: true })).toBeInViewport({ ratio: 0.99 });
  const size = await panel.boundingBox();
  await screenIsFine({ denseTargets: [EMOJI] });

  // An emoji tapped is sent as a reaction and closes the panel, which is over the people on a phone. Once
  // the room has told of it, the reaction rises over the person's name from the base of the people in
  // the hang, in sight, and no tile has it. The focus is back on the button the panel opened from.
  // Playwright's WebKit sends no click after a tap whose pointerdown the page cancelled, as the picker's
  // emoji do to keep the focus where it is, though Safari on an iPhone does, so WebKit clicks it.
  await (page.context().browser()?.browserType().name() === "webkit" ? grinning.click() : grinning.tap());
  await expect(panel).toHaveCount(0);
  const people = opened.getByRole("list", { name: "In the hang" }).locator("xpath=../..");
  const rising = people.locator('span[aria-hidden="true"]').filter({ has: page.getByText("😀", { exact: true }) });
  await expect(rising).toBeInViewport();
  await expect(rising).toHaveText(`😀${session.user.name}`);
  // Where the people have under 672px, their reactions are across more of them than right of their
  // middle, where a computer's are, and under 448px, as on a phone held upright, they stop short of the
  // pills in the corner: the first is from left of the middle.
  const [among, risen] = [(await people.boundingBox())!, (await rising.boundingBox())!];
  expect(((risen.x + risen.width / 2 - among.x) / among.width) * 100).toBeCloseTo(among.width < 448 ? 37.5 : among.width < 672 ? 45 : 57.5, 0);
  await expect(own.getByText("😀")).toHaveCount(0);
  expect(said.filter(({ type }) => type === "huddle.react")).toEqual([{ type: "huddle.react", emoji: "😀" }]);
  await expect(opener).toBeFocused();

  // While it rises, its emoji has a pill in the corner of the people, easy to tap, which sends it again
  // and counts that. With less motion asked of the phone, the reactions hold still, so what's on the
  // screen is looked over while they and the pill are on it.
  const pill = opened.getByRole("list", { name: "Reactions", exact: true }).getByRole("button");
  await expect(pill).toHaveText("You😀");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await pill.tap();
  await expect(pill).toHaveText("You+ 1😀");
  await screenIsFine();
  await expect(pill).toBeInViewport({ ratio: 1 });
  expect(said.filter(({ type }) => type === "huddle.react")).toHaveLength(2);
  await page.emulateMedia({ reducedMotion: null });
  await expect(pill).toHaveCount(0, { timeout: 10_000 });

  // Opened again, its other tab lists the stickers, each easy to tap, in a panel as large as it was,
  // where they scroll if it's too short for them all. One chosen closes the panel, gives the focus back
  // to the button it opened from, and shows in the corner of the person's tile over their name, within
  // it, with what it's called where the tile is wide enough for that.
  await open();
  await panel.getByRole("tab", { name: "Stickers" }).tap();
  await expect(panel.getByRole("listitem")).toHaveText([/Raise hand$/, /Be right back$/, /Yes$/, /No$/, /Done$/]);
  await expect.poll(() => panel.boundingBox()).toEqual(size);
  await screenIsFine();
  const last = panel.getByRole("button", { name: "Done" });
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ ratio: 0.99 });
  await screenIsFine();
  await panel.getByRole("button", { name: "Raise hand" }).tap();
  await expect(panel).toHaveCount(0);
  await expect(opener).toBeFocused();
  const sticker = own.getByRole("button", { name: "Remove sticker: Raise hand", exact: true });
  await expect(sticker).toBeInViewport({ ratio: 1 });
  await expect(sticker).toHaveText("✋Raise hand");
  const tile = (await own.boundingBox())!;
  await expect(sticker.getByText("Raise hand", { exact: true })).toBeVisible({ visible: tile.width >= 176 });
  const shown = (await sticker.boundingBox())!;
  expect(shown.x + shown.width).toBeLessThanOrEqual(tile.x + tile.width);
  await expect.poll(() => said.filter(({ type }) => type === "huddle.sticker")).toEqual([{ type: "huddle.sticker", sticker: "hand" }]);
  await screenIsFine();

  // The hang's buttons take taps again. Opened again, Stickers marks the raised hand, which a tap takes off.
  await opened.getByRole("button", { name: "Mute microphone" }).tap();
  await expect(opened.getByRole("button", { name: "Unmute microphone" })).toBeVisible();
  await open();
  await panel.getByRole("tab", { name: "Stickers" }).tap();
  await expect(panel.getByRole("button", { pressed: true })).toHaveText(/Raise hand$/);
  await panel.getByRole("button", { name: "Raise hand" }).tap();
  await expect(sticker).toHaveCount(0);
  expect(said.filter(({ type }) => type === "huddle.sticker").at(-1)).toEqual({ type: "huddle.sticker", sticker: null });

  // Another is taken off by a tap on it, on the person's own tile.
  await open();
  await panel.getByRole("tab", { name: "Stickers" }).tap();
  await panel.getByRole("button", { name: "Done" }).tap();
  const done = own.getByRole("button", { name: "Remove sticker: Done", exact: true });
  await expect(done).toHaveText("✅Done");
  await done.tap();
  await expect(done).toHaveCount(0);
  expect(said.filter(({ type }) => type === "huddle.sticker").slice(-2)).toEqual([
    { type: "huddle.sticker", sticker: "done" },
    { type: "huddle.sticker", sticker: null },
  ]);
});

test("Invite people, with more people to invite than it lists at once, has a search by name, which stays in sight over the phone's keyboard, and Show more people, and fits the phone", async ({ page, room, session, screenIsFine }) => {
  // 45 to invite, which is more than two pages of them.
  const people = Array.from({ length: 45 }, (_, index) => ({ id: `invite-${index + 1}`, name: `Person ${String(index + 1).padStart(2, "0")}` }));
  await listRoomPeople(page, room, [session.user, ...people]);
  const said = await standInHang(page, session.user);
  await openRoomWithHangsOn(page, room);
  await header(page).getByRole("button", { name: "Start hang", exact: true }).tap();
  await page.getByRole("dialog", { name: `Start a hang in ${room.name}` }).getByRole("button", { name: "Start Hang" }).tap();
  const inviting = await openInvitePeople(page);
  const listed = inviting.getByRole("listitem");
  await expect(listed).toHaveCount(20);
  const search = inviting.getByRole("textbox", { name: "Search people" });
  await expect(search).toBeVisible();
  await screenIsFine();

  // Show more people, at the end of the list, which scrolls by itself, lists the next 20 under them,
  // and then the last 5, which leaves no more to show. The focus goes to the first of those, not to
  // the search, so the phone's keyboard stays shut.
  const more = inviting.getByRole("button", { name: "Show more people" });
  await more.scrollIntoViewIfNeeded();
  await screenIsFine();
  await more.tap();
  await expect(listed).toHaveCount(40);
  await expect(listed.nth(20)).toBeInViewport();
  await more.tap();
  await expect(listed).toHaveCount(45);
  await expect(more).toHaveCount(0);
  await expect(inviting.getByRole("checkbox", { name: "Person 41" })).toBeFocused();
  await screenIsFine();

  // With the keyboard open the search is in sight still, and what's typed in it lists who has that in their name, from the top.
  await search.tap();
  await openKeyboard(page);
  await expect(search).toBeFocused();
  await expect(search).toBeInViewport({ ratio: 1 });
  await page.keyboard.type("person 4");
  await expect(listed).toHaveText(["Person 40", "Person 41", "Person 42", "Person 43", "Person 44", "Person 45"]);
  await inviting.getByRole("checkbox", { name: "Person 42" }).tap();
  await expect(inviting.getByRole("status")).toHaveText("1 person selected.");
  await inviting.getByRole("button", { name: "Send Invite" }).tap();
  await expect(inviting).toHaveCount(0);
  await expect.poll(() => invitationsSent(said)).toEqual([{ type: "huddle.invite", userIds: ["invite-42"] }]);
});

test("the screens people share in the hang you're in fit the phone, one large and the other among the hang's tiles, under it or beside it", async ({ page, room, session, participant, screenIsFine }) => {
  const sharing = await Promise.all(["Ada", "Grace"].map(async (name) => (await participant(name)).session.user));
  await standInHangWithScreens(page, session.user, sharing);
  await openRoomWithHangsOn(page, room);
  await header(page).getByRole("button", { name: "Start hang", exact: true }).tap();
  await page.getByRole("dialog", { name: `Start a hang in ${room.name}` }).getByRole("button", { name: "Start Hang" }).tap();
  const opened = page.locator("#hang");
  /** Whether the hang shows the screen it labels `label`, whose picture plays and has a size, which a frame gives it. */
  const shows = (label: string) => opened.getByLabel(label, { exact: true }).evaluate((video: HTMLVideoElement) => !video.paused && video.videoWidth > 0 && video.currentTime > 0);

  // Ada's, who joined first, shows large, all of it on the screen, under whose it is.
  const stage = opened.getByRole("figure");
  await expect(stage).toContainText("Ada's screen");
  await expect.poll(() => shows("Ada's screen"), { timeout: 15_000 }).toBe(true);
  await expect(stage).toBeInViewport({ ratio: 1 });
  // The tiles are under it on a phone held upright, and beside it on one held on its side, clear of one another. Grace's screen is the first of them.
  const list = opened.getByRole("list", { name: "In the hang" });
  const tiles = list.getByRole("listitem");
  await expect(tiles).toHaveCount(4);
  await expect(tiles.first()).toHaveText("Grace's screen");
  await expect(tiles.first()).toBeInViewport({ ratio: 1 });
  const [large, small] = [(await stage.boundingBox())!, (await tiles.first().boundingBox())!];
  const { width, height } = page.viewportSize()!;
  if (width > height) expect(small.x).toBeGreaterThanOrEqual(large.x + large.width);
  else expect(small.y).toBeGreaterThanOrEqual(large.y + large.height);
  expect(await hangTilesKeepClear(list)).toBe(true);
  // A phone has no screen to share, so its hang has no button for one.
  await expect(opened.getByRole("button", { name: "Mute microphone" })).toBeVisible();
  await expect(opened.getByRole("button", { name: /screen$/ })).toHaveCount(0);
  await screenIsFine();

  // A tap on Grace's tile shows hers large, and Ada's takes the tile.
  await tiles.first().getByRole("button", { name: "Show Grace's screen larger" }).tap();
  await expect(stage).toContainText("Grace's screen");
  await expect(tiles.first()).toHaveText("Ada's screen");
  await expect.poll(() => shows("Grace's screen"), { timeout: 15_000 }).toBe(true);
  await screenIsFine();

  // Minimized, the hang's bar says who's sharing, and opened again it shows the screens again.
  await opened.getByRole("button", { name: "Minimize hang" }).tap();
  const bar = page.getByRole("region", { name: `Hang in ${room.name}` });
  await expect(bar).toContainText("Ada and Grace are sharing screens");
  await screenIsFine();
  await bar.getByTitle("Open hang").first().tap();
  await expect.poll(() => shows("Ada's screen"), { timeout: 15_000 }).toBe(true);
  await expect(tiles).toHaveCount(4);
});

test("a hang with more people in it than the phone shows beside a shared screen, or under it, scrolls its tiles by themselves", async ({ page, room, session, participant, screenIsFine }) => {
  const ada = (await participant("Ada")).session.user;
  const others = Array.from({ length: 9 }, (_, index) => ({ id: `someone-${index}`, name: `Someone ${index + 1}` }));
  await standInHangWithScreens(page, session.user, [ada], others);
  await openRoomWithHangsOn(page, room);
  await header(page).getByRole("button", { name: "Start hang", exact: true }).tap();
  await page.getByRole("dialog", { name: `Start a hang in ${room.name}` }).getByRole("button", { name: "Start Hang" }).tap();
  const opened = page.locator("#hang");
  const stage = opened.getByRole("figure");
  await expect(stage).toContainText("Ada's screen");
  const list = opened.getByRole("list", { name: "In the hang" });
  const tiles = list.getByRole("listitem");
  await expect(tiles).toHaveCount(11);

  // The tiles keep their size, clear of one another, so the list has more of them than it shows at once.
  await expect(tiles.first()).toBeInViewport({ ratio: 1 });
  await expect(tiles.last()).not.toBeInViewport({ ratio: 1 });
  expect(await hangTilesKeepClear(list)).toBe(true);
  expect(await list.evaluate((list) => list.scrollHeight > list.clientHeight)).toBe(true);
  await screenIsFine();
  // It scrolls to the last of them, the phone's own person, under the screen or beside it, which stays where it was.
  // All of the tile shows but a part of a pixel, where the list's height isn't a whole number of them.
  const before = (await stage.boundingBox())!;
  await tiles.last().scrollIntoViewIfNeeded();
  await expect(tiles.last()).toBeInViewport({ ratio: 0.99 });
  await expect(tiles.last()).toContainText("(you)");
  // To within a part of a pixel: the screen may be sent smaller meanwhile, in a shape that rounds a little off its own, which the stage takes.
  const after = (await stage.boundingBox())!;
  for (const side of ["x", "y", "width", "height"] as const) expect(after[side], side).toBeCloseTo(before[side], 0);
  await expect(stage).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => scrollY)).toBe(0);
});

test("a room's settings fit the phone with an administrator's Hangs switch, on and off, when it warns of the hang going on, and so do those that tell someone who can't change the room that it has none", async ({ page, request, room, session, screenIsFine }) => {
  await makeAdministrator(request, session);
  await openRoomWithHangsOn(page, room, { startedAt: new Date().toISOString(), userIds: ["someone"] });
  await page.goto(`/rooms/opens/${room.id}/edit`);
  const allow = page.getByRole("switch", { name: "Allow hangs in this room" });
  await expect(allow).toBeChecked();
  await allow.scrollIntoViewIfNeeded();
  await screenIsFine({ denseTargets: [SWITCHES] });
  // Off, what's under the switch runs to two lines or three.
  await allow.tap();
  await expect(allow).toHaveAccessibleDescription("Members can't start or join hangs in this room. Saving ends the hang that's going on.");
  await screenIsFine({ denseTargets: [SWITCHES] });
  // And on again, which leaves nothing to ask about before the page goes.
  await allow.tap();
  await expect(allow).toBeChecked();

  const people = [{ id: session.user.id, name: session.user.name, member: true }];
  await page.route(`**/api/rooms/${room.id}/settings`, (route) => route.fulfill({ json: { room: { ...room, kind: "open", icon: null, huddles: false }, canAdminister: false, canChangeHuddles: false, canChangeChannelMentions: false, people, section: null, sections: [] } satisfies RoomSettings }));
  await page.reload();
  const none = page.getByText("Members can't start or join hangs in this room.", { exact: true });
  await expect(none).toBeVisible();
  await expect(page.getByRole("switch")).toHaveCount(0);
  await none.scrollIntoViewIfNeeded();
  await screenIsFine();
});

test("Hang sounds, on your profile, fit the phone with a switch for each of a hang's sounds, which a tap turns off and saves", async ({ page, room, screenIsFine }) => {
  await openRoomWithHangsOn(page, room);
  await page.goto("/users/me/profile");
  const sounds = page.getByRole("region", { name: "Hang sounds", exact: true });
  const switches = sounds.getByRole("switch");
  await expect(switches).toHaveCount(3);
  await sounds.scrollIntoViewIfNeeded();
  for (const each of await switches.all()) await expect(each).toBeInViewport({ ratio: 1 });
  await screenIsFine({ denseTargets: [SWITCHES] });

  // Off, a switch stays where it was tapped to once Ember has saved it, and the others where they were.
  const music = sounds.getByRole("switch", { name: "Play music when you're the only one in a hang", exact: true });
  const saved = page.waitForResponse((response) => response.request().method() === "PATCH" && new URL(response.url()).pathname === "/api/users/me/huddle-sounds");
  await music.tap();
  expect((await saved).status()).toBe(200);
  await expect(music).not.toBeChecked();
  expect(await switches.evaluateAll((all) => all.map((each) => each.getAttribute("aria-checked")))).toEqual(["false", "true", "true"]);
  await screenIsFine({ denseTargets: [SWITCHES] });
});

/** The Hangs page's lists: the cards of the hangs going on, and the rows of the recent ones that are over. */
const happeningNow = (page: Page) => page.getByRole("region", { name: "Happening now", exact: true }).getByRole("listitem");
const recentHangs = (page: Page) => page.getByRole("region", { name: "Recent hangs", exact: true }).getByRole("listitem");

test("the sidebar's Hangs row, which counts the hangs going on, fits the phone, and so does the Hangs page it opens, with those to join over the recent ones, each of which goes to its thread", async ({ page, request, room, session, participant, screenIsFine }) => {
  // A room's hangs with more people in them than they show the faces of, the first by a name that's one
  // long word, and a DM's with someone whose name is long. The room's first that's over is as wordy as one gets.
  const people = await Promise.all(["Wolfeschlegelsteinhausenbergerdorff", "Grace", "Linus", "Margaret", "Katherine"].map((name) => participant(name)));
  const userIds = people.map((person) => person.session.user.id);
  const admiral = (await participant("Grace Brewster Murray Hopper, Rear Admiral")).session.user;
  const direct = await directWith(request, session, admiral);
  // Its thread is a message's of the room's, which stands in for the hang's.
  const parent = await people[0]!.say("Notes from the hang go here");
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const lastYear = new Date().getFullYear() - 1;
  const over: PastHang[] = [
    { roomId: room.id, messageId: parent.id, startedAt: ago(195), endedAt: ago(130), userIds: [session.user.id, ...userIds], replies: 12 },
    { roomId: direct.id, messageId: "y".repeat(16), startedAt: ago(26 * 60), endedAt: ago(26 * 60 - 1), userIds: [admiral.id, session.user.id], replies: 0 },
    { roomId: room.id, messageId: "x".repeat(16), startedAt: new Date(lastYear, 9, 12, 15, 4).toISOString(), endedAt: new Date(lastYear, 9, 12, 15, 28).toISOString(), userIds: [userIds[0]!, "someone-gone"], replies: 1 },
  ];
  await page.route("**/api/huddles", (route) => route.fulfill({ json: { huddles: over } satisfies PastHangs }));
  await listRoomAndDirect(page, room, direct, { [room.id]: { startedAt: ago(24), userIds }, [direct.id]: { startedAt: ago(3), userIds: [admiral.id] } });
  await openRoom(page, room);

  // The row is over the rooms, in the drawer where there's one, and ends with how many hangs are going on.
  if (hasDrawerLayout(page)) await page.getByRole("button", { name: "Open conversations" }).tap();
  const row = page.getByRole("link", { name: "Hangs, 2 happening now", exact: true });
  await expect(row.getByText("2", { exact: true })).toBeVisible();
  await screenIsFine();
  await row.tap();
  await expect(page).toHaveURL(/\/hangs$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Hangs");
  await expect(page.getByRole("dialog", { name: "Conversations" })).toHaveCount(0);

  // Happening now has the DM's hang, the latest to start, over the room's, each with who's in it, their
  // faces and Join, and Recent hangs the three that are over. Each name keeps its first few letters.
  await expect(happeningNow(page)).toHaveCount(2);
  const [withAdmiral, inTheRoom] = [happeningNow(page).first(), happeningNow(page).last()];
  await expect(withAdmiral).toContainText("Grace is in the hang");
  await expect(inTheRoom).toContainText("Wolfeschlegelsteinhausenbergerdorff, Grace, Linus, and 2 others are in the hang");
  await expect(inTheRoom.locator("img")).toHaveCount(4);
  for (const [card, name] of [[withAdmiral, admiral.name], [inTheRoom, room.name]] as const) expect((await card.getByRole("link", { name, exact: true }).boundingBox())!.width).toBeGreaterThan(40);
  await expect(recentHangs(page)).toHaveCount(3);
  await expect(recentHangs(page).first()).toContainText(/ at \d{1,2}:\d{2}\s[AP]M · 1 hour and 5 minutes · 12 replies/);
  await expect(recentHangs(page).last()).toContainText(`Oct 12, ${lastYear} · 24 minutes · 1 reply`);
  await screenIsFine();

  // Join opens the preview its hang is joined from.
  await inTheRoom.getByRole("button", { name: `Join the hang in ${room.name}`, exact: true }).tap();
  const preview = page.getByRole("dialog", { name: `Join the hang in ${room.name}` });
  await expect(preview.getByRole("button", { name: "Join Hang" })).toBeVisible();
  await preview.getByRole("button", { name: "Cancel", exact: true }).last().tap();
  await expect(preview).toHaveCount(0);

  // A hang that's over goes to its thread, wherever on its row it's tapped.
  await recentHangs(page).first().getByText("12 replies").tap();
  await expect(page).toHaveURL(new RegExp(`/rooms/${room.id}/threads/${parent.id}$`));
  await expect(page.getByRole("complementary", { name: "Thread" }).getByRole("article").first()).toContainText("Notes from the hang go here");
});

test("the Hangs page fits the phone with nothing going on and no hang over yet, which it says", async ({ page, room, screenIsFine }) => {
  await changeTheWorkspace(page, (account) => ({ ...account, huddles: true }), listing([room.id]));
  await page.goto("/hangs");
  await expect(page.getByRole("region", { name: "Recent hangs", exact: true })).toContainText("No hangs yet. A hang shows here once it’s over, if someone else joined it or its thread has a reply.");
  await expect(page.getByRole("region", { name: "Happening now", exact: true })).toHaveCount(0);
  await screenIsFine();
});
