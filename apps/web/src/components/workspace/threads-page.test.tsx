import type { DirectoryUser, FollowedThread, FollowedThreads, Message, SidebarRoom, User } from "@ember/protocol";
import { act, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Sheet } from "@/components/ui/sheet";
import { PeopleContext } from "@/hooks/use-directory";
import { ThreadsPage } from "./threads-page";

// The Threads page (./threads-page.tsx), as Ada sees it.

const [ada, grace, linus]: User[] = [
  { id: "ada", name: "Ada Lovelace" },
  { id: "grace", name: "Grace Hopper" },
  { id: "linus", name: "Linus Torvalds" },
];
const listed = (user: User): DirectoryUser => ({ ...user, bio: null, role: "member", status: "active", avatarUrl: `/users/${user.id}/avatar` });

const general: SidebarRoom = { id: "general", kind: "open", name: "General", icon: null, unread: false, involvement: "mentions" };
const design: SidebarRoom = { id: "design", kind: "closed", name: "Design", icon: null, unread: false, involvement: "mentions" };

const message = (id: string, roomId: string, creator: User, plainText: string, count: number, extra: Partial<Message> = {}): Message => ({
  id,
  clientMessageId: `c-${id}`,
  roomId,
  creator,
  body: `<p>${plainText}</p>`,
  plainText,
  mentions: [],
  createdAt: "2026-12-02T16:55:00.000Z",
  updatedAt: "2026-12-02T16:55:00.000Z",
  editedAt: null,
  boosts: [],
  thread: { count, latestAt: "2026-12-02T17:41:00.000Z", people: [grace!] },
  ...extra,
});

/** Ada's own thread in General, with two replies she hasn't seen, and one in Design she's read. */
const launch: FollowedThread = { roomId: "general", message: message("m1", "general", ada!, "Launch day?", 3), unread: 2 };
const review: FollowedThread = { roomId: "design", message: message("m2", "design", linus!, "Review the mockups", 1), unread: 0 };

function serve(...threads: FollowedThread[]) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = `${init?.method ?? "GET"} ${String(input)}`;
    if (request === "GET /api/threads") return Response.json({ threads } satisfies FollowedThreads);
    throw new Error(`Unexpected request for ${request}`);
  });
}

const settled = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));

function showPage(rooms: SidebarRoom[] | null = [general, design], changes = 0) {
  const onFailed = vi.fn();
  const directory = new Map([ada!, grace!, linus!].map((person) => [person.id, listed(person)]));
  const page = (shownRooms: SidebarRoom[] | null, shownChanges: number) => (
    <PeopleContext value={directory}>
      <Sheet>
        <ThreadsPage me={{ ...ada!, administrator: false }} rooms={shownRooms} changes={shownChanges} onFailed={onFailed} />
      </Sheet>
    </PeopleContext>
  );
  const { rerender } = render(page(rooms, changes));
  return { onFailed, show: (shownRooms: SidebarRoom[] | null, shownChanges: number) => rerender(page(shownRooms, shownChanges)) };
}

const rows = () => within(screen.getByRole("main")).getAllByRole("listitem");

afterEach(() => vi.restoreAllMocks());

describe("Threads page", () => {
  it("lists the threads you follow as the server orders them, each going to its thread, with its room, its message and its replies", async () => {
    serve(launch, review);
    showPage();
    await settled();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Threads");
    const [first, second] = rows() as [HTMLElement, HTMLElement];
    expect(within(first).getByRole("link")).toHaveAttribute("href", "/rooms/general/threads/m1");
    expect(first).toHaveTextContent("General");
    expect(first).toHaveTextContent("Ada Lovelace: Launch day?");
    expect(first).toHaveTextContent("3 replies");
    expect(first).toHaveTextContent("2 new replies");
    expect(second).toHaveTextContent("Linus Torvalds: Review the mockups");
    expect(second).toHaveTextContent("1 reply");
    expect(second).not.toHaveTextContent("new repl");
  });

  it("waits for your rooms, leaves out a thread in a room the sidebar doesn't list, and asks again as the sidebar hears the threads changed", async () => {
    serve(launch, review);
    const { show } = showPage(null);
    await settled();
    expect(fetch).not.toHaveBeenCalled();
    show([general], 0);
    await settled();
    expect(rows()).toHaveLength(1);
    show([general], 1);
    await settled();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("says there's nothing yet when you follow no thread", async () => {
    serve();
    showPage();
    await settled();
    expect(screen.getByRole("main")).toHaveTextContent(/^No threads yet\./);
  });

  it("says a deleted message whose thread is left was deleted", async () => {
    serve({ ...launch, message: { ...launch.message, plainText: "", deleted: true } });
    showPage();
    await settled();
    expect(rows()[0]).toHaveTextContent("Ada Lovelace: This message was deleted.");
  });
});
