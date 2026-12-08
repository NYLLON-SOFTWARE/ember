import type { Bootstrap, HostInfo } from "@ember/protocol";
import type { Session, StressEmberClient } from "./client.ts";
import { createFakeUserSpecs, createSolidPng, type FakeUserSpec } from "./fixtures.ts";
import { assert, type CheckRunner } from "./stats.ts";

export interface SetupConfig {
  readonly tag: string;
  readonly userCount: number;
  readonly setupPassword?: string;
  readonly adminEmail?: string;
  readonly adminPassword?: string;
  readonly expectVercelHost?: boolean;
  readonly joinConcurrency?: number;
}

export interface ProvisionedUser {
  readonly spec: FakeUserSpec;
  session: Session;
}

export interface SetupContext {
  readonly bootstrap: Bootstrap;
  readonly host: HostInfo | null;
  readonly admin: Session;
  readonly joinCode: string;
  readonly users: ProvisionedUser[];
  /** Extra disposable users dedicated to destructive revocation tests (admin remove + self-delete). */
  readonly disposableUsers: ProvisionedUser[];
}

async function runPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  async function lane(): Promise<void> {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await worker(items[idx]!, idx);
    }
  }
  const lanes = Array.from({ length: Math.min(concurrency, items.length) }, () => lane());
  await Promise.all(lanes);
  return results;
}

export async function runPreflight(
  client: StressEmberClient,
  runner: CheckRunner,
  options: { readonly expectVercelHost?: boolean } = {},
): Promise<{ bootstrap: Bootstrap; host: HostInfo | null }> {
  const expectVercelHost = options.expectVercelHost ?? true;
  let bootstrapData: Bootstrap | null = null;

  await runner.check("Phase 0", "Preflight", "GET /up health probe returns 200", async () => {
    const res = await client.request("/up", { method: "GET", expected: [200] });
    await res.text();
  });

  await runner.check("Phase 0", "Preflight", "GET /api/health confirms Daemon + Redis + Turso ready", async () => {
    const res = await client.request("/api/health", { method: "GET", expected: [200] });
    const text = await res.text();
    return text.slice(0, 80) || "200 OK";
  });

  await runner.check("Phase 0", "Preflight", "GET /api/bootstrap reports valid state & host metadata", async () => {
    bootstrapData = await client.bootstrap();
    assert(
      bootstrapData.setup === "pending" || bootstrapData.setup === "complete",
      `unexpected setup state: ${String(bootstrapData.setup)}`,
    );
    if (expectVercelHost) {
      assert(
        bootstrapData.host?.name === "Vercel",
        `expected bootstrap.host.name === "Vercel", got ${JSON.stringify(bootstrapData.host)}`,
      );
    }
    return `setup=${bootstrapData.setup}, host=${bootstrapData.host?.name ?? "none"}, version=${bootstrapData.version}`;
  });

  await runner.check("Phase 0", "Preflight", "GET / serves SPA with CSP connect-src allowing direct Blob upload", async () => {
    const res = await client.request("/", { method: "GET", expected: [200, 302] });
    const csp = res.headers.get("content-security-policy") ?? "";
    await res.text();
    if (res.status === 200) {
      assert(csp.includes("connect-src"), `missing connect-src in CSP: ${csp}`);
      if (expectVercelHost) {
        const hasBlobOrigin =
          csp.includes("blob.vercel-storage.com") ||
          csp.includes("http://127.0.0.1:") ||
          csp.includes("http://localhost:");
        assert(hasBlobOrigin, `CSP connect-src missing Blob origin: ${csp}`);
      }
      return "CSP connect-src verified";
    }
    return `redirected (${res.status}) to ${res.headers.get("location") ?? "?"}`;
  });

  await runner.check("Phase 0", "Preflight", "Unauthenticated /api/me and /api/sidebar return 401", async () => {
    const meRes = await client.request("/api/me", { method: "GET", expected: [401] });
    await meRes.text();
    const sbRes = await client.request("/api/sidebar", { method: "GET", expected: [401] });
    await sbRes.text();
  });

  if (!bootstrapData) {
    throw new Error("Preflight failed: could not read /api/bootstrap");
  }
  const bs: Bootstrap = bootstrapData;
  return { bootstrap: bs, host: bs.host ?? null };
}

