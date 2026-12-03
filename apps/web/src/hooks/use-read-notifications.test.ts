import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeNotificationsOf, useReadNotifications } from "./use-read-notifications";

/** A notification the service worker shows, of the page its push opens, and whether it has been closed. */
function notification(path: string, { huddle = false } = {}) {
  const shown = { data: { path, badge: 1, ...(huddle && { huddle: true }) }, closed: false, close: () => void (shown.closed = true) };
  return shown;
}

/** Has the browser's service worker show `notifications`, or have none to list where `listing` is false. */
function showing(notifications: Array<ReturnType<typeof notification>>, { listing = true } = {}) {
  const registration = listing ? { getNotifications: vi.fn(async () => notifications) } : {};
  Object.defineProperty(navigator, "serviceWorker", { value: { getRegistration: vi.fn(async () => registration) }, configurable: true });
  return registration;
}

afterEach(() => {
  Reflect.deleteProperty(navigator, "serviceWorker");
  vi.restoreAllMocks();
});

describe("Notifications of rooms read", () => {
  it("closes those of the rooms read, and leaves those of rooms still unread and of threads", async () => {
    const general = notification("/rooms/general");
    const design = notification("/rooms/design");
    const thread = notification("/rooms/general/threads/p1/r2");
    const report = notification("/account/reports");
    showing([general, design, thread, report]);

    await closeNotificationsOf(["general", "random"]);
    expect([general.closed, design.closed, thread.closed, report.closed]).toEqual([true, false, false, false]);
  });

  it("leaves an invitation into a read room's huddle, which reading the room says nothing of", async () => {
    const message = notification("/rooms/dm");
    const invitation = notification("/rooms/dm", { huddle: true });
    showing([message, invitation]);
    const { rerender } = renderHook(({ read }) => useReadNotifications(read), { initialProps: { read: ["dm"] } });
    await waitFor(() => expect(message.closed).toBe(true));

    // Another room is read, as a message in it marks it and it's read again, and the invitation stays.
    rerender({ read: ["dm", "general"] });
    await closeNotificationsOf(["dm"]);
    expect(invitation.closed).toBe(false);
  });

  it("closes them as rooms are read, once the list has come, and again as more are", async () => {
    const [general, design] = [notification("/rooms/general"), notification("/rooms/design")];
    showing([general, design]);
    const { rerender } = renderHook(({ read }) => useReadNotifications(read), { initialProps: { read: null as string[] | null } });
    await Promise.resolve();
    expect(general.closed).toBe(false);

    rerender({ read: ["general"] });
    await waitFor(() => expect(general.closed).toBe(true));
    expect(design.closed).toBe(false);
    rerender({ read: ["general", "design"] });
    await waitFor(() => expect(design.closed).toBe(true));
  });

  it("does nothing in a browser without a service worker, or one that won't list its notifications", async () => {
    await expect(closeNotificationsOf(["general"])).resolves.toBeUndefined();
    const general = notification("/rooms/general");
    const registration = showing([general], { listing: false });
    await closeNotificationsOf(["general"]);
    expect(general.closed).toBe(false);
    expect(registration).toEqual({});
  });
});
