import type { UserId } from "@ember/protocol";
import type { DeviceDelivery, InvitationPush, MessagePush } from "../workspace-store";

// Where a person's pushes to their ircX devices go, Slack-style, as dxnd-notifications' PresenceRouting
// has it: the Mac they're using, else their phones. Each Mac says when it last had input
// (`PUT /api/device-tokens/:id/input`), which the Workspace keeps in its own storage, not the database,
// and in memory, losing nothing that matters if it's lost: a push then goes to the phone. Browsers'
// subscriptions are pushed as before.

/** How recently a Mac must have had input to count as in use: five minutes. */
export const MAC_IN_USE_MS = 300_000;

/** When each device last had input, in milliseconds since the epoch, by its id. */
export type LastInput = ReadonlyMap<number, number>;

/**
 * `pushes` with each person's devices chosen as `routedDevices` chooses them, as of `now`. Browsers'
 * subscriptions are left as they are.
 */
export function routedPushes<T extends MessagePush | InvitationPush>(pushes: T[], lastInput: LastInput, now: number): T[] {
  return pushes.map((push) => ({ ...push, devices: routedDevices(push.devices, lastInput, now) }));
}

/**
 * The devices of `devices` a push goes to, person by person: only the Mac with the newest input within
 * `MAC_IN_USE_MS` of `now`, the larger id winning a tie; with none in use, only the phones; and with no
 * phone, every Mac, so that nothing is lost. They stay in the order they came.
 */
export function routedDevices(devices: DeviceDelivery[], lastInput: LastInput, now: number): DeviceDelivery[] {
  const byPerson = new Map<UserId, DeviceDelivery[]>();
  for (const device of devices) byPerson.set(device.userId, [...(byPerson.get(device.userId) ?? []), device]);
  const chosen = new Set<number>();
  for (const own of byPerson.values()) for (const device of chosenOf(own, lastInput, now)) chosen.add(device.deviceId);
  return devices.filter(({ deviceId }) => chosen.has(deviceId));
}

/** Which of one person's `devices` a push goes to (`routedDevices`). */
function chosenOf(devices: DeviceDelivery[], lastInput: LastInput, now: number): DeviceDelivery[] {
  const macs = devices.filter(({ platform }) => platform === "macos");
  let newest: { device: DeviceDelivery; at: number } | null = null;
  for (const device of macs) {
    const at = lastInput.get(device.deviceId);
    if (at === undefined || now - at > MAC_IN_USE_MS) continue;
    if (!newest || at > newest.at || (at === newest.at && device.deviceId > newest.device.deviceId)) newest = { device, at };
  }
  if (newest) return [newest.device];
  const phones = devices.filter(({ platform }) => platform === "ios");
  return phones.length > 0 ? phones : macs;
}

/** How a device's last input is keyed in the Workspace's storage. */
const PREFIX = "device-input:";
const keyOf = (deviceId: number) => `${PREFIX}${deviceId}`;

/** The most keys one `delete` of Durable Object storage takes. */
const KEYS_AT_ONCE = 128;

/**
 * When the Macs in use last had input, as the Workspace keeps it: in its storage, read into memory once
 * as it wakes, and only for as long as it can matter, `MAC_IN_USE_MS`, so it's dropped as it goes stale.
 */
export class DeviceInputs {
  private kept: Promise<Map<number, number>> | null = null;

  constructor(private readonly storage: DurableObjectStorage) {}

  /** Keeps that device `deviceId` had input `at`, dropping what's gone stale as of `now`. */
  async noted(deviceId: number, at: number, now: number): Promise<void> {
    const kept = await this.read();
    kept.set(deviceId, at);
    await this.storage.put(keyOf(deviceId), at);
    await this.drop(kept, [...kept].filter(([, at]) => now - at > MAC_IN_USE_MS).map(([id]) => id));
  }

  /** Forgets the input of the devices with `ids`, which are gone. */
  async forget(ids: number[]): Promise<void> {
    const kept = await this.read();
    await this.drop(kept, ids.filter((id) => kept.has(id)));
  }

  /** When each device last had input, of those that have said lately. */
  lastInput(): Promise<LastInput> {
    return this.read();
  }

  /** What's kept, read from storage the first time, and again after a read that failed. */
  private read(): Promise<Map<number, number>> {
    this.kept ??= this.storage.list<number>({ prefix: PREFIX }).then(
      (listed) => new Map([...listed].map(([key, at]) => [Number(key.slice(PREFIX.length)), at])),
      (error: unknown) => {
        this.kept = null;
        throw error;
      },
    );
    return this.kept;
  }

  private async drop(kept: Map<number, number>, ids: number[]): Promise<void> {
    for (const id of ids) kept.delete(id);
    for (let start = 0; start < ids.length; start += KEYS_AT_ONCE) await this.storage.delete(ids.slice(start, start + KEYS_AT_ONCE).map(keyOf));
  }
}
