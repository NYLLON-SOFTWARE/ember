import type { CloseCode, UserId } from "@ember/protocol";
import { statement, type Db } from "../db";
import { OUTSIDE_AI_TAG, OUTSIDE_CONNECTION_TAG_PREFIX } from "../revocations";
import { ACTIVE, setSetting } from "../workspace-store";

// What the Workspace keeps of outside AI (migrations/0062_outside_ai.sql): the AI apps that registered
// themselves, and each app connected as one person, from the code its person's answer sends it back
// with to the tokens it then asks with, and the refresh tokens it has replaced. Every token is kept as
// its digest alone.

/** An AI app that registered itself: the id Ember gave it, the name it gave, and where it may have a browser sent back. */
export interface OutsideClient {
  id: string;
  name: string;
  redirectUris: string[];
}

/** A connection as its person's answer begins it: the app, what it's allowed, and the code it's sent back with, by its digest, with the challenge it proves it began with. */
export interface NewOutsideConnection {
  id: string;
  userId: UserId;
  clientId: string;
  clientName: string;
  redirectUri: string;
  scope: string;
  resource: string | null;
  codeDigest: string;
  codeChallenge: string;
  codeExpiresAt: string;
}

/** The tokens of a connection, by their digests, with when each expires. */
export interface OutsideTokens {
  accessDigest: string;
  accessExpiresAt: string;
  refreshDigest: string;
  refreshExpiresAt: string;
}

/** A connection as Ember keeps it: whose, which app's, what it's allowed, and whether the app has exchanged its code for tokens. */
export interface StoredOutsideConnection {
  id: string;
  userId: UserId;
  clientId: string;
  clientName: string;
  redirectUri: string;
  scope: string;
  resource: string | null;
  codeChallenge: string;
  codeExpiresAt: string;
  exchanged: boolean;
  refreshExpiresAt: string | null;
  createdAt: string;
  usedAt: string | null;
}

interface ConnectionRow {
  id: string;
  user_id: UserId;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  scope: string;
  resource: string | null;
  code_challenge: string;
  code_expires_at: string;
  access_digest: string | null;
  refresh_expires_at: string | null;
  created_at: string;
  used_at: string | null;
}

const connection = (row: ConnectionRow): StoredOutsideConnection => ({
  id: row.id,
  userId: row.user_id,
  clientId: row.client_id,
  clientName: row.client_name,
  redirectUri: row.redirect_uri,
  scope: row.scope,
  resource: row.resource,
  codeChallenge: row.code_challenge,
  codeExpiresAt: row.code_expires_at,
  exchanged: row.access_digest !== null,
  refreshExpiresAt: row.refresh_expires_at,
  createdAt: row.created_at,
  usedAt: row.used_at,
});

// A connection is good only while its person is: active, and not someone who signed in with just a name.
const CONNECTIONS = `SELECT c.id, c.user_id, c.client_id, c.client_name, c.redirect_uri, c.scope, c.resource, c.code_challenge, c.code_expires_at,
    c.access_digest, c.refresh_expires_at, c.created_at, c.used_at
  FROM outside_connections AS c JOIN users ON users.id = c.user_id AND users.status = ${ACTIVE} AND users.guest = 0`;

const SET_OUTSIDE_AI = setSetting("outside_ai");

/** Queues closing every outside AI socket across every room of anyone with an active outside connection. */
const QUEUE_ALL_OUTSIDE_REVOCATIONS = `INSERT INTO pending_revocations (room_id, tag, code, due_at)
  SELECT DISTINCT memberships.room_id, ?, ?, ? FROM outside_connections JOIN memberships ON memberships.user_id = outside_connections.user_id
  RETURNING id`;

/** Queues closing the sockets of one outside connection `id` in every room its person is in. */
const QUEUE_CONNECTION_REVOCATIONS = `INSERT INTO pending_revocations (room_id, tag, code, due_at)
  SELECT memberships.room_id, ? || outside_connections.id, ?, ? FROM outside_connections JOIN memberships ON memberships.user_id = outside_connections.user_id
  WHERE outside_connections.id = ? RETURNING id`;

/** Queues closing the sockets of one outside connection `id` owned by `user_id` in every room they're in. */
const QUEUE_USER_CONNECTION_REVOCATIONS = `INSERT INTO pending_revocations (room_id, tag, code, due_at)
  SELECT memberships.room_id, ? || outside_connections.id, ?, ? FROM outside_connections JOIN memberships ON memberships.user_id = outside_connections.user_id
  WHERE outside_connections.id = ? AND outside_connections.user_id = ? RETURNING id`;

