import { useState, type ComponentType } from "react";
import type { AccountSettings, WorkspaceSettings } from "@ember/protocol";
import { HANG_VIDEO_QUALITIES, type HangVideoQuality } from "@ember/protocol/hangs";
import { Computer, VideoCamera, type IconoirIconProps } from "@/components/icons/iconoir";
import { Switch } from "@/components/ui/switch";
import { useCamerasAllowed, useHangVideo, useScreensAllowed } from "@/hooks/use-account";
import { useMounted } from "@/hooks/use-mounted";
import { forgetHangRelay, forgetHangs, isSignedOut } from "@/lib/api";
import { HANG_CHAT_TITLE } from "@/lib/hang-chat";
import { cn } from "@/lib/utils";
import { BUTTON } from "./email-settings";

// The card on the Hangs tab, for administrators, named as first run's question names hangs
// (`HANG_CHAT`): whether Ember has what hangs run through, which is Cloudflare's Realtime SFU, by an
// SFU app in the Cloudflare account of whoever runs Ember, whose keys an administrator gives it. Its
// switch says whether it has, as Turnstile's does. Turning it on opens Set up hangs (`HangsSetup`),
// as switches open setup that's missing, as the project's owner asked (2026-10-26), and turning it off
// forgets the app's keys, which ends any hang going on once its room next checks, within half a
// minute. Change keys opens the setup with the app's ID as it is. While hangs are on, a second card
// has what people may do in one, each on until an administrator turns it off: Cameras, which off keeps
// hangs to voices and takes down the cameras that are on, and Screen sharing, which off stops the
// screens people share. A third has the video quality hangs send cameras and screens at, Standard, HD
// or Full HD, saved as soon as it's chosen, as the switches are. A fourth has the relay: whether Ember
// has a TURN key of that account's, by which people whose network blocks the way to the SFU reach it
// through Cloudflare's TURN service. Its switch opens Set up the relay (`RelaySetup`) and forgets the
// key, as the first card's does for the app's.

/** What the card says of hangs while they're off. */
export const HANGS_EXPLAINED =
  "Hangs let people in a room talk to each other live. They run through Cloudflare's Realtime SFU, with an app in your Cloudflare account.";

/** What turning hangs off asks first. */
export const CONFIRM_STOP_HANGS = "Are you sure you want to turn off hangs? Any hang going on will end, and Ember will forget the SFU app's keys.";

/** What the second card says its Cameras switch lets people do, and its Screen sharing switch. */
export const CAMERAS_EXPLAINED = "People can turn their camera on in a hang.";
export const SCREENS_EXPLAINED = "People can share their screen in a hang, from a computer.";

/** What the Video quality card says of it, and what each quality is called, and sends, under its name. */
export const VIDEO_EXPLAINED =
  "How sharp cameras and shared screens look in hangs. Sharper video sends more data, which Cloudflare's Realtime SFU charges for past 1,000 GB a month. Safari and Firefox send cameras at Standard. A change applies to cameras and screens turned on after it.";
export const VIDEO_QUALITY_NAMES: Record<HangVideoQuality, string> = { standard: "Standard", hd: "HD", "full-hd": "Full HD" };
export const VIDEO_QUALITY_NOTES: Record<HangVideoQuality, string> = {
  standard: "Cameras at up to 360p and screens at up to 1080p. Five people on camera for an hour are sent up to about 5 GB.",
  hd: "Cameras at up to 720p and screens at up to 1440p. Five people on camera for an hour are sent up to about 14 GB.",
  "full-hd": "Cameras at up to 1080p and screens at up to 1440p. Five people on camera for an hour are sent up to about 27 GB.",
};

/** What the relay's card is called, and what it says of the relay while hangs have none. */
export const RELAY_TITLE = "Relay for strict networks";
export const RELAY_EXPLAINED =
  "Some networks, like an office's or a hotel's, block the way hangs connect. With a relay, people on them connect through Cloudflare's TURN service, with a TURN key in your Cloudflare account.";

/** What taking the relay away asks first. */
export const CONFIRM_STOP_RELAY = "Are you sure you want to turn off the relay? People whose network blocks hangs won't be able to connect to one, and Ember will forget the TURN key.";

const CARD = "flex flex-col gap-3 rounded-[10px] border bg-surface px-[2ch] py-4 text-start max-md:px-3";
const NOTE = "text-[0.8em] text-muted-foreground max-md:text-[12px]";

