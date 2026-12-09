import { Bell, WarningTriangle } from "@/components/icons/iconoir";
import { PageLink } from "@/components/page-link";
import { cn } from "@/lib/utils";
import { workspaceSectionPath, type SettingsSection } from "./settings-navigation";

/** A system update or configuration warning shown to administrators at the top of Community settings. */
export interface SettingsNotification {
  id: string;
  tone: "caution" | "info";
  title: string;
  description: string;
  /** Optional link to resolve or inspect the item, hidden when already viewing `section`. */
  action?: {
    label: string;
    href: string;
    section?: SettingsSection;
  };
}

/** Matches settings card buttons: 44px touch target on canvas background. */
const ACTION_BUTTON = "inline-flex min-h-11 shrink-0 items-center justify-center rounded-[9px] border bg-background px-3.5 py-2.5 text-sm font-medium";

/**
 * The notifications Community settings show at the top for administrators: currently whether email still
 * needs to be configured, structured as a list so future system updates and configuration warnings can plug in.
 */
export function settingsNotifications({ emailConfigured, nativeEmail = true }: { emailConfigured: boolean; nativeEmail?: boolean }): SettingsNotification[] {
  const items: SettingsNotification[] = [];
  if (!emailConfigured) {
    items.push({
      id: "email-not-configured",
      tone: "caution",
      title: "Email isn't set up",
      description: nativeEmail
        ? "Password reset codes, email invitations, and email-domain links won't work until you configure Resend or Cloudflare Email Service and set a From address."
        : "Password reset codes, email invitations, and email-domain links won't work until you configure Resend and set a From address.",
      action: {
        label: "Set up email",
        href: workspaceSectionPath("email-settings"),
        section: "email-settings",
      },
    });
  }
  return items;
}

/**
 * Persistent notifications area at the top of Community settings, for administrators alone: shows system
 * updates and configuration warnings across every settings tab, in the same 720px column as the panels below.
 */
export function SettingsNotifications({
  notifications,
  currentSection,
}: {
  notifications: readonly SettingsNotification[];
  currentSection: SettingsSection;
}) {
  if (notifications.length === 0) return null;
  return (
    <section
      aria-label="Settings notifications"
      className="mx-auto mt-9 flex w-[720px] max-w-[calc(100%-64px)] flex-col gap-3 max-md:mt-7 max-md:max-w-[calc(100%-40px)] upto-500px:max-w-[calc(100%-32px)]"
    >
      {notifications.map(({ id, tone, title, description, action }) => {
        const showAction = action !== undefined && action.section !== currentSection;
        return (
          <div
            key={id}
            className={cn(
              "flex flex-wrap items-center justify-between gap-x-4 gap-y-3 rounded-[10px] border px-[2ch] py-3.5 text-start max-md:px-3",
              tone === "caution" ? "border-caution-border bg-caution-background" : "bg-surface",
            )}
          >
            <div className="flex min-w-0 flex-1 basis-[18rem] items-start gap-x-[1ch]">
              {tone === "caution" ? (
                <WarningTriangle className="mt-0.5 size-[18px] flex-none text-caution" />
              ) : (
                <Bell className="mt-0.5 size-[18px] flex-none text-muted-foreground" />
              )}
              <div className="min-w-0">
                <p className="text-sm font-semibold text-foreground">{title}</p>
                <p className="text-[0.8em] text-muted-foreground max-md:text-[12px]">{description}</p>
              </div>
            </div>
            {showAction && (
              <PageLink href={action.href} className={cn(ACTION_BUTTON, tone === "caution" && "border-caution-border")}>
                {action.label}
              </PageLink>
            )}
          </div>
        );
      })}
    </section>
  );
}
