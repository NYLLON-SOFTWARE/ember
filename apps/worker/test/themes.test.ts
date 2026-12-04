import { THEME_REFUSED, type Account, type Bootstrap, type Me, type NewWorkspace, type ThemeChoice, type User, type UserId, type WorkspaceServerFrame } from "@ember/protocol";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, beforeEach, expect, it } from "vitest";
import type { Workspace } from "../src/workspace";
import type { WorkspaceStore } from "../src/workspace-store";
import { api, cookieOf, freshDeploy, openWorkspaceSocket, shown, signIn, workspaceSql, workspaceStub, type Session } from "./support";

// Themes: the workspace's, which an administrator chooses in Custom styles and everyone sees until they
// choose their own, and each person's, which they choose on their profile and keep wherever they sign in.

const ada = { name: "Ada Lovelace", emailAddress: "ada@example.com", password: "analytical engine" };
const grace = { name: "Grace Hopper", emailAddress: "grace@example.com", password: "compiler design" };

/** Sets Ember up with Ada as its administrator, signed in. */
async function setUp(): Promise<Session> {
  const response = await api("/api/first_run", { method: "POST", body: JSON.stringify(ada) });
  expect(response.status).toBe(201);
  return { user: shown(((await response.json()) as NewWorkspace).user), cookie: cookieOf(response) };
}

/** Signs in as Ada from another browser, answering who she is there. */
async function signInAsAda(): Promise<{ session: Session; me: Me }> {
  const response = await api("/api/session", { method: "POST", headers: { "CF-Connecting-IP": "203.0.113.7" }, body: JSON.stringify({ emailAddress: ada.emailAddress, password: ada.password }) });
  expect(response.status).toBe(201);
  const me = ((await response.json()) as { user: Me }).user;
  return { session: { user: shown(me), cookie: cookieOf(response) }, me };
}

/** Grace joins with the join link, setting an email address and password, signed in. */
async function join(): Promise<Session> {
  const [{ join_code: joinCode }] = (await workspaceSql("SELECT join_code FROM accounts")) as [{ join_code: string }];
  const response = await api(`/api/join/${joinCode}`, { method: "POST", body: JSON.stringify(grace) });
  expect(response.status, await response.clone().text()).toBe(201);
  return { user: shown(((await response.json()) as { user: User }).user), cookie: cookieOf(response) };
}

const as = (session?: Session | null): Record<string, string> => (session ? { Cookie: session.cookie } : {});

const bootstrap = async (session?: Session) => (await (await api("/api/bootstrap", { headers: as(session) })).json()) as Bootstrap;

const me = async (session: Session) => ((await (await api("/api/me", { headers: as(session) })).json()) as { user: Me }).user;

/** Changes the workspace as `session`'s person, as Custom styles does. */
const change = (session: Session | null, body: unknown) => api("/api/account", { method: "PATCH", headers: as(session), body: JSON.stringify(body) });

/** Chooses a theme as `session`'s person, as their profile's picker does, or with no session. */
const choose = (session: Session | null, body: unknown) => api("/api/users/me/theme", { method: "PUT", headers: as(session), body: JSON.stringify(body) });

/** The same, answering the theme kept. */
async function chosen(session: Session, theme: ThemeChoice["theme"]): Promise<ThemeChoice["theme"]> {
  const response = await choose(session, { theme });
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as ThemeChoice).theme;
}

const storedSettings = async () => JSON.parse(((await workspaceSql("SELECT settings FROM accounts")) as Array<{ settings: string }>)[0]!.settings) as Record<string, unknown>;

/** The theme `userId` chose, as stored. */
const storedTheme = async (userId: UserId) => ((await workspaceSql("SELECT theme FROM users WHERE id = ?", userId)) as Array<{ theme: string | null }>)[0]!.theme;

const storeOf = (workspace: Workspace) => (workspace as unknown as { store: WorkspaceStore }).store;

beforeEach(freshDeploy);

describe("The workspace's theme", () => {
  it("is Ember's for a workspace set up now, and on the pages before it's set up, until an administrator chooses", async () => {
    expect((await bootstrap()).account.theme).toBe("ember");
    await setUp();
    expect((await bootstrap()).account.theme).toBe("ember");
    expect(await storedSettings()).not.toHaveProperty("ember_theme");
  });

  it.each([
    ["none, as a workspace set up before Ember had themes has", '{"restrict_room_creation_to_administrators":false}'],
    ["one Ember no longer has", '{"ember_theme":"midnight"}'],
    ["settings that don't parse", "not JSON"],
  ])("is Ember's for %s", async (_, stored) => {
    const administrator = await setUp();
    // On Basic first, so that only what's stored can make it Ember's.
    await change(administrator, { theme: "basic" });
    await workspaceSql("UPDATE accounts SET settings = ?", stored);
    // Started afresh, the Workspace has to read the account again.
    await evictDurableObject(workspaceStub());
    expect((await bootstrap()).account.theme).toBe("ember");
    expect((await bootstrap(administrator)).user).not.toHaveProperty("theme");
  });

  it("changes for everyone as an administrator chooses it, and stays chosen", async () => {
    const administrator = await setUp();
    const member = await join();
    const tabs = [await openWorkspaceSocket(administrator), await openWorkspaceSocket(member)];

    const response = await change(administrator, { theme: "dusk" });
    expect(response.status, await response.clone().text()).toBe(200);
    const { account } = (await response.json()) as { account: Account };
    expect(account.theme).toBe("dusk");
    for (const tab of tabs) expect(await tab.next()).toEqual({ type: "account.updated", account } satisfies WorkspaceServerFrame);
    expect(await storedSettings()).toMatchObject({ ember_theme: "dusk" });

    await evictDurableObject(workspaceStub());
    expect((await bootstrap()).account.theme).toBe("dusk");
    // Basic is one to choose, too.
    expect(((await (await change(administrator, { theme: "basic" })).json()) as { account: Account }).account.theme).toBe("basic");
    expect((await bootstrap(member)).account.theme).toBe("basic");
  });

  it("is the administrators' to choose, and one of Ember's", async () => {
    const administrator = await setUp();
    const member = await join();
    const refused = await change(member, { theme: "neon" });
    expect(refused.status).toBe(403);
    for (const theme of ["midnight", "", null, 3, ["ember"]]) {
      const response = await change(administrator, { theme });
      expect(response.status, JSON.stringify(theme)).toBe(422);
      expect(await response.json()).toEqual({ error: THEME_REFUSED });
    }
    expect((await bootstrap()).account.theme).toBe("ember");
  });
});

