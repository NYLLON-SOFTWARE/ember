// A site's window on a Mac leaves its title bar to the page, with the window's buttons over the page's
// top-left corner (site-window.ts), so that Ember's frame, and a theme's gradient, reach the window's top,
// as Slack's do. Ember's pages draw the title bar themselves, as a meta tag says, the workspace's top bar
// being it. The preload of the site's windows draws one on a page that doesn't (preload/site.cts), as the
// app tells it which as each page is ready.

/** The channel the app tells a site's page on which title bar the preload draws, should the page draw none. */
export const TITLE_BAR = "site:title-bar";

/**
 * The title bar the preload draws on a page that doesn't draw its own: on the site's own page, an Ember
 * from before its pages did, a handle beside the window's buttons, where its top bar has nothing, to drag
 * the window by; on any other, such as a sign-in the window passes through or the app's own, a bar
 * across the window's top, which the page moves down for.
 */
export type TitleBar = "handle" | "bar";

/** The title bar the preload draws on the page at `url`, in a window of the site at `site`, an origin, should it draw none. */
export const titleBarOf = (url: string, site: string): TitleBar => (URL.parse(url)?.origin === site ? "handle" : "bar");
