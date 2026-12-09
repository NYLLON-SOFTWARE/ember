import path from "node:path";
import { defineConfig } from "vitest/config";

const packageRoot = path.resolve(import.meta.dirname, "../..");

export default defineConfig({
  test: {
    name: "node-host-e2e",
    root: packageRoot,
    environment: "node",
    include: ["test/e2e/**/*.e2e.test.ts"],
    exclude: ["src/**", "**/node_modules/**", "**/dist/**"],

    // Fresh OS fork per test file prevents registerHooks, installGlobals,
    // module caches, and native @libsql/client / node:sqlite state from leaking.
    pool: "forks",
    isolate: true,

    // Tuned for 2-core / 8 GB RAM VM.
    fileParallelism: true,
    maxWorkers: 2,
    sequence: {
      concurrent: false,
    },

    // Headroom for worker load + 102 SQL migrations + scrypt (~435-515 ms) + restarts.
    testTimeout: 30_000,
    hookTimeout: 20_000,
    teardownTimeout: 10_000,

    // Silence Node 22 node:sqlite ExperimentalWarning while keeping all other warnings.
    execArgv: ["--disable-warning=ExperimentalWarning"],

    passWithNoTests: false,
    restoreMocks: true,
  },
});