describe("Someone's own theme", () => {
  it("is the workspace's until they choose one, which nobody else sees", async () => {
    const administrator = await setUp();
    const member = await join();
    expect(await me(member)).not.toHaveProperty("theme");
    expect(await storedTheme(member.user.id)).toBeNull();

    expect(await chosen(member, "lagoon")).toBe("lagoon");
    expect(await me(member)).toMatchObject({ theme: "lagoon" });
    expect((await bootstrap(member)).user).toMatchObject({ theme: "lagoon" });
    expect(await storedTheme(member.user.id)).toBe("lagoon");
    // The workspace's stays as it was, for them and everyone else.
    expect((await bootstrap(member)).account.theme).toBe("ember");
    expect(await me(administrator)).not.toHaveProperty("theme");
  });

  it("holds on every device they sign in on, once the Workspace has started again", async () => {
    const phone = await setUp();
    await chosen(phone, "graphite");

    const laptop = await signInAsAda();
    expect(laptop.me.theme).toBe("graphite");
    await evictDurableObject(workspaceStub());
    expect(await me(laptop.session)).toMatchObject({ theme: "graphite" });
    expect((await openWorkspaceSocket(laptop.session)).welcome).toMatchObject({ type: "welcome", you: { theme: "graphite" } });
  });

  it("tells every tab of theirs which, and nobody else's", async () => {
    const person = await signIn("Grace Hopper");
    const other = await signIn("Ada Lovelace");
    const tabs = [await openWorkspaceSocket(person), await openWorkspaceSocket(person)];
    const othersTab = await openWorkspaceSocket(other);

    await chosen(person, "aurora");
    for (const tab of tabs) expect(await tab.next()).toEqual({ type: "theme.changed", theme: "aurora" } satisfies WorkspaceServerFrame);
    await chosen(person, null);
    for (const tab of tabs) expect(await tab.next()).toEqual({ type: "theme.changed", theme: null } satisfies WorkspaceServerFrame);
    expect(await othersTab.answers()).toBe(true);
  });

  it("goes back to the workspace's with null, leaving it out of who they are", async () => {
    const person = await signIn("Grace Hopper");
    await chosen(person, "sand");
    expect(await chosen(person, null)).toBeNull();
    expect(await me(person)).not.toHaveProperty("theme");
    expect(await storedTheme(person.user.id)).toBeNull();
    // Basic is one to choose, too, which isn't the same as the workspace's.
    expect(await chosen(person, "basic")).toBe("basic");
    expect(await me(person)).toMatchObject({ theme: "basic" });
  });

  it("is read as the workspace's when it's one Ember no longer has", async () => {
    const person = await signIn("Grace Hopper");
    await workspaceSql("UPDATE users SET theme = ? WHERE id = ?", "midnight", person.user.id);
    await evictDurableObject(workspaceStub());
    expect(await me(person)).not.toHaveProperty("theme");
  });

  it("refuses a theme Ember hasn't, and anything but an object, changing nothing", async () => {
    const person = await signIn("Grace Hopper");
    await chosen(person, "moss");
    const tab = await openWorkspaceSocket(person);
    for (const body of [{ theme: "midnight" }, { theme: "" }, { theme: 3 }, {}]) {
      const response = await choose(person, body);
      expect(response.status, JSON.stringify(body)).toBe(422);
      expect(await response.json()).toEqual({ error: THEME_REFUSED });
    }
    for (const body of [null, [], "moss", 0]) {
      const response = await choose(person, body);
      expect(response.status, JSON.stringify(body)).toBe(422);
      expect(await response.json()).toEqual({ error: "Expected a JSON object" });
    }
    expect(await storedTheme(person.user.id)).toBe("moss");
    expect(await tab.answers()).toBe(true);
  });

  it("refuses without a session", async () => {
    const person = await signIn("Grace Hopper");
    expect((await choose(null, { theme: "neon" })).status).toBe(401);
    expect((await choose({ ...person, cookie: person.cookie.replace(/=.*/, "=nonsense") }, { theme: "neon" })).status).toBe(401);
    expect(await storedTheme(person.user.id)).toBeNull();
  });

  it("isn't kept for someone who has deleted their account, nor a choice that reaches the Workspace after", async () => {
    await setUp();
    const member = await join();
    await chosen(member, "deep-sea");

    const deleted = await api("/api/users/me", { method: "DELETE", headers: as(member), body: JSON.stringify({ currentPassword: grace.password }) });
    expect(deleted.status, await deleted.clone().text()).toBe(204);
    expect(await storedTheme(member.user.id)).toBeNull();
    expect((await choose(member, { theme: "neon" })).status).toBe(401);
    // A choice from a session that was still theirs when it was checked.
    expect(await runInDurableObject(workspaceStub(), (workspace: Workspace) => storeOf(workspace).setTheme(member.user.id, "neon"))).toBeUndefined();
    expect(await storedTheme(member.user.id)).toBeNull();
  });
});
