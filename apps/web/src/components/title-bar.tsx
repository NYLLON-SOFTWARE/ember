// Ember's desktop app, on a Mac, leaves the strip along its windows' top to the page, its title bar, with
// the window's buttons at its start (apps/desktop/src/site-window.ts), so that the page's frame, and a
// theme's gradient, reach the window's top, as they do in Slack's. The workspace's top bar is the title
// bar there, and the page drags the window by it, as by this, which pages without it show. Its height is
// `--spacing-title-bar`, nothing outside the desktop app and in full screen (index.css).

/** The title bar over a page without the workspace's top bar, which drags the window. */
export function TitleBar() {
  return <div aria-hidden className="fixed inset-x-0 top-0 h-title-bar [app-region:drag]" />;
}

/** The title bar on the workspace's frame, above the rail and the page, in place of its top bar where that's left out (`no-top-bar:`). */
export function FrameTitleBar() {
  return <div aria-hidden className="hidden h-title-bar shrink-0 [app-region:drag] no-top-bar:block" />;
}
