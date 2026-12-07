import { types } from "node:util";
import { splitSqlStatements } from "./migrations.ts";
import type {
  D1Database,
  D1ExecResult,
  D1Meta,
  D1PreparedStatement,
  D1Result,
  NodeDb,
  SqlStatement,
  SqlValue,
} from "./types.ts";

export type D1BoundValue = string | number | null | Uint8Array;

export interface DetailedSqlResult {
  columns: string[];
  rawRows: unknown[][];
  rows: Record<string, unknown>[];
  rowsAffected: number;
  lastInsertRowid: number;
}

export interface DetailedSqlOps {
  assertOpen?(): void;
  executeDetailed(query: string, params: readonly D1BoundValue[]): Promise<DetailedSqlResult>;
  batchDetailed(
    statements: ReadonlyArray<{ query: string; params: readonly D1BoundValue[] }>,
  ): Promise<DetailedSqlResult[]>;
  execMultiple(sql: string): Promise<void>;
}

interface PreparedStatementData {
  query: string;
  params: readonly D1BoundValue[];
}

const D1_DETAILED_OPS_KEY = Symbol.for("@ember/node-host/d1-detailed-ops");

function getDetailedOpsByDb(): WeakMap<NodeDb, DetailedSqlOps> {
  const g = globalThis as unknown as Record<symbol, WeakMap<NodeDb, DetailedSqlOps> | undefined>;
  let map = g[D1_DETAILED_OPS_KEY];
  if (map === undefined) {
    map = new WeakMap<NodeDb, DetailedSqlOps>();
    g[D1_DETAILED_OPS_KEY] = map;
  }
  return map;
}

/**
 * Registers backend-specific detailed SQL operations (column names on 0-row SELECTs,
 * exact duplicate columns, rowsAffected, lastInsertRowid, binary bindings, multi-statement exec)
 * for a `NodeDb` instance without polluting the public `NodeDb` interface.
 */
export function registerDetailedSqlOps(db: NodeDb, ops: DetailedSqlOps): void {
  getDetailedOpsByDb().set(db, ops);
}

function describeValue(value: unknown): string {
  if (typeof value === "symbol") {
    return value.toString();
  }
  try {
    return String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

function toByteArrayOrNull(value: readonly unknown[]): Uint8Array | null {
  const out = new Uint8Array(value.length);
  for (let j = 0; j < value.length; j++) {
    if (!Object.hasOwn(value, j)) {
      return null;
    }
    const byte = value[j];
    if (typeof byte !== "number" || !Number.isInteger(byte) || byte < 0 || byte > 255) {
      return null;
    }
    out[j] = byte;
  }
  return out;
}

function normalizeD1Params(values: readonly unknown[]): D1BoundValue[] {
  const out: D1BoundValue[] = new Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (value === null) {
      out[i] = null;
    } else if (typeof value === "string") {
      out[i] = value;
    } else if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new TypeError(
          `D1_TYPE_ERROR: Type 'number' not supported for value '${String(value)}'`,
        );
      }
      out[i] = value;
    } else if (typeof value === "boolean") {
      out[i] = value ? 1 : 0;
    } else if (types.isArrayBuffer(value)) {
      out[i] = new Uint8Array(value.slice(0));
    } else if (ArrayBuffer.isView(value)) {
      out[i] = new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
    } else if (Array.isArray(value)) {
      const bytes = toByteArrayOrNull(value);
      if (bytes === null) {
        throw new TypeError(
          `D1_TYPE_ERROR: Type '${typeof value}' not supported for value '${describeValue(value)}'`,
        );
      }
      out[i] = bytes;
    } else {
      throw new TypeError(
        `D1_TYPE_ERROR: Type '${typeof value}' not supported for value '${describeValue(value)}'`,
      );
    }
  }
  return out;
}

function toSqlValues(params: readonly D1BoundValue[]): SqlValue[] {
  const out: SqlValue[] = new Array(params.length);
  for (let i = 0; i < params.length; i++) {
    const value = params[i]!;
    if (value instanceof Uint8Array) {
      throw new TypeError(
        "D1_TYPE_ERROR: Binary bindings require a backend with detailed SQL support.",
      );
    }
    out[i] = value;
  }
  return out;
}

