import type { Message, ThreadReplyBody, ThreadReplyCreated, User } from "@ember/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import {
  classifyReplyError,
  discardQueuedThreadReply,
  hasQueuedThreadReplies,
  loadThreadOutbox,
  reconcileThreadOutbox,
  resetThreadOutbox,
  retryQueuedThreadReply,
  sendQueuedThreadReply,
  subscribeThreadOutbox,
  threadOutboxKey,
  type QueuedThreadReply,
  type ThreadOutboxEvent,
} from "./thread-outbox";

const ada: User = { id: "ada", name: "Ada Lovelace" };
const grace: User = { id: "grace", name: "Grace Hopper" };

const makeReply = (id: string, clientMessageId: string, creator: User = ada, overrides: Partial<Message> = {}): Message => ({
  id,
  clientMessageId,
  roomId: "general",
  parentId: "m1",
  alsoSent: false,
  creator,
  body: "<p>Hello</p>",
  plainText: "Hello",
  mentions: [],
  createdAt: "2026-11-17T10:10:00.000Z",
  updatedAt: "2026-11-17T10:10:00.000Z",
  editedAt: null,
  boosts: [],
  ...overrides,
});

const parentMessage = (overrides: Partial<Message> = {}): Message => ({
  id: "m1",
  clientMessageId: "c-m1",
  roomId: "general",
  creator: grace,
  body: "<p>Parent</p>",
  plainText: "Parent",
  mentions: [],
  createdAt: "2026-11-17T10:00:00.000Z",
  updatedAt: "2026-11-17T10:00:00.000Z",
  editedAt: null,
  boosts: [],
  thread: { count: 1, latestAt: "2026-11-17T10:10:00.000Z", people: [ada] },
  ...overrides,
});

function deferredResponse() {
  let resolve!: (response: Response) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Response>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  resetThreadOutbox();
  localStorage.clear();
});

