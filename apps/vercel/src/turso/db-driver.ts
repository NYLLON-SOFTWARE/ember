import type { Client, InStatement, InValue, ResultSet, Row } from "@libsql/client";
import type { DbScope, NodeDb, NodeDbDriver, SqlStatement, SqlValue } from "@ember/node-host";
import type { LeaseManager } from "./lease.ts";

const READ_ONLY_LEADING_RE = /^(?:SELECT|EXPLAIN|VALUES)\b/i;
const WITH_LEADING_RE = /^WITH\b/i;
const PRAGMA_LEADING_RE = /^PRAGMA\b/i;
const WRITE_VERB_RE = /^(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|VACUUM|REINDEX|ATTACH|DETACH|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

/**
 * Strips leading SQL whitespace and line/block comments so the leading keyword can be inspected.
 */
function stripLeadingComments(rawSql: string): string {
  const sql = rawSql.charCodeAt(0) === 0xfeff ? rawSql.slice(1) : rawSql;
  const len = sql.length;
  let i = 0;
  while (i < len) {
    const ch = sql.charCodeAt(i);
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d || ch === 0x0c) {
      i += 1;
      continue;
    }
    if (ch === 0x2d && i + 1 < len && sql.charCodeAt(i + 1) === 0x2d) {
      i += 2;
      while (i < len && sql.charCodeAt(i) !== 0x0a) i += 1;
      if (i < len) i += 1;
      continue;
    }
    if (ch === 0x2f && i + 1 < len && sql.charCodeAt(i + 1) === 0x2a) {
      i += 2;
      while (i + 1 < len && !(sql.charCodeAt(i) === 0x2a && sql.charCodeAt(i + 1) === 0x2f)) {
        i += 1;
      }
      i = i + 1 < len ? i + 2 : len;
      continue;
    }
    break;
  }
  return sql.slice(i);
}

/**
 * Scans a single SQLite statement outside quotes, comments, and parenthesized sub-expressions
 * to verify there are no trailing chained statements (`; ...`) and returns top-level tokens.
 * Returns `null` if multiple statements are detected.
 */
function scanTopLevelTokens(sql: string): string[] | null {
  const tokens: string[] = [];
  const len = sql.length;
  let i = 0;
  let depth = 0;
  let sawSemicolon = false;

  while (i < len) {
    const ch = sql.charCodeAt(i);

    // Skip whitespace.
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d || ch === 0x0c) {
      i += 1;
      continue;
    }
    // Line comment.
    if (ch === 0x2d && i + 1 < len && sql.charCodeAt(i + 1) === 0x2d) {
      i += 2;
      while (i < len && sql.charCodeAt(i) !== 0x0a) i += 1;
      continue;
    }
    // Block comment.
    if (ch === 0x2f && i + 1 < len && sql.charCodeAt(i + 1) === 0x2a) {
      i += 2;
      while (i + 1 < len && !(sql.charCodeAt(i) === 0x2a && sql.charCodeAt(i + 1) === 0x2f)) {
        i += 1;
      }
      i = i + 1 < len ? i + 2 : len;
      continue;
    }

    if (sawSemicolon) {
      // Non-comment token after a semicolon means multi-statement SQL.
      return null;
    }

    // String or quoted identifier literal ('...', "...", `...`, [...]).
    if (ch === 0x27 || ch === 0x22 || ch === 0x60) {
      const quote = ch;
      i += 1;
      while (i < len) {
        if (sql.charCodeAt(i) === quote) {
          if (i + 1 < len && sql.charCodeAt(i + 1) === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === 0x5b) {
      i += 1;
      while (i < len && sql.charCodeAt(i) !== 0x5d) i += 1;
      if (i < len) i += 1;
      continue;
    }

    if (ch === 0x28) {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === 0x29) {
      depth = Math.max(0, depth - 1);
      i += 1;
      continue;
    }
    if (ch === 0x3b && depth === 0) {
      sawSemicolon = true;
      i += 1;
      continue;
    }

    if (depth === 0) {
      if (ch === 0x3d) {
        tokens.push("=");
        i += 1;
        continue;
      }
      if (
        (ch >= 0x41 && ch <= 0x5a) ||
        (ch >= 0x61 && ch <= 0x7a) ||
        ch === 0x5f
      ) {
        const start = i;
        i += 1;
        while (i < len) {
          const c = sql.charCodeAt(i);
          if (
            (c >= 0x41 && c <= 0x5a) ||
            (c >= 0x61 && c <= 0x7a) ||
            (c >= 0x30 && c <= 0x39) ||
            c === 0x5f
          ) {
            i += 1;
          } else {
            break;
          }
        }
        tokens.push(sql.slice(start, i));
        continue;
      }
    }

    i += 1;
  }

  return tokens;
}

/**
 * Returns `true` strictly for single-statement read-only SQLite queries (`SELECT`,
 * `EXPLAIN`, `VALUES`, `WITH ... SELECT`, or query-only `PRAGMA`). Mutating queries —
 * including `INSERT/UPDATE/DELETE ... RETURNING` and `WITH ... UPDATE` — return `false`
 * so they execute under the atomic Turso lease fence.
 */
export function isReadOnlySqliteStatement(rawSql: string): boolean {
  const trimmed = stripLeadingComments(rawSql);
  if (trimmed.length === 0) return false;

  const tokens = scanTopLevelTokens(trimmed);
  if (tokens === null || tokens.length === 0) return false;

  if (READ_ONLY_LEADING_RE.test(trimmed)) {
    return !tokens.some((t) => WRITE_VERB_RE.test(t));
  }
  if (WITH_LEADING_RE.test(trimmed)) {
    // In SQLite, CTE bodies cannot mutate; only the main top-level statement after the CTEs can.
    return !tokens.some((t) => WRITE_VERB_RE.test(t));
  }
  if (PRAGMA_LEADING_RE.test(trimmed)) {
    // `PRAGMA name = value` mutates settings; bare `PRAGMA name` or `PRAGMA table_info(x)` reads.
    return !tokens.includes("=");
  }
  return false;
}

function normalizeRowValue(raw: unknown): unknown {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "bigint") return Number(raw);
  return raw;
}

function toPlainRow(columns: readonly string[], row: Row): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < columns.length; i++) {
    const col = columns[i]!;
    const value = normalizeRowValue(row[i]);
    if (col === "__proto__") {
      Object.defineProperty(out, col, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      out[col] = value;
    }
  }
  return out;
}

