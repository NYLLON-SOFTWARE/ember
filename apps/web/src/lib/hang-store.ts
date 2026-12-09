import type { RoomId, User, UserId } from "@ember/protocol";
import { ALL_HANG_SOUNDS, DEFAULT_HANG_VIDEO, type CameraSizeName, type HangPerson, type HangSounds, type HangSticker, type HangVideoQuality } from "@ember/protocol/hangs";
import type { HangDevice } from "./hang-devices";
import { NO_REACTIONS, type ShownReactions } from "./hang-reactions";

/**
 * The hang this tab is in, as its room's header, the hang's bar and the hang itself, opened, show
 * it. A tab is in one hang at most, and only while it's open: loading the page again leaves it.
 */
export interface JoinedHang {
  roomId: RoomId;
  /** Whether the room has let the tab in: not as it joins, nor while its connection to the room is down. */
  connected: boolean;
  /** This tab's person, once the room has said who they are. */
  you: User | null;
  /** Everyone in the hang, in the order they joined, as the room last said. */
  people: HangPerson[];
  muted: boolean;
  /** The sticker the tab's person shows on their tile, or null while they show none. */
  sticker: HangSticker | null;
  /**
   * Whether the tab finds its connection to the SFU unstable, as it last measured it: too much of what it
   * sends or receives lost on the way, or round trips of a second or more (hang-connection.ts).
   */
  unstable: boolean;
  /** Whether the tab has a microphone to unmute. Without one its person only listens. */
  microphone: boolean;
  /** That microphone, by its device's id: empty with none, and where the browser doesn't say which it is. */
  microphoneId: string;
  /** The speaker the tab plays the hang through, by its device's id, or empty for the system's. */
  speakerId: string;
  /** The tab's camera while it's on, for its person to see what the others do. */
  camera: MediaStream | null;
  /** The others' cameras the tab watches, by whose each is. */
  watched: ReadonlyMap<UserId, MediaStream>;
  /** The screen the tab's person shares, for them to see what the others do. */
  screen: MediaStream | null;
  /** The screens the others share that the tab watches, by whose each is. */
  screens: ReadonlyMap<UserId, MediaStream>;
  /** Whether the tab shows the hang opened, a tile for each person, rather than as its bar. Only then does it watch anyone's camera or screen. */
  open: boolean;
  /** The room's message of the hang, by its id, whose thread is the hang's, once the room has said which it is. A hang from before hangs named their messages has none. */
  messageId?: string;
  /** Whether the hang, opened, shows its thread beside the people in it, as it does until its person closes it. */
  thread: boolean;
}

/** What the tab's hang takes from outside it, which its header button, its bar, the hang opened and the shortcuts ask of it. */
export interface HangControls {
  leave(): void;
  setMuted(muted: boolean): void;
  setCamera(on: boolean): void;
  setScreen(shared: boolean): void;
  setOpen(open: boolean): void;
  /** Shows the hang's thread beside the people in it, in the hang opened, or closes it. */
  setThread(shown: boolean): void;
  /** Says which of the sizes a camera is sent in the hang, opened, shows people's tiles as well as a larger would, which is then the one it's sent of each. */
  setCameraSize(size: CameraSizeName): void;
  /** Speaks through the microphone `deviceId`, plays through that speaker, or shows that camera, from now. */
  setDevice(kind: HangDevice, deviceId: string): void;
  /** Shows, in place of the camera that's on, the one that faces the other way, or the next the browser lists. */
  switchCamera(): void;
  /** Asks the room to invite the people `userIds` names into the hang, saying whether it could, which it can't while its connection to the room is down. */
  invite(userIds: UserId[]): boolean;
  /** Shows `sticker` on the tile of the tab's person, in place of any they show, or with null, takes theirs off. */
  setSticker(sticker: HangSticker | null): void;
  /** Reacts with `emoji`, which rises from the base of the hang for a moment, for everyone in it, once the room has told them of it. */
  react(emoji: string): void;
}

/** The id the hang opened has in the page, where Skip to main content goes while it covers the page. */
export const OPEN_HANG = "hang";

let joined: JoinedHang | null = null;
let controls: HangControls | null = null;
const listeners = new Set<() => void>();
let told: ((what: string) => void) | null = null;