afterEach(() => {
  resetThreadOutbox();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("thread-outbox", () => {
  it("scopes outbox entries by user, room, and parent thread", () => {
    const req = deferredResponse();
    vi.spyOn(globalThis, "fetch").mockReturnValue(req.promise);

    const queued = sendQueuedThreadReply("ada", "general", "m1", "<p>Hi</p>", false);
    expect(loadThreadOutbox("ada", "general", "m1")).toEqual([queued]);
    // Different user, room, or thread must never see Ada's unsent reply.
    expect(loadThreadOutbox("grace", "general", "m1")).toEqual([]);
    expect(loadThreadOutbox("ada", "design", "m1")).toEqual([]);
    expect(loadThreadOutbox("ada", "general", "m2")).toEqual([]);
    expect(localStorage.getItem(threadOutboxKey("ada", "general", "m1"))).not.toBeNull();
  });

  it("persists an entry synchronously, sends over HTTP, and clears storage on 201", async () => {
    const req = deferredResponse();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockReturnValue(req.promise);
    const events: ThreadOutboxEvent[] = [];
    const unsubscribe = subscribeThreadOutbox("ada", "general", "m1", (event) => events.push(event));
    const onConfirmed = vi.fn();

    const queued = sendQueuedThreadReply("ada", "general", "m1", "<p>Shipped</p>", true, { onConfirmed });
    expect(queued.error).toBeNull();
    expect(queued.alsoSend).toBe(true);
    expect(loadThreadOutbox("ada", "general", "m1")).toEqual([queued]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe("/api/rooms/general/threads/m1/replies");
    expect(JSON.parse(String(init?.body)) as ThreadReplyBody).toEqual({
      clientMessageId: queued.clientMessageId,
      body: "<p>Shipped</p>",
      alsoSend: true,
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({ type: "changed", entries: [queued] });

    const created: ThreadReplyCreated = {
      message: makeReply("r1", queued.clientMessageId, ada, { body: queued.body, plainText: "Shipped", alsoSent: true }),
      parent: parentMessage(),
    };
    req.resolve(Response.json(created, { status: 201 }));
    await vi.waitFor(() => expect(onConfirmed).toHaveBeenCalledWith(created));

    expect(loadThreadOutbox("ada", "general", "m1")).toEqual([]);
    expect(localStorage.getItem(threadOutboxKey("ada", "general", "m1"))).toBeNull();
    expect(events.at(-1)).toEqual({ type: "confirmed", entries: [], clientMessageId: queued.clientMessageId, created });
    unsubscribe();
  });

  it("flips persisted error:null entries to retryable Not sent after a reload when not in flight", () => {
    const key = threadOutboxKey("ada", "general", "m1");
    const orphaned: QueuedThreadReply = {
      clientMessageId: "uuid-orphaned",
      roomId: "general",
      parentId: "m1",
      body: "<p>Mid-flight before reload</p>",
      alsoSend: true,
      createdAt: "2026-11-17T10:05:00.000Z",
      error: null,
      retryable: false,
    };
    localStorage.setItem(key, JSON.stringify([orphaned]));

    const loaded = loadThreadOutbox("ada", "general", "m1");
    expect(loaded).toEqual([{ ...orphaned, error: "Not sent", retryable: true }]);
  });

  it("handles navigating away while in flight: clears on success, marks failed on error, and stays live on remount", async () => {
    // 1) POST succeeds while no subscriber is mounted: entry vanishes from localStorage.
    const req1 = deferredResponse();
    vi.spyOn(globalThis, "fetch").mockReturnValueOnce(req1.promise);
    const first = sendQueuedThreadReply("ada", "general", "m1", "<p>Away success</p>", false);
    req1.resolve(Response.json({ message: makeReply("r1", first.clientMessageId), parent: parentMessage() } satisfies ThreadReplyCreated, { status: 201 }));
    await vi.waitFor(() => expect(localStorage.getItem(threadOutboxKey("ada", "general", "m1"))).toBeNull());
    expect(loadThreadOutbox("ada", "general", "m1")).toEqual([]);

    // 2) POST fails while unmounted: entry updates in localStorage with error + retryable.
    const req2 = deferredResponse();
    vi.spyOn(globalThis, "fetch").mockReturnValueOnce(req2.promise);
    const second = sendQueuedThreadReply("ada", "general", "m1", "<p>Away fail</p>", false);
    req2.resolve(Response.json({ error: "Server busy" }, { status: 503 }));
    await vi.waitFor(() => expect(loadThreadOutbox("ada", "general", "m1")[0]?.error).toBe("Server busy"));
    expect(loadThreadOutbox("ada", "general", "m1")[0]?.retryable).toBe(true);
    discardQueuedThreadReply("ada", "general", "m1", second.clientMessageId);

    // 3) Navigating back while STILL in flight: shows as sending (error: null) and updates live when settled.
    const req3 = deferredResponse();
    vi.spyOn(globalThis, "fetch").mockReturnValueOnce(req3.promise);
    const third = sendQueuedThreadReply("ada", "general", "m1", "<p>Still flying</p>", false);
    // Simulate returning and re-subscribing before req3 settles.
    expect(loadThreadOutbox("ada", "general", "m1")).toEqual([{ ...third, error: null }]);
    const returnedEvents: ThreadOutboxEvent[] = [];
    const unsub = subscribeThreadOutbox("ada", "general", "m1", (event) => returnedEvents.push(event));
    const created: ThreadReplyCreated = { message: makeReply("r3", third.clientMessageId), parent: parentMessage() };
    req3.resolve(Response.json(created, { status: 201 }));
    await vi.waitFor(() => expect(returnedEvents).toHaveLength(1));
    expect(returnedEvents[0]).toEqual({ type: "confirmed", entries: [], clientMessageId: third.clientMessageId, created });
    unsub();
  });

  it("retries with the exact same clientMessageId, prevents duplicate concurrent retries, and refuses non-retryable 4xx entries", async () => {
    const sent: ThreadReplyBody[] = [];
    const req1 = deferredResponse();
    const req2 = deferredResponse();
    vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => {
      sent.push(JSON.parse(String(init?.body)) as ThreadReplyBody);
      return sent.length === 1 ? req1.promise : req2.promise;
    });

    const queued = sendQueuedThreadReply("ada", "general", "m1", "<p>Try again</p>", true);
    req1.reject(new TypeError("Failed to fetch"));
    await vi.waitFor(() => expect(loadThreadOutbox("ada", "general", "m1")[0]?.error).toMatch(/Couldn't reach Ember/));

    const retrying = retryQueuedThreadReply("ada", "general", "m1", queued.clientMessageId);
    expect(retrying?.clientMessageId).toBe(queued.clientMessageId);
    expect(retrying?.error).toBeNull();
    // Duplicate retry while in flight must not send a second HTTP POST.
    retryQueuedThreadReply("ada", "general", "m1", queued.clientMessageId);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual(sent[1]);

    req2.resolve(Response.json({ message: makeReply("r1", queued.clientMessageId), parent: parentMessage() } satisfies ThreadReplyCreated, { status: 201 }));
    await vi.waitFor(() => expect(loadThreadOutbox("ada", "general", "m1")).toEqual([]));

    // Permanent 4xx entry cannot be retried.
    const req3 = deferredResponse();
    vi.spyOn(globalThis, "fetch").mockReturnValueOnce(req3.promise);
    const permanent = sendQueuedThreadReply("ada", "general", "m1", "<p>Gone</p>", false);
    req3.resolve(Response.json({ error: "Thread deleted" }, { status: 404 }));
    await vi.waitFor(() => expect(loadThreadOutbox("ada", "general", "m1")[0]?.error).toBe("Thread deleted"));
    expect(loadThreadOutbox("ada", "general", "m1")[0]?.retryable).toBe(false);
    expect(retryQueuedThreadReply("ada", "general", "m1", permanent.clientMessageId)).toBeNull();
  });

  it("allows retrying an orphaned mid-flight entry after reload using its original clientMessageId", async () => {
    const key = threadOutboxKey("ada", "general", "m1");
    const orphaned: QueuedThreadReply = {
      clientMessageId: "uuid-reloaded",
      roomId: "general",
      parentId: "m1",
      body: "<p>After reload</p>",
      alsoSend: true,
      createdAt: "2026-11-17T10:05:00.000Z",
      error: null,
      retryable: false,
    };
    localStorage.setItem(key, JSON.stringify([orphaned]));

    let posted: ThreadReplyBody | null = null;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      posted = JSON.parse(String(init?.body)) as ThreadReplyBody;
      return Response.json({ message: makeReply("r1", posted.clientMessageId), parent: parentMessage() } satisfies ThreadReplyCreated, { status: 201 });
    });

    const retried = retryQueuedThreadReply("ada", "general", "m1", "uuid-reloaded");
    expect(retried?.clientMessageId).toBe("uuid-reloaded");
    await vi.waitFor(() => expect(loadThreadOutbox("ada", "general", "m1")).toEqual([]));
    expect(posted).toEqual({ clientMessageId: "uuid-reloaded", body: "<p>After reload</p>", alsoSend: true });
  });

  it("reconciles entries matched by clientMessageId for the same user and prevents late network errors from resurrecting them", async () => {
    const req = deferredResponse();
    vi.spyOn(globalThis, "fetch").mockReturnValue(req.promise);

    const queued = sendQueuedThreadReply("ada", "general", "m1", "<p>Dropped response</p>", false);
    // Another user's message with the same clientMessageId must NOT reconcile Ada's entry.
    expect(reconcileThreadOutbox("ada", "general", "m1", [makeReply("r-other", queued.clientMessageId, grace)])).toHaveLength(1);

    const events: ThreadOutboxEvent[] = [];
    const unsub = subscribeThreadOutbox("ada", "general", "m1", (event) => events.push(event));
    // Ada's own reply from GET /api/threads reconciles and removes it from storage.
    expect(reconcileThreadOutbox("ada", "general", "m1", [makeReply("r-ada", queued.clientMessageId, ada)])).toEqual([]);
    expect(localStorage.getItem(threadOutboxKey("ada", "general", "m1"))).toBeNull();
    expect(events).toEqual([{ type: "changed", entries: [] }]);

    // Even if the original POST later fails with a network error, the confirmed reply does not resurrect.
    req.reject(new TypeError("Failed to fetch"));
    await Promise.resolve();
    await Promise.resolve();
    expect(loadThreadOutbox("ada", "general", "m1")).toEqual([]);
    expect(events).toHaveLength(1);
    unsub();
  });

  it("classifies 401, 4xx permanent, 408/429/5xx, and network errors accurately", async () => {
    expect(classifyReplyError(new ApiError(401, "Sign in again"))).toEqual({ error: "Sign in again", retryable: true, signedOut: true });
    expect(classifyReplyError(new ApiError(400, "Invalid body"))).toEqual({ error: "Invalid body", retryable: false, signedOut: false });
    expect(classifyReplyError(new ApiError(403, "Forbidden"))).toEqual({ error: "Forbidden", retryable: false, signedOut: false });
    expect(classifyReplyError(new ApiError(404, "Thread deleted"))).toEqual({ error: "Thread deleted", retryable: false, signedOut: false });
    expect(classifyReplyError(new ApiError(422, "Blocked word"))).toEqual({ error: "Blocked word", retryable: false, signedOut: false });
    expect(classifyReplyError(new ApiError(408, "Timed out"))).toEqual({ error: "Timed out", retryable: true, signedOut: false });
    expect(classifyReplyError(new ApiError(429, "Slow down"))).toEqual({ error: "Slow down", retryable: true, signedOut: false });
    expect(classifyReplyError(new ApiError(500, "Server error"))).toEqual({ error: "Server error", retryable: true, signedOut: false });
    expect(classifyReplyError(new ApiError(503, ""))).toEqual({ error: "Not sent", retryable: true, signedOut: false });
    expect(classifyReplyError(new TypeError("Failed to fetch"))).toEqual({
      error: "Couldn't reach Ember. Check your connection and try again.",
      retryable: true,
      signedOut: false,
    });

    // 401 keeps entry safe in user-scoped localStorage as retryable and calls onSignedOut.
    const onSignedOut = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ error: "Session expired" }, { status: 401 }));
    sendQueuedThreadReply("ada", "general", "m1", "<p>Keep me safe</p>", false, { onSignedOut });
    await vi.waitFor(() => expect(onSignedOut).toHaveBeenCalledTimes(1));
    expect(loadThreadOutbox("ada", "general", "m1")).toMatchObject([
      { body: "<p>Keep me safe</p>", error: "Session expired", retryable: true },
    ]);
  });

  it("handles corrupt JSON, SecurityError, and QuotaExceededError without crashing or losing the in-tab outbox", async () => {
    const key = threadOutboxKey("ada", "general", "m1");
    localStorage.setItem(key, "{not valid json");
    expect(loadThreadOutbox("ada", "general", "m1")).toEqual([]);

    localStorage.setItem(key, JSON.stringify({ wrong: true }));
    expect(loadThreadOutbox("ada", "general", "m1")).toEqual([]);

    const validEntry: QueuedThreadReply = {
      clientMessageId: "c-valid",
      roomId: "general",
      parentId: "m1",
      body: "<p>Valid</p>",
      alsoSend: false,
      createdAt: "2026-11-17T10:00:00.000Z",
      error: "Not sent",
      retryable: true,
    };
    localStorage.setItem(
      key,
      JSON.stringify([
        null,
        { bad: true },
        { ...validEntry, roomId: "other-room" },
        validEntry,
        validEntry, // duplicate clientMessageId filtered out
      ]),
    );
    expect(loadThreadOutbox("ada", "general", "m1")).toEqual([validEntry]);
    localStorage.clear();

    // SecurityError on getItem/setItem/removeItem: still works in memory for the current tab.
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is full", "QuotaExceededError");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });

    const sentIds: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as ThreadReplyBody;
      sentIds.push(body.clientMessageId);
      if (sentIds.length === 1) throw new TypeError("Failed to fetch");
      return Response.json({ message: makeReply("r1", body.clientMessageId), parent: parentMessage() } satisfies ThreadReplyCreated, { status: 201 });
    });

    const queued = sendQueuedThreadReply("ada", "general", "m1", "<p>Quota full</p>", false);
    await vi.waitFor(() => expect(loadThreadOutbox("ada", "general", "m1")[0]?.error).toMatch(/Couldn't reach Ember/));
    retryQueuedThreadReply("ada", "general", "m1", queued.clientMessageId);
    await vi.waitFor(() => expect(loadThreadOutbox("ada", "general", "m1")).toEqual([]));
    expect(sentIds).toEqual([queued.clientMessageId, queued.clientMessageId]);
  });

  it("never resurrects a mid-flight discarded reply when its HTTP POST later rejects or resolves 201", async () => {
    const key = threadOutboxKey("ada", "general", "m1");
    const events: ThreadOutboxEvent[] = [];
    const unsub = subscribeThreadOutbox("ada", "general", "m1", (event) => events.push(event));

    // Case 1: Discarded mid-flight, then POST later rejects with a network error.
    const req1 = deferredResponse();
    vi.spyOn(globalThis, "fetch").mockReturnValueOnce(req1.promise);
    const first = sendQueuedThreadReply("ada", "general", "m1", "<p>Discard then fail</p>", false);
    expect(hasQueuedThreadReplies("ada", "general", "m1")).toBe(true);
    discardQueuedThreadReply("ada", "general", "m1", first.clientMessageId);
    expect(hasQueuedThreadReplies("ada", "general", "m1")).toBe(false);
    expect(localStorage.getItem(key)).toBeNull();

    req1.reject(new TypeError("Failed to fetch"));
    await Promise.resolve();
    await Promise.resolve();
    expect(hasQueuedThreadReplies("ada", "general", "m1")).toBe(false);
    expect(loadThreadOutbox("ada", "general", "m1")).toEqual([]);
    expect(localStorage.getItem(key)).toBeNull();
    expect(events.map((event) => event.type)).toEqual(["changed", "changed"]);

    // Case 2: Discarded mid-flight, then POST later resolves 201.
    const req2 = deferredResponse();
    vi.spyOn(globalThis, "fetch").mockReturnValueOnce(req2.promise);
    const second = sendQueuedThreadReply("ada", "general", "m1", "<p>Discard then 201</p>", false);
    expect(hasQueuedThreadReplies("ada", "general", "m1")).toBe(true);
    discardQueuedThreadReply("ada", "general", "m1", second.clientMessageId);
    expect(hasQueuedThreadReplies("ada", "general", "m1")).toBe(false);

    const created: ThreadReplyCreated = { message: makeReply("r-late", second.clientMessageId), parent: parentMessage() };
    req2.resolve(Response.json(created, { status: 201 }));
    await vi.waitFor(() => expect(events.at(-1)?.type).toBe("confirmed"));
    expect(hasQueuedThreadReplies("ada", "general", "m1")).toBe(false);
    expect(loadThreadOutbox("ada", "general", "m1")).toEqual([]);
    expect(localStorage.getItem(key)).toBeNull();
    expect(events.at(-1)).toEqual({ type: "confirmed", entries: [], clientMessageId: second.clientMessageId, created });
    unsub();
  });
});