/** Queues closing the sockets of any connection of `client_id` matching `token_digest` (access or refresh). */
const QUEUE_TOKEN_REVOCATIONS = `INSERT INTO pending_revocations (room_id, tag, code, due_at)
  SELECT memberships.room_id, ? || outside_connections.id, ?, ? FROM outside_connections JOIN memberships ON memberships.user_id = outside_connections.user_id
  WHERE outside_connections.client_id = ? AND (outside_connections.access_digest = ? OR outside_connections.refresh_digest = ?) RETURNING id`;

/** Queues closing the sockets of any connection whose spent refresh token `digest` has not yet expired. */
const QUEUE_SPENT_REVOCATIONS = `INSERT INTO pending_revocations (room_id, tag, code, due_at)
  SELECT memberships.room_id, ? || outside_connections.id, ?, ? FROM outside_connections JOIN memberships ON memberships.user_id = outside_connections.user_id
  WHERE outside_connections.id IN (SELECT connection_id FROM outside_spent_tokens WHERE digest = ? AND expires_at > ?) RETURNING id`;

/** Forgets the spent refresh tokens of connections that are gone: it goes in the batch of whatever forgets connections. */
export const FORGET_SPENT_OF_FORGOTTEN = `DELETE FROM outside_spent_tokens WHERE connection_id NOT IN (SELECT id FROM outside_connections)`;

export class OutsideStore {
  constructor(private readonly db: Db) {}

  /**
   * Turns outside AI on or off, recording when. Turning it off queues closing every outside AI
   * socket in affected rooms (returning whether any were queued) and forgets every connection and
   * every app that registered.
   */
  async turn(on: boolean, now: string, revoke?: { code: CloseCode; dueAt: number }): Promise<boolean> {
    if (on) {
      await this.db.batch([statement(SET_OUTSIDE_AI, JSON.stringify(true), now)]);
      return false;
    }
    const results = await this.db.batch([
      ...(revoke ? [statement(QUEUE_ALL_OUTSIDE_REVOCATIONS, OUTSIDE_AI_TAG, revoke.code, revoke.dueAt)] : []),
      statement(SET_OUTSIDE_AI, JSON.stringify(false), now),
      statement(`DELETE FROM outside_connections`),
      statement(`DELETE FROM outside_spent_tokens`),
      statement(`DELETE FROM outside_clients`),
    ]);
    return revoke ? results[0]!.length > 0 : false;
  }

  /**
   * Keeps `client`, an app that registered itself, unless Ember keeps `max` already: answers whether it
   * did. Once there are that many, the ones registered before `staleBefore` that nobody is connecting
   * or connected through are forgotten first: a connection whose code or refresh token has expired
   * keeps no app.
   */
  async register(client: OutsideClient, now: string, max: number, staleBefore: string): Promise<boolean> {
    const [, registered] = (await this.db.batch([
      statement(
        `DELETE FROM outside_clients WHERE created_at < ?1 AND (SELECT count(*) FROM outside_clients) >= ?2
           AND NOT EXISTS (SELECT 1 FROM outside_connections WHERE client_id = outside_clients.id
             AND ((access_digest IS NULL AND code_expires_at > ?3) OR (access_digest IS NOT NULL AND refresh_expires_at > ?3)))`,
        staleBefore,
        max,
        now,
      ),
      statement(
        `INSERT INTO outside_clients (id, name, redirect_uris, created_at)
         SELECT ?1, ?2, ?3, ?4 WHERE (SELECT count(*) FROM outside_clients) < ?5 RETURNING id`,
        ...[client.id, client.name, JSON.stringify(client.redirectUris), now, max],
      ),
    ])) as [unknown[], unknown[]];
    return registered.length > 0;
  }

  /** The app that registered itself as `id`, or null. */
  async client(id: string): Promise<OutsideClient | null> {
    const [row] = await this.db.all<{ id: string; name: string; redirect_uris: string }>(`SELECT id, name, redirect_uris FROM outside_clients WHERE id = ?`, id);
    return row ? { id: row.id, name: row.name, redirectUris: JSON.parse(row.redirect_uris) as string[] } : null;
  }

