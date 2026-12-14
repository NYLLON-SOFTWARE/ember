import type { ReleaseCheck } from "@ember/protocol";

/** A release or a beta of Ember as the Worker names it, with its notes and whether it's newer than this one. */
export type NamedRelease = NonNullable<ReleaseCheck["newest"]>;

/** The newest public release, once it's newer than this Ember, a beta of it or not, which General's card offers. */
export const newerReleaseOf = ({ newest }: ReleaseCheck): NamedRelease | null => (newest?.newer ? newest : null);

/**
 * For a beta no release has passed, the beta after it, which Update Ember brings, as a copy on a beta is
 * brought the betas after it until its release is out (docs/self-hosting.md#betas).
 */
export function nextBetaOf(check: ReleaseCheck): NamedRelease | null {
  const { beta, newestBeta } = check;
  return beta && !newerReleaseOf(check) && newestBeta?.newer ? newestBeta : null;
}

/** What Update Ember would bring this Ember now, which the rail's Admin marks: the newer release, or for a beta, the beta after it. */
export const updateOf = (check: ReleaseCheck): NamedRelease | null => newerReleaseOf(check) ?? nextBetaOf(check);

/**
 * The beta this Ember is offered to try, which it takes only if asked: the newest beta once it's newer,
 * beside any release to update to, so that a new beta isn't missed, unless it's the update itself, as
 * for a beta no release has passed.
 */
export function betaToTryOf(check: ReleaseCheck): NamedRelease | null {
  const { newestBeta } = check;
  return newestBeta?.newer && updateOf(check)?.version !== newestBeta.version ? newestBeta : null;
}

/** Whether this Ember is a beta no release has passed, as far as GitHub has said, which General's Beta section says it is. */
export const isAheadOnABeta = (check: ReleaseCheck): boolean => check.beta && !newerReleaseOf(check);
