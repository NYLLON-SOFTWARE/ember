import { useLogoInk } from "@/hooks/use-logo-ink";
import { cn } from "@/lib/utils";

/** Ember's flame on transparent, shown in workspace settings while the workspace has no logo. */
export const STOCK_LOGO = "/logos/stock-logo.png";

/**
 * The workspace's logo at `src`, as "Account logo", square and rounded by half its font size, as
 * Campfire's avatars.css shapes `.account-logo`. `className` sizes and places it. One drawn in a single
 * ink on transparency is inverted in the theme it would disappear into (`useLogoInk`).
 */
export function AccountLogo({ src, className }: { src: string; className?: string }) {
  const ink = useLogoInk(src);
  return (
    <figure className={cn("grid aspect-square place-items-center", className)}>
      <img
        src={src}
        alt="Account logo"
        width={300}
        height={300}
        onLoad={ink.onLoad}
        className={cn("aspect-square size-full rounded-[0.5em] object-cover", ink.className)}
      />
    </figure>
  );
}
