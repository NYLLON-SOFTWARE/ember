import { useState, type ReactNode } from "react";
import { TRYING_BETAS, UPDATING_EMBER, type CopyOnGitHub, type ReleaseCheck } from "@ember/protocol";
// Ember's beta workflow, which the card offers a copy without one.
import BETA_WORKFLOW from "../../../../worker/scripts/update-ember-beta.yml?raw";
// Ember's Update Ember workflow, as the deploy offers it to a copy without one (apps/worker/scripts/deploy.ts).
import UPDATE_WORKFLOW from "../../../../worker/scripts/update-ember.yml?raw";
import { useHost } from "@/hooks/use-host";
import { useMounted } from "@/hooks/use-mounted";
import { isSignedOut } from "@/lib/api";
import { lastReplyLabel } from "@/lib/messages";
import { betaToTryOf, isAheadOnABeta, newerReleaseOf, nextBetaOf } from "@/lib/release-check";
import { cn } from "@/lib/utils";
import { BUTTON } from "./email-settings";

// The Ember version card at the top of General, for administrators, which speaks of Ember's public releases
// alone: the release this Ember is, and once GitHub names a newer one, that it's out, with its notes and how
// to update, as the project's owner asked (2026-10-31), while the rail's Admin has a dot. On the newest
// release it says so in his words (2026-12-08). A copy made with Deploy to Cloudflare gets a pull request for
// each release once it has the Update Ember workflow, which Cloudflare's copy leaves out
// (docs/self-hosting.md#updating), and the docs say how anything else updates. Where the deploy told the
// Worker which copy on GitHub this is, the card links straight to running its workflow, as he asked
// (2026-11-05), or to adding it. Check for updates, which he asked for (2026-11-11), has the Worker ask GitHub
// again, as opening Admin does, and under it the card says when GitHub last named the newest release. He
// moved the card from the end of General to its top (2026-11-17), so that it isn't missed.
//
// Betas live apart, in a red Beta section under the card that warns they're the riskier choice, as he asked
// (2026-11-10, and redder on 2026-12-08). It offers the newest beta to try to any Ember it's newer than, while
// it's out ahead of the newest release, which that Ember takes only when asked, linking to running the copy's
// beta workflow, Update Ember to its newest beta, or to adding it, as he chose (2026-11-10), with no dot on
// Admin, beside any release to update to, so that a new beta isn't missed (2026-11-24). A beta no release has
// passed is told there that it's one, and of the beta after it, which Update Ember brings, as an update, with
// Admin's dot (docs/self-hosting.md#betas), while the card names the newest public release.

const NOTE = "text-[0.8em] text-muted-foreground max-md:text-[12px]";

/** What the card says on the newest release, in the project owner's words (2026-12-08). */
const CURRENT = "You are current with the latest public released build.";
/** And on a beta ahead of it. */
const AHEAD_ON_A_BETA = "You're on a beta ahead of it, so there's no public release to update to yet.";

/** What the Beta section warns, as the project's owner asked (2026-12-08), */
export const BETAS_ARE_RISKIER = "Betas are the riskier choice: they can have bugs that public releases don't.";
/** and adds of a beta it offers to try. */
export const STAY_ON_RELEASES = "Stay on public releases if people rely on this community.";
/** What it says of a beta with no newer one out, which Update Ember keeps on betas until their release is out. */
export const AFTER_THIS_BETA = "Update Ember brings this community the betas after this one, then their release, and public releases alone after that.";

/** How a copy made with Deploy to Cloudflare updates, which the card says while a newer release is out. */
export const HOW_COPIES_UPDATE =
  "A copy made with Deploy to Cloudflare gets a pull request for each release from its Update Ember workflow, every Monday or when it's run from the repository's Actions tab, once the workflow is added to the copy, as How to update says. Merging it updates Ember.";
/** Generic equivalent when running outside Cloudflare Workers without repository metadata. */
const HOW_COPIES_UPDATE_GENERIC =
  "A copy on GitHub gets a pull request for each release from its Update Ember workflow, every Monday or when it's run from the repository's Actions tab, once the workflow is added to the copy, as How to update says. Merging it updates Ember.";
