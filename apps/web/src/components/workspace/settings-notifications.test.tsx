import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Sheet } from "@/components/ui/sheet";
import { SettingsLayout, workspaceSectionPath, type SettingsSection } from "./settings-navigation";
import { SettingsNotifications, settingsNotifications, type SettingsNotification } from "./settings-notifications";
import { SettingsPage } from "./settings-page";

describe("settingsNotifications", () => {
  it("returns no notifications when email is configured", () => {
    expect(settingsNotifications({ emailConfigured: true })).toEqual([]);
  });

  it("warns administrators when email isn't set up, naming Resend and Cloudflare Email Service", () => {
    const [item] = settingsNotifications({ emailConfigured: false });
    expect(item).toEqual({
      id: "email-not-configured",
      tone: "caution",
      title: "Email isn't set up",
      description:
        "Password reset codes, email invitations, and email-domain links won't work until you configure Resend or Cloudflare Email Service and set a From address.",
      action: {
        label: "Set up email",
        href: workspaceSectionPath("email-settings"),
        section: "email-settings",
      },
    });
  });

  it("omits Cloudflare Email Service when nativeEmail is false", () => {
    const [item] = settingsNotifications({ emailConfigured: false, nativeEmail: false });
    expect(item?.description).not.toMatch(/Cloudflare/i);
    expect(item?.description).toContain("Resend");
  });
});

describe("SettingsNotifications", () => {
  const emailWarning = settingsNotifications({ emailConfigured: false });

  it("renders nothing when there are no notifications", () => {
    const { container } = render(<SettingsNotifications notifications={[]} currentSection="community-settings" />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the notification with its deep-link on other admin tabs without adding headings or alert roles", () => {
    render(<SettingsNotifications notifications={emailWarning} currentSection="community-settings" />);
    const region = screen.getByRole("region", { name: "Settings notifications" });
    expect(region).toHaveTextContent("Email isn't set up");
    expect(region).toHaveTextContent(/Password reset codes/);
    expect(within(region).getByRole("link", { name: "Set up email" })).toHaveAttribute("href", "/account/edit#email-settings");
    expect(within(region).queryByRole("heading")).not.toBeInTheDocument();
    expect(within(region).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("omits the action link when already viewing the notification's target section", () => {
    render(<SettingsNotifications notifications={emailWarning} currentSection="email-settings" />);
    const region = screen.getByRole("region", { name: "Settings notifications" });
    expect(region).toHaveTextContent("Email isn't set up");
    expect(within(region).queryByRole("link", { name: "Set up email" })).not.toBeInTheDocument();
  });

  it("renders multiple notifications of different tones in order", () => {
    const items: SettingsNotification[] = [
      ...emailWarning,
      {
        id: "system-update",
        tone: "info",
        title: "Ember 0.9 is available",
        description: "Review what's new and update from General settings.",
        action: { label: "View update", href: workspaceSectionPath("community-settings"), section: "community-settings" },
      },
    ];
    render(<SettingsNotifications notifications={items} currentSection="chat-bots" />);
    const region = screen.getByRole("region", { name: "Settings notifications" });
    expect(region).toHaveTextContent("Email isn't set up");
    expect(region).toHaveTextContent("Ember 0.9 is available");
    expect(within(region).getByRole("link", { name: "Set up email" })).toHaveAttribute("href", "/account/edit#email-settings");
    expect(within(region).getByRole("link", { name: "View update" })).toHaveAttribute("href", "/account/edit#community-settings");
  });
});

describe("SettingsPage with SettingsNotifications", () => {
  function renderInSettings(section: SettingsSection, administrator: boolean, notifications = settingsNotifications({ emailConfigured: false })) {
    return render(
      <Sheet>
        <SettingsLayout value={{ section, administrator, notifications }}>
          <SettingsPage back="/">
            <div>Page body</div>
          </SettingsPage>
        </SettingsLayout>
      </Sheet>,
    );
  }

  it("shows notifications above the page body for administrators across tabs", () => {
    renderInSettings("custom-styles", true);
    const region = screen.getByRole("region", { name: "Settings notifications" });
    expect(within(region).getByRole("link", { name: "Set up email" })).toHaveAttribute("href", "/account/edit#email-settings");
    expect(region.compareDocumentPosition(screen.getByText("Page body"))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("hides notifications for non-admin members", () => {
    renderInSettings("community-settings", false);
    expect(screen.queryByRole("region", { name: "Settings notifications" })).not.toBeInTheDocument();
  });

  it("hides notifications outside Community settings", () => {
    render(
      <Sheet>
        <SettingsPage back="/">
          <div>Profile body</div>
        </SettingsPage>
      </Sheet>,
    );
    expect(screen.queryByRole("region", { name: "Settings notifications" })).not.toBeInTheDocument();
  });
});
