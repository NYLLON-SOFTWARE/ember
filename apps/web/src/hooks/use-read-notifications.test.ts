import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeNotificationsOf, useReadNotifications } from "./use-read-notifications";

/** A notification the service worker shows, of the page its push opens, and whether it has been closed. */
function notification(path: string, { hang = false } = {}) {
  const shown = { data: { path, badge: 1, ...(hang && { hang: true }) }, closed: false, close: () => void (shown.closed = true) };
  return shown;
}

/** Has the browser's service worker show `notifications`, or have none to list where `listing` is false. */
function showing(notifications: Array<ReturnType<typeof notification>>, { listing = true } = {}) {
  const registration = listing ? { getNotifications: vi.fn(async () => notifications) } : {};
  Object.defineProperty(navigator, "serviceWorker", { value: { getRegistration: vi.fn(async () => registration) }, configurable: true });
  return registration;
}

/** Waits for the looks under way to have closed what they close. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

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

    await closeNotificationsOf(() => ["general", "random"]);
    expect([general.closed, design.closed, thread.closed, report.closed]).toEqual([true, false, false, false]);
  });

  it("leaves an invitation into a read room's hang, which reading the room says nothing of", async () => {
    const message = notification("/rooms/dm");
    const invitation = notification("/rooms/dm", { hang: true });
    showing([message, invitation]);
    const { rerender } = renderHook(({ read }) => useReadNotifications(read, 1), { initialProps: { read: ["dm"] } });
    await waitFor(() => expect(message.closed).toBe(true));

    // Another room is read, as a message in it marks it and it's read again, and the invitation stays.
    rerender({ read: ["dm", "general"] });
    await closeNotificationsOf(() => ["dm"]);
    expect(invitation.closed).toBe(false);
  });

  it("closes them as rooms are read, once the list has come, and again as more are", async () => {
    const [general, design] = [notification("/rooms/general"), notification("/rooms/design")];
    showing([general, design]);
    const { rerender } = renderHook(({ read }) => useReadNotifications(read, 1), { initialProps: { read: null as string[] | null } });
    await Promise.resolve();
    expect(general.closed).toBe(false);

    rerender({ read: ["general"] });
    await waitFor(() => expect(general.closed).toBe(true));
    expect(design.closed).toBe(false);
    rerender({ read: ["general", "design"] });
    await waitFor(() => expect(design.closed).toBe(true));
  });

  it("looks again as a list comes with the same rooms read, for a push a phone showed after its room was read elsewhere", async () => {
    const shown: Array<ReturnType<typeof notification>> = [];
    showing(shown);
    const { rerender } = renderHook(({ heard }) => useReadNotifications(["general"], heard), { initialProps: { heard: 1 } });
    await settled();

    // The phone was put away, a message in general pushed, and general read on the laptop: opened again,
    // the app loads a list that has general read, as the last one did.
    const late = notification("/rooms/general");
    shown.push(late);
    rerender({ heard: 1 });
    await settled();
    expect(late.closed).toBe(false);
    rerender({ heard: 2 });
    await waitFor(() => expect(late.closed).toBe(true));
  });

  it("leaves the notification of a room that was marked unread while the browser was listing them", async () => {
    const general = notification("/rooms/general");
    let list!: (shown: Array<ReturnType<typeof notification>>) => void;
    const listed = new Promise<Array<ReturnType<typeof notification>>>((resolve) => (list = resolve));
    Object.defineProperty(navigator, "serviceWorker", { value: { getRegistration: async () => ({ getNotifications: () => listed }) }, configurable: true });
    const { rerender } = renderHook(({ read }) => useReadNotifications(read, 1), { initialProps: { read: ["general", "design"] } });

    // A new message in general marks it, and pushes, before the browser has answered.
    rerender({ read: ["design"] });
    list([general]);
    await settled();
    expect(general.closed).toBe(false);
  });

  it("closes nothing once the workspace is gone, as when someone else signs in while the browser was listing them", async () => {
    const general = notification("/rooms/general");
    let list!: (shown: Array<ReturnType<typeof notification>>) => void;
    const listed = new Promise<Array<ReturnType<typeof notification>>>((resolve) => (list = resolve));
    Object.defineProperty(navigator, "serviceWorker", { value: { getRegistration: async () => ({ getNotifications: () => listed }) }, configurable: true });
    const { unmount } = renderHook(() => useReadNotifications(["general"], 1));

    // Someone else signs in here before the browser has answered, and their workspace takes this one's place.
    unmount();
    list([general]);
    await settled();
    expect(general.closed).toBe(false);
  });

  it("does nothing in a browser without a service worker, or one that won't list its notifications", async () => {
    await expect(closeNotificationsOf(() => ["general"])).resolves.toBeUndefined();
    const general = notification("/rooms/general");
    const registration = showing([general], { listing: false });
    await closeNotificationsOf(() => ["general"]);
    expect(general.closed).toBe(false);
    expect(registration).toEqual({});
  });
});
