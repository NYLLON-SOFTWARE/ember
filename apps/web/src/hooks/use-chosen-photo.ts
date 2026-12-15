import { useEffect, useRef, useState, type ChangeEvent, type RefObject } from "react";
import { AVATAR_TOO_LARGE, isVariable, MAX_AVATAR_SIZE } from "@ember/protocol";
import type { ChosenPhoto } from "@/lib/api";
import { avatarVariantOf, botAvatarVariantOf } from "@/lib/previews";

/** A photo settled from `useChosenPhoto`, with dark-monochrome detection when asked for. */
export interface SettledPhoto extends ChosenPhoto {
  darkMonochrome?: boolean;
}

/** A photo picked in a form that sends it with the rest of the form, and what the form shows of it. */
export interface PhotoChoice {
  /** The form's file field. */
  input: RefObject<HTMLInputElement | null>;
  /** The address the photo shows from while it's chosen, or null for none. */
  preview: string | null;
  /**
   * Whether the photo chosen, while one is, will be resized, as far as is known yet, and so shows once
   * it's saved, and inverts in dark mode where it's asked to: not one of a type Campfire doesn't resize,
   * such as an SVG, nor, once it has tried, one this browser couldn't make a variant of.
   */
  resized: boolean;
  /** Why the photo picked last isn't kept, or null. */
  refusal: string | null;
  /** Takes the photo the file field has picked, or leaves none where it has none. */
  choose: (event: ChangeEvent<HTMLInputElement>) => void;
  /** Takes `file` as the photo, as a picture field picks one, or with none, lets go of the photo chosen. */
  take: (file: File | undefined) => void;
  /** Lets go of the photo, saying why it can't be had, so the form can be sent without it. */
  refuse: (reason: string) => void;
  /** The photo to send with the form, once its variant is made, or null when none is chosen. */
  photo: () => Promise<SettledPhoto | null>;
}

/**
 * The photo someone picks in the setup, join, bot or agent form, which shows at once, as Campfire's
 * upload_preview_controller.js shows it, while its variant is made (`avatarVariantOf`). A photo over 16
 * MB is refused at once, and the form shows nothing for a field that has nothing picked, where
 * Campfire's keeps showing a photo it won't send. When `onDetectDark` is given, a bot or agent picture's
 * pixels are checked for a dark monochrome mark on transparent (`botAvatarVariantOf`) and reported once
 * ready, unless another picture has been picked since.
 */
export function useChosenPhoto(options?: { onDetectDark?: (dark: boolean) => void; onClear?: () => void }): PhotoChoice {
  const input = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [resized, setResized] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const chosen = useRef<Promise<SettledPhoto> | null>(null);
  const pick = useRef(0);
  const onDetectDark = useRef(options?.onDetectDark);
  const onClear = useRef(options?.onClear);

  useEffect(() => {
    onDetectDark.current = options?.onDetectDark;
    onClear.current = options?.onClear;
  });

  // Invalidate any in-flight detection if the form unmounts before decoding finishes.
  useEffect(() => () => { pick.current++; }, []);

  // A preview's address is let go of once another takes its place, or the form goes.
  useEffect(() => () => void (preview && URL.revokeObjectURL(preview)), [preview]);

  function refuse(reason: string) {
    pick.current++;
    if (input.current) input.current.value = "";
    chosen.current = null;
    setPreview(null);
    setRefusal(reason);
    onClear.current?.();
  }

  function take(file: File | undefined) {
    if (file && file.size > MAX_AVATAR_SIZE) return refuse(AVATAR_TOO_LARGE);
    const id = ++pick.current;
    setRefusal(null);
    if (!file) {
      chosen.current = null;
      setPreview(null);
      onClear.current?.();
      return;
    }
    if (onDetectDark.current) {
      chosen.current = botAvatarVariantOf(file).then(({ variant, darkMonochrome }) => {
        if (pick.current === id) {
          setResized(variant !== null);
          onDetectDark.current?.(darkMonochrome);
        }
        return { file, variant, darkMonochrome };
      });
    } else {
      chosen.current = avatarVariantOf(file).then((variant) => {
        if (pick.current === id) setResized(variant !== null);
        return { file, variant };
      });
    }
    setResized(isVariable(file.type));
    setPreview(URL.createObjectURL(file));
  }

  const choose = (event: ChangeEvent<HTMLInputElement>) => take(event.target.files?.[0]);

  return { input, preview, resized, refusal, choose, take, refuse, photo: async () => chosen.current };
}
