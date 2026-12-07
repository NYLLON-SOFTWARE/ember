import { createContext, useContext, type ReactNode } from "react";
import { Menu } from "@/components/icons/iconoir";
import { SheetTrigger } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { SettingsLayout, SettingsNavigation } from "./settings-navigation";

/** Whether the drawer is open, which the header's button for it says in its name. */
export const DrawerOpen = createContext(false);

/** Whether any conversation has unread messages, shown as a red dot on the drawer's menu button. */
export const DrawerUnread = createContext(false);

/**
 * The page's header, the navigation landmark "Page", under the top bar (top-bar.tsx), holding what the
 * page puts in it. At 900px and below, where there's no top bar, it starts with the button that opens
 * the drawer, named for what it does next.
 *
 * On a page of community settings it spans the column of their links too, ends with "Community
 * settings", and the links follow it (`SettingsNavigation`), where the conversations would be: there the
 * drawer holds only the rail, so its button opens and closes the navigation. The links come after the
 * bar rather than after the page, so Tab reaches them in the order they're seen.
 */
export function PageHeader({ children }: { children?: ReactNode }) {
  const drawerOpen = useContext(DrawerOpen);
  const hasUnread = useContext(DrawerUnread);
  const settings = useContext(SettingsLayout);
  const drawer = settings ? "navigation" : "conversations";
  return (
    <>
      <nav
        aria-label="Page"
        data-page="header"
        className={cn(
          "flex min-h-header items-center gap-3 border-b bg-background py-2.5 pr-[max(22px,env(safe-area-inset-right))] pl-[22px] narrow:pr-[max(18px,env(safe-area-inset-right))] narrow:pl-[18px] max-md:min-h-14 max-md:gap-1.5 max-md:pt-[env(safe-area-inset-top)] max-md:pb-0 max-md:pr-[max(8px,env(safe-area-inset-right))] max-md:pl-[max(8px,env(safe-area-inset-left))]",
          settings && "md:col-span-2",
        )}
      >
        {/* Marked for New direct message to give focus back to once the drawer's gone, and drawn with
            Iconoir's menu. */}
        <SheetTrigger
          data-ember-sidebar-toggle
          aria-label={`${drawerOpen ? "Close" : "Open"} ${drawer}`}
          aria-description={hasUnread ? "Unread messages" : undefined}
          className="relative hidden size-11 shrink-0 items-center justify-center rounded-lg max-md:flex"
        >
          <Menu className="size-[22px]" />
          {hasUnread && <span aria-hidden="true" data-unread-dot className="absolute top-2 right-2 size-2 rounded-full bg-negative ring-2 ring-background" />}
        </SheetTrigger>
        {children}
        {settings && <h1 className="min-w-0 flex-1 text-[18px] leading-[1.4] font-extrabold max-md:text-base">Community settings</h1>}
      </nav>
      {settings && <SettingsNavigation {...settings} />}
    </>
  );
}

/** A `.btn` in the page's header holding only an icon: a 36px square, 44px for fingers, that a pointer highlights. */
export const HEADER_BUTTON = "grid size-9 shrink-0 place-items-center rounded-lg hover:bg-hover touch:size-11";

/** A `.btn` in the page's header holding an icon and its text, 44px tall for fingers. */
export const HEADER_TEXT_BUTTON =
  "inline-flex items-center justify-center gap-[0.5em] rounded-lg border border-transparent px-[1.1em] py-[0.5em] font-medium hover:bg-hover touch:min-h-11";
