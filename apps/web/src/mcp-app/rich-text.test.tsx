import type { Message, RoomId, StoredFile, UserId } from "@ember/protocol";
import type { OutsideAppSession } from "@ember/protocol/outside";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearFileLinks } from "./client";
import { McpMessageContent } from "./rich-text";

const ROOM_ID = "room-general" as RoomId;
const API = "https://ember.test";
const TOKEN = "0123456789abcdef0123456789abcdef";

const session: OutsideAppSession = {
  token: "embed-token",
  expiresAt: Date.now() + 10 * 60_000,
  apiOrigin: API,
  wsOrigin: "wss://ember.test",
  scopes: ["read"],
  me: { id: "user-grace", name: "Grace Hopper", avatarUrl: "", role: "member" },
  workspaceName: "Ember",
};

function fileOf(name: string, contentType: string, { preview = false, byteSize = 1_000 } = {}): StoredFile {
  const address = `/files/${ROOM_ID}/${"a".repeat(28)}/signature/${name}`;
  return { id: "a".repeat(28), name, contentType, byteSize, url: address, downloadUrl: `${address}?disposition=attachment`, ...(preview && { previewUrl: address.replace(/^\/files\//, "/previews/") }) };
}

function messageWith(attachment: StoredFile): Message {
  return {
    id: "msg-1",
    roomId: ROOM_ID,
    creator: { id: "user-ada" as UserId, name: "Ada Lovelace" },
    body: "",
    plainText: "",
    createdAt: "2026-12-14T12:00:00.000Z",
    updatedAt: "2026-12-14T12:00:00.000Z",
    editedAt: null,
    clientMessageId: "c-1",
    boosts: [],
    mentions: [],
    attachment,
  };
}

/** Answers each request for a file link as Ember does, with a link to the address asked for. */
function linksFromEmber() {
  const fetched = vi.fn(async (url: string, _init?: RequestInit) => Response.json({ url: `/api/outside-app/links/connection/${TOKEN}${url.slice(`${API}/api/outside-app/file-links`.length)}` }));
  vi.stubGlobal("fetch", fetched);
  return fetched;
}

function show(file: StoredFile, { realtime = true, onOpenLink = vi.fn() } = {}) {
  render(<McpMessageContent message={messageWith(file)} session={session} realtime={realtime} peopleById={new Map()} roomsById={new Map()} onOpenLink={onOpenLink} onSelectRoom={vi.fn()} />);
  return onOpenLink;
}

describe("A message's file in Claude's sandbox", () => {
  afterEach(() => {
    clearFileLinks();
    vi.unstubAllGlobals();
  });

  it("shows a picture's preview from the link Ember makes for the connection, and opens the file's own address in the browser", async () => {
    const fetched = linksFromEmber();
    const file = fileOf("moon.jpg", "image/jpeg", { preview: true });
    const opened = show(file);

    const picture = screen.getByRole("img", { name: "moon.jpg" });
    await waitFor(() => expect(picture.getAttribute("src")).toBe(`${API}/api/outside-app/links/connection/${TOKEN}${file.previewUrl}`));
    expect(picture.getAttribute("crossorigin")).toBe("anonymous");
    const [url, init] = fetched.mock.calls[0]!;
    expect([url, new Headers(init?.headers).get("Authorization"), init?.credentials]).toEqual([`${API}/api/outside-app/file-links${file.previewUrl}`, "Bearer embed-token", "omit"]);

    fireEvent.click(screen.getByTitle("Open moon.jpg"));
    expect(opened).toHaveBeenCalledWith(`${API}${file.url}`);
  });

  it("plays a video or a sound from its link", async () => {
    linksFromEmber();
    const video = fileOf("launch.mp4", "video/mp4", { preview: true });
    const sound = fileOf("standup.m4a", "audio/mp4");
    const { container } = render(
      <>
        <McpMessageContent message={messageWith(video)} session={session} realtime peopleById={new Map()} roomsById={new Map()} onOpenLink={vi.fn()} onSelectRoom={vi.fn()} />
        <McpMessageContent message={{ ...messageWith(sound), id: "msg-2" }} session={session} realtime peopleById={new Map()} roomsById={new Map()} onOpenLink={vi.fn()} onSelectRoom={vi.fn()} />
      </>,
    );
    await waitFor(() => expect(container.querySelector("video")?.getAttribute("src")).toBe(`${API}/api/outside-app/links/connection/${TOKEN}${video.url}`));
    await waitFor(() => expect(container.querySelector("audio")?.getAttribute("src")).toBe(`${API}/api/outside-app/links/connection/${TOKEN}${sound.url}`));
    expect([container.querySelector("video")?.getAttribute("crossorigin"), container.querySelector("audio")?.getAttribute("crossorigin")]).toEqual(["anonymous", "anonymous"]);
  });

  it("shows the file as a link to download it in Ember when it can't make a link: in the tool-polling fallback, or when Ember refuses", async () => {
    const fetched = vi.fn(async () => Response.json({ error: "Connection ended" }, { status: 401 }));
    vi.stubGlobal("fetch", fetched);
    const file = fileOf("moon.jpg", "image/jpeg", { preview: true });
    const opened = show(file);
    await waitFor(() => expect(screen.queryByRole("img")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "moon.jpg" }));
    expect(opened).toHaveBeenCalledWith(`${API}${file.downloadUrl}`);

    clearFileLinks();
    fetched.mockClear();
    show(fileOf("sun.jpg", "image/jpeg", { preview: true }), { realtime: false });
    expect([screen.getByRole("button", { name: "sun.jpg" }).title, screen.queryByRole("img", { name: "sun.jpg" })]).toEqual(["", null]);
    expect(fetched).not.toHaveBeenCalled();
  });
});