/** Where the workflow's update goes instead of a pull request, as update-ember.ts files it. */
const UNLESS_IT_CANT =
  "Where GitHub doesn't yet let it open pull requests, as in a new repository, it opens an issue instead, with a link that opens the pull request for you to merge.";
/** And how this copy updates, where the Worker knows it has the workflow, or that it hasn't. */
export const HOW_THIS_COPY_UPDATES = `This copy gets a pull request for each release from its Update Ember workflow every Monday. To update now, open the workflow on GitHub, choose Run workflow, and merge the pull request it opens. ${UNLESS_IT_CANT}`;
export const HOW_TO_ADD_THE_WORKFLOW = `This copy has no Update Ember workflow yet, which brings each release as a pull request. Add it on GitHub, where it's filled in for you to commit, then run it from the repository's Actions tab and merge the pull request it opens. ${UNLESS_IT_CANT}`;

/** How a copy made with Deploy to Cloudflare tries a beta, which the card says while one's out to try. */
export const HOW_COPIES_TRY_BETAS =
  "A copy made with Deploy to Cloudflare takes a beta only when asked, from its beta workflow, Update Ember to its newest beta, once that's added to the copy, as How to try a beta says. Once the beta's release is out, Update Ember brings that, and releases alone after it.";
/** Generic equivalent when running outside Cloudflare Workers without repository metadata. */
const HOW_COPIES_TRY_BETAS_GENERIC =
  "A copy on GitHub takes a beta only when asked, from its beta workflow, Update Ember to its newest beta, once that's added to the copy, as How to try a beta says. Once the beta's release is out, Update Ember brings that, and releases alone after it.";
/** And how this copy tries one, where the Worker knows it has the beta workflow, or that it hasn't. */
export const HOW_THIS_COPY_TRIES_BETAS = `This copy takes a beta only when asked. To try this one, open the beta workflow on GitHub, choose Run workflow, and merge the pull request it opens. Update Ember then brings the betas after it, then its release, and releases alone after that. ${UNLESS_IT_CANT}`;
export const HOW_TO_ADD_THE_BETA_WORKFLOW = `This copy takes a beta only when asked, from its beta workflow, Update Ember to its newest beta, which it hasn't yet. Add it on GitHub, where it's filled in for you to commit, then run it from the repository's Actions tab and merge the pull request it opens. ${UNLESS_IT_CANT}`;

/** Where the workflows are in a copy. */
const WORKFLOW_FILE = ".github/workflows/update-ember.yml";
const BETA_WORKFLOW_FILE = ".github/workflows/update-ember-beta.yml";

/** The page of `copy`'s Update Ember workflow on GitHub, whose Run workflow runs it. */
export const workflowPageOf = ({ repository }: CopyOnGitHub) => `https://github.com/${repository}/actions/workflows/update-ember.yml`;
/** And of its beta workflow. */
export const betaWorkflowPageOf = ({ repository }: CopyOnGitHub) => `https://github.com/${repository}/actions/workflows/update-ember-beta.yml`;

/** GitHub's editor for a new file, `filename`, on the branch of `copy` that deploys, filled in with `value` for them to commit. */
function newFileLinkOf({ repository, branch }: CopyOnGitHub, filename: string, value: string): string {
  // A branch's name may hold what a link can't, such as `#`, so each of its parts goes in encoded.
  const encoded = branch.split("/").map(encodeURIComponent).join("/");
  return `https://github.com/${repository}/new/${encoded}?${new URLSearchParams({ filename, value })}`;
}

/** GitHub's editor with Ember's Update Ember workflow filled in for `copy`, as the deploy's log links to it. */
export const addWorkflowLinkOf = (copy: CopyOnGitHub) => newFileLinkOf(copy, WORKFLOW_FILE, UPDATE_WORKFLOW);
/** And with its beta workflow. */
export const addBetaWorkflowLinkOf = (copy: CopyOnGitHub) => newFileLinkOf(copy, BETA_WORKFLOW_FILE, BETA_WORKFLOW);