  /**
   * Begins `begun`, unless its person has `max` connections already: answers whether it did. Theirs
   * that came to nothing are forgotten first: the ones whose code expired unexchanged, and whose
   * refresh token has.
   */
  async begin(begun: NewOutsideConnection, now: string, max: number): Promise<boolean> {
    const [, , , kept] = (await this.db.batch([
      statement(`DELETE FROM outside_connections WHERE user_id = ? AND access_digest IS NULL AND code_expires_at <= ?`, begun.userId, now),
      statement(`DELETE FROM outside_connections WHERE user_id = ? AND refresh_expires_at <= ?`, begun.userId, now),
      statement(FORGET_SPENT_OF_FORGOTTEN),
      statement(
        `INSERT INTO outside_connections (id, user_id, client_id, client_name, redirect_uri, scope, resource, code_digest, code_challenge, code_expires_at, created_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11 WHERE (SELECT count(*) FROM outside_connections WHERE user_id = ?2) < ?12 RETURNING id`,
        ...[begun.id, begun.userId, begun.clientId, begun.clientName, begun.redirectUri, begun.scope, begun.resource, begun.codeDigest, begun.codeChallenge, begun.codeExpiresAt, now, max],
      ),
    ])) as [unknown[], unknown[], unknown[], unknown[]];
    return kept.length > 0;
  }

  /** The connection whose code has the digest `codeDigest`, exchanged or not, or null. */
  async byCode(codeDigest: string): Promise<StoredOutsideConnection | null> {
    const [row] = await this.db.all<ConnectionRow>(`${CONNECTIONS} WHERE c.code_digest = ?`, codeDigest);
    return row ? connection(row) : null;
  }

  /**
   * Gives the connection `id` its first `tokens`, while its code is unexchanged and hasn't expired:
   * answers whether it was. A connection that began without saying where it connects to is for
   * `resource` from now on, if that's given.
   */
  async exchange(id: string, tokens: OutsideTokens, resource: string | null, now: string): Promise<boolean> {
    const [exchanged] = (await this.db.batch([
      statement(
        `UPDATE outside_connections SET access_digest = ?, access_expires_at = ?, refresh_digest = ?, refresh_expires_at = ?, resource = coalesce(resource, ?)
         WHERE id = ? AND access_digest IS NULL AND code_expires_at > ? RETURNING id`,
        ...[tokens.accessDigest, tokens.accessExpiresAt, tokens.refreshDigest, tokens.refreshExpiresAt, resource, id, now],
      ),
    ])) as [unknown[]];
    return exchanged.length > 0;
  }

  /** The connection whose refresh token has the digest `refreshDigest`, or null. */
  async byRefresh(refreshDigest: string): Promise<StoredOutsideConnection | null> {
    const [row] = await this.db.all<ConnectionRow>(`${CONNECTIONS} WHERE c.refresh_digest = ?`, refreshDigest);
    return row ? connection(row) : null;
  }

  /**
   * Gives the connection `id` its next `tokens`, in place of the ones the refresh token with the digest
   * `was` came with, while that's still its refresh token: answers whether it was. The one it replaces
   * is kept as spent, until `now` passes when it would have expired.
   */
  async rotate(id: string, was: string, tokens: OutsideTokens, now: string): Promise<boolean> {
    const [, , rotated] = (await this.db.batch([
      statement(`DELETE FROM outside_spent_tokens WHERE connection_id = ? AND expires_at <= ?`, id, now),
      statement(
        `INSERT INTO outside_spent_tokens (digest, connection_id, expires_at)
         SELECT refresh_digest, id, refresh_expires_at FROM outside_connections WHERE id = ? AND refresh_digest = ?`,
        id,
        was,
      ),
      statement(
        `UPDATE outside_connections SET access_digest = ?, access_expires_at = ?, refresh_digest = ?, refresh_expires_at = ?
         WHERE id = ? AND refresh_digest = ? RETURNING id`,
        ...[tokens.accessDigest, tokens.accessExpiresAt, tokens.refreshDigest, tokens.refreshExpiresAt, id, was],
      ),
    ])) as [unknown[], unknown[], unknown[]];
    return rotated.length > 0;
  }

  /**
   * Forgets the connection one of whose refresh tokens, spent since, has the digest `spentDigest`:
   * something has a copy of it. One that would have expired by `now` ends nothing, whether or not it's
   * been forgotten yet, as any expired token is only refused. Returns forgotten connection ids and
   * whether room revocations were queued.
   */
  async forgetSpent(spentDigest: string, now: string, revoke?: { code: CloseCode; dueAt: number }): Promise<{ ids: string[]; queued: boolean }> {
    const results = await this.db.batch([
      ...(revoke ? [statement(QUEUE_SPENT_REVOCATIONS, OUTSIDE_CONNECTION_TAG_PREFIX, revoke.code, revoke.dueAt, spentDigest, now)] : []),
      statement(
        `DELETE FROM outside_connections WHERE id IN (SELECT connection_id FROM outside_spent_tokens WHERE digest = ? AND expires_at > ?) RETURNING id`,
        spentDigest,
        now,
      ),
      statement(FORGET_SPENT_OF_FORGOTTEN),
    ]);
    const queued = revoke ? results[0]!.length > 0 : false;
    const deleted = (results[revoke ? 1 : 0] as Array<{ id: string }>).map((row) => row.id);
    return { ids: deleted, queued };
  }

