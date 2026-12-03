import { useRef, useState } from "react";
import { THEME_NAMES, type Account, type Me, type ThemeName } from "@ember/protocol";
import { useAccount } from "@/hooks/use-account";
import { useMounted } from "@/hooks/use-mounted";
import { changeAccount, chooseTheme, isSignedOut } from "@/lib/api";
import { shownTheme, THEME_LABELS, themeOf } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { PageHeading, Panel, SECTION_HEADING } from "./settings-page";

const NOTE = "text-[0.8em] text-muted-foreground max-md:text-[12px]";

/**
 * A window in small in `theme`, in the appearance the page is in: the frame, with the search field at
 * the top and a room open in the sidebar, one with an unread count, and the page on it, its messages
 * and Send. themes.css colors each part as the theme does, and sets the page as it does.
 */
export function ThemeSwatch({ theme, className }: { theme: ThemeName; className?: string }) {
  return (
    <span data-theme-swatch={theme} className={cn("aspect-[8/5] w-full rounded-lg", className)}>
      <span data-swatch-part="field" className="top-[7%] right-[6%] left-[36%] h-[9%] rounded-[3px]" />
      <span data-swatch-part="open" className="top-[25%] left-[5%] h-[10%] w-[25%] rounded-[3px]" />
      <span data-swatch-part="row" className="top-[43%] left-[8%] h-[4%] w-[15%] rounded-full" />
      <span data-swatch-part="badge" className="top-[42%] left-[25%] aspect-square w-[4%] rounded-full" />
      <span data-swatch-part="row" className="top-[53%] left-[8%] h-[4%] w-[12%] rounded-full" />
      <span data-swatch-part="row" className="top-[63%] left-[8%] h-[4%] w-[17%] rounded-full" />
      <span data-swatch-part="page" className="top-[22%] left-[34%]">
        <span data-swatch-part="line" className="top-[14%] left-[8%] h-[7%] w-[58%] rounded-full" />
        <span data-swatch-part="line" className="top-[30%] left-[8%] h-[7%] w-[42%] rounded-full" />
        <span data-swatch-part="line" className="top-[46%] left-[8%] h-[7%] w-[50%] rounded-full" />
        <span data-swatch-part="send" className="right-[7%] bottom-[10%] aspect-square w-[9%] rounded-full" />
      </span>
    </span>
  );
}

interface PickerProps {
  /** What its radio buttons are called in the page. */
  name: string;
  /** The heading that names it, and the line that says what it does. */
  labelledBy: string;
  describedBy?: string;
  /** The theme it shows chosen. */
  picked: ThemeName;
  /** The workspace's theme, which it calls the workspace's default, on someone's profile. */
  workspaceTheme?: ThemeName;
  /** Until there's a theme to choose for. */
  disabled?: boolean;
  onPick: (theme: ThemeName) => void;
  /** Called as the theme it shows chosen is chosen again, which its radio button doesn't tell of. */
  onPickAgain?: (theme: ThemeName) => void;
}

/**
 * Every theme, Basic first, each a window in small with a radio button and its name under it, as many
 * to a row as fit, or two on a phone. The arrow keys move between them, choosing each.
 */
