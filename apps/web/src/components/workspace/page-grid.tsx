import { createContext, useCallback, useContext, useLayoutEffect, useState, type ComponentProps } from "react";

/** The parts of a page that change the grid it's laid out on: a thread beside the room, and community settings' links. */
export type PagePart = "thread" | "navigation";

const PartShown = createContext<(part: PagePart, shown: boolean) => void>(() => {});

/**
 * Has the page's grid say that `part` is in it while the component calling this is shown, so that the grid,
 * and a theme's card on it, make room for it before it's painted.
 */
export function useInPageGrid(part: PagePart) {
  const shown = useContext(PartShown);
  useLayoutEffect(() => {
    shown(part, true);
    return () => shown(part, false);
  }, [shown, part]);
}

/**
 * The grid the page's parts are laid out on, saying which parts it has, `data-with-thread` and
 * `data-with-navigation`, as they're shown. Asking the grid with `:has()` would have the browser look
 * through every message in the room again as each one comes.
 */
export function PageGrid(props: ComponentProps<"div">) {
  // How many of each are shown, since one can be shown before another goes, as when a thread opens in place of another.
  const [shown, setShown] = useState<Record<PagePart, number>>({ thread: 0, navigation: 0 });
  const partShown = useCallback((part: PagePart, isShown: boolean) => setShown((shown) => ({ ...shown, [part]: shown[part] + (isShown ? 1 : -1) })), []);
  return (
    <PartShown value={partShown}>
      <div data-page-grid data-with-thread={shown.thread > 0 || undefined} data-with-navigation={shown.navigation > 0 || undefined} {...props} />
    </PartShown>
  );
}
