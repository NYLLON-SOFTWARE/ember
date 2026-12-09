import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const E2E_TEMP_PREFIX = "ember-node-host-e2e-";

export interface TempDirHandle {
  readonly dir: string;
  /** Resolves path segments inside this temporary directory. */
  path(...segments: string[]): string;
  /** Returns a `file:///` URL suitable for `@libsql/client`. */
  sqliteUrl(filename: string): string;
  /** Idempotently removes this temporary directory (including SQLite -wal/-shm files). */
  cleanup(): Promise<void>;
}

export interface TempTracker {
  createDir(label?: string): Promise<TempDirHandle>;
  /** Cleans up every tracked temp directory; throws AggregateError if any removal fails. */
  cleanupAll(): Promise<void>;
  readonly count: number;
}

function sanitizeLabel(label: string | undefined): string {
  if (!label) {
    return "";
  }
  const cleaned = label.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? `${cleaned}-` : "";
}

export function createTempTracker(): TempTracker {
  const dirs = new Set<string>();

  async function removeDir(dir: string): Promise<void> {
    dirs.delete(dir);
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }

  return {
    async createDir(label?: string): Promise<TempDirHandle> {
      const prefix = path.join(os.tmpdir(), `${E2E_TEMP_PREFIX}${sanitizeLabel(label)}`);
      const dir = await mkdtemp(prefix);
      dirs.add(dir);

      const handle: TempDirHandle = {
        dir,
        path(...segments: string[]): string {
          return path.join(dir, ...segments);
        },
        sqliteUrl(filename: string): string {
          return pathToFileURL(path.join(dir, filename)).href;
        },
        async cleanup(): Promise<void> {
          await removeDir(dir);
        },
      };
      return handle;
    },

    async cleanupAll(): Promise<void> {
      const pending = Array.from(dirs);
      const results = await Promise.allSettled(pending.map((dir) => removeDir(dir)));
      const errors = results
        .filter((r): r is PromiseRejectedResult => r.status === "rejected")
        .map((r) => r.reason);
      if (errors.length > 0) {
        throw new AggregateError(
          errors,
          `Failed to clean up ${errors.length} temporary E2E director${errors.length === 1 ? "y" : "ies"}.`,
        );
      }
    },

    get count(): number {
      return dirs.size;
    },
  };
}
