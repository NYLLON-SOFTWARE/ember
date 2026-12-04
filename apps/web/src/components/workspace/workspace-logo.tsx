import { PageLink } from "@/components/page-link";
import { useAccount } from "@/hooks/use-account";
import { cn } from "@/lib/utils";

interface Props {
  /** The workspace's name, which its tooltip shows. */
  workspaceName: string;
  /** Whether home is the page shown, which marks it. */
  current: boolean;
  className?: string;
}

/**
 * The workspace's logo, or else Ember's flame, linking home: at the top bar's start, or at the top of
 * the rail where the bar is left out. The picture fills it, its corners rounded, on no background of its own.
 */
export function WorkspaceLogo({ workspaceName, current, className }: Props) {
  const { logo } = useAccount();
  return (
    <PageLink
      href="/"
      aria-label="Ember home"
      title={workspaceName}
      aria-current={current ? "page" : undefined}
      className={cn("flex shrink-0 items-center justify-center", className)}
    >
      {logo ? (
        <img src={logo} alt="" width={56} height={56} className="size-full rounded-[inherit] object-cover" />
      ) : (
        <img src="/ember-icon.png" alt="" width={56} height={56} className="size-full rounded-[inherit] object-contain" />
      )}
    </PageLink>
  );
}
