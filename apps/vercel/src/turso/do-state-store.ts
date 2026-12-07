import type { Client, InStatement } from "@libsql/client";
import {
  deserializeDoKvValue,
  type DurableObjectStateStore,
  type PersistedDoObject,
  type PersistedDoState,
} from "@ember/node-host";
import type { LeaseManager } from "./lease.ts";
import { DO_KV_TABLE, DO_OBJECTS_TABLE } from "./migrations.ts";

interface CachedDoObject {
  idName: string | undefined;
  alarmTime: number | null;
  kv: Map<string, Uint8Array>;
}

/**
 * Turso-backed `DurableObjectStateStore` for ephemeral Vercel Daemon containers.
 *
 * Call `await store.preload()` once on startup (after acquiring the Turso lease and
 * running migrations) to hydrate the small DO object/KV tables into memory so
 * `loadObject()` and `listObjects()` serve synchronously. Every mutation executes
 * atomically under `leaseManager.executeFencedBatch()` before updating the cache.
 */
export class TursoDoStateStore implements DurableObjectStateStore {
  readonly #client: Client;
  readonly #leaseManager: LeaseManager;
  readonly #namespaces = new Map<string, Map<string, CachedDoObject>>();
  #closed = false;

  constructor(client: Client, leaseManager: LeaseManager) {
    this.#client = client;
    this.#leaseManager = leaseManager;
  }

  /** Loads all persisted DO objects, alarms, and KV entries into memory in two queries. */
  async preload(): Promise<void> {
    this.#namespaces.clear();
    const [objRes, kvRes] = await this.#client.batch(
      [
        {
          sql: `SELECT namespace, id_hex, id_name, alarm_time FROM ${DO_OBJECTS_TABLE}`,
          args: [],
        },
        {
          sql: `SELECT namespace, id_hex, key, value_b64 FROM ${DO_KV_TABLE}`,
          args: [],
        },
      ],
      "read",
    );

    if (objRes) {
      for (const row of objRes.rows) {
        const ns = String(row[0] ?? "");
        const idHex = String(row[1] ?? "");
        const idName = typeof row[2] === "string" ? row[2] : undefined;
        const alarmRaw = row[3];
        const alarmTime =
          alarmRaw === null || alarmRaw === undefined ? null : Number(alarmRaw);
        const rec = this.#ensureCachedObject(ns, idHex, idName);
        rec.alarmTime = alarmTime;
      }
    }

    if (kvRes) {
      for (const row of kvRes.rows) {
        const ns = String(row[0] ?? "");
        const idHex = String(row[1] ?? "");
        const key = String(row[2] ?? "");
        const valueB64 = String(row[3] ?? "");
        const rec = this.#ensureCachedObject(ns, idHex, undefined);
        const buf = Buffer.from(valueB64, "base64");
        rec.kv.set(key, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      }
    }
  }

  loadObject(namespace: string, idHex: string): PersistedDoState {
    if (this.#closed) {
      return { exists: false, idName: undefined, alarmTime: null, entries: [] };
    }
    const rec = this.#namespaces.get(namespace)?.get(idHex);
    if (!rec) {
      return { exists: false, idName: undefined, alarmTime: null, entries: [] };
    }
    const entries: Array<readonly [string, unknown]> = [];
    for (const [key, bytes] of rec.kv.entries()) {
      entries.push([key, deserializeDoKvValue(bytes)]);
    }
    return {
      exists: true,
      idName: rec.idName,
      alarmTime: rec.alarmTime,
      entries,
    };
  }

