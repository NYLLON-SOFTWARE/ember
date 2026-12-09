import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { HostInfo, NewWorkspace, ReleaseCheck } from "@ember/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostContext, hostDashboardUrl } from "@/hooks/use-host";
import { SetupPage } from "./setup-page";
import { CustomDomainSettings } from "./workspace/custom-domain-settings";
import { EmailSettings } from "./workspace/email-settings";
import { EmberVersion } from "./workspace/ember-version";
import { MemberfulSettings } from "./workspace/memberful-settings";

vi.mock("@/lib/api", async (actual) => {
  const real = await actual<typeof import("@/lib/api")>();
  return {
    ...real,
    setUpWorkspace: vi.fn(),
    checkCustomDomain: vi.fn(),
    lookUpCustomDomain: vi.fn(),
  };
});

import { checkCustomDomain, lookUpCustomDomain, setUpWorkspace } from "@/lib/api";

const CUSTOM_HOST: HostInfo = {
  name: "Example Cloud",
  secretsLocation: "in Example Cloud's Environment Variables settings",
  huddlesOnboarding: false,
  customDomainSteps: "generic",
  nativeEmail: false,
  dashboardUrl: "https://cloud.example.com/project",
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("hostDashboardUrl", () => {
  it("accepts only https URLs", () => {
    expect(hostDashboardUrl(CUSTOM_HOST)).toBe("https://cloud.example.com/project");
    expect(hostDashboardUrl({ dashboardUrl: "javascript:alert(1)" })).toBeNull();
    expect(hostDashboardUrl({ dashboardUrl: "http://insecure.example.com" })).toBeNull();
    expect(hostDashboardUrl({ dashboardUrl: "not-a-url" })).toBeNull();
    expect(hostDashboardUrl(undefined)).toBeNull();
  });
});

describe("Host-aware copy on non-Cloudflare deployments", () => {
  it("uses custom secretsLocation and skips Hangs onboarding in SetupPage", async () => {
    const user = userEvent.setup();
    render(
      <HostContext value={CUSTOM_HOST}>
        <SetupPage placeholders={{ name: "Ada", emailAddress: "ada@example.com" }} access="closed" onSetUp={() => {}} />
      </HostContext>,
    );
    expect(screen.getByText(/Example Cloud's Environment Variables settings/)).toBeInTheDocument();
    expect(screen.queryByText(/Cloudflare/)).not.toBeInTheDocument();

    cleanup();
    const created: NewWorkspace = {
      user: { id: "u1", name: "Ada", administrator: true },
      room: { id: "r1", kind: "open", name: "general", icon: null },
    };
    vi.mocked(setUpWorkspace).mockResolvedValueOnce(created);
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ email: { provider: null, from: null, cloudflare: false, resendKey: null } }),
    );
    const onSetUp = vi.fn();

    render(
      <HostContext value={CUSTOM_HOST}>
        <SetupPage placeholders={{ name: "Ada", emailAddress: "ada@example.com" }} access="open" onSetUp={onSetUp} />
      </HostContext>,
    );
    await user.type(screen.getByLabelText("Name"), "Ada");
    await user.type(screen.getByLabelText("Email address"), "ada@example.com");
    await user.type(screen.getByLabelText("Password"), "analytical engine");
    await user.click(screen.getByRole("button", { name: /Continue/i }));

    expect(await screen.findByRole("heading", { level: 1, name: "Would you like to set up email?" })).toBeInTheDocument();
    expect(screen.queryByText(/Cloudflare/i)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Not now" }));

    await waitFor(() => expect(onSetUp).toHaveBeenCalledWith(created));
    expect(screen.queryByText(/Set up hangs/i)).not.toBeInTheDocument();
  });

  it("hides the Cloudflare Email Service chooser in EmailSettings when nativeEmail is false", () => {
    render(
      <HostContext value={CUSTOM_HOST}>
        <EmailSettings
          email={{ provider: null, from: null, cloudflare: false, resendKey: null }}
          askForAccount={() => () => {}}
          onEmailChanged={() => {}}
          onFromSaved={() => {}}
          onSaved={() => {}}
          onFailed={() => {}}
        />
      </HostContext>,
    );
    expect(screen.getByLabelText("API key")).toBeInTheDocument();
    expect(screen.queryByText(/Cloudflare Email Service/)).not.toBeInTheDocument();
  });

  it("uses generic GitHub update wording in EmberVersion when host metadata is present", () => {
    const check: ReleaseCheck = {
      release: "0.7.0",
      beta: false,
      newest: {
        release: "0.8.0",
        version: "0.8.0",
        newer: true,
        notes: "https://github.com/NYLLON-SOFTWARE/ember/releases/tag/v0.8.0",
      },
      newestBeta: null,
      copy: null,
      checkedAt: "2026-12-01T00:00:00Z",
    };
    render(
      <HostContext value={CUSTOM_HOST}>
        <EmberVersion check={check} onCheckForUpdates={async () => {}} onFailed={() => {}} />
      </HostContext>,
    );
    expect(screen.getByText(/A copy on GitHub gets a pull request/)).toBeInTheDocument();
    expect(screen.queryByText(/Deploy to Cloudflare/)).not.toBeInTheDocument();
  });

  it("uses host environment variable copy in MemberfulSettings", () => {
    render(
      <HostContext value={CUSTOM_HOST}>
        <MemberfulSettings
          site="example.memberful.com"
          webhooks={false}
          keys="secret"
          onSetUp={() => {}}
          checked
          onCheckedChange={() => {}}
          membersOnly={false}
          onMembersOnlyChange={() => {}}
        />
      </HostContext>,
    );
    expect(screen.getByText(/Example Cloud's Environment Variables settings/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Example Cloud" })).toHaveAttribute("href", "https://cloud.example.com/project");
    expect(screen.queryByText(/Cloudflare dashboard/)).not.toBeInTheDocument();
  });

  it("shows generic custom-domain steps without calling DNS provider lookup when customDomainSteps is generic", async () => {
    const user = userEvent.setup();
    vi.mocked(checkCustomDomain).mockResolvedValueOnce("nothing");
    render(
      <HostContext value={CUSTOM_HOST}>
        <CustomDomainSettings
          addresses={{ deployed: "app.example.host", others: ["old.example.com"] }}
          showAddresses={() => {}}
          askForAccount={() => () => {}}
          onSaved={() => {}}
          onFailed={() => {}}
        />
      </HostContext>,
    );
    expect(screen.getByText(/Example Cloud's domain settings/)).toBeInTheDocument();
    expect(screen.queryByText(/in Cloudflare/)).not.toBeInTheDocument();

    await user.type(screen.getByLabelText("Domain"), "chat.example.com");
    await user.click(screen.getByRole("button", { name: "Set up" }));

    await waitFor(() => expect(screen.getByText(/Add/)).toBeInTheDocument());
    expect(lookUpCustomDomain).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Use chat.example.com" })).toBeInTheDocument();
    expect(screen.queryByText(/Cloudflare for SaaS/)).not.toBeInTheDocument();
  });
});
