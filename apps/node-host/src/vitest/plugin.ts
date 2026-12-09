import { readFile } from "node:fs/promises";
import path from "node:path";
import type { D1Migration } from "../types.ts";

export const VIRTUAL_CONFIG_ID = "virtual:ember-node-host-config";

const RESOLVED_VIRTUAL_CONFIG_ID = `\0${VIRTUAL_CONFIG_ID}`;
const CLOUDFLARE_WORKERS_PATH = path.resolve(import.meta.dirname, "cloudflare-workers.ts");
const CLOUDFLARE_TEST_PATH = path.resolve(import.meta.dirname, "cloudflare-test.ts");
const DEFAULT_WORKER_ROOT = path.resolve(import.meta.dirname, "../../../worker");

export interface NodeHostVitestPluginOptions {
  workerEntry?: string;
  migrationsDir?: string;
  searchMigrationsDir?: string;
  recordedImagesDir?: string;
  migrations?: readonly D1Migration[];
  searchMigrations?: readonly D1Migration[];
  recordedImages?: Readonly<Record<string, string>>;
  vars?: Readonly<Record<string, unknown>>;
}

export interface NodeHostVitestPlugin {
  readonly name: string;
  readonly enforce: "pre";
  configResolved(config: { readonly root: string }): void;
  resolveId(source: string, importer?: string): string | null;
  load(id: string): Promise<string | null> | string | null;
}

/**
 * Vite/Vitest plugin scoping `cloudflare:workers`, `cloudflare:test`, and bare `.sql`/`.html`
 * imports exclusively to the `node-host` Vitest project. Kept free of runtime/database imports
 * so unrelated Vitest projects incur zero startup overhead or SQLite warnings.
 */
export function nodeHostVitestPlugin(
  options: NodeHostVitestPluginOptions = {},
): NodeHostVitestPlugin {
  let viteRoot = DEFAULT_WORKER_ROOT;

  const resolveFromRoot = (value: string | undefined, fallbackRelative: string): string =>
    path.resolve(viteRoot, value ?? fallbackRelative);

  return {
    name: "ember-node-host",
    enforce: "pre",

    configResolved(config: { readonly root: string }): void {
      if (typeof config?.root === "string" && config.root.length > 0) {
        viteRoot = config.root;
      }
    },

    resolveId(source: string): string | null {
      if (source === "cloudflare:workers") {
        return CLOUDFLARE_WORKERS_PATH;
      }
      if (source === "cloudflare:test") {
        return CLOUDFLARE_TEST_PATH;
      }
      if (source === VIRTUAL_CONFIG_ID) {
        return RESOLVED_VIRTUAL_CONFIG_ID;
      }
      return null;
    },

    load(id: string): Promise<string | null> | string | null {
      if (id === RESOLVED_VIRTUAL_CONFIG_ID) {
        const payload = {
          workerEntry: resolveFromRoot(options.workerEntry, "./src/index.ts"),
          migrationsDir: resolveFromRoot(options.migrationsDir, "./migrations"),
          searchMigrationsDir: resolveFromRoot(options.searchMigrationsDir, "./search-migrations"),
          recordedImagesDir: resolveFromRoot(options.recordedImagesDir, "./test/fixtures/storage"),
          ...(options.migrations !== undefined ? { migrations: options.migrations } : {}),
          ...(options.searchMigrations !== undefined
            ? { searchMigrations: options.searchMigrations }
            : {}),
          ...(options.recordedImages !== undefined
            ? { recordedImages: options.recordedImages }
            : {}),
          vars: options.vars ?? {},
        };
        return `export const config = JSON.parse(${JSON.stringify(JSON.stringify(payload))});\n`;
      }

      if (id.startsWith("\0") || id.includes("?") || id.includes("#")) {
        return null;
      }

      const filePath = id.startsWith("/@fs/") ? id.slice(4) : id;
      if (filePath.endsWith(".sql") || filePath.endsWith(".html")) {
        return readFile(filePath, "utf8").then((text) => `export default ${JSON.stringify(text)};\n`);
      }

      return null;
    },
  };
}