interface Props {
  hangs: WorkspaceSettings["huddles"];
  /** Opens Set up hangs. */
  onSetUp: () => void;
  /** Shows that hangs are off, once turning them off has forgotten the app's keys. */
  onStopped: () => void;
  /** Says why turning them off failed, as the workspace's alerts do. */
  onFailed: (error: unknown) => void;
}

/** Whether hangs are on, for administrators, and through which SFU app they run, or else what hangs would add. */
export function HangsSettings({ hangs, onSetUp, onStopped, onFailed }: Props) {
  const [stopping, setStopping] = useState(false);
  const mounted = useMounted();

  const stop = () => {
    if (!confirm(CONFIRM_STOP_HANGS)) return;
    setStopping(true);
    forgetHangs().then(
      () => {
        onStopped();
        if (mounted.current) setStopping(false);
      },
      (error: unknown) => {
        if (!mounted.current && !isSignedOut(error)) return;
        setStopping(false);
        onFailed(error);
      },
    );
  };

  return (
    <section aria-labelledby="hangs-heading" className={CARD}>
      <div className="flex items-center gap-x-[1ch] gap-y-4">
        <div className="min-w-0 flex-1">
          <h2 id="hangs-heading" className="text-base font-semibold">
            {HANG_CHAT_TITLE}
          </h2>
          <p id="hangs-description" className={NOTE}>
            {hangs === null ? (
              HANGS_EXPLAINED
            ) : (
              <>
                Hangs run through the Realtime SFU app <strong className="font-semibold wrap-anywhere">{hangs.appId}</strong> in your Cloudflare account.
              </>
            )}
          </p>
        </div>
        <Switch
          checked={hangs !== null && !stopping}
          onCheckedChange={(on) => (on ? onSetUp() : stop())}
          disabled={stopping}
          aria-labelledby="hangs-heading"
          aria-describedby="hangs-description"
        />
      </div>
      {hangs !== null && (
        <div>
          <button type="button" onClick={onSetUp} disabled={stopping} className={BUTTON}>
            Change keys
          </button>
        </div>
      )}
    </section>
  );
}

interface RelayProps {
  /** The TURN key the relay goes by, by its ID, or null while hangs have no relay. */
  relayKeyId: string | null;
  /** Opens Set up the relay. */
  onSetUp: () => void;
  /** Shows hangs as they are once the key is forgotten, which is off where they've been turned off since. */
  onStopped: (hangs: WorkspaceSettings["huddles"]) => void;
  /** Says why taking the relay away failed, as the workspace's alerts do. */
  onFailed: (error: unknown) => void;
}

/** Whether hangs have a relay, for administrators, which the tab shows while hangs are on, and by which TURN key, or else what a relay would add. */
export function HangRelay({ relayKeyId, onSetUp, onStopped, onFailed }: RelayProps) {
  const [stopping, setStopping] = useState(false);
  const mounted = useMounted();

  const stop = () => {
    if (!confirm(CONFIRM_STOP_RELAY)) return;
    setStopping(true);
    forgetHangRelay().then(
      (hangs) => {
        onStopped(hangs);
        if (mounted.current) setStopping(false);
      },
      (error: unknown) => {
        if (!mounted.current && !isSignedOut(error)) return;
        setStopping(false);
        onFailed(error);
      },
    );
  };

  return (
    <section aria-labelledby="hang-relay-heading" className={CARD}>
      <div className="flex items-center gap-x-[1ch] gap-y-4">
        <div className="min-w-0 flex-1">
          <h2 id="hang-relay-heading" className="text-base font-semibold">
            {RELAY_TITLE}
          </h2>
          <p id="hang-relay-description" className={NOTE}>
            {relayKeyId === null ? (
              RELAY_EXPLAINED
            ) : (
              <>
                People whose network blocks hangs connect through Cloudflare's TURN service, by the TURN key <strong className="font-semibold wrap-anywhere">{relayKeyId}</strong> in your
                Cloudflare account.
              </>
            )}
          </p>
        </div>
        <Switch
          checked={relayKeyId !== null && !stopping}
          onCheckedChange={(on) => (on ? onSetUp() : stop())}
          disabled={stopping}
          aria-labelledby="hang-relay-heading"
          aria-describedby="hang-relay-description"
        />
      </div>
      {relayKeyId !== null && (
        <div>
          <button type="button" onClick={onSetUp} disabled={stopping} className={BUTTON}>
            Change key
          </button>
        </div>
      )}
    </section>
  );
}

interface SwitchesProps {
  /** Saves a switch at once, then calls `settled`, as the settings' other switches are saved. */
  saveSwitch: (settings: AccountSettings, settled: () => void) => void;
}