  listObjects(namespace: string): PersistedDoObject[] {
    if (this.#closed) return [];
    const nsMap = this.#namespaces.get(namespace);
    if (!nsMap) return [];
    const out: PersistedDoObject[] = [];
    for (const [idHex, rec] of nsMap.entries()) {
      out.push({
        idHex,
        idName: rec.idName,
        alarmTime: rec.alarmTime,
      });
    }
    return out;
  }

  async putEntries(
    namespace: string,
    idHex: string,
    idName: string | undefined,
    entries: ReadonlyArray<readonly [string, Uint8Array]>,
  ): Promise<void> {
    if (this.#closed || entries.length === 0) return;

    const statements: InStatement[] = [
      {
        sql: `INSERT INTO ${DO_OBJECTS_TABLE} (namespace, id_hex, id_name, alarm_time)
              VALUES (?1, ?2, ?3, NULL)
              ON CONFLICT (namespace, id_hex) DO UPDATE SET
                id_name = COALESCE(excluded.id_name, ${DO_OBJECTS_TABLE}.id_name)`,
        args: [namespace, idHex, idName ?? null],
      },
    ];

    const copiedEntries: Array<readonly [string, Uint8Array]> = [];
    for (const [key, bytes] of entries) {
      const copy = new Uint8Array(bytes);
      copiedEntries.push([key, copy]);
      statements.push({
        sql: `INSERT INTO ${DO_KV_TABLE} (namespace, id_hex, key, value_b64)
              VALUES (?1, ?2, ?3, ?4)
              ON CONFLICT (namespace, id_hex, key) DO UPDATE SET value_b64 = excluded.value_b64`,
        args: [namespace, idHex, key, Buffer.from(copy).toString("base64")],
      });
    }

    await this.#leaseManager.executeFencedBatch(statements, this.#client);

    const rec = this.#ensureCachedObject(namespace, idHex, idName);
    for (const [key, copy] of copiedEntries) {
      rec.kv.set(key, copy);
    }
  }

  async deleteKeys(namespace: string, idHex: string, keys: readonly string[]): Promise<void> {
    if (this.#closed || keys.length === 0) return;

    const statements: InStatement[] = keys.map((key) => ({
      sql: `DELETE FROM ${DO_KV_TABLE} WHERE namespace = ?1 AND id_hex = ?2 AND key = ?3`,
      args: [namespace, idHex, key],
    }));

    await this.#leaseManager.executeFencedBatch(statements, this.#client);

    const rec = this.#namespaces.get(namespace)?.get(idHex);
    if (rec) {
      for (const key of keys) {
        rec.kv.delete(key);
      }
    }
  }

  async setAlarm(
    namespace: string,
    idHex: string,
    idName: string | undefined,
    alarmTime: number | null,
  ): Promise<void> {
    if (this.#closed) return;

    const stmt: InStatement =
      alarmTime === null
        ? {
            sql: `UPDATE ${DO_OBJECTS_TABLE} SET alarm_time = NULL WHERE namespace = ?1 AND id_hex = ?2`,
            args: [namespace, idHex],
          }
        : {
            sql: `INSERT INTO ${DO_OBJECTS_TABLE} (namespace, id_hex, id_name, alarm_time)
                  VALUES (?1, ?2, ?3, ?4)
                  ON CONFLICT (namespace, id_hex) DO UPDATE SET
                    id_name = COALESCE(excluded.id_name, ${DO_OBJECTS_TABLE}.id_name),
                    alarm_time = excluded.alarm_time`,
            args: [namespace, idHex, idName ?? null, alarmTime],
          };

    await this.#leaseManager.executeFencedBatch([stmt], this.#client);

    if (alarmTime === null) {
      const rec = this.#namespaces.get(namespace)?.get(idHex);
      if (rec) {
        rec.alarmTime = null;
      }
    } else {
      const rec = this.#ensureCachedObject(namespace, idHex, idName);
      rec.alarmTime = alarmTime;
    }
  }

  async deleteObject(namespace: string, idHex: string): Promise<void> {
    if (this.#closed) return;

    await this.#leaseManager.executeFencedBatch(
      [
        {
          sql: `DELETE FROM ${DO_KV_TABLE} WHERE namespace = ?1 AND id_hex = ?2`,
          args: [namespace, idHex],
        },
        {
          sql: `DELETE FROM ${DO_OBJECTS_TABLE} WHERE namespace = ?1 AND id_hex = ?2`,
          args: [namespace, idHex],
        },
      ],
      this.#client,
    );

    this.#namespaces.get(namespace)?.delete(idHex);
  }

  async clearNamespace(namespace: string): Promise<void> {
    if (this.#closed) return;

    await this.#leaseManager.executeFencedBatch(
      [
        { sql: `DELETE FROM ${DO_KV_TABLE} WHERE namespace = ?1`, args: [namespace] },
        { sql: `DELETE FROM ${DO_OBJECTS_TABLE} WHERE namespace = ?1`, args: [namespace] },
      ],
      this.#client,
    );

    this.#namespaces.delete(namespace);
  }

  async clearAll(): Promise<void> {
    if (this.#closed) return;

    await this.#leaseManager.executeFencedBatch(
      [
        { sql: `DELETE FROM ${DO_KV_TABLE}`, args: [] },
        { sql: `DELETE FROM ${DO_OBJECTS_TABLE}`, args: [] },
      ],
      this.#client,
    );

    this.#namespaces.clear();
  }

  close(): void {
    this.#closed = true;
    this.#namespaces.clear();
  }

  #ensureCachedObject(
    namespace: string,
    idHex: string,
    idName: string | undefined,
  ): CachedDoObject {
    let nsMap = this.#namespaces.get(namespace);
    if (!nsMap) {
      nsMap = new Map();
      this.#namespaces.set(namespace, nsMap);
    }
    let rec = nsMap.get(idHex);
    if (!rec) {
      rec = { idName, alarmTime: null, kv: new Map() };
      nsMap.set(idHex, rec);
    } else if (rec.idName === undefined && idName !== undefined) {
      rec.idName = idName;
    }
    return rec;
  }
}
