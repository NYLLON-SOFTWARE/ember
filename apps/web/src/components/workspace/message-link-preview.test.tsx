import type { DirectoryUser, MessagePreview } from "@ember/protocol";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PeopleContext } from "@/hooks/use-directory";
import { messagePath, threadPath } from "@/hooks/use-route";
import { dateTimeLabel, timeLabel } from "@/lib/messages";
import { clearMessagePreviewCache, MessageLinkPreview, readMessagePreviewsAs } from "./message-link-preview";

/**
 * Watches for a quote coming near the timeline's view, as the browser's observers do. Unless told to wait,
 * it says so as soon as it starts watching.
 */
class FakeIntersectionObserver {
  static made: FakeIntersectionObserver[] = [];
  static waiting = false;
  watched: Element[] = [];
  disconnected = false;

  constructor(
    readonly callback: IntersectionObserverCallback,
    readonly options: IntersectionObserverInit,
  ) {
    FakeIntersectionObserver.made.push(this);
  }

  observe(element: Element) {
    this.watched.push(element);
    if (!FakeIntersectionObserver.waiting) this.near();
  }

  disconnect() {
    this.disconnected = true;
  }

  /** Says what it watches has come within its margin of the view. */
  near() {
    const entries = this.watched.map((target) => ({ target, isIntersecting: true }) as unknown as IntersectionObserverEntry);
    this.callback(entries, this as unknown as IntersectionObserver);
  }
}

beforeEach(() => {
  FakeIntersectionObserver.made = [];
  FakeIntersectionObserver.waiting = false;
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
});

