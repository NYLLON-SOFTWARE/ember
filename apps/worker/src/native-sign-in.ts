import { NATIVE_SIGN_IN_END, NATIVE_SIGN_IN_PARAM } from "@ember/protocol/sso";
import { sessionCookie } from "./auth";
import { jsonBodyOf } from "./bodies";
import { toBase64url } from "./encoding";
import type { Env } from "./env";
import { redirect } from "./external-sign-in";
import { empty, formAnswer } from "./pages";
import { seal, unseal } from "./sealed";
import { isToken } from "./secrets";

// Signing in from the ircX apps, which run Sign in with SSO in the system's sign-in browser, where a
// provider's passkeys work, and never see that browser's cookies. The app starts with the SHA-256 of a
// verifier it keeps, as PKCE has a client do (RFC 7636), which the state's cookie keeps; every way the
// sign-in ends then sends the browser to the app's own address in place of a page here, with that page's
// address and, once someone is signed in, a code: their session's token and the challenge, sealed under
// SESSION_SECRET, good for a minute. The app trades the code and its verifier for the session's cookie.
// Nothing is stored for a code, so one can be traded more than once while it lasts, but only by whoever
// holds the verifier, and only for the one session it was made for. Any page can send a browser to Sign in
// with SSO with a challenge of its own, as any page can send one there without: whoever signs in then is
// sent to the app's address on their own device, with a code only that page's verifier opens, which the
// page never sees, and the app takes such an address only from a sign-in it started itself.

/** How long a native sign-in's code is good for: long enough for the app to ask with it. */
const CODE_MS = 60 * 1000;
/** A challenge as the apps give one: a SHA-256 in URL-safe Base64, which has no dot, so the state's cookie can keep it. */
const CHALLENGE = /^[\w-]{43}$/;
/** The longest verifier PKCE allows. */
const MAX_VERIFIER_LENGTH = 128;

const encoder = new TextEncoder();

/** The challenge a sign-in asked at `url` started with, or null for a browser's, or for one that isn't a challenge. */
export function nativeChallengeIn(url: URL): string | null {
  const challenge = url.searchParams.get(NATIVE_SIGN_IN_PARAM);
  return challenge !== null && CHALLENGE.test(challenge) ? challenge : null;
}

/** Whether `kept`, from a state's cookie, is a challenge. */
export const isNativeChallenge = (kept: string | undefined): kept is string => kept !== undefined && CHALLENGE.test(kept);

/**
 * Ends a native sign-in that started with `challenge` where `answer`, a redirect to a page here, would
 * have ended a browser's: at the app's address, with that page's and, for a session whose token is
 * `token`, its code. The app is told of the session, so the browser is given no cookie for it.
 */
export async function nativeEnding(answer: Response, env: Env, challenge: string, token: string | null = null): Promise<Response> {
  const end = new URL(NATIVE_SIGN_IN_END);
  end.searchParams.set("to", answer.headers.get("Location") ?? "");
  if (token !== null) end.searchParams.set("code", await seal(env.SESSION_SECRET, "native-sign-in", JSON.stringify({ token, challenge, expiresAt: Date.now() + CODE_MS })));
  return redirect(end.href);
}

/** What a code holds, or null for anything else. */
function keptIn(opened: string | null): { token: string; challenge: string; expiresAt: number } | null {
  if (opened === null) return null;
  const { token, challenge, expiresAt } = JSON.parse(opened) as Record<string, unknown>;
  return typeof token === "string" && typeof challenge === "string" && typeof expiresAt === "number" ? { token, challenge, expiresAt } : null;
}

/**
 * `POST /api/session/native`, with a native sign-in's code and the verifier it started from
 * (`NativeSession`): answers the session's cookie, as signing in does. A code that's expired, tampered
 * with or made up, or a verifier that isn't the one its challenge came from, answers 400 with nothing else.
 */
export async function nativeSession(request: Request, env: Env): Promise<Response> {
  // Any JSON value parses, null and numbers included, so don't assume an object.
  const body: unknown = await jsonBodyOf(request);
  const { code, verifier } = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  if (typeof code !== "string" || typeof verifier !== "string" || verifier.length > MAX_VERIFIER_LENGTH) return empty(400);
  const kept = keptIn(await unseal(env.SESSION_SECRET, "native-sign-in", code));
  if (!kept || Date.now() >= kept.expiresAt) return empty(400);
  const challenge = toBase64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier))));
  if (!(await isToken(challenge, kept.challenge))) return empty(400);
  return formAnswer({}, 201, sessionCookie(request, kept.token));
}
