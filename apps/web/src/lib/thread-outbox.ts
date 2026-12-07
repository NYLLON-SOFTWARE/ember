import type { Message, RoomId, ThreadReplyCreated, User, UserId } from "@ember/protocol";
import { ApiError, isSignedOut, postThreadReply } from "./api";

/** One queued inline thread reply kept in this browser until the server confirms it or the writer discards it. */
export interface QueuedThreadReply {
  clientMessageId: string;
  roomId: RoomId;
  parentId: string;
  body: string;
  alsoSend: boolean;
  createdAt: string;
  error: string | null;
  retryable: boolean;
}

export type ThreadOutboxEvent =
  | { type: "changed"; entries: QueuedThreadReply[] }
  | { type: "confirmed"; entries: QueuedThreadReply[]; clientMessageId: string; created: ThreadReplyCreated }
  | { type: "failed"; entries: QueuedThreadReply[]; clientMessageId: string; error: unknown; signedOut: boolean };

export type ThreadOutboxListener = (event: ThreadOutboxEvent) => void;

export interface SendThreadReplyOptions {
  /** Called once the server confirms the reply, even if its card unmounted while in flight. */
  onConfirmed?: (created: ThreadReplyCreated) => void;
  /** Called when the request fails with 401 so the workspace can end the expired session. */
  onSignedOut?: (error: unknown) => void;
  /** Called when a queued reply fails to send. */
  onFailed?: (error: unknown, classified: { error: string; retryable: boolean; signedOut: boolean }) => void;
}

const NOT_SENT = "Not sent";
const UNREACHABLE = "Couldn't reach Ember. Check your connection and try again.";

/** Active HTTP POSTs by `<outboxKey>:<clientMessageId>`, surviving card unmounts within the same page session. */
const inFlight = new Map<string, Promise<void>>();

/**
 * Fallback outboxes kept in memory when `localStorage` throws (`SecurityError`, `QuotaExceededError`),
 * authoritative over storage until a write succeeds again.
 */
const memoryOutboxes = new Map<string, QueuedThreadReply[]>();

/** Active subscribers by outbox key. */
const listeners = new Map<string, Set<ThreadOutboxListener>>();

/** Per-user, per-thread storage key so switching accounts on a shared browser never leaks another user's outbox. */
export const threadOutboxKey = (userId: UserId, roomId: RoomId, parentId: string) =>
  `ember:thread-outbox:${encodeURIComponent(userId)}:${encodeURIComponent(roomId)}:${encodeURIComponent(parentId)}`;

const flightKey = (key: string, clientMessageId: string) => `${key}:${clientMessageId}`;

/** User-facing reason for a failed HTTP thread reply. */
export function reasonForReplyError(error: unknown): string {
  if (error instanceof ApiError) {
    const message = error.message.trim();
    return message || NOT_SENT;
  }
  return UNREACHABLE;
}

/** Classifies a thread reply error into display text, whether retrying can succeed, and whether the session ended. */
export function classifyReplyError(error: unknown): { error: string; retryable: boolean; signedOut: boolean } {
  if (isSignedOut(error)) return { error: reasonForReplyError(error), retryable: true, signedOut: true };
  if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
    return { error: reasonForReplyError(error), retryable: false, signedOut: false };
  }
  return { error: reasonForReplyError(error), retryable: true, signedOut: false };
}

function isQueuedThreadReply(value: unknown): value is QueuedThreadReply {
  const entry = value as Partial<QueuedThreadReply> | null;
  return (
    typeof entry === "object" &&
    entry !== null &&
    typeof entry.clientMessageId === "string" &&
    entry.clientMessageId.length > 0 &&
    typeof entry.roomId === "string" &&
    entry.roomId.length > 0 &&
    typeof entry.parentId === "string" &&
    entry.parentId.length > 0 &&
    typeof entry.body === "string" &&
    typeof entry.alsoSend === "boolean" &&
    typeof entry.createdAt === "string" &&
    (entry.error === null || typeof entry.error === "string") &&
    typeof entry.retryable === "boolean"
  );
}

function readRawEntries(key: string, roomId: RoomId, parentId: string): QueuedThreadReply[] {
  const cached = memoryOutboxes.get(key);
  if (cached !== undefined) return cached;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const entries: QueuedThreadReply[] = [];
    for (const item of parsed) {
      if (!isQueuedThreadReply(item)) continue;
      if (item.roomId !== roomId || item.parentId !== parentId) continue;
      if (seen.has(item.clientMessageId)) continue;
      seen.add(item.clientMessageId);
      entries.push(item);
    }
    return entries;
  } catch {
    return [];
  }
}

