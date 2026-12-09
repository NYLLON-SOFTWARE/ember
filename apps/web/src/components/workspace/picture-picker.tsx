import type { ChangeEvent } from "react";
import { Camera } from "@/components/icons/iconoir";
import { useLogoInk } from "@/hooks/use-logo-ink";
import { cn } from "@/lib/utils";

/** Remove: Campfire's `.btn.txt-small`, in muted text, 44px tall for fingers. */
const REMOVE_BUTTON =
  "inline-flex cursor-pointer items-center justify-center gap-[0.5em] rounded-[9px] border bg-background px-3 py-[0.5em] text-[0.8rem] font-medium text-muted-foreground disabled:cursor-default disabled:opacity-50 touch:min-h-11";

/** How big a picture field's circle is, and its camera. */
const SIZES = {
  /** 96px, as your avatar and the workspace's logo show. */
  large: { circle: "size-24", pixels: 96, camera: "size-9", icon: "size-[18px]" },
  /** 64px, beside what it's for, as @ember's avatar shows on its page. */
  small: { circle: "size-16", pixels: 64, camera: "size-7", icon: "size-4" },
};

interface FieldProps {
  /** The file field's id. */
  id: string;
  /** The picture to show: the one saved, or the one picked while it saves. */
  src: string;
  /** What the picture is. */
  alt: string;
  /** What the field is called, for screen readers. */
  label: string;
  /** Called with the file picked. */
  onChoose: (file: File) => void;
  /** Whether nothing can be picked, as while the page loads or saves. */
  disabled: boolean;
  /** Whether the picture inverts its colors in dark mode. */
  invertDark?: boolean;
  /** Whether the picture is a logo, which is inverted in a theme its one ink would disappear into (`useLogoInk`). */
  logo?: boolean;
  size?: keyof typeof SIZES;
}

/**
 * A picture in a circle with a camera on its corner, which picks a picture to save at once, described by
 * what has the id `<id>-description`. The camera is white in dark mode, as the logo's is.
 */
export function PictureField({ id, src, alt, label, onChoose, disabled, invertDark = false, logo = false, size = "large" }: FieldProps) {
  const { circle, pixels, camera, icon } = SIZES[size];
  const ink = useLogoInk(src);
  const choose = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // The field forgets it, so picking the same file again picks it again.
    event.target.value = "";
    if (file) onChoose(file);
  };
  return (
    <label
      htmlFor={id}
      className={cn(
        "group relative block flex-none cursor-pointer rounded-full border bg-surface has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-4 has-[input:focus-visible]:outline-solid has-[input:focus-visible]:outline-foreground",
        circle,
      )}
    >
      {/* The border and background are the circle's, so that inverting the picture leaves them be. */}
      <img
        src={src}
        alt={alt}
        width={pixels}
        height={pixels}
        onLoad={logo ? ink.onLoad : undefined}
        className={cn("size-full rounded-[inherit] object-cover", invertDark && "dark:invert", logo && ink.className)}
      />
      <span
        aria-hidden="true"
        className={cn(
          "absolute -end-0.5 -bottom-0.5 flex items-center justify-center rounded-full border bg-background shadow-[0_1px_3px_#0002] group-hover:bg-hover",
          camera,
        )}
      >
        <Camera className={icon} />
      </span>
      <input
        id={id}
        type="file"
        accept="image/*"
        aria-describedby={`${id}-description`}
        disabled={disabled}
        onChange={choose}
        className="absolute inset-0 size-full cursor-pointer rounded-[inherit] opacity-0 disabled:cursor-default"
      />
      <span className="sr-only">{label}</span>
    </label>
  );
}

interface Props extends Omit<FieldProps, "size"> {
  /** What's said under the picture. */
  description: string;
  /** What Remove is called, where there's a picture to remove, and what it does. */
  remove: { label: string; onRemove: () => void } | null;
}

/**
 * The picture picker, which changes your avatar on your profile, and the workspace's logo in its
 * settings: the picture in a 96px circle with a camera on its corner (`PictureField`), a line saying what
 * to choose, and a button that removes the picture, where there's one to remove.
 */
export function PicturePicker({ description, remove, ...field }: Props) {
  return (
    <div className="mt-2 mb-4 grid justify-items-center gap-3">
      <PictureField {...field} />
      <p id={`${field.id}-description`} className="text-[0.8rem] text-muted-foreground">
        {description}
      </p>
      {remove && (
        <button type="button" disabled={field.disabled} onClick={remove.onRemove} className={REMOVE_BUTTON}>
          {remove.label}
        </button>
      )}
    </div>
  );
}

interface DarkPreviewProps {
  /** The avatar image shown on the light and dark chips. */
  src: string;
  /** Whether the avatar inverts its colors in dark mode. */
  invertDark: boolean;
  /** Called as the checkbox toggles dark-mode inversion. */
  onChange: (invertDark: boolean) => void;
  disabled: boolean;
  /** Centered under a centered avatar picker, or start-aligned inside a card row. */
  align?: "center" | "start";
}

/**
 * Side-by-side light and dark previews of an uploaded bot or agent avatar, with an "Invert in dark
 * mode" checkbox, so administrators can check how a transparent mark reads on both backgrounds.
 */
export function AvatarDarkPreview({ src, invertDark, onChange, disabled, align = "center" }: DarkPreviewProps) {
  return (
    <div className={cn("flex flex-col gap-2", align === "center" ? "items-center" : "items-start")}>
      <div aria-hidden="true" className="flex items-center gap-2">
        <span data-avatar-preview="light" className="inline-flex items-center gap-2 rounded-lg border bg-preview-light px-2.5 py-1.5 text-xs text-preview-light-foreground">
          <img src={src} alt="" width={28} height={28} className="size-7 rounded-full object-cover" />
          <span>Light</span>
        </span>
        <span data-avatar-preview="dark" className="inline-flex items-center gap-2 rounded-lg border bg-preview-dark px-2.5 py-1.5 text-xs text-preview-dark-foreground">
          <img src={src} alt="" width={28} height={28} className={cn("size-7 rounded-full object-cover", invertDark && "invert")} />
          <span>Dark</span>
        </span>
      </div>
      <label className="flex min-h-9 cursor-pointer items-center gap-2 text-[0.8rem] text-muted-foreground has-disabled:cursor-default touch:min-h-11">
        <input
          type="checkbox"
          checked={invertDark}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
          className="size-4 flex-none accent-foreground"
        />
        <span>Invert in dark mode</span>
      </label>
    </div>
  );
}
