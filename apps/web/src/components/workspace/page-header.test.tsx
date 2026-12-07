import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Sheet } from "@/components/ui/sheet";
import { DrawerOpen, DrawerUnread, PageHeader } from "./page-header";

function renderHeader({ open = false, unread = false }: { open?: boolean; unread?: boolean } = {}) {
  return render(
    <Sheet open={open}>
      <DrawerOpen value={open}>
        <DrawerUnread value={unread}>
          <PageHeader />
        </DrawerUnread>
      </DrawerOpen>
    </Sheet>,
  );
}

describe("PageHeader", () => {
  it("shows a red unread dot on the drawer button while unread messages are waiting", () => {
    const { rerender } = renderHeader({ unread: false });
    const button = screen.getByRole("button", { name: "Open conversations" });
    expect(button).not.toHaveAccessibleDescription();
    expect(button.querySelector("[data-unread-dot]")).toBeNull();

    rerender(
      <Sheet open={false}>
        <DrawerOpen value={false}>
          <DrawerUnread value={true}>
            <PageHeader />
          </DrawerUnread>
        </DrawerOpen>
      </Sheet>,
    );
    expect(button).toHaveAccessibleDescription("Unread messages");
    const dot = button.querySelector("[data-unread-dot]");
    expect(dot).toHaveAttribute("aria-hidden", "true");
    expect(dot).toHaveClass("rounded-full", "bg-negative");
  });
});
