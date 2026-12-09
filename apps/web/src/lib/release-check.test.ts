import { describe, expect, it } from "vitest";
import type { ReleaseCheck } from "@ember/protocol";
import { betaToTryOf, isAheadOnABeta, newerReleaseOf, nextBetaOf, updateOf } from "./release-check";

const RELEASES = "https://github.com/NYLLON-SOFTWARE/ember/releases/tag";
/** Ember `release`, or its beta, as the Worker names it, newer than this one or not. */
const named = (release: string, version: string, newer: boolean) => ({ release, version, notes: `${RELEASES}/v${version}`, newer });
/** What the Worker says of releases to an Ember on `release`, a beta or not, having heard from GitHub just now. */
const checkOf = (release: string, beta: boolean, newest: ReleaseCheck["newest"], newestBeta: ReleaseCheck["newestBeta"]): ReleaseCheck => ({
  release,
  beta,
  newest,
  checkedAt: newest && new Date().toISOString(),
  newestBeta,
  copy: null,
});

describe("What Update Ember would bring", () => {
  it("is the newest release once it's newer, a beta of it or not", () => {
    const release = named("0.5", "0.5.0", true);
    expect(updateOf(checkOf("0.4.2", false, release, null))).toBe(release);
    expect(updateOf(checkOf("0.5 beta 2", true, release, named("0.6 beta 1", "0.6.0-beta.1", true)))).toBe(release);
  });

  it("is, for a beta, the beta after it until its release is out, but nothing for a release", () => {
    const next = named("0.5 beta 2", "0.5.0-beta.2", true);
    expect(updateOf(checkOf("0.5 beta 1", true, named("0.4.2", "0.4.2", false), next))).toBe(next);
    expect(updateOf(checkOf("0.4.2", false, named("0.4.2", "0.4.2", false), next))).toBeNull();
    expect(updateOf(checkOf("0.5 beta 2", true, named("0.4.2", "0.4.2", false), { ...next, newer: false }))).toBeNull();
    expect(updateOf(checkOf("0.5 beta 1", true, null, null))).toBeNull();
  });
});

describe("The beta to try", () => {
  it("is the newest beta for a release on the newest release", () => {
    const beta = named("0.6 beta 1", "0.6.0-beta.1", true);
    expect(betaToTryOf(checkOf("0.5", false, named("0.5", "0.5.0", false), beta))).toBe(beta);
  });

  it("is the newest beta beside a newer release to update to, for a release or a beta the release has passed", () => {
    const release = named("0.5", "0.5.0", true);
    const beta = named("0.6 beta 1", "0.6.0-beta.1", true);
    expect(betaToTryOf(checkOf("0.4.2", false, release, beta))).toBe(beta);
    const passed = checkOf("0.5 beta 15", true, release, beta);
    expect(updateOf(passed)).toBe(release);
    expect(betaToTryOf(passed)).toBe(beta);
  });

  it("is none for a beta the newest beta is the update of, or while there's no newer beta", () => {
    const beta = named("0.6 beta 1", "0.6.0-beta.1", true);
    expect(betaToTryOf(checkOf("0.6 beta 1", true, named("0.5", "0.5.0", false), { ...beta, newer: false }))).toBeNull();
    expect(betaToTryOf(checkOf("0.5 beta 3", true, named("0.4.2", "0.4.2", false), beta))).toBeNull();
    expect(betaToTryOf(checkOf("0.5", false, named("0.5", "0.5.0", false), null))).toBeNull();
  });
});

describe("The public release to update to", () => {
  it("is the newest release once it's newer, a beta of it or not, and never a beta", () => {
    const release = named("0.5", "0.5.0", true);
    const beta = named("0.6 beta 1", "0.6.0-beta.1", true);
    expect(newerReleaseOf(checkOf("0.4.2", false, release, beta))).toBe(release);
    expect(newerReleaseOf(checkOf("0.5 beta 15", true, release, beta))).toBe(release);
    expect(newerReleaseOf(checkOf("0.5 beta 15", true, named("0.4.2", "0.4.2", false), beta))).toBeNull();
    expect(newerReleaseOf(checkOf("0.4.2", false, null, null))).toBeNull();
  });
});

describe("The beta after a beta", () => {
  it("is the newest beta, once it's newer, for a beta no release has passed", () => {
    const next = named("0.5 beta 2", "0.5.0-beta.2", true);
    expect(nextBetaOf(checkOf("0.5 beta 1", true, named("0.4.2", "0.4.2", false), next))).toBe(next);
  });

  it("is none for a release, a beta a release has passed, or a beta with no newer one out", () => {
    const next = named("0.6 beta 1", "0.6.0-beta.1", true);
    expect(nextBetaOf(checkOf("0.5", false, named("0.5", "0.5.0", false), next))).toBeNull();
    expect(nextBetaOf(checkOf("0.5 beta 15", true, named("0.5", "0.5.0", true), next))).toBeNull();
    expect(nextBetaOf(checkOf("0.6 beta 1", true, named("0.5", "0.5.0", false), { ...next, newer: false }))).toBeNull();
    expect(nextBetaOf(checkOf("0.6 beta 1", true, null, null))).toBeNull();
  });
});

describe("Being a beta ahead of the newest release", () => {
  it("is a beta no release has passed, as far as GitHub has said", () => {
    expect(isAheadOnABeta(checkOf("0.6 beta 1", true, named("0.5", "0.5.0", false), null))).toBe(true);
    expect(isAheadOnABeta(checkOf("0.6 beta 1", true, null, null))).toBe(true);
    expect(isAheadOnABeta(checkOf("0.6 beta 1", true, named("0.6", "0.6.0", true), null))).toBe(false);
    expect(isAheadOnABeta(checkOf("0.5", false, named("0.5", "0.5.0", false), null))).toBe(false);
  });
});