export async function runSetupAndProvisioning(
  client: StressEmberClient,
  runner: CheckRunner,
  preflight: { bootstrap: Bootstrap; host: HostInfo | null },
  config: SetupConfig,
): Promise<SetupContext> {
  const { bootstrap } = preflight;
  let admin: Session | null = null;

  if (bootstrap.setup === "pending") {
    await runner.check("Phase 1", "Bootstrap & Auth", "First-run setup check + admin creation", async () => {
      const headers: Record<string, string> = {};
      if (config.setupPassword) {
        headers["Authorization"] = `Bearer ${encodeURIComponent(config.setupPassword)}`;
      }
      const checkRes = await client.request("/api/first_run/check", {
        method: "POST",
        headers,
        expected: [204],
      });
      await checkRes.text();

      const adminAvatar = {
        name: "admin-avatar.png",
        type: "image/png",
        bytes: createSolidPng(64, 64, 220, 90, 40),
      };
      admin = await client.firstRun(
        {
          name: `Stress Admin (${config.tag})`,
          emailAddress: `${config.tag}.admin@stress.ember.test`,
          password: `EmberAdmin!${config.tag}#99`,
        },
        config.setupPassword,
        adminAvatar,
      );
      assert(admin.user.administrator, "first-run user must be an administrator");
      return `created admin ${admin.user.id}`;
    });
  } else {
    await runner.check("Phase 1", "Bootstrap & Auth", "Sign in as existing workspace administrator", async () => {
      assert(
        config.adminEmail && config.adminPassword,
        "Workspace is already set up — provide EMBER_ADMIN_EMAIL and EMBER_ADMIN_PASSWORD",
      );
      admin = await client.signIn(config.adminEmail, config.adminPassword);
      assert(admin.user.administrator, `signed-in user ${admin.user.name} is not an administrator`);
      return `signed in as ${admin.user.name} (${admin.user.id})`;
    });
  }

  if (!admin) {
    throw new Error("Bootstrap failed: no admin session available");
  }
  const adminSession: Session = admin;

  let joinCode = "";
  await runner.check("Phase 1", "Bootstrap & Auth", "Read join code from GET /api/account", async () => {
    const settings = await client.settings(adminSession);
    assert(settings.canAdminister, "admin should have canAdminister=true");
    assert(typeof settings.joinCode === "string" && settings.joinCode.length > 0, "missing joinCode");
    joinCode = settings.joinCode;
    return `joinCode length=${joinCode.length}`;
  });

  if (!joinCode) {
    throw new Error("Cannot provision fake users without joinCode");
  }

  // Provision main fake cast + 2 disposable users for destructive revocation checks.
  const totalToCreate = Math.max(6, config.userCount) + 2;
  const specs = createFakeUserSpecs(totalToCreate, config.tag);
  let provisioned: ProvisionedUser[] = [];

  await runner.check(
    "Phase 1",
    "Fake Users",
    `Provision ${totalToCreate} fake users with PNG avatars via POST /api/join/:code`,
    async () => {
      const concurrency = config.joinConcurrency ?? 4;
      provisioned = await runPool(specs, concurrency, async (spec) => {
        const session = await client.join(
          joinCode,
          {
            name: spec.name,
            emailAddress: spec.emailAddress,
            password: spec.password,
          },
          spec.avatar,
        );
        return { spec, session };
      });
      assert(provisioned.length === totalToCreate, `expected ${totalToCreate} users, got ${provisioned.length}`);
      return `${provisioned.length} fake users joined cleanly`;
    },
  );

  const users = provisioned.slice(0, provisioned.length - 2);
  const disposableUsers = provisioned.slice(provisioned.length - 2);

  await runner.check(
    "Phase 1",
    "Fake Users",
    "Configure profiles (username, bio, website) and themes across fake cast",
    async () => {
      const sample = users.slice(0, Math.min(10, users.length));
      await runPool(sample, 4, async ({ spec, session }) => {
        await client.json(
          "/api/users/me/profile",
          "PATCH",
          { username: spec.username, bio: spec.bio, website: spec.website },
          { session, expected: [200] },
        );
        await client.json(
          "/api/users/me/theme",
          "PUT",
          { theme: spec.theme },
          { session, expected: [200] },
        );
      });
      return `configured ${sample.length} profiles & themes`;
    },
  );

  // Auth negative checks — stays strictly at <= 2 POST /api/session calls (well under 10/3min limit).
  await runner.check("Phase 1", "Bootstrap & Auth", "Invalid join code returns 404", async () => {
    const res = await client.request("/api/join/invalid-stress-code-0000", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Nobody",
        emailAddress: `${config.tag}.nobody@stress.ember.test`,
        password: "LongEnoughPassword!1",
      }),
      expected: [404],
    });
    await res.text();
  });

  await runner.check("Phase 1", "Bootstrap & Auth", "Wrong password rejected with 401", async () => {
    const target = users[0]!;
    const res = await client.request("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        emailAddress: target.spec.emailAddress,
        password: "DefinitelyWrongPassword!999",
      }),
      expected: [401],
    });
    await res.text();
  });

  await runner.check(
    "Phase 1",
    "Bootstrap & Auth",
    "Sign-out revokes session cookie (401) and re-sign-in issues fresh session (201)",
    async () => {
      const target = users[0]!;
      const oldCookieSession = target.session;
      const outRes = await client.request("/api/session", {
        method: "DELETE",
        session: oldCookieSession,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
        expected: [204],
      });
      await outRes.text();

      const rejected = await client.request("/api/me", {
        method: "GET",
        session: oldCookieSession,
        expected: [401],
      });
      await rejected.text();

      const fresh = await client.signIn(target.spec.emailAddress, target.spec.password);
      assert(fresh.user.id === target.session.user.id, "re-signed-in user id mismatch");
      target.session = fresh;
    },
  );

  return {
    bootstrap,
    host: preflight.host,
    admin: adminSession,
    joinCode,
    users,
    disposableUsers,
  };
}