/**
 * What people may do in a hang, for administrators, which the tab shows while hangs are on: turn
 * their camera on, and share their screen, a row for each.
 */
export function HangSwitches({ saveSwitch }: SwitchesProps) {
  const cameras = useCamerasAllowed();
  const screens = useScreensAllowed();
  return (
    <div className={cn(CARD, "gap-0 py-1")}>
      <HangSwitch id="hang-cameras" title="Cameras" icon={VideoCamera} explained={CAMERAS_EXPLAINED} on={cameras} save={(on, settled) => saveSwitch({ huddleCameras: on }, settled)} />
      <HangSwitch id="hang-screens" title="Screen sharing" icon={Computer} explained={SCREENS_EXPLAINED} on={screens} save={(on, settled) => saveSwitch({ huddleScreens: on }, settled)} className="border-t" />
    </div>
  );
}

interface VideoProps {
  /** Saves the quality chosen at once, then calls `settled`, as the switches are saved. */
  save: (quality: HangVideoQuality, settled: () => void) => void;
}

/** The video quality hangs send at, for administrators, which the tab shows while hangs are on: a radio button for each, with what it sends. */
export function HangVideo({ save }: VideoProps) {
  const quality = useHangVideo();
  // The quality chosen, while that's saved.
  const [chosen, setChosen] = useState<HangVideoQuality | null>(null);

  const choose = (to: HangVideoQuality) => {
    if (chosen !== null) return;
    setChosen(to);
    save(to, () => setChosen(null));
  };

  return (
    <section aria-labelledby="hang-video-heading" className={CARD}>
      <div>
        <h2 id="hang-video-heading" className="text-base font-semibold">
          Video quality
        </h2>
        <p id="hang-video-description" className={NOTE}>
          {VIDEO_EXPLAINED}
        </p>
      </div>
      <fieldset aria-labelledby="hang-video-heading" aria-describedby="hang-video-description" className="flex min-w-0 flex-col gap-1">
        {HANG_VIDEO_QUALITIES.map((each) => (
          // For fingers, the button sits far enough into its label, from the side and from the top, for a fingertip on it to land on the label.
          <label key={each} className="flex min-h-11 cursor-pointer items-start gap-2.5 py-1 has-disabled:cursor-default touch:-ms-3.5 touch:ps-3.5 touch:pt-3.5">
            <input
              type="radio"
              name="hang-video"
              value={each}
              checked={(chosen ?? quality) === each}
              disabled={chosen !== null}
              onChange={() => choose(each)}
              aria-labelledby={`hang-video-${each}`}
              aria-describedby={`hang-video-${each}-description`}
              className="mt-1 size-4 flex-none accent-foreground"
            />
            <span className="flex min-w-0 flex-col">
              <span id={`hang-video-${each}`}>{VIDEO_QUALITY_NAMES[each]}</span>
              <span id={`hang-video-${each}-description`} className={NOTE}>
                {VIDEO_QUALITY_NOTES[each]}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
    </section>
  );
}

interface SwitchProps {
  /** What the row's heading and description are called in the page, which name and describe its switch. */
  id: string;
  title: string;
  icon: ComponentType<IconoirIconProps>;
  explained: string;
  /** Whether the workspace has it on. */
  on: boolean;
  /** Saves where the switch was moved to, then calls `settled`. */
  save: (on: boolean, settled: () => void) => void;
  className?: string;
}

/** One of the things people may do in a hang: what it is, a line about it, and its switch, saved at once. */
function HangSwitch({ id, title, icon: Icon, explained, on, save, className }: SwitchProps) {
  // Where the switch was moved to, while that's saved.
  const [moved, setMoved] = useState<boolean | null>(null);

  const move = (to: boolean) => {
    if (moved !== null) return;
    setMoved(to);
    save(to, () => setMoved(null));
  };

  return (
    <section aria-labelledby={`${id}-heading`} className={cn("flex items-center gap-x-[1ch] gap-y-4 py-3", className)}>
      <Icon className="size-[18px] flex-none" />
      <div className="min-w-0 flex-1">
        <h2 id={`${id}-heading`} className="text-base font-semibold">
          {title}
        </h2>
        <p id={`${id}-description`} className={NOTE}>
          {explained}
        </p>
      </div>
      <Switch checked={moved ?? on} onCheckedChange={move} aria-labelledby={`${id}-heading`} aria-describedby={`${id}-description`} />
    </section>
  );
}