  /** The connection whose access token has the digest `accessDigest`, while that hasn't expired, or null. */
  async byAccess(accessDigest: string, now: string): Promise<StoredOutsideConnection | null> {
    const [row] = await this.db.all<ConnectionRow>(`${CONNECTIONS} WHERE c.access_digest = ? AND c.access_expires_at > ?`, accessDigest, now);
    return row ? connection(row) : null;
  }

  /**
   * The active, exchanged connection `id`, whose refresh token hasn't expired and whose owner is
   * active and not a guest, or null. Used to validate short-lived MCP App embed tokens against live
   * connection state.
   */
  async byId(id: string, now: string): Promise<StoredOutsideConnection | null> {
    const [row] = await this.db.all<ConnectionRow>(`${CONNECTIONS} WHERE c.id = ? AND c.access_digest IS NOT NULL AND c.refresh_expires_at > ?`, id, now);
    return row ? connection(row) : null;
  }

  /** Records that the app of the connection `id` asked Ember something at `now`. */
  async touch(id: string, now: string): Promise<void> {
    await this.db.batch([statement(`UPDATE outside_connections SET used_at = ? WHERE id = ?`, now, id)]);
  }

  /** Forgets the connection `id`, queueing closing its room sockets when `revoke` is given. */
  async forget(id: string, revoke?: { code: CloseCode; dueAt: number }): Promise<boolean> {
    const results = await this.db.batch([
      ...(revoke ? [statement(QUEUE_CONNECTION_REVOCATIONS, OUTSIDE_CONNECTION_TAG_PREFIX, revoke.code, revoke.dueAt, id)] : []),
      statement(`DELETE FROM outside_connections WHERE id = ?`, id),
      statement(`DELETE FROM outside_spent_tokens WHERE connection_id = ?`, id),
    ]);
    return revoke ? results[0]!.length > 0 : false;
  }

  /**
   * Forgets the connection of the app `clientId` one of whose tokens has the digest `tokenDigest`, if
   * there is one, queueing closing its room sockets when `revoke` is given.
   */
  async forgetByToken(tokenDigest: string, clientId: string, revoke?: { code: CloseCode; dueAt: number }): Promise<{ ids: string[]; queued: boolean }> {
    const results = await this.db.batch([
      ...(revoke ? [statement(QUEUE_TOKEN_REVOCATIONS, OUTSIDE_CONNECTION_TAG_PREFIX, revoke.code, revoke.dueAt, clientId, tokenDigest, tokenDigest)] : []),
      statement(`DELETE FROM outside_connections WHERE access_digest = ? AND client_id = ? RETURNING id`, tokenDigest, clientId),
      statement(`DELETE FROM outside_connections WHERE refresh_digest = ? AND client_id = ? RETURNING id`, tokenDigest, clientId),
      statement(FORGET_SPENT_OF_FORGOTTEN),
    ]);
    const offset = revoke ? 1 : 0;
    const ids = [...(results[offset] as Array<{ id: string }>), ...(results[offset + 1] as Array<{ id: string }>)].map((row) => row.id);
    return { ids: [...new Set(ids)], queued: revoke ? results[0]!.length > 0 : false };
  }

  /** The apps connected as `userId`, newest first: the ones that exchanged their code, whose refresh token hasn't expired. */
  async connectionsOf(userId: UserId, now: string): Promise<StoredOutsideConnection[]> {
    const rows = await this.db.all<ConnectionRow>(
      `${CONNECTIONS} WHERE c.user_id = ? AND c.access_digest IS NOT NULL AND c.refresh_expires_at > ? ORDER BY c.created_at DESC, c.id DESC`,
      userId,
      now,
    );
    return rows.map(connection);
  }

  /** Forgets the connection `id` of `userId`'s, queueing closing its room sockets when `revoke` is given. */
  async disconnect(userId: UserId, id: string, revoke?: { code: CloseCode; dueAt: number }): Promise<{ disconnected: boolean; queued: boolean }> {
    const results = await this.db.batch([
      ...(revoke ? [statement(QUEUE_USER_CONNECTION_REVOCATIONS, OUTSIDE_CONNECTION_TAG_PREFIX, revoke.code, revoke.dueAt, id, userId)] : []),
      statement(`DELETE FROM outside_connections WHERE id = ? AND user_id = ? RETURNING id`, id, userId),
      statement(FORGET_SPENT_OF_FORGOTTEN),
    ]);
    const queued = revoke ? results[0]!.length > 0 : false;
    const forgotten = results[revoke ? 1 : 0] as unknown[];
    return { disconnected: forgotten.length > 0, queued };
  }
}
