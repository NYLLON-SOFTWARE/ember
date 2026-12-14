import { HANGS_FORBIDDEN, parseHangRelaySetup, parseHangsSetup, RELAY_WITHOUT_HANGS, type HangsForgotten, type HangsSaved, type HangsSettings } from "@ember/protocol/hangs";
import { credentialsOf } from "../auth";
import { jsonBodyOf } from "../bodies";
import type { Env } from "../env";
import { formAnswer } from "../pages";
import { workspace } from "../workspace";
import { refusalOfRelay } from "./relay";
import { refusalOfApp } from "./sfu";

// Hangs' setup, as administrators turn hangs on, change the Realtime SFU app they run through and turn
// them off on the card of workspace settings' Hangs tab, or turn them on as they set Ember up, and as
// they give hangs a relay there, change the TURN key it goes by and take it away. They answer JSON for
// the cards, their dialogs and first run's steps.

const problem = (status: number, message: string) => Response.json({ error: message }, { status });

const NOT_SIGNED_IN = "Not signed in";
/** What's said of hangs' setup is for administrators, which no cache should keep. */
const PRIVATE = { "Cache-Control": "no-store" };

/**
 * `PUT /api/account/huddles`, `{ appId, appSecret }`: turns hangs on, or changes the SFU app they run
 * through, once Cloudflare's Realtime SFU has started a session with the app's keys, answering hangs as
 * they are then. Someone who isn't an administrator hears so before anything they sent is read. A key
 * that can't be one, or that the SFU refuses, is refused on its field.
 */
export async function saveHangs(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const administrator = credentials && (await workspace(env).canAdminister(credentials));
  if (!credentials || administrator === null) return problem(401, NOT_SIGNED_IN);
  if (!administrator) return problem(403, HANGS_FORBIDDEN);
  const app = parseHangsSetup(await jsonBodyOf(request));
  if ("error" in app) return formAnswer(app, 422);
  const refusal = await refusalOfApp(env, app);
  if (refusal) return formAnswer({ error: refusal.error, ...(refusal.field && { field: refusal.field }) }, refusal.status);
  return hangsAnswer(await workspace(env).changeHuddles(credentials, app));
}

/** `DELETE /api/account/huddles`: turns hangs off, as the Hangs card's switch does, which forgets the SFU app's keys. */
export async function forgetHangs(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  return hangsAnswer(credentials && (await workspace(env).changeHuddles(credentials, null)));
}

/**
 * `PUT /api/account/huddles/relay`, `{ keyId, apiToken }`: gives hangs a relay, or changes the TURN key
 * it goes by, once Cloudflare has made a relay's servers with the key, answering hangs as they are
 * then. Someone who isn't an administrator hears so before anything they sent is read. A key that can't
 * be one, or that Cloudflare refuses, is refused on its field, and one given while hangs are off isn't
 * kept.
 */
export async function saveHangRelay(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const administrator = credentials && (await workspace(env).canAdminister(credentials));
  if (!credentials || administrator === null) return problem(401, NOT_SIGNED_IN);
  if (!administrator) return problem(403, HANGS_FORBIDDEN);
  const key = parseHangRelaySetup(await jsonBodyOf(request));
  if ("error" in key) return formAnswer(key, 422);
  const refusal = await refusalOfRelay(env, key);
  if (refusal) return formAnswer({ error: refusal.error, ...(refusal.field && { field: refusal.field }) }, refusal.status);
  return hangsAnswer(await workspace(env).changeHuddleRelay(credentials, key));
}

/** `DELETE /api/account/huddles/relay`: takes hangs' relay away, as its card's switch does, which forgets the TURN key. */
export async function forgetHangRelay(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  return hangsAnswer(credentials && (await workspace(env).changeHuddleRelay(credentials, null)));
}

/** The answer to changing hangs, or their relay: hangs as they are then, or who can't change them, or that there are none to give a relay. */
function hangsAnswer(changed: { huddles: HangsSettings | null } | "off" | "forbidden" | null): Response {
  if (!changed) return problem(401, NOT_SIGNED_IN);
  if (changed === "forbidden") return problem(403, HANGS_FORBIDDEN);
  if (changed === "off") return problem(409, RELAY_WITHOUT_HANGS);
  return Response.json(changed satisfies HangsSaved | HangsForgotten, { headers: PRIVATE });
}
