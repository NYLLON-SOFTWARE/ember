import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { deserialize, serialize } from "node:v8";

export interface PersistedDoObject {
  readonly idHex: string;
  readonly idName: string | undefined;
  readonly alarmTime: number | null;
}

export interface PersistedDoState {
  readonly exists: boolean;
  readonly idName: string | undefined;
  readonly alarmTime: number | null;
  readonly entries: ReadonlyArray<readonly [string, unknown]>;
}

export interface DurableObjectStateStore {
  loadObject(namespace: string, idHex: string): PersistedDoState;
  listObjects(namespace: string): PersistedDoObject[];
  putEntries(
    namespace: string,
    idHex: string,
    idName: string | undefined,
    entries: ReadonlyArray<readonly [string, Uint8Array]>,
  ): void;
  deleteKeys(namespace: string, idHex: string, keys: readonly string[]): void;
  setAlarm(
    namespace: string,
    idHex: string,
    idName: string | undefined,
    alarmTime: number | null,
  ): void;
  deleteObject(namespace: string, idHex: string): void;
  clearNamespace(namespace: string): void;
  clearAll(): void;
  close(): void;
}

export function serializeDoKvValue(value: unknown): Uint8Array {
  const buf = serialize(value);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export function createSqliteDoStateStore(filePath: string): DurableObjectStateStore {
  const isMemory = filePath === ":memory:";
  const targetPath = isMemory ? ":memory:" : path.resolve(filePath);
  if (!isMemory) {
    mkdirSync(path.dirname(targetPath), { recursive: true });
  }
  const db = new DatabaseSync(targetPath);

  let closed = false;

  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    if (!isMemory) {
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA synchronous = NORMAL;");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS do_objects (
        namespace TEXT NOT NULL,
        id_hex TEXT NOT NULL,
        id_name TEXT,
        alarm_time INTEGER,
        PRIMARY KEY (namespace, id_hex)
      );
      CREATE TABLE IF NOT EXISTS do_kv (
        namespace TEXT NOT NULL,
        id_hex TEXT NOT NULL,
        key TEXT NOT NULL,
        value BLOB NOT NULL,
        PRIMARY KEY (namespace, id_hex, key)
      );
      CREATE INDEX IF NOT EXISTS do_objects_alarm_idx
        ON do_objects (namespace, alarm_time)
        WHERE alarm_time IS NOT NULL;
    `);
  } catch (error) {
    closed = true;
    try {
      db.close();
    } catch {
      // Ignore secondary close error on init failure.
    }
    throw error;
  }

  const selectObjectStmt = db.prepare(
    "SELECT id_name, alarm_time FROM do_objects WHERE namespace = ? AND id_hex = ?",
  );
  const selectKvStmt = db.prepare(
    "SELECT key, value FROM do_kv WHERE namespace = ? AND id_hex = ?",
  );
  const listObjectsStmt = db.prepare(
    "SELECT id_hex, id_name, alarm_time FROM do_objects WHERE namespace = ?",
  );
  const upsertObjectKeepAlarmStmt = db.prepare(`
    INSERT INTO do_objects (namespace, id_hex, id_name, alarm_time)
    VALUES (?, ?, ?, NULL)
    ON CONFLICT(namespace, id_hex) DO UPDATE SET
      id_name = COALESCE(excluded.id_name, do_objects.id_name)
  `);
  const upsertObjectAlarmStmt = db.prepare(`
    INSERT INTO do_objects (namespace, id_hex, id_name, alarm_time)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(namespace, id_hex) DO UPDATE SET
      id_name = COALESCE(excluded.id_name, do_objects.id_name),
      alarm_time = excluded.alarm_time
  `);
  const clearAlarmStmt = db.prepare(
    "UPDATE do_objects SET alarm_time = NULL WHERE namespace = ? AND id_hex = ?",
  );
  const upsertKvStmt = db.prepare(`
    INSERT INTO do_kv (namespace, id_hex, key, value)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(namespace, id_hex, key) DO UPDATE SET value = excluded.value
  `);
  const deleteKvKeyStmt = db.prepare(
    "DELETE FROM do_kv WHERE namespace = ? AND id_hex = ? AND key = ?",
  );
  const deleteObjectKvStmt = db.prepare("DELETE FROM do_kv WHERE namespace = ? AND id_hex = ?");
  const deleteObjectRowStmt = db.prepare(
    "DELETE FROM do_objects WHERE namespace = ? AND id_hex = ?",
  );
  const clearNamespaceKvStmt = db.prepare("DELETE FROM do_kv WHERE namespace = ?");
  const clearNamespaceObjectsStmt = db.prepare("DELETE FROM do_objects WHERE namespace = ?");

  function runInTransaction(fn: () => void): void {
    db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback error if transaction already aborted.
      }
      throw error;
    }
  }

  return {
    loadObject(namespace: string, idHex: string): PersistedDoState {
      if (closed) {
        return { exists: false, idName: undefined, alarmTime: null, entries: [] };
      }
      const objRow = selectObjectStmt.get(namespace, idHex) as
        | { id_name: string | null; alarm_time: number | bigint | null }
        | undefined;
      const kvRows = selectKvStmt.all(namespace, idHex) as Array<{
        key: string;
        value: Uint8Array;
      }>;

      const entries: Array<readonly [string, unknown]> = kvRows.map((row) => [
        row.key,
        deserialize(row.value),
      ]);
      const alarmRaw = objRow?.alarm_time;
      const alarmTime =
        alarmRaw === null || alarmRaw === undefined ? null : Number(alarmRaw);
      const idName =
        objRow !== undefined && typeof objRow.id_name === "string" ? objRow.id_name : undefined;

      return {
        exists: objRow !== undefined || entries.length > 0,
        idName,
        alarmTime,
        entries,
      };
    },

    listObjects(namespace: string): PersistedDoObject[] {
      if (closed) {
        return [];
      }
      const rows = listObjectsStmt.all(namespace) as Array<{
        id_hex: string;
        id_name: string | null;
        alarm_time: number | bigint | null;
      }>;
      return rows.map((row) => ({
        idHex: row.id_hex,
        idName: typeof row.id_name === "string" ? row.id_name : undefined,
        alarmTime: row.alarm_time === null || row.alarm_time === undefined ? null : Number(row.alarm_time),
      }));
    },

    putEntries(
      namespace: string,
      idHex: string,
      idName: string | undefined,
      entries: ReadonlyArray<readonly [string, Uint8Array]>,
    ): void {
      if (closed || entries.length === 0) {
        return;
      }
      runInTransaction(() => {
        upsertObjectKeepAlarmStmt.run(namespace, idHex, idName ?? null);
        for (const [key, blob] of entries) {
          upsertKvStmt.run(namespace, idHex, key, blob);
        }
      });
    },

    deleteKeys(namespace: string, idHex: string, keys: readonly string[]): void {
      if (closed || keys.length === 0) {
        return;
      }
      runInTransaction(() => {
        for (const key of keys) {
          deleteKvKeyStmt.run(namespace, idHex, key);
        }
      });
    },

    setAlarm(
      namespace: string,
      idHex: string,
      idName: string | undefined,
      alarmTime: number | null,
    ): void {
      if (closed) {
        return;
      }
      if (alarmTime === null) {
        clearAlarmStmt.run(namespace, idHex);
      } else {
        upsertObjectAlarmStmt.run(namespace, idHex, idName ?? null, alarmTime);
      }
    },

    deleteObject(namespace: string, idHex: string): void {
      if (closed) {
        return;
      }
      runInTransaction(() => {
        deleteObjectKvStmt.run(namespace, idHex);
        deleteObjectRowStmt.run(namespace, idHex);
      });
    },

    clearNamespace(namespace: string): void {
      if (closed) {
        return;
      }
      runInTransaction(() => {
        clearNamespaceKvStmt.run(namespace);
        clearNamespaceObjectsStmt.run(namespace);
      });
    },

    clearAll(): void {
      if (closed) {
        return;
      }
      runInTransaction(() => {
        db.exec("DELETE FROM do_kv");
        db.exec("DELETE FROM do_objects");
      });
    },

    close(): void {
      if (closed) {
        return;
      }
      closed = true;
      if (!isMemory && db.isOpen) {
        try {
          db.exec("PRAGMA busy_timeout = 0;");
          db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
          db.exec("PRAGMA journal_mode = DELETE;");
        } catch {
          // Best-effort WAL cleanup; never fail close().
        }
      }
      if (db.isOpen) {
        db.close();
      }
    },
  };
}