function buildMeta(
  duration: number,
  rowsRead: number,
  rowsWritten: number,
  lastRowId: number,
): D1Meta {
  return {
    duration,
    size_after: 0,
    rows_read: rowsRead,
    rows_written: rowsWritten,
    last_row_id: lastRowId,
    changed_db: rowsWritten > 0,
    changes: rowsWritten,
  };
}

function stripLeadingSqlComments(rawSql: string): string {
  const sql = rawSql.charCodeAt(0) === 0xfeff ? rawSql.slice(1) : rawSql;
  const len = sql.length;
  let i = 0;
  while (i < len) {
    const code = sql.charCodeAt(i);
    if (
      code === 0x20 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      code === 0x0c ||
      code === 0x3b ||
      code === 0xfeff
    ) {
      i += 1;
      continue;
    }
    if (code === 0x2d && i + 1 < len && sql.charCodeAt(i + 1) === 0x2d) {
      i += 2;
      while (i < len && sql.charCodeAt(i) !== 0x0a) {
        i += 1;
      }
      if (i < len) {
        i += 1;
      }
      continue;
    }
    if (code === 0x2f && i + 1 < len && sql.charCodeAt(i + 1) === 0x2a) {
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

function isLikelyReturningQuery(query: string): boolean {
  const stripped = stripLeadingSqlComments(query);
  return (
    /^(?:select|with|pragma|explain|values)\b/i.test(stripped) ||
    /\breturning\b/i.test(stripped)
  );
}

function rowsToDetailedFallback(rows: Record<string, unknown>[]): DetailedSqlResult {
  const first = rows[0];
  const columns = first !== undefined ? Object.keys(first) : [];
  const rawRows = rows.map((row) => columns.map((col) => row[col]));
  return {
    columns,
    rawRows,
    rows,
    rowsAffected: 0,
    lastInsertRowid: 0,
  };
}

class ShimPreparedStatement implements D1PreparedStatement {
  readonly #db: NodeDb;
  readonly #query: string;
  readonly #params: readonly D1BoundValue[];
  readonly #registry: WeakMap<D1PreparedStatement, PreparedStatementData>;

  constructor(
    db: NodeDb,
    query: string,
    params: readonly D1BoundValue[],
    registry: WeakMap<D1PreparedStatement, PreparedStatementData>,
  ) {
    this.#db = db;
    this.#query = query;
    this.#params = params;
    this.#registry = registry;
    registry.set(this, { query, params });
  }

  bind(...values: unknown[]): D1PreparedStatement {
    const normalized = normalizeD1Params(values);
    return new ShimPreparedStatement(this.#db, this.#query, normalized, this.#registry);
  }

  async #executeSingle(
    query: string,
    params: readonly D1BoundValue[],
    preferRun: boolean,
  ): Promise<DetailedSqlResult> {
    const ops = getDetailedOpsByDb().get(this.#db);
    if (ops !== undefined) {
      return await ops.executeDetailed(query, params);
    }

    const sqlParams = toSqlValues(params);
    if (preferRun && !isLikelyReturningQuery(query)) {
      await this.#db.run(query, ...sqlParams);
      return {
        columns: [],
        rawRows: [],
        rows: [],
        rowsAffected: 0,
        lastInsertRowid: 0,
      };
    }

    const rows = await this.#db.all<Record<string, unknown>>(query, ...sqlParams);
    return rowsToDetailedFallback(rows);
  }

  async #execute(preferRun: boolean): Promise<{ detailed: DetailedSqlResult; duration: number }> {
    const start = performance.now();
    if (this.#query.includes(";")) {
      const statements = splitSqlStatements(this.#query);
      if (statements.length > 1) {
        if (this.#params.length > 0) {
          throw new Error("D1_ERROR: Multi-statement SQL cannot be used with bound parameters");
        }
        const results = await this.#executeTogether(statements);
        return { detailed: results.at(-1)!, duration: performance.now() - start };
      }
    }

    const detailed = await this.#executeSingle(this.#query, this.#params, preferRun);
    return { detailed, duration: performance.now() - start };
  }

  /** `statements` in one transaction, as `batch()` runs them, so a failing one undoes those before it. */
  async #executeTogether(statements: readonly string[]): Promise<DetailedSqlResult[]> {
    const unbound = statements.map((query) => ({ query, params: [] }));
    const ops = getDetailedOpsByDb().get(this.#db);
    if (ops !== undefined) {
      return await ops.batchDetailed(unbound);
    }
    const results = await this.#db.batch(unbound);
    return results.map((rows) => rowsToDetailedFallback(rows as Record<string, unknown>[]));
  }

  first<T = unknown>(colName: string): Promise<T | null>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  async first<T = unknown>(colName?: string): Promise<T | null> {
    const { detailed } = await this.#execute(false);
    const firstRow = detailed.rows[0];
    if (firstRow === undefined) {
      return null;
    }
    if (colName === undefined) {
      return firstRow as T;
    }
    if (!Object.hasOwn(firstRow, colName)) {
      throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${colName})`);
    }
    return firstRow[colName] as T | null;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const { detailed, duration } = await this.#execute(false);
    return {
      results: detailed.rows as T[],
      success: true,
      meta: buildMeta(
        duration,
        detailed.rows.length,
        detailed.rowsAffected,
        detailed.lastInsertRowid,
      ),
    };
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const { detailed, duration } = await this.#execute(true);
    return {
      results: detailed.rows as T[],
      success: true,
      meta: buildMeta(
        duration,
        detailed.rows.length,
        detailed.rowsAffected,
        detailed.lastInsertRowid,
      ),
    };
  }

  raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<[string[], ...T[]] | T[]> {
    const { detailed } = await this.#execute(false);
    const copiedRows = detailed.rawRows.map((row) => [...row]) as T[];
    if (options?.columnNames === true) {
      return [[...detailed.columns], ...copiedRows];
    }
    return copiedRows;
  }
}

/**
 * Wraps a `NodeDb` in a Cloudflare `D1Database`-compatible facade. Uses fast-path
 * `DetailedSqlOps` when registered (e.g., `LibsqlDb`) and falls back cleanly to
 * `NodeDb`'s `all`/`run`/`batch` for generic implementations.
 */
export function createD1Shim(db: NodeDb): D1Database {
  const statementRegistry = new WeakMap<D1PreparedStatement, PreparedStatementData>();

  return {
    prepare(query: string): D1PreparedStatement {
      return new ShimPreparedStatement(db, query, [], statementRegistry);
    },

    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      if (statements.length === 0) {
        const ops = getDetailedOpsByDb().get(db);
        if (ops !== undefined) {
          await ops.batchDetailed([]);
        } else {
          await db.batch([]);
        }
        return [];
      }

      const entries: PreparedStatementData[] = new Array(statements.length);
      for (let i = 0; i < statements.length; i++) {
        const stmt = statements[i];
        const data = stmt !== undefined ? statementRegistry.get(stmt) : undefined;
        if (data === undefined) {
          throw new TypeError("D1_ERROR: Invalid prepared statement passed to batch()");
        }
        if (data.query.includes(";") && splitSqlStatements(data.query).length > 1) {
          throw new Error("D1_ERROR: Multi-statement SQL is not supported in D1 batch()");
        }
        entries[i] = data;
      }

      const start = performance.now();
      const ops = getDetailedOpsByDb().get(db);
      if (ops !== undefined) {
        const detailedResults = await ops.batchDetailed(entries);
        const duration = performance.now() - start;
        return detailedResults.map((detailed) => ({
          results: detailed.rows as T[],
          success: true,
          meta: buildMeta(
            duration,
            detailed.rows.length,
            detailed.rowsAffected,
            detailed.lastInsertRowid,
          ),
        }));
      }

      const sqlStatements: SqlStatement[] = entries.map((entry) => ({
        query: entry.query,
        params: toSqlValues(entry.params),
      }));
      const batchRows = await db.batch(sqlStatements);
      const duration = performance.now() - start;
      return batchRows.map((rows) => ({
        results: rows as T[],
        success: true,
        meta: buildMeta(duration, rows.length, 0, 0),
      }));
    },

    async exec(query: string): Promise<D1ExecResult> {
      const start = performance.now();
      const ops = getDetailedOpsByDb().get(db);
      const statements = splitSqlStatements(query);
      if (statements.length === 0) {
        ops?.assertOpen?.();
        return { count: 0, duration: performance.now() - start };
      }

      if (ops !== undefined) {
        const cleanQuery = query.charCodeAt(0) === 0xfeff ? query.slice(1) : query;
        await ops.execMultiple(cleanQuery);
      } else {
        for (const stmt of statements) {
          await db.run(stmt);
        }
      }

      return { count: statements.length, duration: performance.now() - start };
    },
  };
}
