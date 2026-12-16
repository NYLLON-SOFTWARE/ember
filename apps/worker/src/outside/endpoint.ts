import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { MCP_APP_BUNDLE_PATH, MCP_APP_RESOURCE_URI } from "@ember/protocol/outside";
import type { Env } from "../env";
import { urlOf } from "../request-url";
import { DurableObject } from "../runtime";
import { VERSION } from "../version";
import type { OutsideAccess } from "../workspace";
import { EMBER_SERVER_ICONS, mcpAppResourceMeta } from "./app-meta";
import { registerTools } from "./tools";

// Where an AI app connected to Ember asks it, over the Model Context Protocol, as the person who
// connected it: a server with the tools its connection allows (`./tools`), plus the interactive MCP
// App view (`ui://ember/chat`) for connections allowed to read.

/** What this connection reaches of what its person can see, as an app's model is told: all of it with "private", or only the rooms open to everyone. */
const reachOf = ({ scopes }: OutsideAccess) =>
  scopes.includes("private")
    ? "and sees only what they can see, their direct messages and private rooms too"
    : "and sees only the rooms open to everyone that they're in: they haven't let it into their direct messages and private rooms, which connecting it again can";

/** What Ember tells an app with `access` of itself, which the app's model reads. */
const instructionsFor = (access: OutsideAccess) =>
  `Ember is a team's chat: rooms that are open to everyone or private, and direct messages. This server acts as the person who connected it, ${reachOf(access)}. open_ember opens Ember's interactive real-time chat view right inside the app, list_rooms gives the ids of the rooms it reaches, read_room reads a room's messages from the newest back, read_thread reads a thread's, and search_messages finds messages by their words across them all. send_message, when it's among the tools, sends a message as them, which everyone in the room sees as theirs, so send only what they ask for.`;

/** Loads the built single-file MCP App HTML, preferring HTML fetched from the Worker's `env.ASSETS`. */
async function readMcpAppHtml(env: Env, preloaded?: string): Promise<string> {
  if (preloaded !== undefined) return preloaded;
  const response = await env.ASSETS.fetch(new Request(`https://assets.invalid${MCP_APP_BUNDLE_PATH}`));
  if (!response.ok) throw new Error(`MCP App bundle missing (${response.status})`);
  return response.text();
}

/** The server an app with `access` talks to, with the tools and UI resources its connection allows. */
function serverFor(env: Env, access: OutsideAccess, origin: string, uiMeta: Awaited<ReturnType<typeof mcpAppResourceMeta>>, mcpAppHtml?: string): McpServer {
  const server = new McpServer(
    { name: "ember", title: "Ember", version: VERSION, icons: EMBER_SERVER_ICONS },
    { instructions: instructionsFor(access) },
  );
  registerTools(server, env, access, origin);
  if (access.scopes.includes("read")) {
    registerAppResource(
      server,
      "Ember Chat",
      MCP_APP_RESOURCE_URI,
      {
        title: "Ember Chat",
        description: "Interactive real-time Ember team chat inside Claude.",
        mimeType: RESOURCE_MIME_TYPE,
        _meta: uiMeta,
      },
      async () => ({
        contents: [
          {
            uri: MCP_APP_RESOURCE_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: await readMcpAppHtml(env, mcpAppHtml),
            _meta: uiMeta,
          },
        ],
      }),
    );
  }
  return server;
}

/**
 * Answers the AI apps connected to Ember where there's CPU time for it: reading a request and checking
 * what it carries against the protocol's schemas takes more than the 10 ms a Worker's request gets on
 * Workers Free, where a Durable Object's gets 30 seconds. It keeps nothing, so each request is answered
 * by a new object of its own, as a connected app is asked by one (`AppConnector`). The Worker has
 * checked the request's token by then: `access` is what it lets the app do.
 */
export class OutsideAi extends DurableObject<Env> {
  async answer(request: Request, access: OutsideAccess, mcpAppHtml?: string): Promise<Response> {
    const origin = urlOf(request).origin;
    const uiMeta = await mcpAppResourceMeta(origin);
    // No streams stay open: each request is answered and done with, so an object lives no longer than its answer.
    const handler = createMcpHandler(() => serverFor(this.env, access, origin, uiMeta, mcpAppHtml), { maxSubscriptions: 0, keepAliveMs: 0, onerror: logged });
    const response = await handler.fetch(request);
    return new Response(await response.arrayBuffer(), response);
  }
}

/** Logs that answering an app failed, by the kind of failure alone, as what an app sends isn't Ember's to write down. */
function logged(error: Error): void {
  console.error(`Answering an AI app failed: ${error.name}`);
}

/** A new object to answer an AI app in. */
export const outsideAi = (env: Env) => env.OUTSIDE_AI.get(env.OUTSIDE_AI.newUniqueId());
