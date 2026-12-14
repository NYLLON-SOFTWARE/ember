import { useState } from "react";
import { HANG_SOUNDS, type HangSound, type HangSoundChanges, type HangSounds } from "@ember/protocol/hangs";
import { Switch } from "@/components/ui/switch";
import { useMounted } from "@/hooks/use-mounted";
import { changeHangSounds, isSignedOut } from "@/lib/api";

/** What the switch of each of a hang's sounds says it does, as the boxes in Slack's preferences say of its sounds. */
export const HANG_SOUND_LABELS: Record<HangSound, string> = {
  music: "Play music when you're the only one in a hang",
  chimes: "Play a sound when someone joins or leaves",
  ring: "Ring when someone invites you to a hang",
};

const NOTE = "text-[0.8em] text-muted-foreground max-md:text-[12px]";

interface Props {
  /** Which of a hang's sounds you hear, as the sidebar's list has them. */
  sounds: HangSounds;
  /** Called as a switch saves a sound, with what keeps the sounds the server answers. */
  askForSounds: () => (sounds: HangSounds) => void;
  /** Says why a switch couldn't save a sound, as the workspace's alerts do. */
  onFailed: (error: unknown) => void;
}

/**
 * Hang sounds on your profile: a switch for each of a hang's own sounds, its music while you're the
 * only one in it, its sounds of someone joining and leaving, and the ring of an invitation into one.
 * Each is saved at once, with your account, as Slack keeps its preferences, so it holds in every browser
 * you're signed in on, and the hang you're in goes by it from then.
 */
export function HangSoundSwitches({ sounds, askForSounds, onFailed }: Props) {
  const mounted = useMounted();

  const save = async (changes: HangSoundChanges) => {
    const answered = askForSounds();
    try {
      answered(await changeHangSounds(changes));
    } catch (error) {
      if (mounted.current || isSignedOut(error)) onFailed(error);
    }
  };

  return (
    <section aria-labelledby="hang-sounds-heading" className="flex flex-col gap-4 rounded-[10px] border bg-surface px-[2ch] py-4 max-md:px-3">
      <div>
        <h2 id="hang-sounds-heading" className="text-base font-semibold">
          Hang sounds
        </h2>
        <p className={NOTE}>Choose which hang sounds you hear. Your choices apply everywhere you're signed in.</p>
      </div>
      {HANG_SOUNDS.map((sound) => (
        <SoundSwitch key={sound} id={`hang-sound-${sound}`} label={HANG_SOUND_LABELS[sound]} on={sounds[sound]} save={(on) => save({ [sound]: on })} />
      ))}
    </section>
  );
}

interface SwitchProps {
  /** What the row's label is called in the page, which names its switch. */
  id: string;
  label: string;
  /** Whether you hear the sound. */
  on: boolean;
  /** Saves where the switch was moved to, settling once it has, or has failed to. */
  save: (on: boolean) => Promise<void>;
}

/** One of a hang's sounds: what its switch does, and the switch, saved at once. */
function SoundSwitch({ id, label, on, save }: SwitchProps) {
  // Where the switch was moved to, while that's saved.
  const [moved, setMoved] = useState<boolean | null>(null);

  const move = async (to: boolean) => {
    if (moved !== null) return;
    setMoved(to);
    await save(to);
    setMoved(null);
  };

  return (
    <div className="flex items-center gap-x-[1.5ch] border-t pt-4">
      <div id={id} className="min-w-0 flex-1">
        {label}
      </div>
      <Switch checked={moved ?? on} onCheckedChange={move} aria-labelledby={id} />
    </div>
  );
}
