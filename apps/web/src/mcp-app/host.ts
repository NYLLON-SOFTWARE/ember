import { App, type McpUiDisplayMode, type McpUiHostContext } from "@modelcontextprotocol/ext-apps/app-with-deps";
import type { OpenEmberArgs } from "@ember/protocol/outside";

/** Live host environment metadata synced from Claude (`hostcontextchanged`). */
export interface HostViewContext {
  theme: "light" | "dark";
  displayMode: McpUiDisplayMode;
  availableDisplayModes: McpUiDisplayMode[];
  safeAreaInsets: { top: number; right: number; bottom: number; left: number };
}

/** Actions the host's model (Claude) can invoke on the open Ember view via client-side tools. */
export interface EmberViewActions {
  navigateRoom: (roomId: string) => string;
  openThread: (roomId: string, messageId: string) => string;
  searchView: (query: string, roomId?: string) => string;
  /** Prefills the composer without ever auto-sending — the user always reviews and clicks Send. */
  draftMessage: (roomId: string, text: string, threadId?: string) => string;
}

/** Injectable host interface so the MCP App UI runs both inside Claude and under unit tests. */
export interface McpAppHost {
  connect: () => Promise<HostViewContext>;
  callTool: <T>(name: string, args: Record<string, unknown>) => Promise<T>;
  sendMessage: (text: string) => Promise<void>;
  openLink: (url: string) => Promise<void>;
  requestDisplayMode: (mode: "inline" | "fullscreen") => Promise<McpUiDisplayMode | undefined>;
  onContextChange: (listener: (ctx: HostViewContext) => void) => () => void;
  onLaunchHint: (listener: (hint: OpenEmberArgs) => void) => () => void;
  onTeardown: (listener: () => void) => () => void;
  setViewActions: (actions: EmberViewActions) => void;
}

const DEFAULT_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };

const DEFAULT_CONTEXT: HostViewContext = {
  theme: "light",
  displayMode: "inline",
  availableDisplayModes: ["inline", "fullscreen"],
  safeAreaInsets: DEFAULT_INSETS,
};

function contextFrom(raw: McpUiHostContext | undefined, previous: HostViewContext): HostViewContext {
  if (!raw) return previous;
  const theme = raw.theme === "dark" ? "dark" : raw.theme === "light" ? "light" : previous.theme;
  const displayMode = raw.displayMode ?? previous.displayMode;
  const availableDisplayModes = raw.availableDisplayModes ?? previous.availableDisplayModes;
  const safeAreaInsets = raw.safeAreaInsets
    ? {
        top: raw.safeAreaInsets.top ?? 0,
        right: raw.safeAreaInsets.right ?? 0,
        bottom: raw.safeAreaInsets.bottom ?? 0,
        left: raw.safeAreaInsets.left ?? 0,
      }
    : previous.safeAreaInsets;
  return { theme, displayMode, availableDisplayModes, safeAreaInsets };
}

/** Extracts text from an MCP tool result's content array and parses it as JSON. */
function parseToolJson<T>(result: { content?: Array<{ type: string; text?: string }>; isError?: boolean }): T {
  const text = result.content?.find((item) => item.type === "text" && typeof item.text === "string")?.text ?? "";
  if (result.isError) throw new Error(text || "Tool call failed");
  return (text ? JSON.parse(text) : {}) as T;
}

function hintFromArgs(args: Record<string, unknown> | undefined): OpenEmberArgs | null {
  if (!args) return null;
  const room_id = typeof args.room_id === "string" && args.room_id ? args.room_id : undefined;
  const thread_id = typeof args.thread_id === "string" && args.thread_id ? args.thread_id : undefined;
  const query = typeof args.query === "string" && args.query.trim() ? args.query.trim() : undefined;
  return room_id || thread_id || query ? { room_id, thread_id, query } : null;
}

/** Client-side tools exposed to Claude so the user can steer the open Ember view from chat. */
const CLIENT_TOOLS: Array<{
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, { type: string; description: string }>;
    required: string[];
  };
}> = [
  {
    name: "navigate_room",
    description: "Switches the open Ember chat view to the specified room.",
    inputSchema: {
      type: "object",
      properties: { room_id: { type: "string", description: "The room id to navigate to." } },
      required: ["room_id"],
    },
  },
  {
    name: "open_thread",
    description: "Opens a specific message thread inside the open Ember chat view.",
    inputSchema: {
      type: "object",
      properties: {
        room_id: { type: "string", description: "The room id containing the thread." },
        message_id: { type: "string", description: "The parent message id of the thread." },
      },
      required: ["room_id", "message_id"],
    },
  },
  {
    name: "search_view",
    description: "Opens Ember's search pane inside the view with the given query prefilled.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words to search for." },
        room_id: { type: "string", description: "Optional room id to scope the search." },
      },
      required: ["query"],
    },
  },
  {
    name: "draft_message",
    description: "Prefills Ember's message composer with a draft for the user to review. Never auto-sends.",
    inputSchema: {
      type: "object",
      properties: {
        room_id: { type: "string", description: "The room id to draft in." },
        text: { type: "string", description: "Draft message text for the user to review and edit." },
        thread_id: { type: "string", description: "Optional parent message id if drafting a thread reply." },
      },
      required: ["room_id", "text"],
    },
  },
];

