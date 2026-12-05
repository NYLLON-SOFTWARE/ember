import { createContext, useContext } from "react";
import type { HostInfo } from "@ember/protocol";

/**
 * Optional deployment host metadata from `/api/bootstrap`. Undefined on Cloudflare Workers, where
 * Ember renders its built-in Cloudflare defaults.
 */
export const HostContext = createContext<HostInfo | undefined>(undefined);

export const useHost = () => useContext(HostContext);

/** Returns `host.dashboardUrl` only when it is a valid `https:` URL. */
export function hostDashboardUrl(host?: HostInfo): string | null {
  if (!host?.dashboardUrl) return null;
  try {
    const parsed = new URL(host.dashboardUrl);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}
