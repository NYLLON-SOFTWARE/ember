import path from "node:path";
import { loadWorkerModule } from "@ember/node-host";
import { startDaemonProcess } from "./runtime.ts";

const DEFAULT_DEV_WEB_DIST = path.resolve(import.meta.dirname, "../../../web/dist");

async function main(): Promise<void> {
  const workerModule = await loadWorkerModule();
  const running = await startDaemonProcess({
    workerModule,
    webDistDir: process.env["EMBER_WEB_DIST_DIR"]?.trim() || DEFAULT_DEV_WEB_DIST,
  });
  console.log(
    `[ember:daemon] ready holder=${running.holder} gen=${running.daemon.currentLease?.generation ?? 0} health=http://127.0.0.1:${running.healthPort}/health`,
  );
}

main().catch((error) => {
  console.error(
    "[ember:daemon] fatal startup error:",
    error instanceof Error ? error.stack ?? error.message : String(error),
  );
  process.exit(1);
});
