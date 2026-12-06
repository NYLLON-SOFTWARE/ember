// The bar along the bottom of a site's signed-out pages, which the preload of the site's windows draws
// over the page (preload/site.cts), so it shows whatever version of Ember the site runs: the Ember server
// the page signs in to, by its host, and a button to sign into a different one, which shows Add Site.
// The app tells the preload what the bar names as each page is ready, and again as it moves within itself,
// as Ember's pages do from one to the next.

/** The channel the app tells a site's page on which host its server bar names, or null for no bar. */
export const SERVER_BAR = "site:server-bar";
/** The channel a site's page asks the app to show Add Site on, as someone clicks its server bar's button. */
export const SHOW_ADD_SITE = "site:show-add-site";

/**
 * Ember's pages for someone who isn't signed in, as packages/protocol's pages.ts has them: signing in,
 * resetting a password, and joining, openly or with a join code, an invitation or an email address.
 */
const SIGNED_OUT_PAGES = /^\/(?:session\/new|passwords\/new|join(?:\/[^/]+)?)$/;

/**
 * The host the server bar names on the page at `url`, in a window of the site at `site`, an origin: the
 * site's, on its signed-out pages, or null on any other, a page of a site the window passes through among them.
 */
export function serverBarOf(url: string, site: string): string | null {
  const page = URL.parse(url);
  return page !== null && page.origin === site && SIGNED_OUT_PAGES.test(page.pathname) ? page.host : null;
}