/** Hears whenever the tab's hang changes, until the function returned is called, as `useSyncExternalStore` takes it. */
export function watchHang(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

// Who's speaking changes several times a second, so it's kept apart from the hang, for only what
// shows it to hear of.
let speaking: ReadonlySet<UserId> = new Set();
const speakingListeners = new Set<() => void>();

/** Hears whenever who's speaking in the tab's hang changes, until the function returned is called. */
export function watchSpeaking(listener: () => void): () => void {
  speakingListeners.add(listener);
  return () => void speakingListeners.delete(listener);
}

/** Whether `userId` is speaking in the tab's hang now, as far as the tab can hear. */
export const isSpeaking = (userId: UserId) => speaking.has(userId);

/** Shows who's speaking in the tab's hang. The hang's own code calls this. */
export function showSpeaking(who: ReadonlySet<UserId>): void {
  speaking = who;
  for (const listener of speakingListeners) listener();
}

// A reaction shows for a moment, so the ones that show are kept apart from the hang too.
let reactions = NO_REACTIONS;
const reactionListeners = new Set<() => void>();

/** Hears whenever the reactions that show in the tab's hang change, until the function returned is called. */
export function watchReactions(listener: () => void): () => void {
  reactionListeners.add(listener);
  return () => void reactionListeners.delete(listener);
}

/** The reactions that show in the tab's hang now: those that rise, and the emoji that have a pill. */
export const shownReactions = () => reactions;

/** Shows the reactions that show in the tab's hang. The hang's own code calls this. */
export function showReactions(shown: ShownReactions): void {
  reactions = shown;
  for (const listener of reactionListeners) listener();
}

// Which of a hang's own sounds the tab's person hears is theirs to say on their profile, whether or
// not the tab is in a hang, so it's kept apart from the hang as well, for its sounds to go by.
let heard = ALL_HANG_SOUNDS;
const heardListeners = new Set<() => void>();

/** Hears whenever which of a hang's sounds the tab's person hears changes, until the function returned is called. */
export function watchHeardSounds(listener: () => void): () => void {
  heardListeners.add(listener);
  return () => void heardListeners.delete(listener);
}

/** Which of a hang's own sounds the tab's person hears: all of them, until the page says which they've turned off. */
export const heardSounds = () => heard;

/** Has the hang the tab is in, and the next it joins, play only those of its sounds its person hears, `sounds`. The page calls this. */
export function hearSounds(sounds: HangSounds): void {
  heard = sounds;
  for (const listener of heardListeners) listener();
}

// The quality cameras and screens go out at is the workspace's, which an administrator chooses whether
// or not the tab is in a hang, so it's kept apart from the hang as well, for each camera the tab
// turns on, and each screen it shares, to go out at.
let video: HangVideoQuality = DEFAULT_HANG_VIDEO;

/** The quality a camera turned on now goes out at, and a screen shared now: HD, until the page says what the workspace's is. */
export const videoQuality = () => video;

/** Has the hang the tab is in, and the next it joins, send the cameras turned on and the screens shared from now at `quality`. The page calls this. */
export function sendVideoAt(quality: HangVideoQuality): void {
  video = quality;
}

/** The hang the tab is in, or null. */
export const joinedHang = () => joined;

/** Shows the tab's hang as `hang`, which `its` controls work, or that it's in none. The hang's own code calls this. */
export function showHang(hang: JoinedHang | null, its: HangControls | null = controls): void {
  joined = hang;
  controls = hang && its;
  for (const listener of listeners) listener();
}

/** Leaves the hang the tab is in, if it's in one. */
export const leaveHang = () => controls?.leave();

/** Mutes the tab's microphone in its hang, or unmutes it, if it's in one. */
export const muteHang = (muted: boolean) => controls?.setMuted(muted);

/** Turns the tab's camera on in its hang, which asks the browser for one, or off, if it's in one. */
export const showHangCamera = (on: boolean) => controls?.setCamera(on);

/** Shares the tab's screen in its hang, which has the browser ask its person what to share, or stops sharing it, if it's in one. */
export const shareHangScreen = (shared: boolean) => controls?.setScreen(shared);

/** Shows the tab's hang opened, or as its bar again, if it's in one. */
export const openHang = (open: boolean) => controls?.setOpen(open);

/** Shows the thread of the tab's hang beside the people in it, in the hang opened, or closes it, if it's in one. */
export const showHangThread = (shown: boolean) => controls?.setThread(shown);

/** Has the tab's hang be sent the others' cameras in the size `size`, which its tiles show as well as a larger would, if it's in one. */
export const takeCamerasIn = (size: CameraSizeName) => controls?.setCameraSize(size);

/**
 * Has the tab's hang speak through another microphone, play through another speaker, or show another
 * camera, which turns its camera on, if it's in one. For a speaker, an empty id is the system's.
 */
export const chooseHangDevice = (kind: HangDevice, deviceId: string) => controls?.setDevice(kind, deviceId);

/**
 * Has the tab's hang show, in place of its camera that's on, the one that faces the other way, as a
 * phone's back camera does from its front one, or the next the browser lists, if it's in one.
 */
export const switchHangCamera = () => controls?.switchCamera();

/**
 * Invites the people `userIds` names into the tab's hang, whose room rings those of them it reaches,
 * and says whether the room was asked to, which it isn't while the tab's connection to it is down, or
 * once the tab is in no hang.
 */
export const inviteToHuddle = (userIds: UserId[]) => controls?.invite(userIds) ?? false;

/** Shows a sticker on the tile of the tab's person in its hang, in place of any they show, or with null, takes theirs off, if it's in one. */
export const showHangSticker = (sticker: HangSticker | null) => controls?.setSticker(sticker);

/** Reacts with `emoji` in the tab's hang, if it's in one: it rises from the hang's base for a moment, for everyone in it. */
export const reactInHang = (emoji: string) => controls?.react(emoji);

/**
 * Has `say` told whatever the tab's hang has to tell its person, until the function returned is
 * called: why the room ended it for them, or why their camera stays off or their screen isn't shared.
 */
export function hearHang(say: (what: string) => void): () => void {
  told = say;
  return () => {
    if (told === say) told = null;
  };
}

/** Tells the tab's person `what` of their hang. The hang's own code calls this. */
export const tellOfHang = (what: string) => told?.(what);

/** Shows that the room ended the tab's hang, and says `why`. */
export function endHang(why: string): void {
  showHang(null);
  tellOfHang(why);
}
