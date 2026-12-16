import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

/**
 * Builds Ember's interactive Claude MCP App (`ui://ember/chat`) into a single self-contained HTML
 * document at `dist/_mcp-app/index.html` without touching the main app's `oneAppScript()` or
 * `appVersion()` outputs.
 */
export default defineConfig({
  plugins: [react(), tailwindcss(), viteSingleFile({ outputFileName: "index.html" })],
  resolve: {
    alias: { "@": path.resolve(import.meta.dirname, "src") },
  },
  publicDir: false,
  build: {
    outDir: "dist/_mcp-app",
    emptyOutDir: true,
    assetsInlineLimit: 100_000_000,
    cssCodeSplit: false,
    rollupOptions: {
      input: path.resolve(import.meta.dirname, "mcp-app.html"),
    },
  },
});