export function ThemePicker({ name, labelledBy, describedBy, picked, workspaceTheme, disabled = false, onPick, onPickAgain }: PickerProps) {
  return (
    <fieldset aria-labelledby={labelledBy} aria-describedby={describedBy} disabled={disabled} className="grid min-w-0 grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-x-3 gap-y-4 max-md:grid-cols-2">
      {THEME_NAMES.map((theme) => (
        // For fingers, the label reaches far enough past the button, to its side and below its name, for
        // a fingertip on the button to land on the label, without moving what it shows.
        <label
          key={theme}
          className="flex min-w-0 cursor-pointer flex-col gap-2 has-disabled:cursor-default has-disabled:opacity-50 touch:-ms-3.5 touch:-mb-3.5 touch:ps-3.5 touch:pb-3.5"
        >
          {/* Outlined, so a swatch as light as the page has an edge, and the chosen one stands out. */}
          <ThemeSwatch theme={theme} className={cn("outline-1 outline-border", picked === theme && "outline-2 outline-offset-2 outline-foreground")} />
          <span className="flex min-w-0 items-start gap-2">
            <input
              type="radio"
              name={name}
              value={theme}
              checked={picked === theme}
              onChange={() => onPick(theme)}
              onClick={() => picked === theme && onPickAgain?.(theme)}
              aria-labelledby={`${name}-${theme}`}
              aria-describedby={theme === workspaceTheme ? `${name}-${theme}-note` : undefined}
              className="mt-[0.2em] size-4 flex-none accent-foreground"
            />
            <span className="flex min-w-0 flex-col">
              <span id={`${name}-${theme}`}>{THEME_LABELS[theme]}</span>
              {theme === workspaceTheme && (
                <span id={`${name}-${theme}-note`} className={NOTE}>
                  Workspace default
                </span>
              )}
            </span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

/**
 * The theme last picked, from when it's picked until it's saved, and what picks one, saving it at once.
 * One picked while another's saved is saved once that one is, the last of them only, so going through
 * them with the arrow keys saves the one gone to. Each is saved as the page was as it was picked, with
 * the workspace's theme then, which can change while it waits. A failure says why, and leaves the theme
 * as saved.
 */
function usePicking(save: (theme: ThemeName) => Promise<void>, onFailed: (error: unknown) => void) {
  const mounted = useMounted();
  const [picked, setPicked] = useState<ThemeName>();
  // What saves the last theme picked.
  const last = useRef(async () => {});
  const saving = useRef(false);

  const pick = async (theme: ThemeName) => {
    last.current = () => save(theme);
    setPicked(theme);
    if (saving.current) return;
    saving.current = true;
    let saved: (() => Promise<void>) | undefined;
    try {
      while (saved !== last.current) await (saved = last.current)();
    } catch (error) {
      if (mounted.current || isSignedOut(error)) onFailed(error);
    } finally {
      saving.current = false;
      if (mounted.current) setPicked(undefined);
    }
  };
  return [picked, pick] as const;
}

interface YourThemeProps {
  me: Me;
  /** Called as a theme is chosen, with what has the page show the one the server answers. */
  askForTheme: () => (theme: ThemeName | null) => void;
  /** Says why saving failed, as the workspace's alerts do. */
  onFailed: (error: unknown) => void;
}

/**
 * Theme on your profile: every theme to choose from, which shows at once, saved with your account, so it
 * holds wherever you're signed in. Until you choose, you see the workspace's, which choosing again puts
 * you back on, following it as an administrator changes it.
 */
export function YourTheme({ me, askForTheme, onFailed }: YourThemeProps) {
  const account = useAccount();
  const workspaceTheme = themeOf(account);
  const [picked, pick] = usePicking(async (theme) => {
    const answered = askForTheme();
    answered(await chooseTheme(theme === workspaceTheme ? null : theme));
  }, onFailed);

  return (
    <section aria-labelledby="your-theme-heading" className="flex flex-col gap-4 rounded-[10px] border bg-surface px-[2ch] py-4 max-md:px-3">
      <div>
        <h2 id="your-theme-heading" className="text-base font-semibold">
          Theme
        </h2>
        <p id="your-theme-description" className={NOTE}>
          Choose how Ember looks for you, in light and dark. Your choice applies everywhere you're signed in.
        </p>
      </div>
      <ThemePicker
        name="your-theme"
        labelledBy="your-theme-heading"
        describedBy="your-theme-description"
        picked={picked ?? shownTheme(me, account)}
        workspaceTheme={workspaceTheme}
        onPick={pick}
        // You may have chosen the workspace's theme as your own before it was the workspace's, so that
        // choosing it, already chosen, has you follow the workspace's from then.
        onPickAgain={(theme) => theme === workspaceTheme && me.theme === theme && pick(theme)}
      />
    </section>
  );
}

interface WorkspaceThemeProps {
  /** The theme the administrator looking chose for themselves, which they see whatever the workspace's. */
  yours?: ThemeName;
  /** Called as a theme is chosen, with what has every page show the workspace the server answers. */
  askForAccount: () => (account: Account) => void;
  /** Says why saving failed, as the workspace's alerts do. */
  onFailed: (error: unknown) => void;
  /** While the page loads, before it knows whoever's looking may change it. */
  loading?: boolean;
}

/**
 * Theme in Custom styles: the theme everyone sees until they choose their own, saved at once, as
 * General's switches are, and shown at once in everyone's tabs.
 */
export function WorkspaceTheme({ yours, askForAccount, onFailed, loading = false }: WorkspaceThemeProps) {
  const theme = themeOf(useAccount());
  const [picked, pick] = usePicking(async (theme) => {
    const answered = askForAccount();
    answered(await changeAccount({ theme }));
  }, onFailed);

  return (
    // Headed as the navigation icons are.
    <Panel aria-labelledby="workspace-theme-heading" aria-busy={loading} className="flex flex-col gap-6">
      <PageHeading id="workspace-theme-heading" title="Theme" className={SECTION_HEADING}>
        Choose the theme everyone sees until they choose their own on their profile.
        {yours && ` You see ${THEME_LABELS[yours]}, which you chose on yours.`}
      </PageHeading>
      <ThemePicker name="workspace-theme" labelledBy="workspace-theme-heading" picked={picked ?? theme} disabled={loading} onPick={pick} />
    </Panel>
  );
}