/** What the card says of updating `copy`, with its link: to running the copy's workflow, or adding it, or for a copy the Worker doesn't know, to the docs. */
function updating(copy: CopyOnGitHub | null, customHost: boolean): { says: string; link: string; href: string } {
  if (!copy) return { says: customHost ? HOW_COPIES_UPDATE_GENERIC : HOW_COPIES_UPDATE, link: "How to update", href: UPDATING_EMBER };
  if (copy.workflow) return { says: HOW_THIS_COPY_UPDATES, link: "Open GitHub action to update", href: workflowPageOf(copy) };
  return { says: HOW_TO_ADD_THE_WORKFLOW, link: "Add GitHub action to update", href: addWorkflowLinkOf(copy) };
}

/** And of trying a beta on `copy`: running its beta workflow, or adding it, or for a copy the Worker doesn't know, the docs. */
function trying(copy: CopyOnGitHub | null, customHost: boolean): { says: string; link: string; href: string } {
  if (!copy) return { says: customHost ? HOW_COPIES_TRY_BETAS_GENERIC : HOW_COPIES_TRY_BETAS, link: "How to try a beta", href: TRYING_BETAS };
  if (copy.betaWorkflow) return { says: HOW_THIS_COPY_TRIES_BETAS, link: "Open GitHub action to try it", href: betaWorkflowPageOf(copy) };
  return { says: HOW_TO_ADD_THE_BETA_WORKFLOW, link: "Add GitHub action to try betas", href: addBetaWorkflowLinkOf(copy) };
}

/** The card's heading: the newer release that's out, else the release this is, or for a beta, the newest release, which it's ahead of. */
function headingOf(check: ReleaseCheck): string {
  const { release, beta, newest } = check;
  const newer = newerReleaseOf(check);
  if (newer) return `Ember ${newer.release} is available`;
  if (!beta) return `Ember ${release}`;
  return newest ? `Ember ${newest.release} is the latest public release` : "Ember's latest public release";
}

/** And what the card says under it: which release this is while a newer one is out, else whether it's the newest, or a beta ahead of it. */
function noteOf(check: ReleaseCheck): string {
  const { release, beta, newest } = check;
  if (newerReleaseOf(check)) return `This is Ember ${release}.`;
  if (beta) return newest ? AHEAD_ON_A_BETA : "GitHub didn't say which release that is.";
  return newest ? CURRENT : "GitHub didn't say whether a newer release is out.";
}

interface Props {
  check: ReleaseCheck | null;
  /** Has the Worker ask GitHub again, as Check for updates does, settling once it's answered, which `check` then says. */
  onCheckForUpdates: () => Promise<void>;
  /** Says why asking failed, as the workspace's alerts do. */
  onFailed: (error: unknown) => void;
}

/** Ember's public release this is, and whether a newer one is out, then any beta to take, once the Worker has said, as it does only for administrators. */
export function EmberVersion({ check, onCheckForUpdates, onFailed }: Props) {
  const customHost = useHost() !== undefined;
  if (!check) return null;
  const newer = newerReleaseOf(check);
  const update = updating(check.copy, customHost);
  return (
    <>
      <section aria-labelledby="ember-version-heading" className="flex flex-col gap-3 rounded-[10px] border bg-surface px-[2ch] py-4 text-start max-md:px-3">
        <div>
          <h2 id="ember-version-heading" className="text-base font-semibold">
            {headingOf(check)}
          </h2>
          <p className={NOTE}>{noteOf(check)}</p>
        </div>
        {newer && <p className={NOTE}>{update.says}</p>}
        <CheckForUpdates checkedAt={check.checkedAt} onCheck={onCheckForUpdates} onFailed={onFailed}>
          {newer && (
            <>
              <a href={newer.notes} target="_blank" rel="noopener" className={BUTTON}>
                What's new
              </a>
              <a href={update.href} target="_blank" rel="noopener" className={BUTTON}>
                {update.link}
              </a>
            </>
          )}
        </CheckForUpdates>
      </section>
      <Beta check={check} customHost={customHost} />
    </>
  );
}

/** When GitHub last named the newest release, said as a thread's summary says when its newest reply came. */
const lastCheckedOf = (checkedAt: string) => `Last checked ${lastReplyLabel(new Date(checkedAt)).long}.`;

