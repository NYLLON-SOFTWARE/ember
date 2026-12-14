import {
  CANT_EMAIL_CODES,
  EMAIL_ADDRESS_NEEDED,
  EMAIL_ADDRESS_TOO_LONG,
  EMAILS_PER_ADDRESS,
  MAX_EMAIL_ADDRESS_LENGTH,
  MAX_PASSWORD_LENGTH,
  PASSWORD_RESET_CODE_MINUTES,
  PASSWORD_RESET_CODE_NEEDED,
  PASSWORD_RESET_CODE_TRIES,
  PASSWORD_RESET_CODE_WRONG,
  PASSWORD_RESET_LIMITED,
  PASSWORD_RESETS_LIMITED,
  PASSWORD_RESETS_PER_NETWORK,
  PASSWORD_TOO_LONG,
  PASSWORD_TOO_SHORT,
  TURNSTILE_FAILED,
  type Bootstrap,
  type Me,
  type NewWorkspace,
  type PasswordResetDone,
  type ProfileChanges,
} from "@ember/protocol";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { Env } from "../src/env";
import { verifyPassword } from "../src/passwords";
import { RECOVERY_PATH } from "../src/recovery";
import type { Workspace } from "../src/workspace";
import { api, apiWith, builtPages, cookieOf, countAddressesToEmail, freshDeploy, shown, withWorkspaceEnv, workspaceSql, workspaceStub, type Session } from "./support";

const ada = { name: "Ada Lovelace", emailAddress: "ada@example.com", password: "analytical engine" };
const grace = { name: "Grace Hopper", emailAddress: "grace@example.com", password: "compiler design" };