afterEach(() => {
  history.replaceState(null, "", "/");
  clearMessagePreviewCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const quote: MessagePreview = {
  author: { id: "ada", name: "Ada" },
  avatarUrl: "/users/ada.token/avatar?v=20261201120000",
  roomName: "#Otter Pond",
  createdAt: "2026-12-01T15:04:00.000Z",
  text: "Hello there",
};

/** Answers `fetch` of a message quote with `body` at `status`, and anything else with 404. */
function stubQuotes(answer: () => Response): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return url.includes("/messages/") ? answer() : new Response("missing", { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const quoted = (body: unknown = quote, status = 200) => stubQuotes(() => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));

it("quotes the message: who wrote it, the room, when and what it says, and opens the message", async () => {
  const fetchMock = quoted();
  render(<MessageLinkPreview roomId="pond" messageId="m1" />);
  const link = await screen.findByRole("link", { name: /Ada/ });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(String(fetchMock.mock.calls[0]![0])).toBe("/api/rooms/pond/messages/m1");
  expect(link).toHaveAttribute("href", messagePath("pond", "m1"));
  expect(link.querySelector("img")).toHaveAttribute("src", quote.avatarUrl);
  expect(link).toHaveTextContent("#Otter Pond");
  expect(link).toHaveTextContent("Hello there");
  expect(link.querySelector(".line-clamp-4")).toHaveTextContent("Hello there");
  const when = link.querySelector("time")!;
  expect(when).toHaveAttribute("datetime", quote.createdAt);
  expect(when).toHaveTextContent(timeLabel(new Date(quote.createdAt)));
  expect(when).toHaveAttribute("title", dateTimeLabel(new Date(quote.createdAt)));
  await userEvent.click(link);
  expect(location.pathname).toBe(messagePath("pond", "m1"));
});

it("opens a reply in its thread", async () => {
  quoted({ ...quote, threadParentId: "parent" });
  render(<MessageLinkPreview roomId="pond" messageId="reply" />);
  const link = await screen.findByRole("link", { name: /Ada/ });
  expect(link).toHaveAttribute("href", threadPath("pond", "parent", "reply"));
  await userEvent.click(link);
  expect(location.pathname).toBe(threadPath("pond", "parent", "reply"));
});

it("uses the name the directory lists now", async () => {
  quoted();
  const listed: DirectoryUser = { id: "ada", name: "Ada Lovelace", bio: null, role: "member", status: "active", avatarUrl: "/users/ada.token/avatar?v=9" };
  render(
    <PeopleContext value={new Map([[listed.id, listed]])}>
      <MessageLinkPreview roomId="pond" messageId="m1" />
    </PeopleContext>,
  );
  const link = await screen.findByRole("link", { name: /Ada Lovelace/ });
  expect(link.querySelector("img")).toHaveAttribute("src", listed.avatarUrl);
});

it("quotes a message with nothing written, without a blank line", async () => {
  quoted({ ...quote, text: "" });
  render(<MessageLinkPreview roomId="pond" messageId="m1" />);
  const link = await screen.findByRole("link", { name: /Ada/ });
  expect(link).toHaveTextContent("#Otter Pond");
  expect(link.querySelector(".line-clamp-4")).toBeNull();
});

it("keeps a line break in what was written", async () => {
  quoted({ ...quote, text: "one\ntwo" });
  render(<MessageLinkPreview roomId="pond" messageId="m1" />);
  expect(await screen.findByText(/one/)).toHaveClass("whitespace-pre-line");
});

it("shows nothing for a message that isn't there, and remembers that", async () => {
  const fetchMock = quoted({ error: "Not found" }, 404);
  const { unmount } = render(<MessageLinkPreview roomId="pond" messageId="missing" />);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await act(async () => {
    await fetchMock.mock.results[0]!.value;
  });
  expect(screen.queryByRole("link")).toBeNull();
  unmount();
  render(<MessageLinkPreview roomId="pond" messageId="missing" />);
  expect(screen.queryByRole("link")).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("remembers a quote, so a second message doesn't ask again", async () => {
  const fetchMock = quoted();
  const { unmount } = render(<MessageLinkPreview roomId="pond" messageId="m1" />);
  expect(await screen.findByRole("link", { name: /Ada/ })).toBeInTheDocument();
  unmount();
  render(<MessageLinkPreview roomId="pond" messageId="m1" />);
  expect(screen.getByRole("link", { name: /Ada/ })).toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("asks once while two quotes of the same message are loading", async () => {
  const fetchMock = quoted();
  render(
    <>
      <MessageLinkPreview roomId="pond" messageId="m1" />
      <MessageLinkPreview roomId="pond" messageId="m1" />
    </>,
  );
  expect(await screen.findAllByRole("link", { name: /Ada/ })).toHaveLength(2);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("asks again after a signed-out answer, which it doesn't keep", async () => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: "Not signed in" }), { status: 401, headers: { "Content-Type": "application/json" } }));
  vi.stubGlobal("fetch", fetchMock);
  const { unmount } = render(<MessageLinkPreview roomId="pond" messageId="m1" />);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await act(async () => {
    await fetchMock.mock.results[0]!.value;
  });
  expect(screen.queryByRole("link")).toBeNull();
  unmount();
  fetchMock.mockResolvedValue(new Response(JSON.stringify(quote), { status: 200, headers: { "Content-Type": "application/json" } }));
  render(<MessageLinkPreview roomId="pond" messageId="m1" />);
  expect(await screen.findByRole("link", { name: /Ada/ })).toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("asks again after a failed read, which it doesn't keep", async () => {
  const fetchMock = vi.fn(async (): Promise<Response> => Promise.reject(new Error("offline")));
  vi.stubGlobal("fetch", fetchMock);
  const { unmount } = render(<MessageLinkPreview roomId="pond" messageId="m1" />);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await act(async () => {
    await fetchMock.mock.results[0]!.value.catch(() => undefined);
  });
  expect(screen.queryByRole("link")).toBeNull();
  unmount();
  fetchMock.mockResolvedValue(new Response(JSON.stringify(quote), { status: 200, headers: { "Content-Type": "application/json" } }));
  render(<MessageLinkPreview roomId="pond" messageId="m1" />);
  expect(await screen.findByRole("link", { name: /Ada/ })).toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("encodes the room and the message in the address it asks for", async () => {
  const fetchMock = quoted();
  render(<MessageLinkPreview roomId="pond pond" messageId="a/b" />);
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  expect(String(fetchMock.mock.calls[0]![0])).toBe("/api/rooms/pond%20pond/messages/a%2Fb");
});

describe("Quotes are read lazily, and once per tab", () => {
  it("waits until the quote nears the timeline's view to ask for it", async () => {
    FakeIntersectionObserver.waiting = true;
    const fetchMock = quoted();
    const { container } = render(
      <div style={{ overflowY: "auto" }}>
        <MessageLinkPreview roomId="pond" messageId="m1" />
      </div>,
    );
    const [observer] = FakeIntersectionObserver.made;
    expect(observer!.options).toEqual({ root: container.firstChild, rootMargin: "200px" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("link")).toBeNull();

    act(() => observer!.near());
    expect(observer!.disconnected).toBe(true);
    expect(await screen.findByRole("link", { name: /Ada/ })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("asks only for the quotes that come near the view", async () => {
    FakeIntersectionObserver.waiting = true;
    const fetchMock = quoted();
    render(
      <>
        <MessageLinkPreview roomId="pond" messageId="m1" />
        <MessageLinkPreview roomId="pond" messageId="m2" />
        <MessageLinkPreview roomId="pond" messageId="m3" />
      </>,
    );
    expect(FakeIntersectionObserver.made).toHaveLength(3);
    act(() => FakeIntersectionObserver.made[1]!.near());
    expect(await screen.findByRole("link", { name: /Ada/ })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toBe("/api/rooms/pond/messages/m2");
  });

  it("asks once for a message quoted all through a long timeline", async () => {
    const fetchMock = quoted();
    render(
      <>
        {Array.from({ length: 50 }, (_, index) => (
          <MessageLinkPreview key={index} roomId="pond" messageId="m1" />
        ))}
      </>,
    );
    expect(await screen.findAllByRole("link", { name: /Ada/ })).toHaveLength(50);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("doesn't ask again when the timeline draws it again", async () => {
    const fetchMock = quoted();
    const { rerender } = render(<MessageLinkPreview roomId="pond" messageId="m1" />);
    expect(await screen.findByRole("link", { name: /Ada/ })).toBeInTheDocument();
    for (let draw = 0; draw < 5; draw++) rerender(<MessageLinkPreview roomId="pond" messageId="m1" />);
    expect(screen.getByRole("link", { name: /Ada/ })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("shows a quote this tab has read at once, scrolled back to, without watching for it or asking", async () => {
    const fetchMock = quoted();
    const { unmount } = render(<MessageLinkPreview roomId="pond" messageId="m1" />);
    expect(await screen.findByRole("link", { name: /Ada/ })).toBeInTheDocument();
    unmount();
    FakeIntersectionObserver.made = [];
    FakeIntersectionObserver.waiting = true;
    render(<MessageLinkPreview roomId="pond" messageId="m1" />);
    expect(screen.getByRole("link", { name: /Ada/ })).toBeInTheDocument();
    expect(FakeIntersectionObserver.made).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("doesn't watch for a message it knows isn't there", async () => {
    const fetchMock = quoted({ error: "Not found" }, 404);
    const { unmount } = render(<MessageLinkPreview roomId="pond" messageId="missing" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => {
      await fetchMock.mock.results[0]!.value;
    });
    unmount();
    FakeIntersectionObserver.made = [];
    const { container } = render(<MessageLinkPreview roomId="pond" messageId="missing" />);
    expect(container).toBeEmptyDOMElement();
    expect(FakeIntersectionObserver.made).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("Quotes are read for whoever's signed in", () => {
  it("forgets the last reader's quotes when someone else signs in, and asks again as them", async () => {
    readMessagePreviewsAs("ada");
    const fetchMock = quoted();
    const { unmount } = render(<MessageLinkPreview roomId="secret" messageId="m1" />);
    expect(await screen.findByRole("link", { name: /Ada/ })).toBeInTheDocument();
    unmount();

    readMessagePreviewsAs("grace");
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: { "Content-Type": "application/json" } }));
    FakeIntersectionObserver.waiting = true;
    const { container } = render(<MessageLinkPreview roomId="secret" messageId="m1" />);
    expect(screen.queryByRole("link")).toBeNull();
    act(() => FakeIntersectionObserver.made.at(-1)!.near());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await act(async () => {
      await fetchMock.mock.results[1]!.value;
    });
    expect(container.querySelector("a")).toBeNull();
  });

  it("keeps its quotes while the same person stays signed in", async () => {
    readMessagePreviewsAs("ada");
    const fetchMock = quoted();
    const { unmount } = render(<MessageLinkPreview roomId="pond" messageId="m1" />);
    expect(await screen.findByRole("link", { name: /Ada/ })).toBeInTheDocument();
    unmount();
    readMessagePreviewsAs("ada");
    render(<MessageLinkPreview roomId="pond" messageId="m1" />);
    expect(screen.getByRole("link", { name: /Ada/ })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("doesn't keep a quote that was on its way for the last reader", async () => {
    readMessagePreviewsAs("ada");
    let answer!: (response: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)));
    vi.stubGlobal("fetch", fetchMock);
    const { unmount } = render(<MessageLinkPreview roomId="secret" messageId="m1" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    unmount();
    readMessagePreviewsAs("grace");
    await act(async () => {
      answer(new Response(JSON.stringify(quote), { status: 200, headers: { "Content-Type": "application/json" } }));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: { "Content-Type": "application/json" } }));
    const { container } = render(<MessageLinkPreview roomId="secret" messageId="m1" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await act(async () => {
      await fetchMock.mock.results[1]!.value;
    });
    expect(container.querySelector("a")).toBeNull();
  });
});