/**
 * Check for updates, after the links in `children`, and under it, while the Worker asks GitHub again,
 * that it's checking, else when GitHub last named the newest release, `checkedAt`, if it has.
 */
function CheckForUpdates({ checkedAt, onCheck, onFailed, children }: { checkedAt: string | null; onCheck: () => Promise<void>; onFailed: (error: unknown) => void; children: ReactNode }) {
  const [checking, setChecking] = useState(false);
  const mounted = useMounted();

  const check = () => {
    setChecking(true);
    onCheck().then(
      () => {
        if (mounted.current) setChecking(false);
      },
      (error: unknown) => {
        if (!mounted.current && !isSignedOut(error)) return;
        setChecking(false);
        onFailed(error);
      },
    );
  };

  return (
    <div>
      <div className="flex flex-wrap gap-[1ch]">
        {children}
        <button type="button" onClick={check} disabled={checking} className={BUTTON}>
          Check for updates
        </button>
      </div>
      <p role="status" className={cn(NOTE, "mt-2 empty:mt-0")}>
        {checking ? "Checking for updates…" : checkedAt && lastCheckedOf(checkedAt)}
      </p>
    </div>
  );
}

/**
 * The Beta section under the card, for the beta after this beta, which Update Ember brings, else the newest
 * beta out ahead of the newest release, to try, else, for a beta no release has passed, that it's one. None
 * while no beta is newer and this is a release, or a beta a release has passed, whose release the card offers.
 */
function Beta({ check, customHost }: { check: ReleaseCheck; customHost: boolean }) {
  const { release, copy } = check;
  const next = nextBetaOf(check);
  if (next) {
    const update = updating(copy, customHost);
    return (
      <BetaSection heading={`Ember ${next.release} is available`} note={`This is Ember ${release}.`} warning={BETAS_ARE_RISKIER} says={update.says}>
        <a href={next.notes} target="_blank" rel="noopener" className={BETA_BUTTON}>
          What's new
        </a>
        <a href={update.href} target="_blank" rel="noopener" className={BETA_BUTTON}>
          {update.link}
        </a>
      </BetaSection>
    );
  }
  const toTry = betaToTryOf(check);
  if (toTry) {
    const tryBeta = trying(copy, customHost);
    return (
      <BetaSection heading={`Ember ${toTry.release} is out to try`} warning={`${BETAS_ARE_RISKIER} ${STAY_ON_RELEASES}`} says={tryBeta.says}>
        <a href={toTry.notes} target="_blank" rel="noopener" className={BETA_BUTTON}>
          What's in it
        </a>
        <a href={tryBeta.href} target="_blank" rel="noopener" className={BETA_BUTTON}>
          {tryBeta.link}
        </a>
      </BetaSection>
    );
  }
  if (!isAheadOnABeta(check)) return null;
  return <BetaSection heading={`Ember ${release}`} note={check.newestBeta ? "You are current with the newest beta." : "This is a beta."} warning={BETAS_ARE_RISKIER} says={AFTER_THIS_BETA} />;
}

/** The Beta section's buttons, bordered in its red, and its notes, a shade darker than the card's to read on it. */
const BETA_BUTTON = cn(BUTTON, "border-beta-border");
const BETA_NOTE = "text-[0.8em] text-beta-muted max-md:text-[12px]";

/** A section in red, apart from the card, as betas are the riskier choice, saying so, then how to take one with the links in `children`. */
function BetaSection({ heading, note, warning, says, children }: { heading: string; note?: string; warning: string; says?: string; children?: ReactNode }) {
  return (
    <section aria-labelledby="ember-beta-heading" className="flex flex-col gap-3 rounded-[10px] border border-beta-border bg-beta-background px-[2ch] py-4 text-start max-md:px-3">
      <div>
        <h2 id="ember-beta-heading" className="text-base font-semibold text-beta-ink">
          {heading}
        </h2>
        {note && <p className={BETA_NOTE}>{note}</p>}
      </div>
      <p className="text-[0.8em] font-semibold text-beta-ink max-md:text-[12px]">{warning}</p>
      {says && <p className={BETA_NOTE}>{says}</p>}
      {children && <div className="flex flex-wrap gap-[1ch]">{children}</div>}
    </section>
  );
}
