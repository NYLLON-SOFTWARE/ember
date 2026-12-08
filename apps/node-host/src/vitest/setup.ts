import { afterAll, vi } from "vitest";
import { disposeVitestRuntime, initializeVitestRuntime } from "./runtime.ts";

await initializeVitestRuntime();

afterAll(async () => {
  vi.useRealTimers();
  await disposeVitestRuntime();
});
