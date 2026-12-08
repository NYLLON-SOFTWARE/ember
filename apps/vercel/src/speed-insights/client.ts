import { injectSpeedInsights } from "@vercel/speed-insights";
import {
  isLocalhostHostname,
  sanitizeSpeedInsightsEvent,
  speedInsightsRoute,
} from "./route.ts";

declare const __VERCEL_OBSERVABILITY_CLIENT_CONFIG__: string | undefined;

interface MinimalHistory {
  pushState(data: unknown, unused: string, url?: string | URL | null): void;
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
}

interface MinimalBrowserGlobal {
  location?: { readonly hostname: string; readonly pathname: string };
  history?: MinimalHistory;
  addEventListener?: (type: string, listener: () => void) => void;
  __emberVercelSpeedInsightsInstalled?: boolean;
}

export interface InitSpeedInsightsOptions {
  readonly inject?: typeof injectSpeedInsights;
  readonly observabilityConfig?: string;
  readonly browserGlobal?: MinimalBrowserGlobal;
}

/**
 * Initializes Vercel Speed Insights in production browsers and keeps the dynamic route
 * synchronized across Ember's client-side History API navigations.
 */
export function initVercelSpeedInsights(options: InitSpeedInsightsOptions = {}): boolean {
  const win = options.browserGlobal ?? (globalThis as unknown as MinimalBrowserGlobal);
  if (!win.location || isLocalhostHostname(win.location.hostname)) {
    return false;
  }
  if (win.__emberVercelSpeedInsightsInstalled) {
    return false;
  }

  const inject = options.inject ?? injectSpeedInsights;
  const buildConfig =
    typeof __VERCEL_OBSERVABILITY_CLIENT_CONFIG__ === "string"
      ? __VERCEL_OBSERVABILITY_CLIENT_CONFIG__
      : "";
  const observabilityConfig = options.observabilityConfig ?? buildConfig;

  const handle = inject(
    {
      framework: "vite",
      route: speedInsightsRoute(win.location.pathname),
      beforeSend: sanitizeSpeedInsightsEvent,
    },
    observabilityConfig || undefined,
  );
  if (!handle) {
    return false;
  }

  win.__emberVercelSpeedInsightsInstalled = true;

  const syncRoute = () => {
    try {
      if (win.location) {
        handle.setRoute(speedInsightsRoute(win.location.pathname));
      }
    } catch {
      // Telemetry updates must never interfere with SPA navigation.
    }
  };

  win.addEventListener?.("popstate", syncRoute);

  const hist = win.history;
  if (hist) {
    const origPushState = hist.pushState;
    hist.pushState = function (
      this: MinimalHistory,
      data: unknown,
      unused: string,
      url?: string | URL | null,
    ) {
      origPushState.call(this, data, unused, url);
      syncRoute();
    };

    const origReplaceState = hist.replaceState;
    hist.replaceState = function (
      this: MinimalHistory,
      data: unknown,
      unused: string,
      url?: string | URL | null,
    ) {
      origReplaceState.call(this, data, unused, url);
      syncRoute();
    };
  }

  return true;
}

// Auto-initialize when executed as a standalone browser bundle (never during Node/Vitest imports).
if (typeof (globalThis as { document?: unknown }).document !== "undefined") {
  initVercelSpeedInsights();
}