function writeRawEntries(key: string, entries: QueuedThreadReply[]): void {
  try {
    if (entries.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(entries));
    memoryOutboxes.delete(key);
  } catch {
    // Storage can be unavailable or full; keep the entries in memory for the lifetime of this page.
    memoryOutboxes.set(key, entries);
  }
}

function normalizeEntries(key: string, entries: readonly QueuedThreadReply[]): QueuedThreadReply[] {
  return entries.map((entry) =>
    // A persisted `error: null` entry with no live in-flight request means the page reloaded mid-flight;
    // surface it as retryable "Not sent" so it never gets stuck spinning as sending.
    entry.error === null && !inFlight.has(flightKey(key, entry.clientMessageId))
      ? { ...entry, error: NOT_SENT, retryable: true }
      : { ...entry },
  );
}

function removeEntry(key: string, roomId: RoomId, parentId: string, clientMessageId: string): boolean {
  const existing = readRawEntries(key, roomId, parentId);
  const next = existing.filter((entry) => entry.clientMessageId !== clientMessageId);
  if (next.length === existing.length) return false;
  writeRawEntries(key, next);
  return true;
}

function updateEntryIfPresent(
  key: string,
  roomId: RoomId,
  parentId: string,
  clientMessageId: string,
  update: (entry: QueuedThreadReply) => QueuedThreadReply,
): boolean {
  const existing = readRawEntries(key, roomId, parentId);
  let found = false;
  const next = existing.map((entry) => {
    if (entry.clientMessageId !== clientMessageId) return entry;
    found = true;
    return update(entry);
  });
  if (!found) return false;
  writeRawEntries(key, next);
  return true;
}

function notify(key: string, event: ThreadOutboxEvent): void {
  const active = listeners.get(key);
  if (!active) return;
  for (const listener of [...active]) listener(event);
}

function dispatchQueuedReply(
  userId: UserId,
  roomId: RoomId,
  parentId: string,
  entry: QueuedThreadReply,
  options?: SendThreadReplyOptions,
): void {
  const key = threadOutboxKey(userId, roomId, parentId);
  const fKey = flightKey(key, entry.clientMessageId);
  let settled = false;
  let request: Promise<void> | undefined;
  request = (async () => {
    try {
      const created = await postThreadReply(roomId, parentId, {
        clientMessageId: entry.clientMessageId,
        body: entry.body,
        alsoSend: entry.alsoSend,
      });
      settled = true;
      if (inFlight.get(fKey) === request) inFlight.delete(fKey);
      removeEntry(key, roomId, parentId, entry.clientMessageId);
      const entries = loadThreadOutbox(userId, roomId, parentId);
      notify(key, { type: "confirmed", entries, clientMessageId: entry.clientMessageId, created });
      options?.onConfirmed?.(created);
    } catch (error) {
      settled = true;
      if (inFlight.get(fKey) === request) inFlight.delete(fKey);
      const classified = classifyReplyError(error);
      // Only update if the entry is still queued; a concurrent refresh or discard may already have removed it.
      const stillQueued = updateEntryIfPresent(key, roomId, parentId, entry.clientMessageId, (current) => ({
        ...current,
        error: classified.error,
        retryable: classified.retryable,
      }));
      const entries = loadThreadOutbox(userId, roomId, parentId);
      if (stillQueued || classified.signedOut) {
        notify(key, { type: "failed", entries, clientMessageId: entry.clientMessageId, error, signedOut: classified.signedOut });
      }
      if (stillQueued) options?.onFailed?.(error, classified);
      if (classified.signedOut) options?.onSignedOut?.(error);
    }
  })();
  if (!settled) {
    inFlight.set(fKey, request);
    notify(key, { type: "changed", entries: loadThreadOutbox(userId, roomId, parentId) });
  }
}

/** Loads queued replies for `(userId, roomId, parentId)`, flipping orphaned mid-flight entries to retryable "Not sent". */
export function loadThreadOutbox(userId: UserId, roomId: RoomId, parentId: string): QueuedThreadReply[] {
  const key = threadOutboxKey(userId, roomId, parentId);
  return normalizeEntries(key, readRawEntries(key, roomId, parentId));
}

/** Whether `(userId, roomId, parentId)` currently has any queued or failed replies in the outbox. */
export function hasQueuedThreadReplies(userId: UserId, roomId: RoomId, parentId: string): boolean {
  const key = threadOutboxKey(userId, roomId, parentId);
  return readRawEntries(key, roomId, parentId).length > 0;
}