/** Applies light/dark theme class to `document.documentElement` matching Ember's `index.css` tokens. */
export function syncDocumentTheme(theme: "light" | "dark"): void {
  document.documentElement.classList.toggle("dark", theme === "dark");
}

/** Creates the real Claude MCP Apps host bridge backed by `@modelcontextprotocol/ext-apps`. */
export function createMcpAppHost(): McpAppHost {
  const app = new App(
    { name: "Ember", version: "1.0.0" },
    { availableDisplayModes: ["inline", "fullscreen"], tools: {} },
    { autoResize: true },
  );

  let current = DEFAULT_CONTEXT;
  let actions: EmberViewActions | null = null;
  let pendingHint: OpenEmberArgs | null = null;
  const contextListeners = new Set<(ctx: HostViewContext) => void>();
  const hintListeners = new Set<(hint: OpenEmberArgs) => void>();
  const teardownListeners = new Set<() => void>();

  const emitHint = (hint: OpenEmberArgs | null) => {
    if (!hint) return;
    if (hintListeners.size === 0) {
      pendingHint = hint;
      return;
    }
    for (const listener of hintListeners) listener(hint);
  };

  app.onhostcontextchanged = (params) => {
    current = contextFrom(params, current);
    syncDocumentTheme(current.theme);
    for (const listener of contextListeners) listener(current);
  };

  app.ontoolinput = (params) => {
    emitHint(hintFromArgs(params.arguments));
  };

  app.ontoolresult = (params) => {
    try {
      const parsed = parseToolJson<{ initial?: Record<string, unknown> }>(params as { content?: Array<{ type: string; text?: string }>; isError?: boolean });
      emitHint(hintFromArgs(parsed.initial));
    } catch {
      // Ignore non-JSON tool results.
    }
  };

  app.onteardown = async () => {
    for (const listener of teardownListeners) listener();
    return {};
  };

  app.onlisttools = async () => ({ tools: CLIENT_TOOLS });

  app.oncalltool = async (params) => {
    if (!actions) {
      return { content: [{ type: "text", text: "Ember view is still loading." }], isError: true };
    }
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    try {
      switch (params.name) {
        case "navigate_room": {
          if (typeof args.room_id !== "string" || !args.room_id) throw new Error("room_id is required");
          return { content: [{ type: "text", text: actions.navigateRoom(args.room_id) }] };
        }
        case "open_thread": {
          if (typeof args.room_id !== "string" || typeof args.message_id !== "string") throw new Error("room_id and message_id are required");
          return { content: [{ type: "text", text: actions.openThread(args.room_id, args.message_id) }] };
        }
        case "search_view": {
          if (typeof args.query !== "string" || !args.query.trim()) throw new Error("query is required");
          const roomId = typeof args.room_id === "string" && args.room_id ? args.room_id : undefined;
          return { content: [{ type: "text", text: actions.searchView(args.query.trim(), roomId) }] };
        }
        case "draft_message": {
          if (typeof args.room_id !== "string" || typeof args.text !== "string") throw new Error("room_id and text are required");
          const threadId = typeof args.thread_id === "string" && args.thread_id ? args.thread_id : undefined;
          return { content: [{ type: "text", text: actions.draftMessage(args.room_id, args.text, threadId) }] };
        }
        default:
          return { content: [{ type: "text", text: `Unknown view tool: ${params.name}` }], isError: true };
      }
    } catch (error) {
      return { content: [{ type: "text", text: error instanceof Error ? error.message : "Action failed" }], isError: true };
    }
  };

  return {
    async connect() {
      await app.connect();
      current = contextFrom(app.getHostContext(), current);
      syncDocumentTheme(current.theme);
      return current;
    },
    async callTool<T>(name: string, args: Record<string, unknown>) {
      const result = await app.callServerTool({ name, arguments: args });
      return parseToolJson<T>(result as { content?: Array<{ type: string; text?: string }>; isError?: boolean });
    },
    async sendMessage(text: string) {
      await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
    },
    async openLink(url: string) {
      await app.openLink({ url });
    },
    async requestDisplayMode(mode: "inline" | "fullscreen") {
      const result = await app.requestDisplayMode({ mode });
      if (result?.mode) {
        current = { ...current, displayMode: result.mode };
        for (const listener of contextListeners) listener(current);
      }
      return result?.mode;
    },
    onContextChange(listener) {
      contextListeners.add(listener);
      return () => void contextListeners.delete(listener);
    },
    onLaunchHint(listener) {
      hintListeners.add(listener);
      if (pendingHint) {
        const hint = pendingHint;
        pendingHint = null;
        listener(hint);
      }
      return () => void hintListeners.delete(listener);
    },
    onTeardown(listener) {
      teardownListeners.add(listener);
      return () => void teardownListeners.delete(listener);
    },
    setViewActions(next) {
      actions = next;
    },
  };
}
