import path from "node:path";
import type { Client, InStatement } from "@libsql/client";
import {
  quoteSqlIdentifier,
  readMigrationsFromDir,
  splitSqlStatements,
  type D1Migration,
} from "@ember/node-host";
import { LEASE_TABLE_DDL, type LeaseManager } from "./lease.ts";

export const DO_OBJECTS_TABLE = "ember_vercel_do_objects";
export const DO_KV_TABLE = "ember_vercel_do_kv";
export const BLOB_META_TABLE = "ember_vercel_blob_meta";

export const MAIN_MIGRATIONS_TABLE = "d1_migrations";
export const SHARED_SEARCH_MIGRATIONS_TABLE = "search_migrations";

export const OPERATIONAL_SCHEMA_STATEMENTS: readonly string[] = [
  LEASE_TABLE_DDL,
  `CREATE TABLE IF NOT EXISTS ${DO_OBJECTS_TABLE} (
    namespace TEXT NOT NULL,
    id_hex TEXT NOT NULL,
    id_name TEXT,
    alarm_time INTEGER,
    PRIMARY KEY (namespace, id_hex)
  )`,
  `CREATE INDEX IF NOT EXISTS ${DO_OBJECTS_TABLE}_alarm_idx
    ON ${DO_OBJECTS_TABLE} (namespace, alarm_time)
    WHERE alarm_time IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS ${DO_KV_TABLE} (
    namespace TEXT NOT NULL,
    id_hex TEXT NOT NULL,
    key TEXT NOT NULL,
    value_b64 TEXT NOT NULL,
    PRIMARY KEY (namespace, id_hex, key)
  )`,
  `CREATE TABLE IF NOT EXISTS ${BLOB_META_TABLE} (
    key TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    content_type TEXT NOT NULL,
    filename TEXT NOT NULL,
    size INTEGER NOT NULL,
    uploaded_at INTEGER NOT NULL,
    locked INTEGER NOT NULL DEFAULT 0
  )`,
];

const DEFAULT_MAIN_MIGRATIONS_DIR = path.resolve(
  import.meta.dirname,
  "../../../worker/migrations",
);
const DEFAULT_SEARCH_MIGRATIONS_DIR = path.resolve(
  import.meta.dirname,
  "../../../worker/search-migrations",
);

export interface ApplyVercelMigrationsOptions {
  readonly mainClient: Client;
  /** Optional dedicated search DB client; defaults to sharing `mainClient`. */
  readonly searchClient?: Client;
  readonly leaseManager: LeaseManager;
  readonly migrations?: readonly D1Migration[];
  readonly searchMigrations?: readonly D1Migration[];
}

export interface AppliedMigrationsReport {
  readonly mainApplied: readonly string[];
  readonly searchApplied: readonly string[];
}

function migrationLedgerDdl(table: string): string {
  const quoted = quoteSqlIdentifier(table);
  return `CREATE TABLE IF NOT EXISTS ${quoted} (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE,
    applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
  )`;
}

async function applyMigrationList(
  client: Client,
  leaseManager: LeaseManager,
  ledgerTable: string,
  migrations: readonly D1Migration[],
): Promise<string[]> {
  const quotedTable = quoteSqlIdentifier(ledgerTable);
  await leaseManager.executeFencedBatch([{ sql: migrationLedgerDdl(ledgerTable), args: [] }], client);

  const existing = await client.execute(`SELECT name FROM ${quotedTable}`);
  const applied = new Set<string>();
  for (const row of existing.rows) {
    if (typeof row[0] === "string") {
      applied.add(row[0]);
    }
  }

  const newlyApplied: string[] = [];
  for (const migration of migrations) {
    if (applied.has(migration.name)) {
      continue;
    }

    const statements: InStatement[] = [];
    for (const rawQuery of migration.queries) {
      for (const stmt of splitSqlStatements(rawQuery)) {
        statements.push({ sql: stmt, args: [] });
      }
    }
    statements.push({
      sql: `INSERT INTO ${quotedTable} (name) VALUES (?)`,
      args: [migration.name],
    });

    await leaseManager.executeFencedBatch(statements, client);
    applied.add(migration.name);
    newlyApplied.push(migration.name);
  }

  return newlyApplied;
}

/**
 * Ensures Vercel operational tables exist and applies all missing Ember main and
 * FTS5 search migrations atomically under the active single-writer lease fence.
 */
export async function applyVercelMigrations(
  options: ApplyVercelMigrationsOptions,
): Promise<AppliedMigrationsReport> {
  const { mainClient, leaseManager } = options;
  const searchClient = options.searchClient ?? mainClient;
  const sharedSearch = searchClient === mainClient;

  // Create operational tables on mainClient under the active lease fence.
  await leaseManager.executeFencedBatch(
    OPERATIONAL_SCHEMA_STATEMENTS.map((sql) => ({ sql, args: [] })),
    mainClient,
  );

  const [mainMigrations, searchMigrations] = await Promise.all([
    options.migrations !== undefined
      ? Promise.resolve(options.migrations)
      : readMigrationsFromDir(DEFAULT_MAIN_MIGRATIONS_DIR),
    options.searchMigrations !== undefined
      ? Promise.resolve(options.searchMigrations)
      : readMigrationsFromDir(DEFAULT_SEARCH_MIGRATIONS_DIR),
  ]);

  const mainApplied = await applyMigrationList(
    mainClient,
    leaseManager,
    MAIN_MIGRATIONS_TABLE,
    mainMigrations,
  );

  const searchLedger = sharedSearch ? SHARED_SEARCH_MIGRATIONS_TABLE : MAIN_MIGRATIONS_TABLE;
  const searchApplied = await applyMigrationList(
    searchClient,
    leaseManager,
    searchLedger,
    searchMigrations,
  );

  return { mainApplied, searchApplied };
}