/** Persists a new optimistic reply with a fresh `clientMessageId`, tracks its HTTP POST in flight, and returns the entry synchronously. */
export function sendQueuedThreadReply(
  userId: UserId,
  roomId: RoomId,
  parentId: string,
  body: string,
  alsoSend: boolean,
  options?: SendThreadReplyOptions,
): QueuedThreadReply {
  const key = threadOutboxKey(userId, roomId, parentId);
  const entry: QueuedThreadReply = {
    clientMessageId: crypto.randomUUID(),
    roomId,
    parentId,
    body,
    alsoSend,
    createdAt: new Date().toISOString(),
    error: null,
    retryable: false,
  };
  const existing = readRawEntries(key, roomId, parentId);
  writeRawEntries(key, [...existing, entry]);
  dispatchQueuedReply(userId, roomId, parentId, entry, options);
  return entry;
}

/** Retries a failed queued reply using its exact original `clientMessageId`, clearing its error while in flight. */
export function retryQueuedThreadReply(
  userId: UserId,
  roomId: RoomId,
  parentId: string,
  clientMessageId: string,
  options?: SendThreadReplyOptions,
): QueuedThreadReply | null {
  const key = threadOutboxKey(userId, roomId, parentId);
  const fKey = flightKey(key, clientMessageId);
  const existing = readRawEntries(key, roomId, parentId);
  const target = existing.find((entry) => entry.clientMessageId === clientMessageId);
  if (!target) return null;
  if (inFlight.has(fKey)) return { ...target };
  if (target.error !== null && !target.retryable) return null;
  const retrying: QueuedThreadReply = { ...target, error: null, retryable: false };
  writeRawEntries(
    key,
    existing.map((entry) => (entry.clientMessageId === clientMessageId ? retrying : entry)),
  );
  dispatchQueuedReply(userId, roomId, parentId, retrying, options);
  return retrying;
}

/** Discards a queued reply from the outbox and notifies active subscribers. */
export function discardQueuedThreadReply(userId: UserId, roomId: RoomId, parentId: string, clientMessageId: string): void {
  const key = threadOutboxKey(userId, roomId, parentId);
  inFlight.delete(flightKey(key, clientMessageId));
  if (!removeEntry(key, roomId, parentId, clientMessageId)) return;
  notify(key, { type: "changed", entries: loadThreadOutbox(userId, roomId, parentId) });
}

/**
 * Removes any queued reply whose `clientMessageId` is already present in `serverReplies` for `userId`,
 * auto-reconciling replies whose HTTP response dropped after the server stored them.
 */
export function reconcileThreadOutbox(
  userId: UserId,
  roomId: RoomId,
  parentId: string,
  serverReplies: ReadonlyArray<Pick<Message, "clientMessageId"> & { creator?: Pick<User, "id"> }>,
): QueuedThreadReply[] {
  const key = threadOutboxKey(userId, roomId, parentId);
  const existing = readRawEntries(key, roomId, parentId);
  if (existing.length === 0) return [];
  const confirmedIds = new Set(
    serverReplies.filter((reply) => reply.creator === undefined || reply.creator.id === userId).map((reply) => reply.clientMessageId),
  );
  if (confirmedIds.size === 0) return normalizeEntries(key, existing);
  const remaining = existing.filter((entry) => !confirmedIds.has(entry.clientMessageId));
  if (remaining.length !== existing.length) {
    for (const entry of existing) {
      if (confirmedIds.has(entry.clientMessageId)) inFlight.delete(flightKey(key, entry.clientMessageId));
    }
    writeRawEntries(key, remaining);
    const normalized = normalizeEntries(key, remaining);
    notify(key, { type: "changed", entries: normalized });
    return normalized;
  }
  return normalizeEntries(key, existing);
}

/** Subscribes to live outbox updates for `(userId, roomId, parentId)`, returning an unsubscribe function. */
export function subscribeThreadOutbox(
  userId: UserId,
  roomId: RoomId,
  parentId: string,
  listener: ThreadOutboxListener,
): () => void {
  const key = threadOutboxKey(userId, roomId, parentId);
  const active = listeners.get(key) ?? new Set();
  listeners.set(key, active.add(listener));
  return () => {
    active.delete(listener);
    if (active.size === 0 && listeners.get(key) === active) listeners.delete(key);
  };
}

/** Whether any mounted view is currently subscribed to `(userId, roomId, parentId)`. */
export function hasThreadOutboxSubscribers(userId: UserId, roomId: RoomId, parentId: string): boolean {
  return (listeners.get(threadOutboxKey(userId, roomId, parentId))?.size ?? 0) > 0;
}

/** Clears in-memory in-flight tracking, fallback storage, and subscribers (for tests). */
export function resetThreadOutbox(): void {
  inFlight.clear();
  memoryOutboxes.clear();
  listeners.clear();
}