const FROM = "Ember <ember@example.com>";
/** The keys of a deployment whose members may sign in with Memberful. */
const MEMBERFUL_KEYS = { MEMBERFUL_URL: "https://example.memberful.com/", MEMBERFUL_CLIENT_ID: "ember-client-id", MEMBERFUL_CLIENT_SECRET: "ember-client-secret" };
/** Turnstile's test keys: a site key whose check always passes, and a secret key, which this suite's fake siteverify takes. */
const TURNSTILE_KEYS = { TURNSTILE_SITE_KEY: "1x00000000000000000000AA", TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA" };
/** The token Turnstile's test site keys give the page. */
const TOKEN = "XXXX.DUMMY.TOKEN.XXXX";
/** Sign-in's limit: the passwords, and codes, an IP address may try in 3 minutes. */
const SIGN_IN_ATTEMPTS = 10;
const RECOVERY_TOKEN = "0123456789abcdef".repeat(4);

const as = (session?: Session | null): Record<string, string> => (session ? { Cookie: session.cookie } : {});

/** Changes the workspace as `administrator`, as its settings save it, on a deployment whose bindings differ from this suite's by `changes`. */
async function change(administrator: Session, body: unknown, changes: Partial<Env> = {}): Promise<void> {
  const response = await apiWith(changes, "/api/account", { method: "PATCH", headers: as(administrator), body: JSON.stringify(body) });
  expect(response.status, await response.clone().text()).toBe(200);
}

/** Sets Ember up with Ada as its administrator, signed in, with `emailFrom` as its From address. */
async function setUp({ emailFrom = FROM }: { emailFrom?: string | null } = {}): Promise<Session> {
  const response = await api("/api/first_run", { method: "POST", body: JSON.stringify(ada) });
  expect(response.status).toBe(201);
  const administrator = { user: shown(((await response.json()) as NewWorkspace).user), cookie: cookieOf(response) };
  if (emailFrom !== null) await change(administrator, { emailFrom });
  return administrator;
}

/** Grace joins with the join link, setting a password of her own, signed in. */
async function joinAsGrace(): Promise<Session> {
  const [{ join_code: joinCode }] = (await workspaceSql("SELECT join_code FROM accounts")) as [{ join_code: string }];
  const response = await api(`/api/join/${joinCode}`, { method: "POST", body: JSON.stringify(grace) });
  expect(response.status).toBe(201);
  return { user: shown(((await response.json()) as { user: Me }).user), cookie: cookieOf(response) };
}

let addresses = 0;
/** An IP address of its own for each request, so that no limit is reached unless a test means it to be. */
const nextAddress = () => `198.51.100.${++addresses % 250}`;

/** Signs in with an email address and password, as the sign-in form does. */
const signInWith = (emailAddress: string, password: string, ip = nextAddress()) =>
  api("/api/session", { method: "POST", headers: { "CF-Connecting-IP": ip }, body: JSON.stringify({ emailAddress, password }) });

const bootstrap = async () => (await (await api("/api/bootstrap")).json()) as Bootstrap;

/** Asks for a code to reset the password of whoever has `emailAddress`, as the page's first form does, to a Worker whose bindings differ from this suite's by `changes`. */
const ask = (emailAddress: unknown, { ip = nextAddress(), changes = {}, turnstileToken }: { ip?: string; changes?: Partial<Env>; turnstileToken?: string } = {}) =>
  apiWith(changes, "/api/password_resets", {
    method: "POST",
    headers: { "CF-Connecting-IP": ip },
    body: JSON.stringify({ emailAddress, ...(turnstileToken !== undefined && { turnstileToken }) }),
  });

/** Gives `code` with a new password for whoever has `emailAddress`, as the page's second form does. */
const reset = (emailAddress: unknown, code: unknown, password: unknown = "difference engine", { ip = nextAddress(), session }: { ip?: string; session?: Session } = {}) =>
  api("/api/password_resets", { method: "PUT", headers: { "CF-Connecting-IP": ip, "User-Agent": "Ada's phone", ...as(session) }, body: JSON.stringify({ emailAddress, code, password }) });

/** The answer to a code that doesn't work. */
async function expectWrong(response: Response): Promise<void> {
  expect(response.status).toBe(422);
  expect(await response.json()).toEqual({ error: PASSWORD_RESET_CODE_WRONG, field: "code" });
}

/**
 * Stands in for Cloudflare Email Service's binding, keeping what it's asked to send, and throwing what
 * `refusal` gives, if anything, once `held` lets it answer, if it's given.
 */
function fakeBinding(refusal: () => unknown = () => undefined, held?: Promise<void>) {
  const sent: EmailMessageBuilder[] = [];
  const binding = {
    send: async (message: EmailMessageBuilder) => {
      sent.push(message);
      if (held) await held;
      const refused = refusal();
      if (refused !== undefined) throw refused;
      return { messageId: `<${crypto.randomUUID()}@example.com>` };
    },
  } as unknown as SendEmail;
  return { binding, sent };
}

/** Waits for the codes, alerts, and links that the Workspace is emailing, which it emails once it has answered. */
const emailed = () =>
  runInDurableObject(workspaceStub(), async (instance: Workspace) => {
    const { emailsOnTheirWay } = instance as unknown as { emailsOnTheirWay: Map<string, { last: Promise<unknown> }> };
    await Promise.all(Array.from(emailsOnTheirWay.values(), ({ last }) => last));
  });

/** Runs `run` with the Workspace sending email through a fake binding, answering what it was asked to send once it has sent it. */
async function emailing(run: () => Promise<void>, refusal?: () => unknown): Promise<EmailMessageBuilder[]> {
  const { binding, sent } = fakeBinding(refusal);
  await withWorkspaceEnv({ EMAIL: binding }, async () => {
    await run();
    await emailed();
  });
  return sent;
}

/** Asks for a code for `emailAddress`, which has to be answered as asked, answering the emails Ember sent. */
async function asked(emailAddress: string, options: Parameters<typeof ask>[1] = {}): Promise<EmailMessageBuilder[]> {
  return emailing(async () => {
    const response = await ask(emailAddress, options);
    expect(response.status, await response.clone().text()).toBe(202);
    expect(await response.json()).toEqual({});
  });
}

/** The code in an email, formatted in two groups of four digits. */
const codeIn = (email: EmailMessageBuilder) => /^\s*(\d{4}) (\d{4})\s*$/m.exec(email.text ?? "")!.slice(1).join("");

/** Asks for a code for `emailAddress`, which has an account, answering the code Ember emailed. */
async function codeFor(emailAddress: string): Promise<string> {
  const [email, ...more] = await asked(emailAddress);
  expect(more).toEqual([]);
  return codeIn(email!);
}

/** A code that isn't `code`. */
const otherThan = (code: string) => (code === "00000000" ? "11111111" : "00000000");

const count = async (table: string) => ((await workspaceSql(`SELECT count(*) AS n FROM ${table}`)) as Array<{ n: number }>)[0]!.n;

/**
 * Has the Workspace's database count, from now on, each row that changes where it counts emails and keeps
 * codes, those a change leaves as they were included, answering how to read how many have.
 */
async function countChanges(): Promise<() => Promise<number>> {
  await workspaceSql("CREATE TABLE changes_made (id INTEGER PRIMARY KEY)");
  for (const table of ["email_link_requests", "password_resets"]) {
    for (const change of ["INSERT", "UPDATE", "DELETE"]) {
      await workspaceSql(`CREATE TRIGGER count_${table}_${change} AFTER ${change} ON ${table} BEGIN INSERT INTO changes_made (id) VALUES (NULL); END`);
    }
  }
  return () => count("changes_made");
}

const sessionsOf = async (userId: string) => ((await workspaceSql("SELECT count(*) AS n FROM sessions WHERE user_id = ?", userId)) as Array<{ n: number }>)[0]!.n;
const passwordDigestOf = async (emailAddress: string) =>
  ((await workspaceSql("SELECT password_digest FROM users WHERE email_address = ?", emailAddress)) as Array<{ password_digest: string }>)[0]!.password_digest;

/** A request the fake siteverify was sent. */
interface SentToSiteverify {
  url: string;
  body: unknown;
}

/** Stands in for Turnstile's siteverify, passing each check, and keeping what it's sent. */
function fakeSiteverify() {
  const requests: SentToSiteverify[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    requests.push({ url: request.url, body: await request.json() });
    return Response.json({ success: true });
  });
  return requests;
}

beforeEach(freshDeploy);
afterEach(() => vi.restoreAllMocks());

