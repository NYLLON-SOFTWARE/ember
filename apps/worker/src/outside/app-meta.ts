import { MCP_PATH } from "@ember/protocol/outside";
import { toHex } from "../encoding";
import { EMBER_MCP_ICON_DATA_URI } from "./app-icon";

// Claude MCP Apps (`io.modelcontextprotocol/ui`) metadata helpers: dynamically computes the
// deterministic `.claudemcpcontent.com` sandbox host for any self-hosted Ember origin, declares
// the CSP domains required for real-time WebSockets and the links files load from, and supplies
// Ember's inline PNG icon for Claude's Artifacts page and sidebar.

const encoder = new TextEncoder();

/**
 * The deterministic sandbox host Claude derives for an MCP server at `origin + "/mcp"`:
 * first 32 lowercase hex characters of `SHA-256(origin + "/mcp")` + `.claudemcpcontent.com`.
 */
export async function claudeSandboxHost(origin: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(`${origin}${MCP_PATH}`)));
  return `${toHex(digest).slice(0, 32)}.claudemcpcontent.com`;
}

/** The exact HTTPS origin Claude's MCP App iframe runs under for this Ember deployment. */
export async function claudeSandboxOrigin(origin: string): Promise<string> {
  return `https://${await claudeSandboxHost(origin)}`;
}

/** The `ws://` or `wss://` origin corresponding to an HTTP(S) `origin`. */
export function wsOriginOf(origin: string): string {
  return origin.startsWith("https://") ? `wss://${origin.slice("https://".length)}` : origin.startsWith("http://") ? `ws://${origin.slice("http://".length)}` : origin;
}

/**
 * The `_meta.ui` metadata attached to the `ui://ember/chat` MCP App resource (both as listing
 * defaults and on every `resources/read` content item, where Claude reads CSP policies).
 */
export async function mcpAppResourceMeta(origin: string) {
  const domain = await claudeSandboxHost(origin);
  return {
    ui: {
      prefersBorder: false,
      preferredDisplayMode: "fullscreen" as const,
      domain,
      csp: {
        connectDomains: [origin, wsOriginOf(origin)],
        resourceDomains: [origin],
      },
    },
  };
}

/** Inline PNG icon metadata for `McpServer` `serverInfo.icons` (< 10 KB; Claude strips SVGs). */
export const EMBER_SERVER_ICONS = [
  {
    src: EMBER_MCP_ICON_DATA_URI,
    mimeType: "image/png",
    sizes: ["192x192"],
  },
];
