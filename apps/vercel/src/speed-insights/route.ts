import { workspacePageOf } from "@ember/protocol";

export interface SpeedInsightsVitalEvent {
  type: "vital";
  url: string;
  route?: string;
}

/**
 * Normalizes an Ember pathname into a low-cardinality Speed Insights route template
 * so Core Web Vitals aggregate cleanly by view rather than by room, message, or user ID.
 */
export function speedInsightsRoute(pathname: string): string {
  const page = workspacePageOf(pathname);
  if (page !== null) {
    switch (page.page) {
      case "home":
        return "/";
      case "newest-room":
        return "/rooms";
      case "room":
        if (page.hang) return "/rooms/[roomId]/hang";
        if (page.threadId !== undefined) {
          return page.replyId !== undefined
            ? "/rooms/[roomId]/threads/[threadId]/@[replyId]"
            : "/rooms/[roomId]/threads/[threadId]";
        }
        return page.messageId !== undefined ? "/rooms/[roomId]/@[messageId]" : "/rooms/[roomId]";
      case "message":
        return "/rooms/[roomId]/messages/[messageId]";
      case "room-of-kind":
        return "/rooms/[kind]/[roomId]";
      case "new-room":
        return "/rooms/[access]/new";
      case "room-settings":
        return "/rooms/[access]/[roomId]/edit";
      case "new-direct":
        return "/rooms/directs/new";
      case "direct-settings":
        return "/rooms/directs/[roomId]/edit";
      case "workspace-settings":
        return "/account/edit";
      case "custom-styles":
        return "/account/custom_styles/edit";
      case "bots":
        return "/account/bots";
      case "new-bot":
        return "/account/bots/new";
      case "bot-settings":
        return "/account/bots/[userId]/edit";
      case "new-agent":
        return "/account/agents/new";
      case "agent-settings":
        return "/account/agents/[agentId]/edit";
      case "new-app":
        return "/account/apps/new";
      case "app-settings":
        return "/account/apps/[appId]/edit";
      case "app-signed-in":
        return "/account/apps/signed-in";
      case "profile":
        return "/users/[userId]/profile";
      case "push-subscriptions":
        return "/users/[userId]/push_subscriptions";
      case "person":
        return "/users/[userId]";
      case "search":
        return "/searches";
      case "hangs":
        return "/hangs";
      case "threads":
        return "/threads";
    }
  }

  if (pathname === "/join" || pathname === "/join/invitation") return pathname;
  if (pathname.startsWith("/join/")) return "/join/[code]";
  if (pathname.startsWith("/session/transfers/")) return "/session/transfers/[token]";
  if (pathname.startsWith("/password_reset/")) return "/password_reset/[token]";
  return pathname || "/";
}

/**
 * Redacts query strings and fragments (e.g. search queries, OAuth codes/states, push keys,
 * and join tokens) before a Speed Insights vital event leaves the browser.
 */
export function sanitizeSpeedInsightsEvent<T extends SpeedInsightsVitalEvent>(event: T): T {
  try {
    const parsed = new URL(event.url);
    const normalizedRoute = speedInsightsRoute(parsed.pathname);
    parsed.search = "";
    parsed.hash = "";
    // Never leak join/transfer/reset secrets in the reported pathname either.
    if (
      parsed.pathname.startsWith("/join/") &&
      parsed.pathname !== "/join/invitation"
    ) {
      parsed.pathname = "/join/[code]";
    } else if (parsed.pathname.startsWith("/session/transfers/")) {
      parsed.pathname = "/session/transfers/[token]";
    } else if (parsed.pathname.startsWith("/password_reset/")) {
      parsed.pathname = "/password_reset/[token]";
    }
    return {
      ...event,
      url: parsed.href,
      route: event.route ?? normalizedRoute,
    };
  } catch {
    return event;
  }
}

export function isLocalhostHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower === "[::1]" ||
    lower.endsWith(".localhost")
  );
}

/**
 * Injects an external same-origin ES module `<script>` tag before `</body>` (idempotently).
 * Because it uses `src=` rather than an inline body, Ember's `script-src 'self'` CSP allows it
 * without modifying any inline script hashes.
 */
export function injectSpeedInsightsTag(html: string, scriptPath: string): string {
  const tag = `<script type="module" src="${scriptPath}"></script>`;
  if (html.includes(tag)) return html;
  if (/<\/body>/i.test(html)) {
    return html.replace(/<\/body>/i, `  ${tag}\n  </body>`);
  }
  return `${html}\n${tag}\n`;
}