describe("Reset a forgotten password with an emailed code", () => {
  it("is offered while Ember can send email, from the From address an administrator gave it", async () => {
    expect((await bootstrap()).passwordResetCodes).toBe(false);
    const administrator = await setUp({ emailFrom: null });
    expect((await bootstrap()).passwordResetCodes).toBe(false);
    await change(administrator, { emailFrom: FROM });
    expect((await bootstrap()).passwordResetCodes).toBe(true);
    // Nor without a way to send it, as without the `EMAIL` binding or a Resend API key.
    await withWorkspaceEnv({ EMAIL: undefined }, async () => expect((await bootstrap()).passwordResetCodes).toBe(false));
  });

  describe("the page", () => {
    /** The page as the browser asks for it, with the built app standing in, without following a redirect. */
    const page = (init: RequestInit<IncomingRequestCfProperties> = {}, changes: Partial<Env> = {}) =>
      apiWith({ ASSETS: builtPages, ...changes }, "/passwords/new", { redirect: "manual", ...init });

    it("is the app's, for anyone, signed in or not, which no cache keeps", async () => {
      const administrator = await setUp();
      for (const session of [null, administrator]) {
        const response = await page({ headers: as(session) });
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("page /");
        expect(response.headers.get("Cache-Control")).toBe("no-store");
      }
      expect((await page({ method: "HEAD" })).status).toBe(200);
      expect((await page({ method: "POST" })).status).toBe(404);
    });

    it("lets Turnstile's check load while the deployment has its keys", async () => {
      await setUp();
      const turnstile = "https://challenges.cloudflare.com";
      expect((await page({}, TURNSTILE_KEYS)).headers.get("Content-Security-Policy")).toContain(`; frame-src ${turnstile};`);
      expect((await page()).headers.get("Content-Security-Policy")).not.toContain(turnstile);
    });
  });

  describe("asking for a code", () => {
    it(`emails an address with a password a code that works for ${PASSWORD_RESET_CODE_MINUTES} minutes, from the From address, keeping only its digest`, async () => {
      const administrator = await setUp();
      const [email, ...more] = await asked("ada@example.com");
      expect(more).toEqual([]);
      const code = codeIn(email!);
      expect(code).toMatch(/^[0-9]{8}$/);
      const spaced = `${code.slice(0, 4)} ${code.slice(4)}`;
      expect(email).toEqual({
        from: { name: "Ember", email: "ember@example.com" },
        to: "ada@example.com",
        subject: "Reset your password at Ember",
        text: [
          "Ember — Password reset",
          "",
          "Reset your password",
          "",
          "Enter this one-time code where you asked to reset the password for ada@example.com at Ember, along with a new password:",
          "",
          `    ${spaced}`,
          "",
          `Expires in ${PASSWORD_RESET_CODE_MINUTES} minutes. Please keep this code private and don't share it with anyone.`,
          "",
          "Didn't ask to reset your password? You can safely ignore this email — your password at Ember stays as it is, and please don't share this code with anyone.",
          "",
          "—",
          "Sent to ada@example.com for Ember",
          "ember.test",
          "",
        ].join("\n"),
        html: expect.stringContaining(`>${spaced}</div>`) as unknown,
        headers: { "Auto-Submitted": "auto-generated", "X-Entity-Ref-ID": expect.any(String) as unknown },
      });

      const [row] = (await workspaceSql("SELECT user_id, code_digest, email_address, password_digest, created_at, expires_at, attempts FROM password_resets")) as Array<Record<string, string | number>>;
      expect(row).toMatchObject({ user_id: administrator.user.id, email_address: "ada@example.com", password_digest: await passwordDigestOf("ada@example.com"), attempts: 0 });
      expect(row!.code_digest).not.toContain(code);
      expect(Date.parse(row!.expires_at as string) - Date.parse(row!.created_at as string)).toBe(PASSWORD_RESET_CODE_MINUTES * 60 * 1000);
      expect(await workspaceSql("SELECT email_address, count FROM email_link_requests")).toEqual([{ email_address: "ada@example.com", count: 1 }]);
    });

    it("sends the code under the workspace's name while the From address has none", async () => {
      const administrator = await setUp({ emailFrom: "join@example.com" });
      await change(administrator, { name: "NYLLON" });
      const [email] = await asked("ada@example.com");
      expect(email).toMatchObject({ from: { name: "NYLLON", email: "join@example.com" }, subject: "Reset your password at NYLLON" });
    });

    it("answers the same for an address with no account that signs in with a password, emailing nothing", async () => {
      await setUp();
      await joinAsGrace();
      await workspaceSql("UPDATE users SET status = 1 WHERE email_address = ?", grace.emailAddress);
      const now = new Date().toISOString();
      await workspaceSql("INSERT INTO users (id, name, email_address, role, created_at, updated_at) VALUES ('robot', 'Build Bot', 'bot@example.com', 2, ?, ?)", now, now);
      await workspaceSql("INSERT INTO users (id, name, email_address, password_digest, created_at, updated_at) VALUES ('member', 'Linus', 'linus@example.com', '', ?, ?)", now, now);
      const malformed = '"Your account is locked" <victim@example.net>';
      await workspaceSql(
        "INSERT INTO users (id, name, email_address, password_digest, created_at, updated_at) VALUES ('legacy-bad', 'Legacy', ?, ?, ?, ?)",
        malformed,
        await passwordDigestOf("ada@example.com"),
        now,
        now,
      );

      // Nobody, someone deactivated, a bot, someone without a password or linked external provider, and a legacy malformed address.
      for (const emailAddress of ["nobody@example.com", grace.emailAddress, "bot@example.com", "linus@example.com", malformed]) {
        expect(await asked(emailAddress), emailAddress).toEqual([]);
      }
      expect(await count("password_resets")).toBe(0);
      expect(await count("email_link_requests")).toBe(0);
    });

    it("trims whitespace and matches case-insensitively when unambiguous, emailing the stored address, and refuses ambiguous case collisions", async () => {
      await setUp();
      const [email, ...more] = await asked(" ADA@Example.com ");
      expect(more).toEqual([]);
      expect(email!.to).toBe("ada@example.com");
      expect(email!.text).toContain("reset the password for ada@example.com at Ember");
      const code = codeIn(email!);

      // Step 2 also matches the trimmed uppercase input unambiguously and resets the password.
      expect((await reset(" ADA@Example.com ", code, "difference engine")).status).toBe(201);
      expect((await signInWith("ada@example.com", "difference engine")).status).toBe(201);

      // If two accounts differ only in case, a third casing is ambiguous and emails nobody, while an exact match still works.
      const now = new Date().toISOString();
      const digest = await passwordDigestOf("ada@example.com");
      await workspaceSql(
        "INSERT INTO users (id, name, email_address, password_digest, created_at, updated_at) VALUES ('ada-upper', 'Ada Upper', 'Ada@example.com', ?, ?, ?)",
        digest,
        now,
        now,
      );
      expect(await asked("ADA@EXAMPLE.COM")).toEqual([]);
      const [exactEmail] = await asked("ada@example.com");
      expect(exactEmail!.to).toBe("ada@example.com");
      const exactCode = codeIn(exactEmail!);
      await expectWrong(await reset("ADA@EXAMPLE.COM", exactCode, "another password"));
      expect((await reset("ada@example.com", exactCode, "another password")).status).toBe(201);
    });

    it("emails a link-free sign-in notice for a passwordless user linked to Memberful or SSO, counting against the hourly limit", async () => {
      const administrator = await setUp();
      const ssoKeys = { SSO_ISSUER: "https://idp.example.com", SSO_CLIENT_ID: "ember-sso", SSO_CLIENT_SECRET: "sso-secret" };
      await change(administrator, { settings: { memberfulJoin: true, ssoJoin: true } }, { ...MEMBERFUL_KEYS, ...ssoKeys });
      const now = new Date().toISOString();
      await workspaceSql("INSERT INTO users (id, name, email_address, password_digest, created_at, updated_at) VALUES ('member-only', 'Katherine', 'katherine@example.com', '', ?, ?)", now, now);
      await workspaceSql(
        "INSERT INTO identities (issuer, subject, user_id, created_at, updated_at) VALUES (?, 'sub-1', 'member-only', ?, ?)",
        "https://example.memberful.com",
        now,
        now,
      );

      const sent = await asked("KATHERINE@example.com", { changes: { ...MEMBERFUL_KEYS, ...ssoKeys } });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        to: "katherine@example.com",
        subject: "How to sign in to Ember",
        headers: { "Auto-Submitted": "auto-generated", "X-Entity-Ref-ID": expect.any(String) as unknown },
      });
      expect(sent[0]!.html).not.toMatch(/<a\b/i);
      expect(sent[0]!.text).toContain("signs in with Memberful rather than a password.");
      expect(await count("password_resets")).toBe(0);
      expect(await workspaceSql("SELECT email_address, count FROM email_link_requests")).toEqual([{ email_address: "katherine@example.com", count: 1 }]);
    });

    it("answers before it emails the code, so how soon it answers says nothing of who has an account", async () => {
      await setUp();
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const sent: EmailMessageBuilder[] = [];
      const binding = {
        send: async (message: EmailMessageBuilder) => {
          sent.push(message);
          await held;
          return { messageId: `<${crypto.randomUUID()}@example.com>` };
        },
      } as unknown as SendEmail;
      await withWorkspaceEnv({ EMAIL: binding }, async () => {
        expect((await ask("ada@example.com")).status).toBe(202);
        expect(await count("password_resets")).toBe(0);
        release();
        await emailed();
      });
      expect(sent).toHaveLength(1);
      expect(await count("password_resets")).toBe(1);
    });

    it("changes as much of what's stored before it answers, whoever has the address, leaving every count as it was", async () => {
      await setUp();
      const changes = await countChanges();
      let release!: () => void;
      const { binding, sent } = fakeBinding(undefined, new Promise<void>((resolve) => (release = resolve)));
      await withWorkspaceEnv({ EMAIL: binding }, async () => {
        // While Ada's first code is being sent, her next waits its turn, so it counts no email before it's answered.
        expect((await ask("ada@example.com")).status).toBe(202);
        await vi.waitFor(() => expect(sent).toHaveLength(1));
        const counts = await workspaceSql("SELECT email_address, counted_since, count FROM email_link_requests");
        const changed: number[] = [];
        for (const emailAddress of ["nobody@example.com", "ada@example.com"]) {
          const before = await changes();
          expect((await ask(emailAddress)).status).toBe(202);
          changed.push((await changes()) - before);
          expect(await workspaceSql("SELECT email_address, counted_since, count FROM email_link_requests"), emailAddress).toEqual(counts);
        }
        expect(changed[0]).toBeGreaterThan(0);
        expect(changed[1]).toBe(changed[0]);
        release();
        await emailed();
      });
      expect(sent).toHaveLength(2);
    });

    it("replaces the code sent before, so only the newest works", async () => {
      await setUp();
      const first = await codeFor("ada@example.com");
      const second = await codeFor("ada@example.com");
      await expectWrong(await reset("ada@example.com", first === second ? otherThan(second) : first));
      expect(await count("password_resets")).toBe(1);
      expect((await reset("ada@example.com", second)).status).toBe(201);
    });

    it(`emails an address at most ${EMAILS_PER_ADDRESS} times an hour, whoever asks, counting links to join with it`, async () => {
      const administrator = await setUp();
      // Asking to join with Ada's address at the email domains emails her where to sign in.
      await change(administrator, { emailDomains: ["example.com"], settings: { emailDomainSignUp: true } });
      const workspace = await countAddressesToEmail();
      onTestFinished(workspace.stop);
      const joining = await emailing(async () => {
        const response = await api("/api/email_links", { method: "POST", headers: { "CF-Connecting-IP": nextAddress() }, body: JSON.stringify({ emailAddress: "ada@example.com" }) });
        expect(response.status).toBe(202);
        // The Worker tells the Workspace the address once it has answered, without waiting for it.
        await workspace.told(1);
      });
      expect(joining).toMatchObject([{ subject: "You already have an account at Ember" }]);

      const sent: EmailMessageBuilder[] = [];
      for (let n = 1; n <= EMAILS_PER_ADDRESS; n++) sent.push(...(await asked("ada@example.com")));
      expect(sent).toHaveLength(EMAILS_PER_ADDRESS - 1);
      expect(await workspaceSql("SELECT count FROM email_link_requests")).toEqual([{ count: EMAILS_PER_ADDRESS }]);
      expect((await reset("ada@example.com", codeIn(sent.at(-1)!))).status).toBe(201);
    });

    it("counts no email the provider refuses, which keeps no code, leaving the one sent before working", async () => {
      await setUp();
      const code = await codeFor("ada@example.com");
      const refused = await emailing(
        async () => expect((await ask("ada@example.com")).status).toBe(202),
        () => new Error("the provider is down"),
      );
      expect(refused).toHaveLength(1);
      expect(await workspaceSql("SELECT count FROM email_link_requests")).toEqual([{ count: 1 }]);
      expect((await reset("ada@example.com", code)).status).toBe(201);
    });

    it("queues per address bounded to the hourly limit without stalling another user's reset code", async () => {
      await setUp();
      await joinAsGrace();
      let releaseAda!: () => void;
      const heldAda = new Promise<void>((resolve) => (releaseAda = resolve));
      const sent: EmailMessageBuilder[] = [];
      const binding = {
        send: async (message: EmailMessageBuilder) => {
          sent.push(message);
          if (message.to === "ada@example.com") {
            await heldAda;
            throw new Error("the provider is slow for Ada");
          }
          return { messageId: `<${crypto.randomUUID()}@example.com>` };
        },
      } as unknown as SendEmail;

      await withWorkspaceEnv({ EMAIL: binding }, async () => {
        for (let n = 1; n <= EMAILS_PER_ADDRESS + 2; n++) expect((await ask(n % 2 ? "ada@example.com" : "ADA@example.com")).status).toBe(202);
        await vi.waitFor(() => expect(sent).toHaveLength(1));
        expect(
          await runInDurableObject(
            workspaceStub(),
            (instance: Workspace) => (instance as unknown as { emailsOnTheirWay: Map<string, { asked: number }> }).emailsOnTheirWay.get("ada@example.com")?.asked,
          ),
        ).toBe(EMAILS_PER_ADDRESS);

        // Grace's reset code is emailed right away without waiting for Ada's slow send.
        expect((await ask(grace.emailAddress)).status).toBe(202);
        await vi.waitFor(() => expect(sent.map(({ to }) => to)).toEqual(["ada@example.com", grace.emailAddress]));

        releaseAda();
        await emailed();
      });

      expect(sent.filter(({ to }) => to === "ada@example.com")).toHaveLength(EMAILS_PER_ADDRESS);
      expect(await workspaceSql("SELECT email_address, count FROM email_link_requests ORDER BY email_address")).toEqual([
        { email_address: "ada@example.com", count: 0 },
        { email_address: grace.emailAddress, count: 1 },
      ]);
      // Once Ada's queue drains, she can ask again.
      expect(await asked("ada@example.com")).toHaveLength(1);
    });

    it(`lets a network ask ${PASSWORD_RESETS_PER_NETWORK} times an hour until the deployment has Turnstile's keys, then asks Turnstile instead`, async () => {
      await setUp();
      await emailing(async () => {
        for (let n = 1; n <= PASSWORD_RESETS_PER_NETWORK; n++) expect((await ask(`person${n}@example.com`, { ip: "203.0.113.50" })).status).toBe(202);
        const limited = await ask("ada@example.com", { ip: "203.0.113.50" });
        expect(limited.status).toBe(429);
        expect(await limited.json()).toEqual({ error: PASSWORD_RESETS_LIMITED });
        expect((await ask("ada@example.com", { ip: "203.0.113.51" })).status).toBe(202);
        // An IPv6 network is a /64, whichever of its addresses asks.
        for (let n = 1; n <= PASSWORD_RESETS_PER_NETWORK; n++) expect((await ask(`someone${n}@example.com`, { ip: `2001:db8:1:2::${n.toString(16)}` })).status).toBe(202);
        expect((await ask("someone@example.com", { ip: "2001:db8:1:2:ffff::1" })).status).toBe(429);
        expect((await ask("someone@example.com", { ip: "2001:db8:1:3::1" })).status).toBe(202);

        const checks = fakeSiteverify();
        const unchecked = await ask("ada@example.com", { ip: "203.0.113.50", changes: TURNSTILE_KEYS });
        expect(unchecked.status).toBe(422);
        expect(await unchecked.json()).toEqual({ error: TURNSTILE_FAILED, field: "turnstile" });
        expect((await ask("ada@example.com", { ip: "203.0.113.50", changes: TURNSTILE_KEYS, turnstileToken: TOKEN })).status).toBe(202);
        expect(checks).toEqual([{ url: "https://challenges.cloudflare.com/turnstile/v0/siteverify", body: { secret: TURNSTILE_KEYS.TURNSTILE_SECRET_KEY, response: TOKEN, remoteip: "203.0.113.50" } }]);
      });
    });

    it("says so while Ember can't send email", async () => {
      const administrator = await setUp();
      await withWorkspaceEnv({ EMAIL: undefined }, async () => {
        const unsendable = await ask("ada@example.com");
        expect(unsendable.status).toBe(503);
        expect(await unsendable.json()).toEqual({ error: CANT_EMAIL_CODES });
      });

      const sent = await emailing(async () => {
        await change(administrator, { emailFrom: null });
        expect((await ask("ada@example.com")).status).toBe(503);
      });
      expect(sent).toEqual([]);
    });

    it.each([
      ["no address", "", EMAIL_ADDRESS_NEEDED],
      ["what isn't text", 42, EMAIL_ADDRESS_NEEDED],
      ["an address longer than any account's", `${"a".repeat(MAX_EMAIL_ADDRESS_LENGTH)}@example.com`, EMAIL_ADDRESS_TOO_LONG],
    ])("refuses %s on its field", async (_, emailAddress, error) => {
      await setUp();
      const response = await ask(emailAddress);
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({ error, field: "emailAddress" });
    });
  });

  describe("choosing a new password with the code", () => {
    it("gives the account the new password, ending all its sessions, signs this browser in as them, emails a notice, and spends the code", async () => {
      const administrator = await setUp();
      const phone = await signInWith(ada.emailAddress, ada.password);
      expect(phone.status).toBe(201);
      const code = await codeFor("ada@example.com");

      let response!: Response;
      const notices = await emailing(async () => {
        response = await reset("ada@example.com", code);
      });
      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ user: { id: administrator.user.id, name: ada.name, administrator: true } } satisfies PasswordResetDone);
      const cookie = cookieOf(response);
      expect((await api("/api/me", { headers: { Cookie: cookie } })).status).toBe(200);
      for (const ended of [administrator.cookie, cookieOf(phone)]) expect((await api("/api/me", { headers: { Cookie: ended } })).status).toBe(401);
      expect(await sessionsOf(administrator.user.id)).toBe(1);
      expect(await verifyPassword("difference engine", await passwordDigestOf("ada@example.com"))).toBe(true);
      expect((await signInWith(ada.emailAddress, ada.password)).status).toBe(401);
      expect((await signInWith(ada.emailAddress, "difference engine")).status).toBe(201);

      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        from: { name: "Ember", email: "ember@example.com" },
        to: "ada@example.com",
        subject: "Your password at Ember was changed",
        headers: { "Auto-Submitted": "auto-generated", "X-Entity-Ref-ID": expect.any(String) as unknown },
      });
      expect(notices[0]!.html).not.toMatch(/<a\b/i);
      expect(notices[0]!.text).toContain("The password for ada@example.com at Ember was just changed, and your other sessions were signed out.");
      expect(notices[0]!.text).toContain("Didn't change your password? Reset it right away on the sign-in page at Ember, or contact a workspace administrator.");

      expect(await count("password_resets")).toBe(0);
      await expectWrong(await reset("ada@example.com", code, "another password"));
    });

    it("keeps the code working when the new password can't be saved", async () => {
      await setUp();
      const code = await codeFor("ada@example.com");
      // Make the storage refuse to change passwords.
      await workspaceSql("CREATE TRIGGER refuse_passwords BEFORE UPDATE OF password_digest ON users BEGIN SELECT RAISE(ABORT, 'refused'); END");
      expect((await reset("ada@example.com", code)).status).toBe(500);
      expect(await count("password_resets")).toBe(1);

      await workspaceSql("DROP TRIGGER refuse_passwords");
      expect((await reset("ada@example.com", code)).status).toBe(201);
      expect((await signInWith(ada.emailAddress, "difference engine")).status).toBe(201);
    });

    it("takes a code typed in groups, or in full-width digits", async () => {
      await setUp();
      const code = await codeFor("ada@example.com");
      const fullWidth = [...code].map((digit) => String.fromCharCode(0xff10 + Number(digit))).join("");
      expect((await reset("ada@example.com", ` ${fullWidth.slice(0, 4)}-${fullWidth.slice(4)} `)).status).toBe(201);
      const next = await codeFor("ada@example.com");
      expect((await reset("ada@example.com", `${next.slice(0, 4)} ${next.slice(4)}`, "another password")).status).toBe(201);
    });

    it("says the same of a code that doesn't work whether or not anyone has the address", async () => {
      await setUp();
      await joinAsGrace();
      const code = await codeFor("ada@example.com");
      for (const [emailAddress, tried] of [
        ["nobody@example.com", code],
        [grace.emailAddress, code],
        ["ada@example.com", otherThan(code)],
      ]) {
        await expectWrong(await reset(emailAddress, tried));
      }
      expect((await reset("ada@example.com", code)).status).toBe(201);
    });

    it("changes what's stored before it answers, whether or not a code works for the address", async () => {
      await setUp();
      await joinAsGrace();
      const code = await codeFor("ada@example.com");
      const changes = await countChanges();
      // Nobody, someone without a code, and someone with one, which alone counts the try.
      for (const emailAddress of ["nobody@example.com", grace.emailAddress, "ada@example.com"]) {
        const before = await changes();
        await expectWrong(await reset(emailAddress, otherThan(code)));
        expect((await changes()) - before, emailAddress).toBeGreaterThan(0);
      }
      expect(await workspaceSql("SELECT attempts FROM password_resets")).toEqual([{ attempts: 1 }]);
      expect(await workspaceSql("SELECT email_address, count FROM email_link_requests")).toEqual([{ email_address: "ada@example.com", count: 1 }]);
    });

    it(`takes ${PASSWORD_RESET_CODE_TRIES} tries, the last of which can be right, then stops working`, async () => {
      await setUp();
      const code = await codeFor("ada@example.com");
      for (let n = 1; n < PASSWORD_RESET_CODE_TRIES; n++) await expectWrong(await reset("ada@example.com", otherThan(code)));
      expect((await reset("ada@example.com", code)).status).toBe(201);

      const next = await codeFor("ada@example.com");
      for (let n = 1; n <= PASSWORD_RESET_CODE_TRIES; n++) await expectWrong(await reset("ada@example.com", otherThan(next), "another password"));
      await expectWrong(await reset("ada@example.com", next, "another password"));
      expect(await workspaceSql("SELECT attempts FROM password_resets")).toEqual([{ attempts: PASSWORD_RESET_CODE_TRIES }]);
      expect((await signInWith(ada.emailAddress, "difference engine")).status).toBe(201);
    });

    it(`stops working after ${PASSWORD_RESET_CODE_MINUTES} minutes, and is forgotten once another code is kept`, async () => {
      await setUp();
      await joinAsGrace();
      const code = await codeFor("ada@example.com");
      await workspaceSql("UPDATE password_resets SET expires_at = ?", new Date(Date.now() - 1000).toISOString());
      await expectWrong(await reset("ada@example.com", code));

      await codeFor(grace.emailAddress);
      expect(await workspaceSql("SELECT email_address FROM password_resets")).toEqual([{ email_address: grace.emailAddress }]);
    });

    it("counts each try against sign-in's limit, before anything is checked", async () => {
      await setUp();
      const code = await codeFor("ada@example.com");
      const ip = "203.0.113.60";
      for (let n = 1; n <= SIGN_IN_ATTEMPTS; n++) await expectWrong(await reset("nobody@example.com", "12345678", "difference engine", { ip }));
      const limited = await reset("ada@example.com", code, "difference engine", { ip });
      expect(limited.status).toBe(429);
      expect(await limited.json()).toEqual({ error: PASSWORD_RESET_LIMITED });
      expect((await signInWith(ada.emailAddress, ada.password, ip)).status).toBe(429);

      // Elsewhere, the code works, untried.
      expect(await workspaceSql("SELECT attempts FROM password_resets")).toEqual([{ attempts: 0 }]);
      expect((await reset("ada@example.com", code)).status).toBe(201);
    });

    it("refuses a code that can't be one, and a password Ember won't take, on their fields, trying nothing", async () => {
      await setUp();
      const code = await codeFor("ada@example.com");
      const refusals: Array<[code: string, password: string, answer: unknown]> = [
        ["1234567", "difference engine", { error: PASSWORD_RESET_CODE_NEEDED, field: "code" }],
        ["1234567a", "difference engine", { error: PASSWORD_RESET_CODE_NEEDED, field: "code" }],
        ["123456789", "difference engine", { error: PASSWORD_RESET_CODE_NEEDED, field: "code" }],
        [code, "short", { error: PASSWORD_TOO_SHORT, field: "password" }],
        [code, "x".repeat(MAX_PASSWORD_LENGTH + 1), { error: PASSWORD_TOO_LONG, field: "password" }],
      ];
      for (const [tried, password, answer] of refusals) {
        const response = await reset("ada@example.com", tried, password);
        expect(response.status, `${tried} ${password}`).toBe(422);
        expect(await response.json()).toEqual(answer);
      }
      for (const body of ["not JSON", "[]", JSON.stringify({ emailAddress: "ada@example.com", code }), JSON.stringify({ emailAddress: 42, code, password: "difference engine" })]) {
        const response = await api("/api/password_resets", { method: "PUT", headers: { "CF-Connecting-IP": nextAddress() }, body });
        expect(response.status, body).toBe(400);
      }
      expect(await workspaceSql("SELECT attempts FROM password_resets")).toEqual([{ attempts: 0 }]);
    });

    it("stops working and is deleted once the account's password changes", async () => {
      const administrator = await setUp();
      /** Changes Ada's profile, which has to work. */
      const save = async (changes: ProfileChanges) =>
        expect((await api("/api/users/me/profile", { method: "PATCH", headers: as(administrator), body: JSON.stringify({ ...changes, currentPassword: ada.password }) })).status).toBe(200);

      const beforeNewPassword = await codeFor("ada@example.com");
      await save({ password: "a password of her own" });
      expect(await count("password_resets")).toBe(0);
      await expectWrong(await reset("ada@example.com", beforeNewPassword));
      // The recovery script's reset ends a code too.
      const beforeRecovery = await codeFor("ada@example.com");
      const recovered = await apiWith({ EMBER_RECOVERY_TOKEN: RECOVERY_TOKEN }, RECOVERY_PATH, {
        method: "POST",
        headers: { Authorization: `Bearer ${RECOVERY_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ emailAddress: "ada@example.com", password: ada.password }),
      });
      expect(recovered.status).toBe(200);
      expect(await count("password_resets")).toBe(0);
      await expectWrong(await reset("ada@example.com", beforeRecovery));
    });

    it("is deleted when an account is deactivated or banned, and unbanning does not revive it", async () => {
      const administrator = await setUp();
      const member = await joinAsGrace();

      const beforeBan = await codeFor(grace.emailAddress);
      expect((await api(`/api/users/${member.user.id}/ban`, { method: "POST", headers: as(administrator) })).status).toBe(200);
      expect(await count("password_resets")).toBe(0);
      expect((await api(`/api/users/${member.user.id}/ban`, { method: "DELETE", headers: as(administrator) })).status).toBe(200);
      await expectWrong(await reset(grace.emailAddress, beforeBan));

      const beforeRemoval = await codeFor(grace.emailAddress);
      expect((await api(`/api/account/users/${member.user.id}`, { method: "DELETE", headers: as(administrator) })).status).toBe(200);
      expect(await count("password_resets")).toBe(0);
      await expectWrong(await reset(grace.emailAddress, beforeRemoval));
    });

    it("discards queued and in-flight reset requests when the password changes before they finish", async () => {
      const administrator = await setUp();
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const sent: EmailMessageBuilder[] = [];
      const binding = {
        send: async (message: EmailMessageBuilder) => {
          sent.push(message);
          if (sent.length === 1) await held;
          return { messageId: `<${crypto.randomUUID()}@example.com>` };
        },
      } as unknown as SendEmail;

      await withWorkspaceEnv({ EMAIL: binding }, async () => {
        expect((await ask("ada@example.com")).status).toBe(202);
        await vi.waitFor(() => expect(sent).toHaveLength(1));
        expect((await ask("ada@example.com")).status).toBe(202);

        const changed = await api("/api/users/me/profile", {
          method: "PATCH",
          headers: as(administrator),
          body: JSON.stringify({ password: "a password of her own", currentPassword: ada.password }),
        });
        expect(changed.status).toBe(200);

        release();
        await emailed();
      });

      expect(sent.map(({ subject }) => subject)).toEqual(["Reset your password at Ember", "Your password at Ember was changed"]);
      expect(await count("password_resets")).toBe(0);
      await expectWrong(await reset("ada@example.com", codeIn(sent[0]!)));
    });

    it("saves no code if the account is banned (or banned and unbanned) while the provider is sending it", async () => {
      const administrator = await setUp();
      const member = await joinAsGrace();

      // Case 1: banned while the provider is paused, then unbanned after it finishes.
      let releaseFirst!: () => void;
      const heldFirst = new Promise<void>((resolve) => (releaseFirst = resolve));
      const firstSent: EmailMessageBuilder[] = [];
      const firstBinding = {
        send: async (message: EmailMessageBuilder) => {
          firstSent.push(message);
          await heldFirst;
          return { messageId: `<${crypto.randomUUID()}@example.com>` };
        },
      } as unknown as SendEmail;

      await withWorkspaceEnv({ EMAIL: firstBinding }, async () => {
        expect((await ask(grace.emailAddress)).status).toBe(202);
        await vi.waitFor(() => expect(firstSent).toHaveLength(1));
        expect((await api(`/api/users/${member.user.id}/ban`, { method: "POST", headers: as(administrator) })).status).toBe(200);
        releaseFirst();
        await emailed();
      });
      expect(await count("password_resets")).toBe(0);
      expect((await api(`/api/users/${member.user.id}/ban`, { method: "DELETE", headers: as(administrator) })).status).toBe(200);
      await expectWrong(await reset(grace.emailAddress, codeIn(firstSent[0]!)));

      // Case 2: banned and unbanned before the provider finishes sending.
      let releaseSecond!: () => void;
      const heldSecond = new Promise<void>((resolve) => (releaseSecond = resolve));
      const secondSent: EmailMessageBuilder[] = [];
      const secondBinding = {
        send: async (message: EmailMessageBuilder) => {
          secondSent.push(message);
          await heldSecond;
          return { messageId: `<${crypto.randomUUID()}@example.com>` };
        },
      } as unknown as SendEmail;

      await withWorkspaceEnv({ EMAIL: secondBinding }, async () => {
        expect((await ask(grace.emailAddress)).status).toBe(202);
        await vi.waitFor(() => expect(secondSent).toHaveLength(1));
        expect((await api(`/api/users/${member.user.id}/ban`, { method: "POST", headers: as(administrator) })).status).toBe(200);
        expect((await api(`/api/users/${member.user.id}/ban`, { method: "DELETE", headers: as(administrator) })).status).toBe(200);
        releaseSecond();
        await emailed();
      });
      expect(await count("password_resets")).toBe(0);
      await expectWrong(await reset(grace.emailAddress, codeIn(secondSent[0]!)));
    });

    it("stops working once the account's email address changes, for either address", async () => {
      const administrator = await setUp();
      const code = await codeFor("ada@example.com");
      const moved = await api("/api/users/me/profile", { method: "PATCH", headers: as(administrator), body: JSON.stringify({ emailAddress: "ada@lovelace.example", currentPassword: ada.password }) });
      expect(moved.status).toBe(200);
      await expectWrong(await reset("ada@example.com", code));
      await expectWrong(await reset("ada@lovelace.example", code));
    });

    it("signs in nobody who signs in with Memberful while it's members only, though their password changes, answering the stored address", async () => {
      const administrator = await setUp();
      const member = await joinAsGrace();
      await change(administrator, { settings: { memberfulSignIn: true } }, MEMBERFUL_KEYS);
      const code = await codeFor(grace.emailAddress);

      const response = await reset(grace.emailAddress.toUpperCase(), code);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ user: null, emailAddress: grace.emailAddress } satisfies PasswordResetDone);
      expect(response.headers.get("Set-Cookie")).toBeNull();
      expect(await sessionsOf(member.user.id)).toBe(0);
      expect(await verifyPassword("difference engine", await passwordDigestOf(grace.emailAddress))).toBe(true);
    });
  });
});