function toPlainRows(rs: ResultSet): Record<string, unknown>[] {
  const columns = rs.columns;
  const rows: Record<string, unknown>[] = new Array(rs.rows.length);
  for (let i = 0; i < rs.rows.length; i++) {
    rows[i] = toPlainRow(columns, rs.rows[i]!);
  }
  return rows;
}

function toInValues(params: readonly SqlValue[]): InValue[] {
  const out: InValue[] = new Array(params.length);
  for (let i = 0; i < params.length; i++) {
    out[i] = params[i] ?? null;
  }
  return out;
}

/**
 * `NodeDb` implementation backed by Turso/libSQL where every mutating statement —
 * including `UPDATE/INSERT/DELETE ... RETURNING` executed through `all()` — runs
 * inside an atomic lease-fenced transaction.
 */
export class FencedTursoDb implements NodeDb {
  readonly #client: Client;
  readonly #leaseManager: LeaseManager;

  constructor(client: Client, leaseManager: LeaseManager) {
    this.#client = client;
    this.#leaseManager = leaseManager;
  }

  async all<T = Record<string, unknown>>(query: string, ...params: SqlValue[]): Promise<T[]> {
    const stmt: InStatement = { sql: query, args: toInValues(params) };
    if (isReadOnlySqliteStatement(query)) {
      const rs = await this.#client.execute(stmt);
      return toPlainRows(rs) as T[];
    }
    const [rs] = await this.#leaseManager.executeFencedBatch([stmt], this.#client);
    return (rs ? toPlainRows(rs) : []) as T[];
  }

  async run(query: string, ...params: SqlValue[]): Promise<void> {
    const stmt: InStatement = { sql: query, args: toInValues(params) };
    if (isReadOnlySqliteStatement(query)) {
      await this.#client.execute(stmt);
      return;
    }
    await this.#leaseManager.executeFencedBatch([stmt], this.#client);
  }

  async batch(statements: SqlStatement[]): Promise<unknown[][]> {
    if (statements.length === 0) return [];
    const inStatements: InStatement[] = statements.map(({ query, params }) => ({
      sql: query,
      args: toInValues(params),
    }));
    const allReadOnly = statements.every(({ query }) => isReadOnlySqliteStatement(query));
    const results = allReadOnly
      ? await this.#client.batch(inStatements, "read")
      : await this.#leaseManager.executeFencedBatch(inStatements, this.#client);
    return results.map((rs) => toPlainRows(rs));
  }
}

export interface TursoDbDriverOptions {
  readonly mainClient: Client;
  /** Optional dedicated search DB client; defaults to sharing `mainClient`. */
  readonly searchClient?: Client;
  readonly leaseManager: LeaseManager;
}

/**
 * `NodeDbDriver` routing `room` and `workspace` scopes to the primary Turso client
 * and `search` to either the same client (default) or a dedicated search Turso client.
 */
export class TursoDbDriver implements NodeDbDriver {
  readonly #mainDb: FencedTursoDb;
  readonly #searchDb: FencedTursoDb;

  constructor(options: TursoDbDriverOptions) {
    const searchClient = options.searchClient ?? options.mainClient;
    this.#mainDb = new FencedTursoDb(options.mainClient, options.leaseManager);
    this.#searchDb =
      searchClient === options.mainClient
        ? this.#mainDb
        : new FencedTursoDb(searchClient, options.leaseManager);
  }

  open(scope: DbScope): NodeDb {
    return scope === "search" ? this.#searchDb : this.#mainDb;
  }

  shared(): NodeDb {
    return this.#mainDb;
  }
}
