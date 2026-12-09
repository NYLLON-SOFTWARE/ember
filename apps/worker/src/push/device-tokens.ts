import { parseDeviceInput, parseDeviceTokenSave, PUSH_SUBSCRIPTIONS_PATH, type DeviceTokens, type SavedDeviceToken } from "@ember/protocol";
import { credentialsOf } from "../auth";
import { jsonBodyOf } from "../bodies";
import type { Env } from "../env";
import { workspace } from "../workspace";
import { sendTestDevicePush } from "./apns";

// Your ircX devices, which APNs pushes to, as `/api/push-subscriptions` keeps your browsers.

const problem = (status: number, message: string) => Response.json({ error: message }, { status });

const NOT_SIGNED_IN = "Not signed in";

/** An id that isn't a number names no device. */
const idOf = (id: string) => (/^\d{1,15}$/.test(id) ? Number(id) : null);

/** `GET /api/device-tokens`: yours, oldest first. */
export async function listDeviceTokens(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const deviceTokens = credentials && (await workspace(env).deviceTokens(credentials));
  if (!deviceTokens) return problem(401, NOT_SIGNED_IN);
  return Response.json({ deviceTokens } satisfies DeviceTokens, { headers: { "Cache-Control": "no-store" } });
}

/**
 * `POST /api/device-tokens`, `DeviceTokenSave`: saves an app's APNs token for you, in this session, or,
 * when it was saved before, records that it was saved again, as it is now, taking it from whoever saved
 * it before, answering the device (200 `SavedDeviceToken`). You keep the `MAX_DEVICE_TOKENS` you saved
 * most recently, and signing out of the session forgets it. What doesn't parse is refused (422).
 */
export async function saveDeviceToken(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, NOT_SIGNED_IN);
  const device = parseDeviceTokenSave(await jsonBodyOf(request));
  if (typeof device === "string") {
    // Someone signed out hears that first.
    return (await workspace(env).deviceTokens(credentials)) ? problem(422, device) : problem(401, NOT_SIGNED_IN);
  }
  const saved = await workspace(env).saveDeviceToken(credentials, device);
  if (saved === "signed out") return problem(401, NOT_SIGNED_IN);
  return Response.json(saved satisfies SavedDeviceToken, { headers: { "Cache-Control": "no-store" } });
}

/** `DELETE /api/device-tokens/:id`: deletes your device `id`, and does nothing if it's someone else's or there's none, answering 204 either way. */
export async function deleteDeviceToken(request: Request, env: Env, id: string): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const deleted = credentials && (await workspace(env).deleteDeviceToken(credentials, idOf(id)));
  if (!deleted) return problem(401, NOT_SIGNED_IN);
  return new Response(null, { status: 204 });
}

/**
 * `PUT /api/device-tokens/:id/input`, `DeviceInput`: keeps when your Mac `id` last had keyboard or mouse
 * input, a time to come taken as now, which has a push go to the Mac you're using rather than your
 * phone, answering 204. Someone else's device is 404, a phone or what doesn't parse 422.
 */
export async function noteDeviceInput(request: Request, env: Env, id: string): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, NOT_SIGNED_IN);
  const input = parseDeviceInput(await jsonBodyOf(request));
  if (typeof input === "string") {
    // Someone signed out hears that first.
    return (await workspace(env).deviceTokens(credentials)) ? problem(422, input) : problem(401, NOT_SIGNED_IN);
  }
  const noted = await workspace(env).noteDeviceInput(credentials, idOf(id), input.at);
  if (!noted) return problem(401, NOT_SIGNED_IN);
  if (noted === "missing") return problem(404, "Device not found");
  if (noted === "not a mac") return problem(422, "Only a Mac says when it last had input");
  return new Response(null, { status: 204 });
}

/**
 * `POST /api/device-tokens/:id/test-notifications`: pushes "Ember Test" to your device `id` at once,
 * with a random text, answering 204. Someone else's device is 404, and APNs push being off, or APNs
 * refusing the push, is 500, naming why, without forgetting a device APNs says is gone.
 */
export async function sendTestDeviceNotification(request: Request, env: Env, id: string): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const delivery = credentials && (await workspace(env).testDeviceDelivery(credentials, idOf(id)));
  if (!delivery) return problem(401, NOT_SIGNED_IN);
  if (delivery === "missing") return problem(404, "Device not found");
  try {
    await sendTestDevicePush(env, { title: "Ember Test", body: crypto.randomUUID(), path: PUSH_SUBSCRIPTIONS_PATH }, delivery);
  } catch (error) {
    console.error("Could not send a test push to a device", error);
    return problem(500, error instanceof Error ? error.message : String(error));
  }
  return new Response(null, { status: 204 });
}
