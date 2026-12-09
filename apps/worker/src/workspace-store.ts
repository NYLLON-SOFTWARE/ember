import {
  ASSISTANT_ID,
  ASSISTANT_NAME,
  DEFAULT_THEME,
  DELETED_PERSON_NAME,
  JOIN_LINE_ROOM_SIZE,
  MAX_FAVORITES,
  MAX_ID_LENGTH,
  MAX_OTHER_ADDRESSES,
  MAX_DEVICE_TOKENS,
  MAX_PUSH_SUBSCRIPTIONS,
  MAX_SECTIONS,
  MAX_SHARED_ORDER,
  NAVIGATION_SLOTS,
  PASSWORD_RESET_CODE_TRIES,
  RECENT_SEARCHES,
  THREADS_PAGE_SIZE,
  emailDomainOf,
  isHost,
  isRoomIcon,
  isThemeName,
  mailboxOf,
  mailboxText,
  parseSearch,
  type Account,
  type Blocks,
  type BotChanges,
  type BotRoom,
  type ChangedBlocks,
  type CloseCode,
  type DirectRoom,
  type EmailInvitation,
  type EmailLinkKind,
  type Favorites,
  type Involvement,
  type MembersChange,
  type NavigationIconChanges,
  type NavigationIcons,
  type PersonRole,
  type Profile,
  type PushSubscriptionKeys,
  type Role,
  type Room,
  type RoomChanges,
  type RoomId,
  type RoomKind,
  type RoomLayout,
  type RoomSettings,
  type RoomThreadFollows,
  type SavedRoomLayout,
  type Search,
  type Section,
  type SectionId,
  type SectionOption,
  type SharedRoom,
  type SidebarRoom,
  type SidebarSection,
  type ThemeName,
  type User,
  type UserId,
  type UserStatus,
} from "@ember/protocol";
import {
  ANSWER_LENGTHS,
  DEFAULT_LEVELS,
  MODEL_FORMATS,
  modelName,
  modelNameOf,
  modelOf,
  THINKING_LEVELS,
  TOP_LEVELS,
  WEB_TOOLS,
  type AnswerLength,
  type AnswerLevels,
  type AssistantModel,
  type ModelFormat,
  type ThinkingLevel,
  type WebTool,
  type YourAssistantChanges,
} from "@ember/protocol/assistant";
import type { AgentAccess, AgentProfile, AgentRoom } from "@ember/protocol/agents";
import type { AppId } from "@ember/protocol/apps";
import { ALL_HANG_SOUNDS, DEFAULT_HANG_VIDEO, isHangVideoQuality, PAST_HANGS_LISTED, type HangSoundChanges, type HangSounds, type HangVideoQuality, type LiveHang, type PastHang } from "@ember/protocol/hangs";
import { DEFAULT_GROUPS_CLAIM, DEFAULT_SSO_NAME } from "@ember/protocol/sso";
import { SPECIAL_MENTIONS, type SpecialMention } from "@ember/richtext";
import type { DeviceEnvironment, DevicePlatform, DeviceTokenSave, SavedDeviceToken } from "@ember/protocol";
import { statement, type Db, type Statement } from "./db";
import type { StoredPicture } from "./files/pictures";
import { INVITATION_TTL_SECONDS, invitationPayload, messagePayload, type PushPayload } from "./push/payload";
import { ADDRESS_TAG_PREFIX, EVERYONE, OPEN_ROOMS_ONLY, SESSION_TAG_PREFIX, taggedAddress, type Revocation } from "./revocations";
import type { HangChange, PushedMessage, RoomEvent } from "./room-log";
import { readersOf, type RoomReaders } from "./search-words";

// The account, its people, their sessions and their rooms, kept by the Workspace in its own SQLite
// storage or in D1 (see db.ts).

/** The browser and IP a session records. */
export interface Client {
  ip: string | null;
  userAgent: string | null;
}

/** The user statuses. Only active people can sign in. */
export const ACTIVE = 0;
const DEACTIVATED = 1;
const BANNED = 2;
/** For a member whose Memberful membership has lapsed, until it's renewed. */
const SUSPENDED = 3;
/** The role for everyone who neither runs the workspace nor is a bot. */
const MEMBER = 0;
/** The role for the people who run the workspace. */
export const ADMINISTRATOR = 1;
/** The role for bots. */
const BOT = 2;
/** The roles and statuses, each at the number it stores. */
const ROLES: readonly Role[] = ["member", "administrator", "bot"];
const STATUSES: readonly UserStatus[] = ["active", "deactivated", "banned", "suspended"];

/** The settings a new account starts with. */
const NEW_ACCOUNT_SETTINGS = JSON.stringify({ restrict_room_creation_to_administrators: false });

/**
 * What a new account's settings and custom CSS read as: no tagline, translation buttons hidden, no CSS,
 * anyone may create rooms and use @channel, @here and @everyone, which ask first in a room of six or
 * more, every room shows who joins it, no custom domain, people join with the join link but can't sign up without it, nor join with
 * Memberful or an email domain, members sign in with passwords, the rail has its own icons, in
 * hangs cameras may go on and screens be shared, at hangs' own video quality, and pages have Ember's
 * theme.
 */
export const NEW_ACCOUNT_LOOKS = {
  tagline: "",
  hideTranslationButtons: true,
  customStyles: "",
  restrictRoomCreation: false,
  restrictChannelMentions: false,
  restrictEveryoneMention: false,
  warnBeforeNotifying: true,
  joinMessages: true,
  huddleCameras: true,
  huddleScreens: true,
  huddleVideo: DEFAULT_HANG_VIDEO as HangVideoQuality,
  customDomain: null,
  joinLink: true,
  openSignUp: false,
  memberfulJoin: false,
  memberfulSignIn: false,
  ssoJoin: false,
  ssoSignIn: false,
  emailDomainSignUp: false,
  emailDomains: [] as string[],
  navigationIcons: {},
  theme: DEFAULT_THEME,
} as const;

/**
 * The workspace's account as the Workspace keeps it: as every page shows it, but for its logo's address,
 * with the code in its join link, which only the people in it see, when it last changed, which the
 * logo's address goes by, and the logo as R2 keeps it. Its email domains are the ones kept, whether Email
 * domain is on or not, and its hangs the app they run through, where pages hear only that they're on.
 */
export interface JoinableAccount extends Omit<Account, "logo" | "huddles"> {
  joinCode: string;
  updatedAt: string;
  storedLogo: StoredPicture | null;
  /** The address Ember's email comes from, as `mailboxText` writes it, or null while an administrator hasn't given one. */
  emailFrom: string | null;
  /** The Resend API key an administrator gave Ember to send email with, sealed (`seal`), or null while they haven't given one. */
  resendApiKey: string | null;
  /** The keys of the Turnstile widget an administrator gave Ember to check people with, or null while they haven't given one's. */
  turnstileKeys: SavedTurnstileKeys | null;
  /** The Memberful site and keys an administrator gave Ember in Set up Memberful, or null while they haven't. */
  memberfulKeys: SavedMemberfulKeys | null;
  /** How Ember AI asks AI Gateway, while an administrator has it on, or else null. */
  assistant: SavedAssistant | null;
  /** The most each of @ember's dials goes to for anyone's questions, as administrators set it, whether Ember AI is on or not. */
  assistantMost: AnswerLevels;
  /** What Ember adds to @ember's own instructions, as administrators write them, or "" for nothing, whether Ember AI is on or not. */
  assistantInstructions: string;
  /** What Ember adds around them, as administrators changed it, or null for Ember's own, whether Ember AI is on or not. */
  assistantPromptTemplate: string | null;
  /** Whether @ember welcomes each person who joins, as administrators have Welcome new members, whether Ember AI is on or not. */
  assistantWelcomes: boolean;
  /** The SFU app hangs run through, while an administrator has them on, or else null. */
  huddles: SavedHangs | null;
  /** The single sign-on provider an administrator set up, or else null. */
  sso: SavedSso | null;
  /** Whether AI apps may connect to Ember as the people in it, which an administrator turns on. Off until one does. */
  outsideAi: boolean;
  /** Where a deploy puts Ember, as the latest page opened there told it, or null until one has (`EmberAddresses.deployed`). */
  deployedAddress: string | null;
  /** The custom domains Ember has moved away from, newest first, which may still reach it (`EmberAddresses.others`). */
  otherAddresses: string[];
  /** The words and phrases Blocked words keeps out, as administrators listed them, which nobody else sees. */
  blockedWords: string[];
}

/** A Turnstile widget's keys as the account keeps them: its site key, and its secret key sealed (`seal`). */
export interface SavedTurnstileKeys {
  siteKey: string;
  sealedSecretKey: string;
}

/**
 * The single sign-on provider as the account keeps it: its issuer and the app registered there, its
 * secret sealed (`seal`), each null while the deployment's secrets give them, and what the Single
 * sign-on card sets besides (`SsoSettings`).
 */
export interface SavedSso {
  issuer: string | null;
  clientId: string | null;
  sealedClientSecret: string | null;
  name: string;
  scopes: string[];
  groupsClaim: string;
  allowedGroups: string[];
  linksVerifiedEmails: boolean;
}

/**
 * A Memberful site's keys as the account keeps them: the site's origin, its custom app's OAuth
 * identifier, and sealed together (`seal`), as `MemberfulSecrets` has them, the app's OAuth secret and
 * API key and its webhook's secret key.
 */
export interface SavedMemberfulKeys {
  site: string;
  clientId: string;
  sealedSecrets: string;
}

/**
 * A Realtime SFU app's keys as the account keeps them: its ID, and its secret sealed (`seal`), and with
 * them the TURN key hangs' relay goes by, or null while they have no relay.
 */
export interface SavedHangs {
  appId: string;
  sealedAppSecret: string;
  relay: SavedRelay | null;
}

/** A TURN key as the account keeps it: its ID, and its API token sealed (`seal`). */
export interface SavedRelay {
  keyId: string;
  sealedApiToken: string;
}

/**
 * How Ember AI asks AI Gateway, as the account keeps it: the Cloudflare account, its API token sealed
 * (`seal`), the model it answers anyone with who hasn't picked another, and the format the model took
 * its test question in, the models people can pick from, that one among them, in the order they were
 * added, what @ember may do on the web, which Search the web found the model that answers everyone could
 * when it was turned on, or nothing while it's off, and when that was asked for, if Search the web has
 * been turned on or off for that model. Then when Ember asked the models it asks through Cloudflare's
 * REST API, the agents' too, whether their providers' own endpoints answer them, which it does once
 * after each time Ember AI is set up, or null until it has.
 */
export interface SavedAssistant {
  accountId: string;
  sealedApiToken: string;
  model: string;
  format: ModelFormat;
  models: SavedModel[];
  webTools: WebTool[];
  webToolsAskedAt: string | null;
  providerEndpointsTriedAt: string | null;
}

/**
 * A model that Ember asks in another format from now on than the one it was saved in, `from`, as one of
 * Workers AI's searches the web in theirs, or any model its provider's own endpoint answers, with the
 * levels of thinking it takes there, which asking it at each found.
 */
export interface MovedModel {
  id: string;
  from: ModelFormat;
  format: ModelFormat;
  thinkingLevels: ThinkingLevel[];
}

/**
 * A model people can pick, as the account keeps it: its ID, its name, the format it took its test
 * question in, and the levels of thinking it takes, once Ember has asked it at each.
 */
export type SavedModel = Pick<AssistantModel, "id" | "name" | "format" | "thinkingLevels">;

/** The account first run creates. */
export interface NewAccount {
  id: string;
  name: string;
  joinCode: string;
}

/**
 * What `WorkspaceStore.changeAccount` changes: the name, the tagline, the settings workspace settings'
 * switches change, hangs' video quality, the theme, the custom domain and the ones it moved away from, the
 * navigation icons whose slots change, the From address, the sealed Resend API key, Turnstile's keys,
 * Memberful's, the SFU app hangs run through, the domains Email domain lets in, and the words Blocked
 * words keeps out. Memberful's two settings change together, or not at all, as `memberful`.
 */
export type AccountChange = Partial<
  Pick<
    JoinableAccount,
    | "name"
    | "tagline"
    | "hideTranslationButtons"
    | "restrictRoomCreation"
    | "restrictChannelMentions"
    | "restrictEveryoneMention"
    | "warnBeforeNotifying"
    | "joinMessages"
    | "huddleCameras"
    | "huddleScreens"
    | "huddleVideo"
    | "theme"
    | "customDomain"
    | "otherAddresses"
    | "joinLink"
    | "openSignUp"
    | "emailDomainSignUp"
    | "emailDomains"
    | "emailFrom"
    | "resendApiKey"
    | "turnstileKeys"
    | "memberfulKeys"
    | "huddles"
    | "sso"
    | "blockedWords"
  >
> & {
  memberful?: Pick<Account, "memberfulJoin" | "memberfulSignIn">;
  ssoSwitches?: Pick<Account, "ssoJoin" | "ssoSignIn">;
  navigationIcons?: NavigationIconChanges;
};

/** Someone who signs in with an email address and password: first run's administrator, or someone who joins. */
export interface NewPerson {
  id: UserId;
  name: string;
  emailAddress: string;
  passwordDigest: string;
  /** The avatar they chose, which R2 has stored under a key the Workspace reserved, or null. */
  avatar: StoredPicture | null;
  /** The administrator whose invitation they joined with, if they did. */
  invitedBy?: UserId;
  /** Whether they joined with a link Ember emailed to their address, which proves it's theirs. */
  emailVerified?: boolean;
}

/** A session and the person it signs in. */
export interface StoredSession {
  id: string;
  user: User;
  /** Whether the person is one of the workspace's administrators. */
  administrator: boolean;
  /** Whether the person signed in with just a name. */
  guest: boolean;
  /** When the session was last refreshed, in milliseconds since the epoch. */
  lastActiveAt: number;
  /** The theme the person chose on their profile, or null while they see the workspace's. */
  theme: ThemeName | null;
}

/** Someone as the people directory lists them, with when they last changed, which their avatar's address follows. */
export interface DirectoryEntry extends User {
  /** The username they picked, or null while they have none. */
  username: string | null;
  bio: string | null;
  /** Their website's address, as `websiteOf` keeps one, or null while they have none. */
  website: string | null;
  role: Role;
  status: UserStatus;
  updatedAt: string;
  /** Whether their uploaded avatar inverts its colors in dark mode. */
  avatarInvertDark: boolean;
  /** Whether they're an AI agent, @ember or one an administrator made, deleted ones too. */
  agent: boolean;
  /**
   * Whom an AI agent is kept for: "admins" for one only administrators can ask, "admin-dms" for one only
   * their direct messages reach, which nobody else is told of, even once it's deleted, or null for an
   * agent anyone can ask, and for anyone else.
   */
  keptFor: KeptFor | null;
  /** When the pause of their notifications ends, which may have passed, or null while they haven't paused them. */
  pausedUntil: string | null;
}

/** Whom an AI agent that not everyone can ask is kept for (`AgentAccess`). */
export type KeptFor = Exclude<AgentAccess, "everyone">;

/** Someone as the people directory lists them, with their email address, which their profile shows too. */
export interface ProfileEntry extends DirectoryEntry {
  emailAddress: string | null;
}

/** The same, with the avatar they've uploaded, if any, as their own profile page shows them. */
export interface OwnProfileEntry extends ProfileEntry {
  avatar: StoredPicture | null;
  /** Whether they have a password, which changing their email address or password then asks for. */
  password: boolean;
  /** Whether they need a Memberful membership to sign in while Memberful is members only, as everyone does but administrators and the people they invited. */
  membershipNeeded: boolean;
  /** The accounts elsewhere they've connected, such as one at the Memberful site. */
  accounts: LinkedAccount[];
  /** How much @ember thinks and how long it answers them, and the model it answers with, as they picked. */
  picks: AssistantPicks;
}

/**
 * How much @ember thinks and how long it answers someone, and the model it answers them with, as they
 * picked each, or null for one they haven't.
 */
export interface AssistantPicks {
  thinking: ThinkingLevel | null;
  length: AnswerLength | null;
  model: string | null;
}

/** Someone who signs in with a Memberful account, which no account here is linked to yet. */
export interface NewLinkedPerson {
  id: UserId;
  name: string;
  /** The username they start with, or null for none. */
  username: string | null;
  /** Their Memberful account's email address, or null for one Ember can't keep. */
  emailAddress: string | null;
}

/**
 * An account elsewhere, as `issuer`, the address of the Memberful site it's on, and `subject`, its member
 * id there, name it, and what it says of itself: its name and email address there, or null for either
 * it didn't say, or Ember didn't keep, for one linked before it kept them.
 */
export interface LinkedAccount {
  issuer: string;
  subject: string;
  name: string | null;
  emailAddress: string | null;
}

/**
 * What a sign-in with an account elsewhere keeps of the provider's word besides what the account says of
 * itself: the provider's session it came from (OpenID Connect's `sid`), if it named one, and the refresh
 * token it gave, sealed (`seal`), to ask it again with at `dueAt`, if it gave one.
 */
export interface SignInKept {
  sid: string | null;
  refresh: { sealedToken: string; dueAt: number } | null;
}

/** What a sign-in at a Memberful site keeps: nothing more. */
export const NOTHING_KEPT: SignInKept = { sid: null, refresh: null };

/** Who a back-channel logout signs out: everyone signed in with the account `subject` names, or with the provider's session `sid`, or with both, by `startedBy`. */
export interface LoggedOut {
  subject: string | null;
  sid: string | null;
  /**
   * Whether it ends every session of whoever the account with `subject` is linked to, however they
   * signed in, as long as they need a membership, rather than only those the account signed in.
   */
  everywhere?: boolean;
  /** The sessions it ends are those started by then, in milliseconds, so that one signed in after the provider said so stays. */
  startedBy: number;
}

/** The sessions a back-channel logout ended, and whether it queued any revocations to close their sockets in rooms. */
export interface LoggedOutSessions {
  ended: Array<{ id: string; userId: UserId }>;
  queued: boolean;
}

/** A refresh token the Workspace is due to ask the single sign-on provider with: the account it's for, and the token, sealed. */
export interface DueRefresh {
  subject: string;
  sealedToken: string;
  /** Since when the provider hasn't answered for it, in milliseconds since the epoch, or null while it has. */
  failingSince: number | null;
}

/** Whose account connecting one elsewhere is for, and the digest of the password that checked out to start it, or "" without one. */
export interface Connecting {
  userId: UserId;
  passwordDigest: string;
}

/** The person an account elsewhere is linked to, as signing in with it finds them. */
export interface LinkedPerson {
  userId: UserId;
  /** Whether they can sign in, as only active people do, or why not. */
  status: UserStatus;
  /** Whether they need a membership to be let in, as everyone does but administrators and the people they invited. */
  membershipNeeded: boolean;
  /** When their membership was last read, by the Workspace's clock: as a sign-in began, or a check asked Memberful. */
  checkedAt: number;
  /** Whether another account of theirs, at a way in that's open, lets them in as last read, when this one's lapsing suspends nobody. */
  otherwiseLetIn: boolean;
}

/**
 * The ways in whose accounts can keep someone in while another of theirs lapses (`LinkedPerson.otherwiseLetIn`):
 * those open and still being read, `checked`, as a Memberful site whose admin API the Workspace asks, and
 * those open whose accounts count only while the Workspace keeps asking about them with a refresh token,
 * `refreshed`, as a single sign-on provider. An account nobody asks about anymore says nothing of now.
 */
export interface OtherWays {
  checked: string[];
  refreshed: string[];
}

/** A membership the Workspace has yet to check with the Memberful site's admin API. */
export interface MembershipCheck {
  /** The member id of the account to check, at the site checked. */
  subject: string;
  /** How many checks of it in a row Memberful failed to answer. */
  attempts: number;
}

/** What someone signs in with: their email address, and their password's digest, or null without one. */
export interface StoredSignIn {
  emailAddress: string | null;
  passwordDigest: string | null;
}

/**
 * A code someone was emailed to reset their password, as it's kept: its digest, the address it went to
 * and the digest of the password it replaces, as they were, and when it was made and stops working.
 */
export interface SavedPasswordReset {
  userId: UserId;
  codeDigest: string;
  emailAddress: string;
  passwordDigest: string;
  createdAt: string;
  expiresAt: string;
}

/**
 * A code Ember emailed a member of the Memberful site to sign in with, as it's kept: its digest, the
 * address it went to, the site whose member has it, and when it was made and stops working.
 */
export interface SavedMemberfulCode {
  emailAddress: string;
  codeDigest: string;
  site: string;
  createdAt: string;
  expiresAt: string;
}

/**
 * A code Ember emailed the address a Memberful account has, for someone here to connect that account to
 * theirs from their profile, as it's kept: what a code to sign in with is kept with, and whose account
 * it connects, with the digest of the password that checked out as they asked for it.
 */
export type SavedMemberfulConnectionCode = SavedMemberfulCode & Connecting;

/** What trying a code to connect a Memberful account answers: its digest, the site it was emailed for, and the password it goes with. */
export interface TriedMemberfulConnectionCode {
  codeDigest: string;
  site: string;
  passwordDigest: string;
}

/**
 * The sessions a new password ends, all of its person's but `kept`, the one saving it, whose sockets it
 * closes with `code` in every room they're in, due at `dueAt`, and the push subscriptions it forgets with
 * them, all of theirs but those at `pushEndpoint`, its browser's. `kept` stays signed in, but the sign-in
 * links it showed before `dueAt` end with them, since one that someone else has would go on signing them
 * in (migrations/0064_session_transfers.sql).
 */
export interface EndedByPassword {
  kept: string;
  pushEndpoint: string | null;
  code: CloseCode;
  dueAt: number;
}

/** What disconnecting an account elsewhere did: whether it was unlinked, and whether it queued any revocations. */
export interface Disconnection {
  disconnected: boolean;
  queued: boolean;
}

/** A bot as the bots page lists it, with its token, which its key is made from, and the rooms it's in but its DMs. */
export interface StoredBot extends DirectoryEntry {
  /** Null for a bot from before bots had tokens, which no key works for. */
  token: string | null;
  rooms: BotRoom[];
}

/**
 * The same, with where its webhook delivers, or null for nowhere, and the open rooms it's kept to, or
 * null while it's in every open room, as its edit page shows it.
 */
export interface StoredBotSettings extends StoredBot {
  avatar: StoredPicture | null;
  webhookUrl: string | null;
  pickedRooms: BotRoom[] | null;
}

/**
 * A bot to add: its id, name and token, where its webhook delivers, or null for nowhere, its avatar, or
 * null for none, whether its avatar inverts in dark mode, and the open rooms it's kept to, or null for
 * every open room.
 */
export interface NewStoredBot {
  id: UserId;
  name: string;
  token: string;
  webhookUrl: string | null;
  avatar: StoredPicture | null;
  avatarInvertDark: boolean;
  rooms: RoomId[] | null;
}

/**
 * What makes a bot an agent, as the agents table keeps it: what it does, its instructions and what Ember
 * adds around them, the model it answers with, what that's called, the format it took its test question
 * in and the levels of thinking it takes, how much it thinks and how long it answers, and what it may do
 * on the web.
 */
export interface AgentSetup {
  description: string;
  instructions: string;
  /** What Ember adds around the instructions, as an administrator changed it, or null for Ember's own. */
  promptTemplate: string | null;
  model: string;
  modelName: string;
  format: ModelFormat;
  /** The levels of thinking its model takes, or null for one Ember hasn't asked at each, as for an agent made before Ember did. */
  thinkingLevels: ThinkingLevel[] | null;
  levels: AnswerLevels;
  webTools: WebTool[];
}

/**
 * An agent as a question for it finds it: its name, its instructions and what Ember adds around them, its
 * model, that model's format and the levels of thinking it takes, its levels and what it may do on the web.
 */
export interface AnsweringAgent extends Pick<AgentSetup, "instructions" | "promptTemplate" | "model" | "format" | "thinkingLevels" | "levels" | "webTools"> {
  name: string;
}

/**
 * An agent as the AI assistant tab lists it: as the people directory lists it, with what it does, its
 * model, what it may do on the web, who can ask it, and the open rooms it's kept to, by name, or null
 * while it's in every one.
 */
export interface StoredAgent extends DirectoryEntry {
  description: string;
  model: string;
  modelName: string;
  webTools: WebTool[];
  access: AgentAccess;
  rooms: AgentRoom[] | null;
}

/** The same, with the rest of its setup, its avatar, and who last changed it, and when, as its page shows it. */
export interface StoredAgentSettings extends StoredAgent, AgentSetup {
  avatar: StoredPicture | null;
  changedBy: User;
  changedAt: string;
}

/**
 * An agent as Available Agents lists it to someone who can ask it: as the people directory lists it, with
 * what it does, who can ask it, and the rooms it shares with them, by name, or null while it's in every
 * open one.
 */
export interface AvailableStoredAgent extends DirectoryEntry {
  description: string;
  access: AgentAccess;
  rooms: AgentRoom[] | null;
}

/**
 * An agent to add, made by `createdBy`: its id and name, its setup, who can ask it, the open rooms it's
 * in, or null for every one, and its avatar, or null for none.
 */
export interface NewStoredAgent extends AgentSetup {
  id: UserId;
  name: string;
  access: AgentAccess;
  rooms: RoomId[] | null;
  avatar: StoredPicture | null;
  avatarInvertDark: boolean;
  createdBy: UserId;
}

/**
 * A change to an agent by `changedBy`: its new name, if it has one, its setup as it is then, who can ask
 * it then, if that changed, the open rooms it's in then, or null for every one, if they changed, and its
 * new avatar, or none, if that changed, with the key of the one it had, for R2 to delete at `dueAt`, and
 * whether its avatar inverts in dark mode, if that changed. One only administrators' direct messages
 * reach from then on leaves every room, whatever `rooms` says.
 */
export interface StoredAgentChange {
  name?: string;
  setup: AgentSetup;
  access?: AgentAccess;
  rooms?: RoomId[] | null;
  avatar?: { avatar: StoredPicture | null; previous: string | null; dueAt: number };
  avatarInvertDark?: boolean;
  changedBy: UserId;
}

/** A new avatar for someone, which R2 has stored under a key reserved for it, and the key of the one they had, for R2 to delete at `dueAt`. */
export interface AvatarChange {
  avatar: StoredPicture;
  previous: string | null;
  dueAt: number;
}

/** What `WorkspaceStore.changeProfile` saves: someone's profile, and the digest of a new password, or null to keep theirs. */
export interface ProfileChange extends Pick<Profile, "name" | "username" | "emailAddress" | "bio" | "website"> {
  passwordDigest: string | null;
}

/** What someone's avatar is drawn from: the picture they uploaded, if any, else their name, or the bot picture for a bot. */
export interface AvatarOwner {
  name: string;
  bot: boolean;
  avatar: StoredPicture | null;
  /** Whom they're kept for, if they're an AI agent not everyone can ask (`DirectoryEntry.keptFor`). */
  keptFor: KeptFor | null;
}

/** Someone as the people directory lists them, with the avatar they've uploaded, or a bot was given. */
export interface PicturedEntry extends DirectoryEntry {
  avatar: StoredPicture | null;
}

/** What `roomsFor` reads for someone's sidebar. */
export interface SidebarRooms {
  rooms: SidebarRoom[];
  favorites: Favorites;
  sharedOrder: RoomId[];
  /** Every section, for an active administrator, or else the ones with a room of theirs, each with which of their rooms are in it. */
  sections: SidebarSection[];
  hangs: Record<RoomId, LiveHang>;
  blocks: Blocks;
  /** Which of a hang's sounds they hear. */
  huddleSounds: HangSounds;
  /** The workspace's first room, if they're given the welcome card. */
  invitationRoomId: RoomId | null;
  /** How many open reports an active administrator sees, which leave out the reports of them, or else null. */
  openReports: number | null;
  /** How many followed threads in non-hidden rooms (muted included) have unread replies. */
  unreadThreads: number;
  /** Sum of unread direct `@mention` counts across followed threads in non-hidden rooms. */
  threadMentions: number;
  /** How many followed unread threads count toward Activity and app badges (unmuted, or muted with mentions). */
  badgeUnreadThreads: number;
}

/** Unread thread counts for one person across their non-hidden rooms. */
export interface ThreadCounts {
  unread: number;
  mentions: number;
  badgeUnread: number;
}

/** A thread someone follows, by its room and parent message, with unread/mention state and latest reply time. */
export interface ThreadFollow {
  roomId: RoomId;
  threadId: string;
  unread: number;
  mentions: number;
  unreadAt: string | null;
  unreadMessageId: string | null;
  repliedAt: string;
}

/** Position in `/api/threads` pagination: which half (unread or read) and the last listed thread's sort key. */
export interface ThreadCursor {
  unread: boolean;
  repliedAt: string;
  threadId: string;
}

/** Someone's stored follow and unread state on a thread, plus whether its room is a 1:1 DM. */
export interface ThreadState {
  following: boolean | null;
  unreadAt: string | null;
  unreadMessageId: string | null;
  directPair: boolean;
}

/** Encodes a `ThreadCursor` as an opaque URL-safe token for `GET /api/threads?cursor=...`. */
export function encodeThreadCursor({ unread, repliedAt, threadId }: ThreadCursor): string {
  return btoa(JSON.stringify([unread ? 1 : 0, repliedAt, threadId])).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decodes an opaque cursor from `GET /api/threads?cursor=...`, or null if malformed. */
export function parseThreadCursor(raw: string): ThreadCursor | null {
  if (raw.length === 0 || raw.length > 256 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const padded = raw.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (raw.length % 4)) % 4);
    const parsed: unknown = JSON.parse(atob(padded));
    if (!Array.isArray(parsed) || parsed.length !== 3) return null;
    const [flag, repliedAt, threadId] = parsed;
    if ((flag !== 0 && flag !== 1) || typeof repliedAt !== "string" || typeof threadId !== "string") return null;
    if (repliedAt.length === 0 || repliedAt.length > 64 || threadId.length === 0 || threadId.length > MAX_ID_LENGTH) return null;
    return { unread: flag === 1, repliedAt, threadId };
  } catch {
    return null;
  }
}

interface BlockedRow {
  blocked_id: UserId;
}

interface DirectLevelRow {
  room_id: RoomId;
  involvement: Involvement;
}

/** Whom someone has blocked, as a change to their blocks leaves them, and their DM with that person alone, when it hid it or showed it again. */
const blocksChange = (blocked: BlockedRow[], counted: { version: number } | undefined, direct: DirectLevelRow[]): ChangedBlocks => ({
  blocks: { userIds: blocked.map((row) => row.blocked_id), version: counted?.version ?? 0 },
  direct: direct[0] ? { roomId: direct[0].room_id, involvement: direct[0].involvement } : null,
});

/**
 * What deleting an account did: whether it queued revocations or purges, whom everyone who had blocked
 * them has blocked now, and whether it cleared any report of them, which administrators' Reports lists show.
 */
export interface DeletedAccount {
  queued: boolean;
  blockers: Array<{ userId: UserId; blocks: Blocks }>;
  reportsCleared: boolean;
}

/** What became of a room's report of its hang. */
export interface ReportedHang {
  /** Who's in the room, to hear of the hang, when the report changed the hang kept, or else null. */
  memberIds: UserId[] | null;
  /** When the report kept instead was made, if that's no earlier than this one, which then counted for nothing. */
  outdatedBy: number | null;
}

/** What changing a room changed, and who's in it then. */
export interface SavedRoomChange {
  /** Whether its name, kind or icon changed, whether it allows hangs, or the AI agent its settings picked for its conversation. */
  roomChanged: boolean;
  /** Whether it moved to another section, or out of one. */
  sectionChanged: boolean;
  memberIds: UserId[];
  /** Who the change put in the room. */
  addedIds: UserId[];
  /** Who it took out, whose sockets there it queued closing. */
  removedIds: UserId[];
  /** Whether it made a room open to everyone private, which queued turning away what AI apps that reach only open rooms were let send there. */
  madePrivate: boolean;
  /** Whether the shared order ranks the room, which the sidebars of the people it put in have left out. */
  ranked: boolean;
  /** The AI agent in its conversation once it's changed, while it can be (`LISTENER`), as who's in it says too, or null. */
  listener: UserId | null;
}

/** What applying events from a room's log changed. */
export interface AppliedEvents {
  /** Whose unread marks changed, and how each is marked now, or null for one now read. */
  marks: Map<UserId, Mark | null>;
  /** When messages came in a DM, when the latest did and everyone in the DM; null otherwise. */
  active: { at: string; userIds: UserId[] } | null;
  /** The new messages' pushes, oldest message first, when they were asked for. */
  pushes: MessagePush[];
  /** The new messages' notifications, oldest message first, for the apps of those asked about that show them themselves. */
  notifications: AppNotifications[];
  /** The new messages' deliveries to bots' webhooks, oldest message first. */
  webhooks: MessageWebhook[];
  /** The new messages @ember and the agents are to answer, oldest first, each agent mentioned once. */
  asks: AssistantAsk[];
  /** Whose unread thread counts changed, additional followers to nudge, and reply authors/mentioned users newly/re-following a thread. */
  threads: { counts: Map<UserId, ThreadCounts>; nudged: UserId[]; followed: Array<{ threadId: string; userIds: UserId[] }> };
}

/**
 * Someone's unread mark on a room: when the first message they haven't seen came, and in a DM how many
 * have come since, which a room doesn't count, or in a room how many of them mention them, when any do.
 */
export interface Mark {
  at: string;
  count?: number;
  mentions?: number;
}

/**
 * What a room sends for the events the Workspace has applied: its new messages' pushes, deliveries to
 * bots' webhooks and questions for @ember.
 */
export type RoomEventDeliveries = Pick<AppliedEvents, "pushes" | "webhooks" | "asks">;

/** A new message's pushes: what they say, what about, and the subscriptions and devices they go to. */
export interface MessagePush {
  payload: PushPayload;
  /** The room and message a push to a device names, where there's one. */
  about?: PushAbout;
  deliveries: PushDelivery[];
  devices: DeviceDelivery[];
}

/** What a push to a device is about: the room, and for a message, the message, and for a reply the message it replies to. */
export interface PushAbout {
  roomId: RoomId;
  messageId?: string;
  parentId?: string;
}

/** Which pushes to find: to browsers' subscriptions while Web Push is on, and to devices while APNs push is. */
export interface Pushing {
  web: boolean;
  devices: boolean;
}

export const NOT_PUSHING: Pushing = { web: false, devices: false };

/**
 * The pushes of an invitation into a hang, which are as a message's but for how long a push service
 * keeps each for a browser that's away, in seconds.
 */
export interface InvitationPush extends MessagePush {
  ttl: number;
}

/**
 * A notification, as a push would show it, for the apps of `userIds` that show notifications themselves,
 * as the desktop app does, which can't be pushed to: `id` names what it's of, as every app is told it.
 */
export interface AppNotifications {
  id: string;
  notification: PushPayload;
  userIds: UserId[];
}

/** One of someone's push subscriptions, with the user agent of the browser that saved it, if it sent one. */
export interface StoredPushSubscription {
  id: number;
  endpoint: string;
  userAgent: string | null;
}

/** A subscription a message or an invitation is pushed to, and the count its push sets the app's badge to. */
export interface PushDelivery {
  subscriptionId: number;
  endpoint: string;
  p256dhKey: string;
  authKey: string;
  badge: number;
}

/**
 * A device a message or an invitation is pushed to: its APNs token, the host it's for, and the address it
 * knows this server by, with whose it is and its platform, which choose among a person's devices (`routedPushes`).
 */
export interface DeviceDelivery {
  deviceId: number;
  token: string;
  environment: DeviceEnvironment;
  origin: string;
  userId: UserId;
  platform: DevicePlatform;
}

/**
 * A new message's delivery to a bot's webhook, as its room queues it: who wrote the message and where,
 * as the delivery names them, and the bot, whose webhook is found again once the delivery's turn comes
 * (`BotWebhook`).
 */
export interface MessageWebhook {
  messageId: string;
  author: User;
  /** The room's name, or null for a DM. */
  roomName: string | null;
  botId: UserId;
}

/**
 * A new message @ember or an agent, `botId`, is to answer, as `MESSAGE_BOTS` finds it: the message, its
 * author, the room's name, or null for a DM, and the thread it's in, if it's in one. One the agent in the
 * room's conversation only hears, which nobody asked it, is `listening`: it answers that only when it can
 * help (`Listening`).
 */
export interface AssistantAsk extends MessageWebhook {
  threadId?: string;
  listening?: true;
}

/**
 * A bot's webhook as a delivery to it finds it: the bot, by its name now, with its token, and the URL it
 * delivers to, saved when, which the key in the address it can answer at is made from (`webhookTokenOf`).
 */
export interface BotWebhook {
  bot: User;
  /** Null for a bot from before bots had tokens, which no key works for. */
  token: string | null;
  url: string;
  /** When the webhook was given its URL, which a new one changes. */
  savedAt: string;
}

/** An active bot as a key to its API finds it: with its token, whether it's in the room, and its webhook's URL, saved when, if it has one. */
export interface BotKey {
  bot: User;
  token: string | null;
  member: boolean;
  webhook: Pick<BotWebhook, "url" | "savedAt"> | null;
}

/** A revocation the Workspace has yet to deliver to its room. */
export interface PendingRevocation extends Revocation {
  id: number;
  roomId: RoomId;
}

/** A room the outbox has yet to ask to delete the messages of someone banned, or who deleted their account. */
export interface PendingPurge {
  id: number;
  roomId: RoomId;
  userId: UserId;
  /** When their ban was lifted, if it has been, after which what they write stays. */
  liftedAt: string | null;
  /** Whether they deleted their account, which takes their boosts too, and whatever they wrote whenever they wrote it. */
  deletedAccount: boolean;
}

/** A purge as `DUE_PURGES` reads it. */
interface PendingPurgeRow extends Omit<PendingPurge, "deletedAccount"> {
  deletedAccount: number;
}

/** A join line the outbox has yet to send its room: who joined it, and when, as their membership records it. */
export interface PendingJoinLine {
  id: number;
  roomId: RoomId;
  user: User;
  joinedAt: string;
}

/** A join line as `DUE_JOIN_LINES` reads it. */
interface JoinLineRow {
  id: number;
  roomId: RoomId;
  userId: UserId;
  name: string;
  joinedAt: string;
}

interface SessionRow {
  session_id: string;
  last_active_at: string;
  user_id: string;
  name: string;
  administrator: number;
  guest: number;
  theme: string | null;
}

const INSERT_SESSION = `INSERT INTO sessions (id, user_id, token_digest, ip_address, user_agent, last_active_at, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

/**
 * Whether someone needs no Memberful membership: an administrator, or someone who joined with an
 * invitation. They sign in with a password while Memberful is members only, and a membership of theirs
 * lapsing doesn't suspend them.
 */
const NEEDS_NO_MEMBERSHIP = `(users.role = ${ADMINISTRATOR} OR users.invited_by IS NOT NULL)`;

/**
 * The same, for someone who signed in, unless they've stopped being active since, or their password
 * has been reset since it was checked, or they're no longer an administrator while the last value says
 * only administrators, and the people they invited, sign in with a password.
 */
const INSERT_SESSION_IF_UNCHANGED = `INSERT INTO sessions (id, user_id, token_digest, ip_address, user_agent, last_active_at, created_at, updated_at)
  SELECT ?, id, ?, ?, ?, ?, ?, ? FROM users WHERE id = ? AND status = ${ACTIVE} AND password_digest = ? AND (? = 0 OR ${NEEDS_NO_MEMBERSHIP})`;

/** Keeps a digest made now of the password someone signed in with, in place of the one checked, unless it has changed since. */
const REHASH_PASSWORD = `UPDATE users SET password_digest = ? WHERE id = ? AND password_digest = ?`;

/**
 * The same, for someone signing in with an account elsewhere that's linked to them, unless they've
 * stopped being active, recording its issuer, ?7, and the provider's session it came from, ?8, if any.
 */
const INSERT_LINKED_SESSION = `INSERT INTO sessions (id, user_id, token_digest, ip_address, user_agent, last_active_at, created_at, updated_at, identity_issuer, identity_sid)
  SELECT ?1, id, ?2, ?3, ?4, ?5, ?5, ?5, ?7, ?8 FROM users WHERE id = ?6 AND status = ${ACTIVE}`;

/** The same, for someone new who signed in with an account elsewhere, whom the same batch adds. */
const INSERT_IDENTITY_SESSION = `INSERT INTO sessions (id, user_id, token_digest, ip_address, user_agent, last_active_at, created_at, updated_at, identity_issuer, identity_sid)
  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?6, ?7, ?8)`;

/** Keeps the refresh token ?3, sealed, that a single sign-on provider gave for the account at issuer ?1 with subject ?2, to ask it again with at ?4, as a sign-in that just had its word. */
const KEEP_REFRESH_TOKEN = `UPDATE identities SET refresh_token = ?3, refresh_due_at = ?4, refresh_failing_since = NULL WHERE issuer = ?1 AND subject = ?2`;

/** What `email_links.kind` holds for an invitation, and for a link someone asked for with an address at the email domains. */
const INVITATION = "'invitation'";
const EMAIL_DOMAIN = "'email_domain'";

/** An invitation's row, with the name of who sent it. */
interface InvitationRow {
  id: string;
  email_address: string;
  invited_by: string;
  created_at: string;
  expires_at: string;
  sent_at: string | null;
  send_error: string | null;
}

/** The invitation `row` holds, as administrators see it. */
const invitationOf = (row: InvitationRow): EmailInvitation => ({
  id: row.id,
  emailAddress: row.email_address,
  invitedBy: row.invited_by,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  delivery: row.sent_at !== null ? "sent" : row.send_error !== null ? { refusal: row.send_error } : null,
});

/** The invitations no one has accepted, newest first, each with the name of who sent it last. */
const INVITATIONS = `SELECT email_links.id, email_links.email_address, users.name AS invited_by, email_links.created_at, email_links.expires_at,
    email_links.sent_at, email_links.send_error
  FROM email_links JOIN users ON users.id = email_links.invited_by WHERE email_links.kind = ${INVITATION}
  ORDER BY email_links.created_at DESC, email_links.id DESC`;

/**
 * Invites an address, or gives the invitation it has already a new link, which the old one no longer
 * joins with, from whoever sends it now, as unsent, answering its id. An address has one invitation,
 * whatever its case, and is kept as given last.
 */
const SAVE_INVITATION = `INSERT INTO email_links (id, token_digest, kind, email_address, invited_by, created_at, expires_at) VALUES (?, ?, ${INVITATION}, ?, ?, ?, ?)
  ON CONFLICT (kind, lower(email_address)) DO UPDATE SET token_digest = excluded.token_digest, email_address = excluded.email_address,
    invited_by = excluded.invited_by, created_at = excluded.created_at, expires_at = excluded.expires_at, sent_at = NULL, send_error = NULL
  RETURNING id`;

/** Gives an invitation's link ?1 a new one, ?2, which works until ?4, from ?5, as unsent, unless it's gone. */
const RENEW_INVITATION = `UPDATE email_links SET token_digest = ?2, created_at = ?3, expires_at = ?4, invited_by = ?5, sent_at = NULL, send_error = NULL
  WHERE id = ?1 AND kind = ${INVITATION} RETURNING email_address`;

/** Records what came of emailing the link with digest ?1: when it was sent, ?2, or why not, ?3, unless a newer link has taken its place. */
const RECORD_DELIVERY = `UPDATE email_links SET sent_at = ?2, send_error = ?3 WHERE token_digest = ?1`;

/**
 * Gives the address ?3 a new link to join with at the email domains, whose digest is ?2, made at ?4 and
 * working until ?5, in place of any it had. An address has one, whatever its case, kept as given last.
 */
const SAVE_EMAIL_DOMAIN_LINK = `INSERT INTO email_links (id, token_digest, kind, email_address, created_at, expires_at) VALUES (?1, ?2, ${EMAIL_DOMAIN}, ?3, ?4, ?5)
  ON CONFLICT (kind, lower(email_address)) DO UPDATE SET token_digest = excluded.token_digest, email_address = excluded.email_address,
    created_at = excluded.created_at, expires_at = excluded.expires_at`;

/**
 * Spends the links to ?1, whatever its case, as someone joins with that address, however they join: its
 * invitation, which leaves the list, and any link it was sent to join with at the email domains. Matches
 * none for no address.
 */
const SPEND_EMAIL_LINKS = `DELETE FROM email_links WHERE kind IN (${INVITATION}, ${EMAIL_DOMAIN}) AND lower(email_address) = lower(?)`;

/** Deletes the links to join with at the email domains that stopped working at ?1 or before, which nobody joined with. */
const FORGET_EXPIRED_EMAIL_DOMAIN_LINKS = `DELETE FROM email_links WHERE kind = ${EMAIL_DOMAIN} AND expires_at <= ?1`;

/** Forgets the counts of the times addresses were asked for whose hour began at ?1 or before. */
const FORGET_EMAIL_LINK_REQUESTS = `DELETE FROM email_link_requests WHERE counted_since <= ?1`;

/**
 * Counts a time the address ?1 was asked for, at ?2, answering how many it's had in the hour its count
 * is of, which starts again at ?2 once it began at ?3 or before, and when that hour began.
 */
const COUNT_EMAIL_LINK_REQUEST = `INSERT INTO email_link_requests (email_address, counted_since, count) VALUES (lower(?1), ?2, 1)
  ON CONFLICT (email_address) DO UPDATE SET
    counted_since = CASE WHEN email_link_requests.counted_since > ?3 THEN email_link_requests.counted_since ELSE excluded.counted_since END,
    count = CASE WHEN email_link_requests.counted_since > ?3 THEN email_link_requests.count + 1 ELSE 1 END
  RETURNING count, counted_since`;

/** How many times the address ?1 has been counted in the hour its count is of, if that hour began after ?2. */
const EMAIL_LINK_REQUESTS_OF = `SELECT count FROM email_link_requests WHERE email_address = lower(?1) AND counted_since > ?2`;

/** Takes back a time the address ?1 was counted in the hour that began at ?2, while its count is of that hour still. */
const UNCOUNT_EMAIL_LINK_REQUEST = `UPDATE email_link_requests SET count = count - 1 WHERE email_address = lower(?1) AND counted_since = ?2 AND count > 0`;

/**
 * A change that leaves what's stored as it was, for the batch of a lookup whose answer mustn't say, by
 * how soon it comes, whether it found anything to change: a Durable Object keeps its answers back until
 * what it wrote is stored for good, and D1 takes longer over a batch that writes, so a lookup that wrote
 * only for some addresses would answer those later. It counts a time nobody was asked for, under a name
 * no address is counted under, since they're counted in lowercase, and forgets it.
 */
const passingChange = (): Statement[] => [
  statement(`INSERT OR REPLACE INTO email_link_requests (email_address, counted_since, count) VALUES ('Nobody', '', 0)`),
  statement(`DELETE FROM email_link_requests WHERE email_address = 'Nobody'`),
];

/**
 * Keeps the code the person ?1 was emailed to reset their password, whose digest is ?2, in place of any
 * they had, for the address ?3 and the password whose digest is ?4, made at ?5 and working until ?6, and
 * not tried yet—only while they are still active with that address and password.
 */
const SAVE_PASSWORD_RESET = `INSERT INTO password_resets (user_id, code_digest, email_address, password_digest, created_at, expires_at)
  SELECT id, ?2, ?3, ?4, ?5, ?6 FROM users WHERE id = ?1 AND status = ${ACTIVE} AND email_address = ?3 AND password_digest = ?4
  ON CONFLICT (user_id) DO UPDATE SET code_digest = excluded.code_digest, email_address = excluded.email_address, password_digest = excluded.password_digest,
    created_at = excluded.created_at, expires_at = excluded.expires_at, attempts = 0`;

/** Deletes the codes to reset a password that stopped working at ?1 or before, which nobody used. */
const FORGET_EXPIRED_PASSWORD_RESETS = `DELETE FROM password_resets WHERE expires_at <= ?1`;

/**
 * The code to reset a password that works, at ?2, for the active person whose email address is exactly
 * ?1: one emailed to that address, for the password they have now, which hasn't expired.
 */
const WORKING_PASSWORD_RESET_EXACT = `user_id = (SELECT id FROM users WHERE email_address = ?1 AND status = ${ACTIVE})
  AND password_digest = (SELECT password_digest FROM users WHERE email_address = ?1) AND email_address = ?1 AND expires_at > ?2`;

/**
 * The same when no user has ?1 in its exact case, and exactly one user has it in another case
 * (`index_users_on_lower_email_address`): requires the stored address and password digest to still match.
 */
const WORKING_PASSWORD_RESET_LOWER = `NOT EXISTS (SELECT 1 FROM users WHERE email_address = ?1)
  AND (SELECT count(*) FROM users WHERE lower(email_address) = lower(?1)) = 1
  AND user_id = (SELECT id FROM users WHERE lower(email_address) = lower(?1) AND status = ${ACTIVE})
  AND password_digest = (SELECT password_digest FROM users WHERE lower(email_address) = lower(?1))
  AND email_address = (SELECT email_address FROM users WHERE lower(email_address) = lower(?1))
  AND expires_at > ?2`;

/** Counts a try of that code (exact address match), while it has been tried fewer than ?3 times, answering its digest. */
const TRY_PASSWORD_RESET_EXACT = `UPDATE password_resets SET attempts = attempts + 1 WHERE ${WORKING_PASSWORD_RESET_EXACT} AND attempts < ?3 RETURNING code_digest`;

/** Counts a try of that code (unambiguous case-insensitive match), while it has been tried fewer than ?3 times, answering its digest. */
const TRY_PASSWORD_RESET_LOWER = `UPDATE password_resets SET attempts = attempts + 1 WHERE ${WORKING_PASSWORD_RESET_LOWER} AND attempts < ?3 RETURNING code_digest`;

/** Whose that code is (exact address match), and their stored email address, if its digest is ?3. */
const PASSWORD_RESET_HOLDER_EXACT = `SELECT user_id, email_address FROM password_resets WHERE ${WORKING_PASSWORD_RESET_EXACT} AND code_digest = ?3`;

/** Whose that code is (unambiguous case-insensitive match), and their stored email address, if its digest is ?3. */
const PASSWORD_RESET_HOLDER_LOWER = `SELECT user_id, email_address FROM password_resets WHERE ${WORKING_PASSWORD_RESET_LOWER} AND code_digest = ?3`;

/**
 * Keeps the code Ember emailed the address ?1 to sign in with Memberful, whose digest is ?2, for the
 * member of the site ?3 who has it, made at ?4 and working until ?5, in place of any the address had, and
 * not tried yet. The address is kept in lowercase, so that its case keeps no code of its own.
 */
const SAVE_MEMBERFUL_CODE = `INSERT INTO memberful_codes (email_address, code_digest, site, created_at, expires_at) VALUES (lower(?1), ?2, ?3, ?4, ?5)
  ON CONFLICT (email_address) DO UPDATE SET code_digest = excluded.code_digest, site = excluded.site, created_at = excluded.created_at, expires_at = excluded.expires_at, attempts = 0`;

/** Deletes the codes to sign in with Memberful that stopped working at ?1 or before, which nobody used. */
const FORGET_EXPIRED_MEMBERFUL_CODES = `DELETE FROM memberful_codes WHERE expires_at <= ?1`;

/** Counts a try of the code that works at ?2 for the address ?1, while it has been tried fewer than ?3 times, answering its digest and its site. */
const TRY_MEMBERFUL_CODE = `UPDATE memberful_codes SET attempts = attempts + 1 WHERE email_address = lower(?1) AND expires_at > ?2 AND attempts < ?3 RETURNING code_digest, site`;

/** Spends that code, if its digest is ?3, answering it if it did. */
const SPEND_MEMBERFUL_CODE = `DELETE FROM memberful_codes WHERE email_address = lower(?1) AND expires_at > ?2 AND code_digest = ?3 RETURNING code_digest`;

/** The active person whose email address is exactly ?, and their password's digest, unless they have no password. */
const PASSWORD_FOR = `SELECT id, password_digest FROM users WHERE email_address = ? AND status = ${ACTIVE} AND password_digest <> ''`;

/** Whoever has exactly the email address ?, whatever their status, for unambiguous password-reset resolution. */
const RESET_TARGET_EXACT = `SELECT id, email_address, password_digest, status, role FROM users WHERE email_address = ?1`;

/** Up to two rows matching ?1 in any case through `index_users_on_lower_email_address`, to confirm unambiguity. */
const RESET_TARGET_LOWER = `SELECT id, email_address, password_digest, status, role FROM users WHERE lower(email_address) = lower(?1) LIMIT 2`;

/** The issuers of external identities linked to a user, via `index_identities_on_user_id_and_issuer`. */
const IDENTITY_ISSUERS = `SELECT issuer FROM identities WHERE user_id = ?`;

interface PasswordRow {
  id: UserId;
  password_digest: string;
}

interface ResetTargetRow {
  id: UserId;
  email_address: string | null;
  password_digest: string | null;
  status: number;
  role: number;
}

/** Who a password reset request resolved to unambiguously: an active human with a password, or one without. */
export type PasswordResetTarget =
  | { kind: "password"; userId: UserId; emailAddress: string; passwordDigest: string }
  | { kind: "passwordless"; userId: UserId; emailAddress: string };

/** The person `PASSWORD_FOR` found, if anyone. */
const passwordIn = ([row]: PasswordRow[]) => (row ? { userId: row.id, passwordDigest: row.password_digest } : null);

/** The lowercase email addresses, among those in ?1, a JSON array, that someone has whatever their case. */
const TAKEN_EMAIL_ADDRESSES = `SELECT lower(email_address) AS email_address FROM users WHERE lower(email_address) IN (SELECT lower(value) FROM json_each(?1))`;

/**
 * The people the accounts at issuer ?1 with the subjects ?2, a JSON array, are linked to, with when each
 * account's membership was last read, and whether another account of theirs lets them in as last read:
 * one at the issuers ?3, a JSON array, or at the issuers ?4 while it keeps a refresh token (`OtherWays`).
 */
const LINKED_PEOPLE = `SELECT identities.subject, users.id, users.status, NOT ${NEEDS_NO_MEMBERSHIP} AS membership_needed, identities.checked_at,
    EXISTS (SELECT 1 FROM identities AS other WHERE other.user_id = users.id AND other.issuer <> identities.issuer AND other.lapsed = 0
      AND (other.issuer IN (SELECT value FROM json_each(?3)) OR (other.refresh_token IS NOT NULL AND other.issuer IN (SELECT value FROM json_each(?4))))) AS otherwise_let_in
  FROM identities JOIN users ON users.id = identities.user_id WHERE identities.issuer = ?1 AND identities.subject IN (SELECT value FROM json_each(?2))`;

/**
 * Whether the membership of the person a linked account signs in as counts: a member's does, while
 * they're active, or suspended for its lapsing, unless they joined with an invitation. Administrators,
 * and the people they invited, are let in whatever their membership, and someone removed or banned
 * stays so.
 */
const MEMBERSHIP_COUNTS = `users.role = ${MEMBER} AND users.invited_by IS NULL AND users.status IN (${ACTIVE}, ${SUSPENDED})`;

/**
 * Queues checking the membership of the account at issuer ?1 with subject ?2, due at ?3, if its member's
 * counts, as a webhook about it came then. One queued already is due then too, unless it's due sooner, and
 * is checked again if it was asked about before then.
 */
const QUEUE_MEMBERSHIP_CHECK = `INSERT INTO membership_checks (issuer, subject, queued_at, due_at)
  SELECT identities.issuer, identities.subject, ?3, ?3 FROM identities JOIN users ON users.id = identities.user_id
  WHERE identities.issuer = ?1 AND identities.subject = ?2 AND ${MEMBERSHIP_COUNTS}
  ON CONFLICT (issuer, subject) DO UPDATE SET queued_at = excluded.queued_at, due_at = min(due_at, excluded.due_at)`;

/**
 * Queues checking the membership of every account at issuer ?1 whose member's counts, due at ?2, if the
 * site's catch-up is due by then. A check queued already stays as it is, so one Memberful has failed to
 * answer still waits its turn.
 */
const QUEUE_MEMBERSHIP_CATCH_UP = `INSERT INTO membership_checks (issuer, subject, queued_at, due_at)
  SELECT identities.issuer, identities.subject, ?2, ?2 FROM identities JOIN users ON users.id = identities.user_id
  WHERE identities.issuer = ?1 AND ${MEMBERSHIP_COUNTS} AND EXISTS (SELECT 1 FROM membership_catch_ups WHERE issuer = ?1 AND due_at <= ?2)
  ON CONFLICT DO NOTHING`;

/** Whether anyone here is linked to an account at issuer ?1, without whom a catch-up has nobody to check. */
const ANYONE_LINKED = `EXISTS (SELECT 1 FROM identities WHERE issuer = ?1)`;

/** Makes the catch-up at issuer ?1 due at ?2, unless it's due sooner, while anyone is linked to an account there. */
const SCHEDULE_MEMBERSHIP_CATCH_UP = `INSERT INTO membership_catch_ups (issuer, due_at) SELECT ?1, ?2 WHERE ${ANYONE_LINKED}
  ON CONFLICT (issuer) DO UPDATE SET due_at = min(due_at, excluded.due_at)`;

/** Makes the catch-up at issuer ?1 due at ?2, unless one is due already, however much later, while anyone is linked to an account there. */
const START_MEMBERSHIP_CATCH_UP = `INSERT INTO membership_catch_ups (issuer, due_at) SELECT ?1, ?2 WHERE ${ANYONE_LINKED} ON CONFLICT (issuer) DO NOTHING`;

/**
 * Records that the memberships of the accounts at issuer ?1 with the subjects ?2, a JSON array, were read
 * at ?3, lapsed if ?4 is 1, unless they were since. A read at the same moment as one before, as linking an
 * account records its first, is recorded too.
 */
const STAMP_MEMBERSHIPS = `UPDATE identities SET checked_at = ?3, lapsed = ?4 WHERE issuer = ?1 AND subject IN (SELECT value FROM json_each(?2)) AND checked_at <= ?3`;

/** Whom an account elsewhere can be connected to: someone active, neither a guest nor a bot. */
const CONNECTABLE = `users.status = ${ACTIVE} AND users.guest = 0 AND users.role <> ${BOT}`;

/**
 * Keeps the state digest ?1, started at ?2, for connecting the account of person ?3 to one at issuer ?5,
 * if they can connect one, their password's digest is still ?4, or "" without one, as it was checked, and
 * they aren't connected to an account there already. It keeps that digest too, which connecting needs to
 * be theirs still.
 */
const START_CONNECTION = `INSERT INTO pending_identities (state_digest, user_id, password_digest, created_at)
  SELECT ?1, id, ?4, ?2 FROM users WHERE id = ?3 AND ${CONNECTABLE} AND coalesce(password_digest, '') = ?4
    AND NOT EXISTS (SELECT 1 FROM identities WHERE identities.user_id = users.id AND identities.issuer = ?5)
  RETURNING user_id`;

/** Whether the person ?1 can have an account elsewhere connected, whether they need a membership, and the subject of theirs at issuer ?2, if they have one. */
const CONNECTING_PERSON = `SELECT NOT ${NEEDS_NO_MEMBERSHIP} AS membership_needed,
    (SELECT subject FROM identities WHERE identities.user_id = users.id AND identities.issuer = ?2) AS subject
  FROM users WHERE id = ?1 AND ${CONNECTABLE}`;

/**
 * Links the account at issuer ?1 with subject ?2, its membership read at ?3, lapsed ?9, named ?7 with the
 * email address ?8, which signs in by ?10, to person ?5 at ?4, if they can have one connected and their
 * password's digest is still ?6, or "" without one, as it was when they started connecting it.
 */
const CONNECT_IDENTITY = `INSERT INTO identities (issuer, subject, user_id, checked_at, created_at, updated_at, name, email_address, lapsed, via)
  SELECT ?1, ?2, id, ?3, ?4, ?4, ?7, ?8, ?9, ?10 FROM users WHERE id = ?5 AND ${CONNECTABLE} AND coalesce(password_digest, '') = ?6
  RETURNING user_id`;

/**
 * Keeps the code Ember emailed the address ?3 for the person ?1 to connect the Memberful account that has
 * it, at the site ?5, whose digest is ?4, made at ?6 and working until ?7, in place of any they had, and
 * not tried yet, if they can connect one and their password's digest is still ?2, or "" without one, as it
 * was checked. The address is kept in lowercase, as a code to sign in with's is.
 */
const SAVE_MEMBERFUL_CONNECTION_CODE = `INSERT INTO memberful_connection_codes (user_id, password_digest, email_address, code_digest, site, created_at, expires_at)
  SELECT id, ?2, lower(?3), ?4, ?5, ?6, ?7 FROM users WHERE id = ?1 AND ${CONNECTABLE} AND coalesce(password_digest, '') = ?2
  ON CONFLICT (user_id) DO UPDATE SET password_digest = excluded.password_digest, email_address = excluded.email_address, code_digest = excluded.code_digest,
    site = excluded.site, created_at = excluded.created_at, expires_at = excluded.expires_at, attempts = 0`;

/** Deletes the codes to connect a Memberful account that stopped working at ?1 or before, which nobody used. */
const FORGET_EXPIRED_MEMBERFUL_CONNECTION_CODES = `DELETE FROM memberful_connection_codes WHERE expires_at <= ?1`;

/**
 * Counts a try of the code that works at ?3 for the person ?1 to connect the Memberful account with the
 * address ?2, while it has been tried fewer than ?4 times, answering its digest, its site, and the
 * password it goes with.
 */
const TRY_MEMBERFUL_CONNECTION_CODE = `UPDATE memberful_connection_codes SET attempts = attempts + 1
  WHERE user_id = ?1 AND email_address = lower(?2) AND expires_at > ?3 AND attempts < ?4 RETURNING code_digest, site, password_digest`;

/** Spends the person ?1's code to connect a Memberful account, while it works at ?2, if its digest is ?3, answering it if it did. */
const SPEND_MEMBERFUL_CONNECTION_CODE = `DELETE FROM memberful_connection_codes WHERE user_id = ?1 AND expires_at > ?2 AND code_digest = ?3 RETURNING code_digest`;

/**
 * Links the account at issuer ?1 with subject ?2, signed in with by way of ?8, its membership read at ?3,
 * named ?5 with the email address ?6, at ?4, to whoever here has the address ?7, whatever its case, if
 * only one person does, and they can have one connected and aren't connected to another account there:
 * what signing in for the first time does with an address the single sign-on provider verified, while
 * it's set to, or one a code Ember emailed proved the Memberful member's. Only someone who proved the
 * address is theirs here too, by joining with a link emailed to it, and hasn't changed it since, is
 * linked by it, so that nobody can claim a colleague's address ahead of them, and never an
 * administrator, who connects one from their profile, with their password.
 */
const LINK_VERIFIED_EMAIL = `INSERT INTO identities (issuer, subject, user_id, checked_at, created_at, updated_at, name, email_address, via)
  SELECT ?1, ?2, users.id, ?3, ?4, ?4, ?5, ?6, ?8 FROM users WHERE lower(users.email_address) = lower(?7) AND ${CONNECTABLE}
    AND users.email_verified_at IS NOT NULL AND users.role <> ${ADMINISTRATOR}
    AND (SELECT count(*) FROM users AS same WHERE lower(same.email_address) = lower(?7)) = 1
    AND NOT EXISTS (SELECT 1 FROM identities WHERE identities.user_id = users.id AND identities.issuer = ?1)
  RETURNING user_id`;

/** Keeps what the account at issuer ?1 with subject ?2 says of itself now, its name ?3 and email address ?4, recording when, ?5, if either has changed. */
const REFRESH_IDENTITY = `UPDATE identities SET name = ?3, email_address = ?4, updated_at = ?5
  WHERE issuer = ?1 AND subject = ?2 AND (name IS NOT ?3 OR email_address IS NOT ?4)`;

/**
 * Unlinks every account elsewhere from person ?1 as a reset replaces the password they have, which
 * connected each, so that a new password, as a reset gives someone whose account was taken over, ends
 * every other way in. Someone without one, as people who signed in with Memberful are, keeps theirs
 * as they set a first password, and so does someone without an email address, who'd have nothing to
 * sign in with once unlinked, since signing in with a password takes one (a reset finds them by it).
 * Before the statement that gives them the new one.
 */
const UNLINK_ON_RESET = `DELETE FROM identities WHERE user_id = ?1
  AND EXISTS (SELECT 1 FROM users WHERE id = ?1 AND coalesce(password_digest, '') <> '' AND coalesce(email_address, '') <> '')`;

/** The same as their profile saves a new password, with ?2 as their email address from then on, or none, as the save gives it. */
const UNLINK_ON_NEW_PASSWORD = `DELETE FROM identities WHERE user_id = ?1 AND coalesce(?2, '') <> ''
  AND EXISTS (SELECT 1 FROM users WHERE id = ?1 AND coalesce(password_digest, '') <> '')`;

/**
 * Whether person ?1 is linked to an account at issuer ?2 and has the password whose digest is ?3, as the
 * Worker checked it, and an email address to sign in with it by: what each of a disconnection's
 * statements checks, so that a password or email address changed meanwhile, or an account disconnected
 * already, changes nothing.
 */
const DISCONNECTING = `EXISTS (SELECT 1 FROM identities JOIN users ON users.id = identities.user_id
  WHERE identities.user_id = ?1 AND identities.issuer = ?2 AND users.password_digest = ?3 AND coalesce(users.email_address, '') <> '')`;

/**
 * The sessions a back-channel logout ends, of those signed in with an account at issuer ?1 and started by
 * ?4: those that came from the provider's session ?2, those of whoever the account with subject ?3 is
 * linked to, or those that are both, each a query of its own, since SQLite can't use an index through
 * `? IS NULL OR`. Each names all four, so that each binds the same values.
 */
const LOGGED_OUT_BY_SID = `sessions.identity_issuer = ?1 AND sessions.identity_sid = ?2 AND ?3 IS NULL AND sessions.created_at <= ?4`;
const LOGGED_OUT_BY_SUBJECT = `sessions.identity_issuer = ?1 AND ?2 IS NULL AND sessions.created_at <= ?4
  AND sessions.user_id IN (SELECT user_id FROM identities WHERE issuer = ?1 AND subject = ?3)`;
const LOGGED_OUT_BY_BOTH = `sessions.identity_issuer = ?1 AND sessions.identity_sid = ?2 AND sessions.created_at <= ?4
  AND sessions.user_id IN (SELECT user_id FROM identities WHERE issuer = ?1 AND subject = ?3)`;

/**
 * The sessions started by ?4 of whoever the account at issuer ?1 with subject ?3 is linked to that it signed
 * in, as `LOGGED_OUT_BY_SUBJECT`'s, and, should they need a membership, every other one of theirs however
 * they signed in, as a provider that no longer vouches for the account ends while it's the only way in
 * (`LoggedOut.everywhere`). Someone who needs none can sign in again with their password.
 */
const LOGGED_OUT_EVERYWHERE = `?2 IS NULL AND sessions.created_at <= ?4 AND sessions.user_id IN (SELECT user_id FROM identities WHERE issuer = ?1 AND subject = ?3)
  AND (sessions.identity_issuer = ?1 OR NOT EXISTS (SELECT 1 FROM users WHERE users.id = sessions.user_id AND ${NEEDS_NO_MEMBERSHIP}))`;

/** Which of those `loggedOut` names. */
const loggedOutBy = ({ subject, sid, everywhere }: LoggedOut) =>
  subject === null ? LOGGED_OUT_BY_SID : sid === null ? (everywhere ? LOGGED_OUT_EVERYWHERE : LOGGED_OUT_BY_SUBJECT) : LOGGED_OUT_BY_BOTH;

/** The statements that end the sessions `loggedOut` (one of the four above) names, queuing their sockets' revocations with prefix ?5, code ?6, due at ?7. */
const loggingOut = (loggedOut: string) => ({
  queue: `INSERT INTO pending_revocations (room_id, tag, code, due_at)
    SELECT memberships.room_id, ?5 || sessions.id, ?6, ?7 FROM sessions JOIN memberships ON memberships.user_id = sessions.user_id
    WHERE ${loggedOut} RETURNING id`,
  // Someone left with no session anywhere has no browser that should hear their pushes.
  forgetPushes: `DELETE FROM push_subscriptions WHERE user_id IN (SELECT sessions.user_id FROM sessions WHERE ${loggedOut})
    AND NOT EXISTS (SELECT 1 FROM sessions AS kept WHERE kept.user_id = push_subscriptions.user_id
      AND kept.id NOT IN (SELECT sessions.id FROM sessions WHERE ${loggedOut}))`,
  end: `DELETE FROM sessions WHERE ${loggedOut} RETURNING id, user_id`,
});

/** Queues revoking the sockets of every session of person ?1 but ?7, in every room they're in, while `DISCONNECTING`, as `QUEUE_OTHER_SESSION_REVOCATIONS` does. */
const QUEUE_DISCONNECTED_SESSION_REVOCATIONS = `INSERT INTO pending_revocations (room_id, tag, code, due_at)
  SELECT memberships.room_id, ?4 || sessions.id, ?5, ?6 FROM sessions JOIN memberships ON memberships.user_id = sessions.user_id
  WHERE sessions.user_id = ?1 AND sessions.id <> ?7 AND ${DISCONNECTING} RETURNING id`;

/** Unlinks the account at issuer ?2 from person ?1, while their password's digest is ?3 and they have an email address, answering its subject. */
const DISCONNECT_IDENTITY = `DELETE FROM identities WHERE user_id = ?1 AND issuer = ?2
  AND EXISTS (SELECT 1 FROM users WHERE id = ?1 AND password_digest = ?3 AND coalesce(email_address, '') <> '') RETURNING subject`;

/**
 * The same, for someone signing in with a sign-in link, unless they're no longer active, or are a guest
 * while ?7 says guests can't stay signed in, or the session ?8 names, which showed the link at ?9, has
 * ended, has ended the links it showed until after then (`EndedByPassword`), is a guest's while ?7 says
 * that, or is neither theirs nor an active administrator's.
 */
const INSERT_TRANSFERRED_SESSION = `INSERT INTO sessions (id, user_id, token_digest, ip_address, user_agent, last_active_at, created_at, updated_at)
  SELECT ?1, id, ?2, ?3, ?4, ?5, ?5, ?5 FROM users WHERE id = ?6 AND status = ${ACTIVE} AND (guest = 0 OR ?7 = 1)
    AND EXISTS (SELECT 1 FROM sessions AS showing JOIN users AS shower ON shower.id = showing.user_id
      WHERE showing.id = ?8 AND showing.transfers_since <= ?9 AND shower.status = ${ACTIVE} AND (shower.guest = 0 OR ?7 = 1)
        AND (shower.id = users.id OR shower.role = ${ADMINISTRATOR}))`;

/** The session a token's digest names, if its person is still active. */
const SESSION = `SELECT sessions.id AS session_id, sessions.last_active_at, users.id AS user_id, users.name,
    users.role = ${ADMINISTRATOR} AS administrator, users.guest, users.theme
  FROM sessions JOIN users ON users.id = sessions.user_id
  WHERE sessions.token_digest = ? AND users.status = ${ACTIVE}`;

/** Someone as `DIRECTORY_COLUMNS` reads them. */
interface DirectoryRow {
  id: UserId;
  name: string;
  username: string | null;
  bio: string | null;
  website: string | null;
  role: number;
  status: number;
  updated_at: string;
  avatar_invert_dark: number;
  agent: number;
  agent_access: string | null;
  notifications_paused_until: string | null;
}

/** The columns that say what avatar someone has uploaded (migrations/0032_avatars.sql). */
interface AvatarColumns {
  avatar_key: string | null;
  avatar_variant: string | null;
}

const avatarOf = (row: AvatarColumns): StoredPicture | null => (row.avatar_key === null ? null : { key: row.avatar_key, variant: row.avatar_variant });

/** What takes the reservation of `picture`'s key, if there is one, in the batch that gives someone or the workspace it. */
const keeping = (picture: StoredPicture | null): Statement[] => (picture ? [statement(KEEP_PICTURE, picture.key)] : []);

/**
 * What gives `userId` `avatar`, or none, recording when, and queues R2 deleting the one they had,
 * `previous`, at `dueAt`. Removing an avatar always clears dark-mode inversion; replacing one sets it
 * when `invertDark` is given.
 */
const avatarChange = (userId: UserId, avatar: StoredPicture | null, previous: string | null, now: string, dueAt: number, invertDark?: boolean): Statement[] => [
  avatar === null
    ? statement(REMOVE_AVATAR, now, userId)
    : invertDark !== undefined
      ? statement(CHANGE_AVATAR_WITH_INVERT, avatar.key, avatar.variant, invertDark ? 1 : 0, now, userId)
      : statement(CHANGE_AVATAR, avatar.key, avatar.variant, now, userId),
  ...keeping(avatar),
  ...(previous ? [statement(QUEUE_PICTURE_DELETION, previous, dueAt)] : []),
];

/**
 * What puts agent `agentId` in every open room, with null, or in just the open rooms `rooms` names,
 * taking it out of the others, and records which it's in.
 */
const roomsChange = (agentId: UserId, rooms: RoomId[] | null, now: string): Statement[] =>
  rooms === null
    ? [statement(`UPDATE agents SET every_open_room = 1 WHERE user_id = ?`, agentId), statement(GRANT_OPEN_ROOMS_TO_USER, agentId, now, now)]
    : [
        statement(`UPDATE agents SET every_open_room = 0 WHERE user_id = ?`, agentId),
        statement(LEAVE_UNPICKED_ROOMS, agentId, JSON.stringify(rooms)),
        statement(GRANT_PICKED_ROOMS, agentId, JSON.stringify(rooms), now),
      ];

/**
 * What puts chat bot `botId` in every open room, with null, or in just the open rooms `rooms` names,
 * taking it out of the others, and records which, as `roomsChange` does an agent.
 */
const botRoomsChange = (botId: UserId, rooms: RoomId[] | null, now: string): Statement[] =>
  rooms === null
    ? [statement(`UPDATE users SET rooms_picked = NULL WHERE id = ?`, botId), statement(GRANT_OPEN_ROOMS_TO_USER, botId, now, now)]
    : [
        statement(`UPDATE users SET rooms_picked = 1 WHERE id = ?`, botId),
        statement(LEAVE_UNPICKED_ROOMS, botId, JSON.stringify(rooms)),
        statement(GRANT_PICKED_ROOMS, botId, JSON.stringify(rooms), now),
      ];

/**
 * What takes agent `agentId` out of every room but its DMs, the private rooms it was put in too, as one
 * only administrators' direct messages reach is in none, and records that it's in none.
 */
const leaveEveryRoom = (agentId: UserId): Statement[] => [
  statement(`UPDATE agents SET every_open_room = 0 WHERE user_id = ?`, agentId),
  statement(LEAVE_SHARED_ROOMS, agentId),
];

/** Whom an agent is kept for, as its user keeps it, `kept`: nobody for null, as for anyone who isn't one, or for what can't be, as nothing Ember writes is. */
const keptForIn = (kept: string | null): KeptFor | null => (kept === "admins" || kept === "admin-dms" ? kept : null);

/** Whom an agent `access` says who can ask is kept for, as its user keeps it: nobody when everyone can. */
const keptForOf = (access: AgentAccess): KeptFor | null => (access === "everyone" ? null : access);

const directoryEntry = (row: DirectoryRow): DirectoryEntry => ({
  id: row.id,
  name: row.name,
  username: row.username,
  bio: row.bio,
  website: row.website,
  role: ROLES[row.role] ?? "member",
  status: STATUSES[row.status] ?? "active",
  updatedAt: row.updated_at,
  avatarInvertDark: row.avatar_invert_dark === 1,
  agent: row.agent === 1,
  keptFor: keptForIn(row.agent_access),
  pausedUntil: row.notifications_paused_until,
});

interface BotRow extends DirectoryRow {
  bot_token: string | null;
}

const storedBot = (row: BotRow, rooms: BotRoom[]): StoredBot => ({ ...directoryEntry(row), token: row.bot_token, rooms });

/** An agent as the AI assistant tab lists it, as `AGENTS` reads it. */
interface AgentRow extends DirectoryRow {
  description: string;
  model: string;
  model_name: string;
  web_tools: string | null;
  every_open_room: number;
}

/** An agent as its page shows it, as `AGENT` reads it. */
interface AgentSettingsRow extends AgentRow, AvatarColumns {
  instructions: string;
  prompt_template: string | null;
  format: string;
  thinking_levels: string | null;
  thinking: string;
  answer_length: string;
  changed_by: UserId;
  changed_by_name: string;
  changed_at: string;
}

/** An agent as `AgentRow` has it, kept to `rooms` unless it's in every open room. */
const storedAgent = (row: AgentRow, rooms: AgentRoom[]): StoredAgent => ({
  ...directoryEntry(row),
  description: row.description,
  model: row.model,
  modelName: row.model_name,
  webTools: webToolsIn(row.web_tools),
  access: keptForIn(row.agent_access) ?? "everyone",
  rooms: row.every_open_room === 1 ? null : rooms,
});

/** The format an agent's model is asked in, as the agents table keeps it, `kept`, or Chat Completions for what can't be one. */
const agentsFormatIn = (kept: string): ModelFormat => (isModelFormat(kept) ? kept : "chat");

/**
 * How an agent answers, as the agents table keeps it: its instructions and what Ember adds around them,
 * its model's format and the levels of thinking it takes, its levels and what it may do on the web.
 */
type AnsweringColumns = Pick<AgentSettingsRow, "instructions" | "prompt_template" | "format" | "thinking_levels" | "thinking" | "answer_length" | "web_tools">;

/** How an agent answers, as `row` keeps it. What can't be a format or a level, as nothing Ember writes is, reads as where @ember's start, and as untested levels of thinking. */
const answeringOf = (row: AnsweringColumns): Pick<AgentSetup, "instructions" | "promptTemplate" | "format" | "thinkingLevels" | "levels" | "webTools"> => ({
  instructions: row.instructions,
  promptTemplate: row.prompt_template,
  format: agentsFormatIn(row.format),
  thinkingLevels: row.thinking_levels === null ? null : (thinkingLevelsIn(JSON.parse(row.thinking_levels)) ?? null),
  levels: { thinking: levelIn(THINKING_LEVELS, row.thinking) ?? DEFAULT_LEVELS.thinking, length: levelIn(ANSWER_LENGTHS, row.answer_length) ?? DEFAULT_LEVELS.length },
  webTools: webToolsIn(row.web_tools),
});

/** An agent as `AgentSettingsRow` has it, kept to `rooms` unless it's in every open room. */
const storedAgentSettings = (row: AgentSettingsRow, rooms: AgentRoom[]): StoredAgentSettings => ({
  ...storedAgent(row, rooms),
  ...answeringOf(row),
  avatar: avatarOf(row),
  changedBy: { id: row.changed_by, name: row.changed_by_name },
  changedAt: row.changed_at,
});

/** The tools for the web a JSON list `kept` names, as the agents table keeps them, or none for null. */
function webToolsIn(kept: string | null): WebTool[] {
  const listed: unknown = kept === null ? [] : JSON.parse(kept);
  return WEB_TOOLS.filter((tool) => Array.isArray(listed) && listed.includes(tool));
}

/** An agent's setup's columns, as `INSERT_AGENT` and `CHANGE_AGENT` take them, in order. */
const agentColumns = ({ description, instructions, model, modelName, format, levels, webTools, promptTemplate, thinkingLevels }: AgentSetup) =>
  [
    description,
    instructions,
    model,
    modelName,
    format,
    levels.thinking,
    levels.length,
    webTools.length > 0 ? JSON.stringify(webTools) : null,
    promptTemplate,
    thinkingLevels && JSON.stringify(thinkingLevels),
  ] as const;

/** Whether a value is `present?`: not null, false, blank, or empty. */
function isPresent(value: unknown): boolean {
  if (value === null || value === false || value === undefined) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (Array.isArray(value)) return value.length > 0;
  return typeof value !== "object" || Object.keys(value).length > 0;
}

/** The account's settings, as stored, or null when they don't parse as a JSON object. */
function storedSettings(settings: string | null): Record<string, unknown> | null {
  let stored: unknown;
  try {
    stored = JSON.parse(settings ?? "{}");
  } catch {
    return null;
  }
  return typeof stored === "object" && stored !== null && !Array.isArray(stored) ? (stored as Record<string, unknown>) : null;
}

/**
 * Whether the account's settings hide the translation buttons: hidden until the setting is stored, even
 * for an existing account, then only while it's present, so a stored false or blank shows them. Settings
 * that don't parse hide them.
 */
function hidesTranslationButtons(settings: Record<string, unknown> | null): boolean {
  const hide = settings ? settings.hide_translation_buttons : true;
  return hide === undefined || isPresent(hide);
}

/**
 * Whether the account's settings let only administrators create rooms: only while the setting is
 * present.
 */
const restrictsRoomCreation = (settings: Record<string, unknown> | null) => isPresent(settings?.restrict_room_creation_to_administrators);

/**
 * Whether the account's settings let only administrators use @channel and @here: only while the setting
 * is present, as for creating rooms.
 */
const restrictsChannelMentions = (settings: Record<string, unknown> | null) => isPresent(settings?.restrict_channel_mentions_to_administrators);

/** Whether the account's settings let only administrators use @everyone: only while the setting is present. */
const restrictsEveryoneMention = (settings: Record<string, unknown> | null) => isPresent(settings?.restrict_everyone_mention_to_administrators);

/**
 * Whether the account's settings have a message whose special mention would notify a room of six or
 * more ask its writer first: until the setting is stored, then only while it's present, as for hiding
 * the translation buttons. Settings that don't parse ask.
 */
function warnsBeforeNotifying(settings: Record<string, unknown> | null): boolean {
  const warn = settings ? settings.warn_before_notifying : true;
  return warn === undefined || isPresent(warn);
}

/**
 * Whether the account's settings have every room show who joins it: until the setting is stored, then
 * only while it's present, as for the question before notifying a room. Settings that don't parse show it.
 */
function showsJoinMessages(settings: Record<string, unknown> | null): boolean {
  const show = settings ? settings.join_messages : true;
  return show === undefined || isPresent(show);
}

/** The account's tagline, which its settings keep as `tagline`, or empty while it has none. */
const taglineIn = (settings: Record<string, unknown> | null) => (typeof settings?.tagline === "string" ? settings.tagline : "");

/** The account's custom domain, which its settings keep as `custom_domain`, or null while it has none. */
const customDomainIn = (settings: Record<string, unknown> | null) => (typeof settings?.custom_domain === "string" ? settings.custom_domain : null);

/** Where a deploy puts Ember, which the account's settings keep as `deployed_address`, or null until a page there told it. */
const deployedAddressIn = (settings: Record<string, unknown> | null) =>
  typeof settings?.deployed_address === "string" && isHost(settings.deployed_address) ? settings.deployed_address : null;

/** The custom domains Ember has moved away from, newest first, which the account's settings keep as `other_addresses`. */
function otherAddressesIn(settings: Record<string, unknown> | null): string[] {
  const kept = settings?.other_addresses;
  if (!Array.isArray(kept)) return [];
  return [...new Set(kept.filter((address: unknown): address is string => typeof address === "string" && isHost(address)))].slice(0, MAX_OTHER_ADDRESSES);
}

/** The address Ember's email comes from, which the account's settings keep as `email_from`, as `mailboxText` writes it, or null while it has none. */
function emailFromIn(settings: Record<string, unknown> | null): string | null {
  const mailbox = typeof settings?.email_from === "string" ? mailboxOf(settings.email_from) : null;
  return mailbox && mailboxText(mailbox);
}

/** The Resend API key an administrator gave Ember, sealed, which the account's settings keep as `resend_api_key`, or null while it has none. */
const resendApiKeyIn = (settings: Record<string, unknown> | null) => (typeof settings?.resend_api_key === "string" ? settings.resend_api_key : null);

/**
 * The keys of the Turnstile widget an administrator gave Ember, which the account's settings keep as
 * `turnstile_keys`, both together, `{ site_key, secret_key }`, the secret key sealed, or null while it
 * has none.
 */
function turnstileKeysIn(settings: Record<string, unknown> | null): SavedTurnstileKeys | null {
  const kept = settings?.turnstile_keys;
  if (typeof kept !== "object" || kept === null) return null;
  const { site_key: siteKey, secret_key: sealedSecretKey } = kept as Record<string, unknown>;
  return typeof siteKey === "string" && typeof sealedSecretKey === "string" ? { siteKey, sealedSecretKey } : null;
}

/**
 * The Memberful site and keys an administrator gave Ember, which the account's settings keep as
 * `memberful_keys`, `{ site, client_id, secrets }`, the secrets sealed together, or null while it has
 * none.
 */
function memberfulKeysIn(settings: Record<string, unknown> | null): SavedMemberfulKeys | null {
  const kept = settings?.memberful_keys;
  if (typeof kept !== "object" || kept === null) return null;
  const { site, client_id: clientId, secrets: sealedSecrets } = kept as Record<string, unknown>;
  return typeof site === "string" && typeof clientId === "string" && typeof sealedSecrets === "string" ? { site, clientId, sealedSecrets } : null;
}

/**
 * The single sign-on provider, which the account's settings keep as `sso`, `{ issuer, client_id,
 * client_secret, name, scopes, groups_claim, allowed_groups, links_verified_emails }`, the secret sealed,
 * or null while there's none.
 */
function ssoIn(settings: Record<string, unknown> | null): SavedSso | null {
  const kept = settings?.sso;
  if (typeof kept !== "object" || kept === null) return null;
  const { issuer, client_id, client_secret, name, scopes, groups_claim, allowed_groups, links_verified_emails } = kept as Record<string, unknown>;
  const textOrNull = (value: unknown) => (typeof value === "string" ? value : null);
  const texts = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
  return {
    issuer: textOrNull(issuer),
    clientId: textOrNull(client_id),
    sealedClientSecret: textOrNull(client_secret),
    name: typeof name === "string" && name !== "" ? name : DEFAULT_SSO_NAME,
    scopes: texts(scopes),
    groupsClaim: typeof groups_claim === "string" && groups_claim !== "" ? groups_claim : DEFAULT_GROUPS_CLAIM,
    allowedGroups: texts(allowed_groups),
    linksVerifiedEmails: links_verified_emails === true,
  };
}

/** The same, as the account's settings keep it. */
const storedSso = (sso: SavedSso | null) =>
  sso && {
    issuer: sso.issuer,
    client_id: sso.clientId,
    client_secret: sso.sealedClientSecret,
    name: sso.name,
    scopes: sso.scopes,
    groups_claim: sso.groupsClaim,
    allowed_groups: sso.allowedGroups,
    links_verified_emails: sso.linksVerifiedEmails,
  };

/**
 * The Realtime SFU app hangs run through, which the account's settings keep as `huddles`,
 * `{ app_id, app_secret }`, the secret sealed, or null while hangs are off. The TURN key their relay
 * goes by is kept with it, as `relay`, so that turning hangs off forgets both.
 */
function huddlesIn(settings: Record<string, unknown> | null): SavedHangs | null {
  const kept = settings?.huddles;
  if (typeof kept !== "object" || kept === null) return null;
  const { app_id: appId, app_secret: sealedAppSecret, relay } = kept as Record<string, unknown>;
  return typeof appId === "string" && typeof sealedAppSecret === "string" ? { appId, sealedAppSecret, relay: relayIn(relay) } : null;
}

/** The TURN key hangs' relay goes by, as `huddles` keeps it, `{ key_id, api_token }`, the token sealed, or null without one. */
function relayIn(kept: unknown): SavedRelay | null {
  if (typeof kept !== "object" || kept === null) return null;
  const { key_id: keyId, api_token: sealedApiToken } = kept as Record<string, unknown>;
  return typeof keyId === "string" && typeof sealedApiToken === "string" ? { keyId, sealedApiToken } : null;
}

/** `huddles` as the account's settings keep them. */
const storedHangs = ({ appId, sealedAppSecret, relay }: SavedHangs) => ({
  app_id: appId,
  app_secret: sealedAppSecret,
  ...(relay && { relay: { key_id: relay.keyId, api_token: relay.sealedApiToken } }),
});

/** Whether the account's settings let cameras go on in hangs, which they keep as `huddle_cameras`: unless that's stored as false, as the Cameras switch stores it. */
const showsHangCameras = (settings: Record<string, unknown> | null) => settings?.huddle_cameras !== false;

/** Whether they let screens be shared in hangs, which they keep as `huddle_screens`: unless that's stored as false, as the Screen sharing switch stores it. */
const sharesHangScreens = (settings: Record<string, unknown> | null) => settings?.huddle_screens !== false;

/**
 * The theme they give everyone who hasn't chosen their own, which they keep as `ember_theme` once an
 * administrator chooses it: Ember's until then, as for an account set up before Ember had themes, or
 * one whose theme Ember no longer has.
 */
const themeIn = (settings: Record<string, unknown> | null): ThemeName => (isThemeName(settings?.ember_theme) ? settings.ember_theme : DEFAULT_THEME);

/** How sharp they have hangs' video, which they keep as `huddle_video`: hangs' own quality until Video quality stores one. */
const hangVideoIn = (settings: Record<string, unknown> | null): HangVideoQuality => (isHangVideoQuality(settings?.huddle_video) ? settings.huddle_video : DEFAULT_HANG_VIDEO);

/**
 * How Ember AI asks AI Gateway, which the account's settings keep as `assistant`, `{ account_id,
 * api_token, model, format, models, web_tools, web_tools_asked_at, provider_endpoints_tried_at }`, the
 * API token sealed, or null while it's off. Its models are `[{ id, name, format, thinking_levels }]`, which Ember AI set up
 * before people could pick has none of: it then has its own model alone, as it does when they leave it
 * out. A model added before Ember asked models at each level of thinking has no `thinking_levels`. Without
 * `web_tools`, as Ember AI was kept before Search the web, @ember does nothing on the web, and without
 * `provider_endpoints_tried_at`, as it was kept before Ember asked Claude and GPT through their providers'
 * endpoints, their models are yet to be asked there.
 */
function assistantIn(settings: Record<string, unknown> | null): SavedAssistant | null {
  const kept = settings?.assistant;
  if (typeof kept !== "object" || kept === null) return null;
  const {
    account_id: accountId,
    api_token: sealedApiToken,
    model,
    format,
    models,
    web_tools: webTools,
    web_tools_asked_at: webToolsAskedAt,
    provider_endpoints_tried_at: providerEndpointsTriedAt,
  } = kept as Record<string, unknown>;
  if (typeof accountId !== "string" || typeof sealedApiToken !== "string" || typeof model !== "string" || !isModelFormat(format)) return null;
  const listed = savedModelsIn(models);
  const own = listed.some(({ id }) => id === model) ? listed : [{ id: model, name: modelName(model), format }, ...listed];
  return {
    accountId,
    sealedApiToken,
    model,
    format,
    models: own,
    webTools: WEB_TOOLS.filter((tool) => Array.isArray(webTools) && webTools.includes(tool)),
    webToolsAskedAt: typeof webToolsAskedAt === "string" ? webToolsAskedAt : null,
    providerEndpointsTriedAt: typeof providerEndpointsTriedAt === "string" ? providerEndpointsTriedAt : null,
  };
}

/** The models people can pick that `kept` lists, as `assistantIn` reads them, once each, leaving out what can't be one. */
function savedModelsIn(kept: unknown): SavedModel[] {
  const models = new Map<string, SavedModel>();
  for (const model of Array.isArray(kept) ? kept : []) {
    const { id, name, format, thinking_levels: kept } = typeof model === "object" && model !== null ? (model as Record<string, unknown>) : {};
    if (typeof id !== "string" || modelOf(id) !== id || models.has(id) || !isModelFormat(format)) continue;
    const thinkingLevels = thinkingLevelsIn(kept);
    models.set(id, { id, name: modelNameOf(name) ?? modelName(id), format, ...(thinkingLevels && { thinkingLevels }) });
  }
  return [...models.values()];
}

const isModelFormat = (format: unknown): format is ModelFormat => (MODEL_FORMATS as readonly unknown[]).includes(format);

/** The levels of thinking `kept` lists, as Ember keeps those a model takes, in order, or undefined when it isn't a list. */
const thinkingLevelsIn = (kept: unknown): ThinkingLevel[] | undefined => (Array.isArray(kept) ? THINKING_LEVELS.filter((level) => kept.includes(level)) : undefined);

/**
 * The most each of @ember's dials goes to, which the account's settings keep as `assistant_limits`,
 * `{ thinking, length }`, or the top for a dial administrators haven't set.
 */
function assistantMostIn(settings: Record<string, unknown> | null): AnswerLevels {
  const kept = settings?.assistant_limits;
  const { thinking, length } = typeof kept === "object" && kept !== null ? (kept as Record<string, unknown>) : {};
  return { thinking: levelIn(THINKING_LEVELS, thinking) ?? TOP_LEVELS.thinking, length: levelIn(ANSWER_LENGTHS, length) ?? TOP_LEVELS.length };
}

/** What Ember adds to @ember's own instructions, which the account's settings keep as `assistant_instructions`, or "" for nothing. */
function assistantInstructionsIn(settings: Record<string, unknown> | null): string {
  const kept = settings?.assistant_instructions;
  return typeof kept === "string" ? kept : "";
}

/** What Ember adds around them, which the account's settings keep as `assistant_prompt_template`, or null for Ember's own. */
function assistantPromptTemplateIn(settings: Record<string, unknown> | null): string | null {
  const kept = settings?.assistant_prompt_template;
  return typeof kept === "string" ? kept : null;
}

/** Whether @ember welcomes the people who join, which the account's settings keep as `assistant_welcomes`: unless that's stored as false, as Welcome new members stores it. */
const welcomesNewcomers = (settings: Record<string, unknown> | null) => settings?.assistant_welcomes !== false;

/** `kept` as one of a dial's `levels`, or null when it isn't one. */
const levelIn = <T extends string>(levels: readonly T[], kept: unknown): T | null => ((levels as readonly unknown[]).includes(kept) ? (kept as T) : null);

/** Ember AI as the account's settings keep it (`assistantIn`), or null for off. */
const assistantSetting = (assistant: SavedAssistant | null) =>
  JSON.stringify(
    assistant && {
      account_id: assistant.accountId,
      api_token: assistant.sealedApiToken,
      model: assistant.model,
      format: assistant.format,
      models: assistant.models.map(({ id, name, format, thinkingLevels }) => ({ id, name, format, ...(thinkingLevels && { thinking_levels: thinkingLevels }) })),
      web_tools: assistant.webTools,
      web_tools_asked_at: assistant.webToolsAskedAt,
      provider_endpoints_tried_at: assistant.providerEndpointsTriedAt,
    },
  );

/**
 * Whether the join link lets people in, which the account's settings keep as `join_link`: until the
 * setting is stored, as for an account from before it, then only while it's present, as translation
 * buttons are read. Settings that don't parse leave it on.
 */
function joinsWithLinkIn(settings: Record<string, unknown> | null): boolean {
  const on = settings ? settings.join_link : true;
  return on === undefined || isPresent(on);
}

/** Whether anyone may sign up without a link, which the account's settings keep as `open_sign_up`: only while the setting is present. */
const signsUpOpenlyIn = (settings: Record<string, unknown> | null) => isPresent(settings?.open_sign_up);

/**
 * Whether Memberful is members only, which the account's settings keep as `memberful_sign_in`: only
 * while the setting is present, and Memberful is on (`joinsWithMemberfulIn`).
 */
const signsInWithMemberful = (settings: Record<string, unknown> | null) => isPresent(settings?.memberful_sign_in) && joinsWithMemberfulIn(settings);

/**
 * Whether Memberful's members join with it, which the account's settings keep as `memberful_join`: only
 * while the setting is present, or, until it's stored, as for an account from before it, while
 * `memberful_sign_in` is, which let them join while it was Memberful's only setting.
 */
function joinsWithMemberfulIn(settings: Record<string, unknown> | null): boolean {
  const on = settings?.memberful_join;
  return isPresent(on === undefined ? settings?.memberful_sign_in : on);
}

/** Whether the single sign-on provider's people join with it, which the account's settings keep as `sso_join`: only while the setting is present. */
const joinsWithSsoIn = (settings: Record<string, unknown> | null) => isPresent(settings?.sso_join);

/** Whether single sign-on is the only way in, which the account's settings keep as `sso_sign_in`: only while the setting is present, and single sign-on is on. */
const signsInWithSsoIn = (settings: Record<string, unknown> | null) => isPresent(settings?.sso_sign_in) && joinsWithSsoIn(settings);

/** Whether people may join with an address at the email domains, which the account's settings keep as `email_domain_sign_up`: only while the setting is present. */
const signsUpWithEmailDomainIn = (settings: Record<string, unknown> | null) => isPresent(settings?.email_domain_sign_up);

/**
 * The domains Email domain lets in, which the account's settings keep as `email_domains`, each as
 * `emailDomainOf` has domains and once, leaving out anything else, or none while they keep none.
 */
function emailDomainsIn(settings: Record<string, unknown> | null): string[] {
  const kept = settings?.email_domains;
  if (!Array.isArray(kept)) return [];
  return [...new Set(kept.map((domain: unknown) => (typeof domain === "string" ? emailDomainOf(domain) : null)).filter((domain) => domain !== null))];
}

/** The words and phrases Blocked words keeps out, which the account's settings keep as `blocked_words`, or none while they keep none. */
function blockedWordsIn(settings: Record<string, unknown> | null): string[] {
  const kept = settings?.blocked_words;
  return Array.isArray(kept) ? kept.filter((word: unknown) => typeof word === "string") : [];
}

/**
 * The navigation icons the account's settings keep as `ember_navigation_icons`: an object of slots,
 * where any other value is none, and a slot or an icon Ember doesn't know is left out.
 */
function navigationIconsIn(settings: Record<string, unknown> | null): NavigationIcons {
  const stored = settings?.ember_navigation_icons;
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return {};
  const icons: NavigationIcons = {};
  for (const slot of NAVIGATION_SLOTS) {
    const icon = (stored as Record<string, unknown>)[slot];
    if (isRoomIcon(icon)) icons[slot] = icon;
  }
  return icons;
}

/** Whether a room's settings allow hangs in it, as `rooms.huddles_allowed` keeps it: 1 until they're turned off there. */
interface HangsAllowedRow {
  huddles_allowed: number;
}

/**
 * Whether a room's settings allow @channel, @here and @everyone in it, as `rooms.channel_mentions_allowed`
 * keeps it: 1 until they're turned off there.
 */
interface ChannelMentionsAllowedRow {
  channel_mentions_allowed: number;
}

/** The AI agent in a room's conversation, as `LISTENER` reads it: its id, or null while there's none. */
interface ListenerRow {
  listener: UserId | null;
}

/** A shared room as the statements that read it as everyone in it sees it read it (`sharedRoomOf`). */
interface SharedRoomRow extends Omit<SharedRoom, "huddles" | "channelMentions" | "listener">, HangsAllowedRow, ChannelMentionsAllowedRow, ListenerRow {}

interface RoomToChangeRow extends SharedRoomRow, RoomSectionRow {
  /** The AI agent its settings picked for its conversation, by id, even while it can't be in it, or null for none. */
  listener_id: UserId | null;
  /** Its section's name, or null for none. */
  section_name: string | null;
  can_administer: number;
  can_change_hangs: number;
  can_change_channel_mentions: number;
}

/** A room as the statements that read its section read it: null for none. */
interface RoomSectionRow {
  id: RoomId;
  section_id: SectionId | null;
}

/** A room's hang as the room last reported it: when it started, and who's in it, a JSON list of their ids in the order they joined. */
interface HangRow {
  huddle_started_at: string;
  huddle_user_ids: string;
}

/** A room as the statements that read a DM's start read it: who it welcomes, if anyone, and when it started. */
interface StartRow {
  newcomer_id: UserId | null;
  started_at: string;
}

/** A room someone is in, as `ROOMS_FOR_USER` reads it: a DM's name and icon are null, and it's in no section or conversation. */
interface SidebarRow extends HangRow, HangsAllowedRow, ChannelMentionsAllowedRow, ListenerRow, StartRow, RoomSectionRow {
  id: RoomId;
  kind: SidebarRoom["kind"];
  name: string | null;
  icon: SharedRoom["icon"];
  active_at: string;
  unread: number;
  unread_since: string | null;
  unread_count: number;
  mention_count: number;
  involvement: Involvement;
  shared_position: number | null;
}

/** Someone in a DM, as the statements that read a DM's people return them. */
interface DirectMemberRow extends User {
  room_id: RoomId;
}

/** Someone in a DM, as `DIRECT_WITH_KEY` reads them, with when the DM was last active, and its start. */
interface KeyedDirectMemberRow extends DirectMemberRow, StartRow {
  active_at: string;
}

/** A row naming someone, as the statements that answer whom they changed return them. */
interface UserIdRow {
  user_id: UserId;
}

const userIdsOf = (rows: UserIdRow[]) => rows.map((row) => row.user_id);

/**
 * A new message's pushes, from the subscriptions `MESSAGE_PUSHES` and the devices `MESSAGE_DEVICE_PUSHES`
 * found for it: none when they found none.
 */
function messagePushes(roomId: RoomId, { message }: RoomEvent, rows: PushRow[], devices: Array<DeviceRow & PushedRoomRow>): MessagePush[] {
  const [first] = [...rows, ...devices];
  if (!first) return [];
  const { kind, name, author_name } = first;
  const { id, plainText, parentId } = message!;
  return [
    {
      payload: messagePayload(roomId, { kind, name }, author_name, plainText, parentId === undefined ? undefined : { parentId, replyId: id }),
      about: { roomId, messageId: id, ...(parentId !== undefined && { parentId }) },
      deliveries: rows.map(deliveryOf),
      devices: devices.map(deviceDeliveryOf),
    },
  ];
}

/**
 * An invitation's pushes, from the subscriptions `INVITATION_PUSHES` and the devices
 * `INVITATION_DEVICE_PUSHES` found for it: none when they found none.
 */
function invitationPushes(roomId: RoomId, rows: InvitationPushRow[], devices: Array<DeviceRow & InvitedRoomRow>): InvitationPush[] {
  const [first] = [...rows, ...devices];
  if (!first) return [];
  const { kind, name, inviter_name } = first;
  return [
    {
      payload: invitationPayload(roomId, { kind, name }, inviter_name),
      about: { roomId },
      deliveries: rows.map(deliveryOf),
      devices: devices.map(deviceDeliveryOf),
      ttl: INVITATION_TTL_SECONDS,
    },
  ];
}

/** A new message's notification, for the people `MESSAGE_NOTIFICATIONS` found it reaches: none when it found nobody. */
function messageNotifications(roomId: RoomId, { message }: RoomEvent, rows: NotifiedRow[]): AppNotifications[] {
  if (rows.length === 0) return [];
  const [{ kind, name, author_name }] = rows as [NotifiedRow];
  const { id, plainText, parentId } = message!;
  const notification = messagePayload(roomId, { kind, name }, author_name, plainText, parentId === undefined ? undefined : { parentId, replyId: id });
  return [{ id: `message:${id}`, notification, userIds: userIdsOf(rows) }];
}

/** Whether `ROOM_RANKED` found that the shared order ranks the room. */
const isRanked = (rows: unknown[]) => (rows as Array<{ ranked: number }>)[0]?.ranked === 1;

/** The AI agent in a room's conversation as `ROOM_LISTENER` found it, or null. */
const listenerOf = (rows: unknown[]) => (rows as ListenerRow[])[0]?.listener ?? null;

/** A DM's people, as the app has them, from the rows naming them. */
const membersOf = (rows: DirectMemberRow[]): User[] => rows.map(({ id, name }) => ({ id, name }));

/** Who a DM welcomes, and since when, when it started as they joined: nothing for any other. */
const joinedOf = ({ newcomer_id, started_at }: StartRow): Pick<DirectRoom, "joined"> => (newcomer_id === null ? {} : { joined: { userId: newcomer_id, at: started_at } });

/** What a shared room says of hangs in it: that they're off while its settings don't allow them, and nothing otherwise. */
export const allowingHangs = (allowed: boolean): Pick<SharedRoom, "huddles"> => (allowed ? {} : { huddles: false });

const allowsHangs = ({ huddles_allowed }: HangsAllowedRow) => huddles_allowed !== 0;

/** What a shared room says of @channel, @here and @everyone in it: that they're off while its settings don't allow them, and nothing otherwise. */
export const allowingChannelMentions = (allowed: boolean): Pick<SharedRoom, "channelMentions"> => (allowed ? {} : { channelMentions: false });

/** What a shared room says of the AI agent in its conversation: its id while there's one, and nothing otherwise. */
export const listenedBy = (listener: UserId | null | undefined): Pick<SharedRoom, "listener"> => (listener ? { listener } : {});

/** What a shared room says of what its settings allow in it, and of the AI agent in its conversation, as `row` reads them. */
const roomSwitches = (row: HangsAllowedRow & ChannelMentionsAllowedRow & ListenerRow): Pick<SharedRoom, "huddles" | "channelMentions" | "listener"> => ({
  ...allowingHangs(allowsHangs(row)),
  ...allowingChannelMentions(row.channel_mentions_allowed !== 0),
  ...listenedBy(row.listener),
});

/** A DM, `id`, last active at `activeAt`, with the people `members` reads, and who it welcomes, if anyone. */
const directOf = (id: RoomId, activeAt: string, members: DirectMemberRow[], start: StartRow): DirectRoom => ({ id, kind: "direct", members: membersOf(members), activeAt, ...joinedOf(start) });

/** A room someone is in, with the people in it if it's a DM, whom `members` reads. */
const roomOf = (row: SidebarRow, members: DirectMemberRow[] = []): Room =>
  row.kind === "direct" ? directOf(row.id, row.active_at, members, row) : { id: row.id, kind: row.kind, name: row.name ?? "", icon: row.icon, ...roomSwitches(row) };

/**
 * A room as someone's sidebar lists it, with whether it's marked unread for them, since when, in a DM
 * how many messages have come since, at least the one that marked it, and in a room how many of those
 * mention them, if any do, and their level in it.
 */
const sidebarRoom = (row: SidebarRow, members?: DirectMemberRow[]): SidebarRoom => ({
  ...roomOf(row, members),
  unread: row.unread === 1,
  ...(row.unread_since !== null && { unreadSince: row.unread_since }),
  ...(row.unread === 1 && row.kind === "direct" && { unreadCount: Math.max(row.unread_count, 1) }),
  ...(row.unread === 1 && row.kind !== "direct" && row.mention_count > 0 && { mentionCount: row.mention_count }),
  involvement: row.involvement,
});

/** A shared room as everyone in it sees it, as `row` reads it. */
const sharedRoomOf = (row: SharedRoomRow): SharedRoom => ({ id: row.id, kind: row.kind, name: row.name, icon: row.icon, ...roomSwitches(row) });

const roomToChange = (row: RoomToChangeRow) => ({
  room: sharedRoomOf(row),
  canAdminister: row.can_administer === 1,
  canChangeHuddles: row.can_change_hangs === 1,
  canChangeChannelMentions: row.can_change_channel_mentions === 1,
  // Only administrators pick it, as they turn hangs on or off.
  canChangeListener: row.can_change_hangs === 1,
  listenerPicked: row.listener_id,
  section: row.section_id === null || row.section_name === null ? null : { id: row.section_id, name: row.section_name },
});

const storedSession = (row: SessionRow): StoredSession => ({
  id: row.session_id,
  user: { id: row.user_id, name: row.name },
  administrator: row.administrator === 1,
  guest: row.guest === 1,
  lastActiveAt: Date.parse(row.last_active_at),
  // A theme Ember no longer has is none, which shows the workspace's.
  theme: isThemeName(row.theme) ? row.theme : null,
});

/** When a room was last active: when its latest message came, or when it was made, until one has. */
const ACTIVE_AT = `coalesce(rooms.last_message_at, rooms.created_at) AS active_at`;

/** Who a room welcomes, for a DM started as they joined, and when it was made (`StartRow`). */
const START = `rooms.newcomer_id, rooms.created_at AS started_at`;

/**
 * Whether the user `user` reads can be the AI agent in the conversation of room `room`, both read by
 * the statement: @ember or an agent an administrator made, while it's active, as it is while Ember AI is
 * on, and in the room, and anyone can ask it, as nobody asks it there.
 */
const canListen = (user: string, room: string) => `${user}.role = ${BOT} AND ${user}.status = ${ACTIVE} AND ${user}.agent_access IS NULL
    AND (${user}.id = '${ASSISTANT_ID}' OR EXISTS (SELECT 1 FROM agents WHERE agents.user_id = ${user}.id))
    AND EXISTS (SELECT 1 FROM memberships AS listening WHERE listening.room_id = ${room} AND listening.user_id = ${user}.id)`;

/**
 * The AI agent in the conversation of the room the statement reads as `rooms`, as its settings picked it,
 * while it can be (`canListen`), or null (`ListenerRow`). Few rooms have one picked, so the rest read nothing more.
 */
const LISTENER = `CASE WHEN rooms.listener_id IS NULL THEN NULL
    ELSE (SELECT listeners.id FROM users AS listeners WHERE listeners.id = rooms.listener_id AND ${canListen("listeners", "rooms.id")}) END AS listener`;

/**
 * The AI agents that can be in the conversation of room ?, by name (`canListen`). They're few, so
 * they're read first, with @ember, each one's user and membership found by their keys.
 */
export const ROOM_LISTENERS = `SELECT users.id, users.name FROM (SELECT '${ASSISTANT_ID}' AS id UNION ALL SELECT user_id FROM agents) AS answerers
    CROSS JOIN users ON users.id = answerers.id
  WHERE ${canListen("users", "?1")} ORDER BY lower(users.name), users.id`;

/** Whether Ember AI is on, as @ember's user is active only while it is. */
const ASSISTANT_ON = `SELECT EXISTS (SELECT 1 FROM users WHERE id = '${ASSISTANT_ID}' AND status = ${ACTIVE}) AS found`;

/** Bot ?2, if it's the AI agent in the conversation of room ?1, as the room's settings picked it, while it can be (`canListen`). */
export const LISTENER_IN = `SELECT users.id FROM rooms JOIN users ON users.id = rooms.listener_id
  WHERE rooms.id = ?1 AND rooms.kind <> 'direct' AND users.id = ?2 AND ${canListen("users", "rooms.id")}`;

/** The AI agent in the conversation of room ?, while it can be (`LISTENER`). */
const ROOM_LISTENER = `SELECT ${LISTENER} FROM rooms WHERE rooms.id = ?`;

/** The AI agent the settings of room ? picked for its conversation, by name, whether or not it can be in it now. */
const PICKED_LISTENER = `SELECT users.id, users.name FROM rooms JOIN users ON users.id = rooms.listener_id WHERE rooms.id = ?`;

/** The shared rooms as everyone in them sees them (`SharedRoomRow`). */
const SHARED_ROOMS = `SELECT rooms.id, rooms.kind, rooms.name, rooms.icon, rooms.huddles_allowed, rooms.channel_mentions_allowed, ${LISTENER}
  FROM rooms WHERE rooms.kind <> 'direct'`;

/**
 * The rooms whose settings picked an AI agent for their conversation, any agent, or bot ?, as everyone in
 * them sees them, found by the index of the few that picked one.
 */
export const ROOMS_LISTENED = `${SHARED_ROOMS} AND rooms.listener_id IS NOT NULL`;
export const ROOMS_LISTENED_BY = `${SHARED_ROOMS} AND rooms.listener_id = ?`;

/** Someone here, and the DM, `roomId`, that is to welcome a newcomer to them. */
export interface Welcome {
  roomId: RoomId;
  user: User;
}

/** The statements that start the DMs `welcomes` lists for newcomer `newcomerId`, as of `now`, the first answering the ones it starts. */
function welcoming(newcomerId: UserId, welcomes: Welcome[], now: string): Statement[] {
  const listed = JSON.stringify(welcomes.map(({ roomId, user }) => ({ id: roomId, key: directKey([newcomerId, user.id]), userId: user.id })));
  return [statement(START_WELCOMES, listed, newcomerId, now), statement(GRANT_WELCOMES, listed, now)];
}

/** The DMs of `welcomes` that `started` names, as `welcoming` started them for `newcomer`, as of `now`. */
function welcomedBy({ id, name }: User, welcomes: Welcome[], started: Array<{ id: RoomId }>, now: string): DirectRoom[] {
  const ids = new Set(started.map((row) => row.id));
  return welcomes
    .filter((welcome) => ids.has(welcome.roomId))
    .map(({ roomId, user }) => ({
      id: roomId,
      kind: "direct",
      // By id, as a DM's people always come.
      members: [{ id, name }, user].sort((a, b) => (a.id < b.id ? -1 : 1)),
      activeAt: now,
      joined: { userId: id, at: now },
    }));
}

/**
 * The rooms someone is in, hidden ones too, with whether each is marked unread for them, their level in
 * it and when it was last active, which orders DMs, and each room's place in the shared order. They come
 * in the order they were put in them, which the sidebar keeps for the rooms they haven't starred and the
 * shared order doesn't rank, so a room someone's just been put in, new or not, comes last, and the app
 * goes home to the first and `/rooms` to the latest. The rooms they were put in at once, as someone who
 * joins is put in every open room, go in the order they were made, and rooms from before the Workspace
 * kept a list (`LEGACY_ROOMS`), whose ids don't sort by time, by when they were listed.
 */
export const ROOMS_FOR_USER = `SELECT rooms.id, rooms.kind, rooms.name, rooms.icon, ${ACTIVE_AT}, ${START}, memberships.unread_at IS NOT NULL AS unread,
    memberships.unread_at AS unread_since, memberships.unread_count, memberships.mention_count, memberships.involvement, rooms.shared_position, rooms.huddle_started_at,
    rooms.huddle_user_ids, rooms.huddles_allowed, rooms.channel_mentions_allowed, ${LISTENER}, rooms.section_id
  FROM memberships JOIN rooms ON rooms.id = memberships.room_id
  WHERE memberships.user_id = ? ORDER BY memberships.created_at, rooms.created_at, rooms.id`;

/** The ids of the rooms in `rows` that the shared order ranks, in its order. */
const sharedOrderOf = (rows: SidebarRow[]): RoomId[] =>
  rows
    .filter((row) => row.shared_position !== null)
    .sort((a, b) => a.shared_position! - b.shared_position!)
    .map((row) => row.id);

/**
 * The workspace's first room, where the welcome card shows: its oldest, of any kind. Rooms from before
 * the Workspace kept a list (`LEGACY_ROOMS`) count from when they were listed, as they do in
 * `ROOMS_FOR_USER`, so the old preview's is its general.
 */
export const ORIGINAL_ROOM = `SELECT id FROM rooms ORDER BY created_at, id LIMIT 1`;

/**
 * The room @ember welcomes the people who join in: the workspace's first room (`ORIGINAL_ROOM`), while
 * it's open to everyone, as joining puts them in it, and @ember is in it.
 */
const WELCOME_ROOM = `SELECT id FROM rooms WHERE id = (${ORIGINAL_ROOM}) AND kind = 'open'
  AND EXISTS (SELECT 1 FROM memberships WHERE memberships.room_id = rooms.id AND memberships.user_id = '${ASSISTANT_ID}')`;

/**
 * How many people with a role other than ?2 joined at or after ?1, counting no further than ?3, so that
 * it reads no more of the index on when people joined than that, as open sign-up's hourly limit asks.
 */
export const PEOPLE_JOINED_SINCE = `SELECT count(*) AS joined FROM (SELECT 1 FROM users WHERE created_at >= ?1 AND role != ?2 LIMIT ?3)`;

/**
 * Who's in each of someone's DMs, them included, a DM at a time, each DM's people by id.
 */
export const DIRECT_MEMBERS_FOR_USER = `SELECT members.room_id, users.id, users.name
  FROM memberships AS mine JOIN rooms ON rooms.id = mine.room_id
    JOIN memberships AS members ON members.room_id = mine.room_id JOIN users ON users.id = members.user_id
  WHERE mine.user_id = ? AND rooms.kind = 'direct' ORDER BY members.room_id, members.user_id`;

/** Who's in a room's hang while it has none going on: nobody. */
const NOBODY = "[]";

/** The hang going on in a room, as its row keeps it, or null when none is. */
const liveHangOf = (row: HangRow): LiveHang | null =>
  row.huddle_user_ids === NOBODY ? null : { startedAt: row.huddle_started_at, userIds: JSON.parse(row.huddle_user_ids) as UserId[] };

/** The hangs going on in the rooms `rows` lists, by room. */
function liveHangsIn(rows: SidebarRow[]): Record<RoomId, LiveHang> {
  const hangs: Record<RoomId, LiveHang> = {};
  for (const row of rows) {
    const hang = liveHangOf(row);
    if (hang) hangs[row.id] = hang;
  }
  return hangs;
}

/**
 * Keeps room ?1's hang as the room reported it at ?2: started at ?3, with the people ?4 lists in it,
 * or nobody once it's over. A report no later than the one kept changes nothing, nor does one that says
 * what's kept already, but for its time (`KEEP_REPORT_TIME`). Answers the room if it changed what's kept.
 */
const REPORT_HANG = `UPDATE rooms SET huddle_reported_at = ?2, huddle_started_at = ?3, huddle_user_ids = ?4
  WHERE id = ?1 AND huddle_reported_at < ?2 AND (huddle_user_ids <> ?4 OR huddle_started_at <> ?3) RETURNING id`;

/**
 * Who's in room ?1, to hear of its hang, if the report kept of it is the one made at ?2, as it is once
 * `REPORT_HANG` has changed what's kept, and not yet when `KEEP_REPORT_TIME` keeps only the time. A
 * room says who's in its hang again every half a minute, and a report that changes nothing reads no
 * memberships.
 */
export const MEMBERS_TO_TELL_OF_HANG = `SELECT user_id FROM memberships
  WHERE room_id = ?1 AND EXISTS (SELECT 1 FROM rooms WHERE id = ?1 AND huddle_reported_at = ?2)`;

/**
 * Keeps ?2 as when room ?1 last reported its hang, after `REPORT_HANG` has left the time as it was
 * for a report that says what's kept already. A report made before it can still arrive after it, as
 * one the room gave up waiting for does, and the later time is what has that change nothing: it would
 * otherwise show the wrong people until the room's next report, or start a hang that's over again,
 * with nobody left in it to say so, as when the Workspace never heard of the hang.
 */
const KEEP_REPORT_TIME = `UPDATE rooms SET huddle_reported_at = ?2 WHERE id = ?1 AND huddle_reported_at < ?2`;

/** When the report kept of a room's hang was made. */
const HANG_REPORTED_AT = `SELECT huddle_reported_at FROM rooms WHERE id = ?`;

/**
 * Whether the list of the hangs that are over has a hang, by what its room says of its message: one
 * that's over, which someone else joined or whose thread has a reply. Slack's lists none that nobody
 * else joined, of which it keeps no message.
 */
const isListed = ({ over, replies }: HangChange): boolean => over !== null && (over.userIds.length > 1 || replies > 0);

/**
 * Lists the hangs of room ?1 that a JSON array ?2 has, each `{ messageId, startedAt, endedAt, userIds,
 * replies }`, while the room is there, and has what's listed of each say what it says. Answers those it
 * listed or changed: none of one listed just so already, nor of a message listed for another room.
 */
const LIST_HANGS = `INSERT INTO past_huddles (message_id, room_id, started_at, ended_at, user_ids, replies)
  SELECT json_extract(value, '$.messageId'), ?1, json_extract(value, '$.startedAt'), json_extract(value, '$.endedAt'), json_extract(value, '$.userIds'), json_extract(value, '$.replies')
    FROM json_each(?2) WHERE EXISTS (SELECT 1 FROM rooms WHERE id = ?1)
  ON CONFLICT (message_id) DO UPDATE SET started_at = excluded.started_at, ended_at = excluded.ended_at, user_ids = excluded.user_ids, replies = excluded.replies
    WHERE past_huddles.room_id = excluded.room_id
      AND (past_huddles.started_at <> excluded.started_at OR past_huddles.ended_at <> excluded.ended_at OR past_huddles.user_ids <> excluded.user_ids OR past_huddles.replies <> excluded.replies)
  RETURNING message_id`;

/** Takes the hangs of room ?1 whose messages a JSON array ?2 names off the list, and answers those that were on it. */
const UNLIST_HANGS = `DELETE FROM past_huddles WHERE room_id = ?1 AND message_id IN (SELECT value FROM json_each(?2)) RETURNING message_id`;

/**
 * The hangs that are over in the rooms user ?1 is in and hasn't hidden from their sidebar, the latest
 * to have started first, up to ?2 of them. A hidden room's are left out here, before the latest are
 * taken, or they'd crowd the other rooms' off a page that shows none of them. Only each room's latest
 * ?2 are read, from the index's end, so a room's older hangs cost nothing, however many it has had.
 */
const PAST_HANGS_FOR_USER = `SELECT past_huddles.room_id AS roomId, past_huddles.message_id AS messageId, past_huddles.started_at AS startedAt, past_huddles.ended_at AS endedAt,
    past_huddles.user_ids AS userIds, past_huddles.replies
  FROM memberships CROSS JOIN past_huddles
  WHERE memberships.user_id = ?1 AND memberships.involvement <> 'invisible' AND past_huddles.room_id = memberships.room_id
    AND past_huddles.message_id >= coalesce((
      SELECT oldest.message_id FROM past_huddles AS oldest WHERE oldest.room_id = memberships.room_id ORDER BY oldest.message_id DESC LIMIT 1 OFFSET ?2 - 1
    ), '')
  ORDER BY past_huddles.message_id DESC LIMIT ?2`;

/** A hang that's over as its row lists it, with everyone who was in it as a JSON array of their ids. */
interface PastHangRow extends Omit<PastHang, "userIds"> {
  userIds: string;
}

/**
 * Whether whoever has the membership `memberships` reads has blocked `blocked`, a parameter, so that
 * nothing of theirs reaches them: no unread mark, push or hang invitation.
 */
const blockedBy = (blocked: string) => `EXISTS (SELECT 1 FROM blocks WHERE blocks.user_id = memberships.user_id AND blocks.blocked_id = ${blocked})`;

/**
 * Whether the person `users` reads hasn't paused their notifications past `now`, a parameter, as an ISO
 * time, which compares as the times it's given as do (migrations/0086_notifications_paused_until.sql).
 */
export const notPaused = (now: string) => `(users.notifications_paused_until IS NULL OR users.notifications_paused_until <= ${now})`;

/**
 * How many of the conversations of `userId`, a column, a push sets the app's badge to, as the web app's
 * Activity counts them: those marked unread but the ones they've hidden, and of the ones they've muted,
 * turning notifications off, only a room with a mention of them, or a DM, every message of which is for
 * them, as Slack still badges a muted channel's mentions and a muted DM's messages, plus each unread
 * followed thread in a non-hidden unmuted room, and any in a muted room with an unread mention.
 */
export const badgeOf = (userId: string) => `((SELECT count(*) FROM memberships AS marked WHERE marked.user_id = ${userId} AND marked.unread_at IS NOT NULL
    AND marked.involvement <> 'invisible' AND (marked.involvement <> 'nothing' OR marked.mention_count > 0
      OR EXISTS (SELECT 1 FROM rooms AS conversations WHERE conversations.id = marked.room_id AND conversations.kind = 'direct')))
  + (SELECT count(*) FROM thread_follows AS unread_threads
    JOIN memberships AS thread_rooms ON thread_rooms.user_id = unread_threads.user_id AND thread_rooms.room_id = unread_threads.room_id
    WHERE unread_threads.user_id = ${userId} AND unread_threads.following = 1 AND unread_threads.unread_at IS NOT NULL AND unread_threads.replied_at IS NOT NULL
      AND thread_rooms.involvement <> 'invisible' AND (thread_rooms.involvement <> 'nothing' OR unread_threads.mention_count > 0)))`;

/**
 * Who of the people a JSON list ?2 names an invitation into room ?1's hang by ?3 reaches: those in the
 * room, active, who hear its @mentions of them or more, since an invitation names them as a mention does,
 * and haven't blocked ?3.
 */
export const HANG_INVITEES = `SELECT memberships.user_id FROM memberships JOIN users ON users.id = memberships.user_id
  WHERE memberships.room_id = ?1 AND memberships.user_id IN (SELECT value FROM json_each(?2))
    AND memberships.involvement IN ('everything', 'mentions') AND users.status = ${ACTIVE} AND NOT ${blockedBy("?3")}`;

/**
 * Whom of the people a JSON list ?3 names an invitation into room ?1's hang by ?2 reaches, as
 * `HANG_INVITEES` has it, for the rows `memberships` and `users` read, leaving out guests unless ?4
 * says they can stay signed in, and anyone whose notifications are paused past ?5, now (`notPaused`).
 */
const REACHED_BY_INVITATION = `rooms.id = ?1 AND memberships.user_id IN (SELECT value FROM json_each(?3))
    AND memberships.involvement IN ('everything', 'mentions') AND users.status = ${ACTIVE} AND (users.guest = 0 OR ?4 = 1) AND ${notPaused("?5")}
    AND NOT ${blockedBy("?2")}`;

/**
 * Where a statement finding pushes sends them: to browsers' push subscriptions, with their endpoints
 * and keys (`DeliveryRow`), or to devices, with their tokens (`DeviceRow`), which the same rules choose.
 */
export interface PushTarget {
  table: "push_subscriptions" | "device_tokens";
  columns: string;
}

export const WEB_PUSH_TARGET: PushTarget = {
  table: "push_subscriptions",
  columns: "push_subscriptions.id, push_subscriptions.endpoint, push_subscriptions.p256dh_key, push_subscriptions.auth_key",
};

export const DEVICE_PUSH_TARGET: PushTarget = {
  table: "device_tokens",
  columns: "device_tokens.id, device_tokens.token, device_tokens.environment, device_tokens.origin, device_tokens.user_id, device_tokens.platform",
};

/**
 * Where an invitation into room ?1's hang by ?2 is pushed: to the subscriptions of those of the
 * people a JSON list ?3 names whom it reaches, as `HANG_INVITEES` has it, in the order they were
 * saved. Guests are left out unless ?4 says they can stay signed in, and anyone whose notifications are
 * paused past ?5, now (`notPaused`). Each comes with the room, the name of whoever invites and the count
 * its push sets the badge to, as a message's does.
 */
const invitationPushesTo = ({ table, columns }: PushTarget) => `SELECT ${columns},
    ${badgeOf("memberships.user_id")} AS badge,
    rooms.kind, rooms.name, (SELECT name FROM users AS inviters WHERE inviters.id = ?2) AS inviter_name
  FROM rooms
    JOIN memberships ON memberships.room_id = rooms.id
    JOIN users ON users.id = memberships.user_id
    JOIN ${table} ON ${table}.user_id = memberships.user_id
  WHERE ${REACHED_BY_INVITATION}
  ORDER BY ${table}.id`;
export const INVITATION_PUSHES = invitationPushesTo(WEB_PUSH_TARGET);
/** The same, to the devices of those it reaches. */
export const INVITATION_DEVICE_PUSHES = invitationPushesTo(DEVICE_PUSH_TARGET);

/**
 * Whose apps an invitation is sent to as a notification, as `INVITATION_PUSHES` has it pushed, with the
 * same parameters: each of those it reaches once, with the room and the name of whoever invites.
 */
export const INVITATION_NOTIFICATIONS = `SELECT memberships.user_id, rooms.kind, rooms.name, (SELECT name FROM users AS inviters WHERE inviters.id = ?2) AS inviter_name
  FROM rooms
    JOIN memberships ON memberships.room_id = rooms.id
    JOIN users ON users.id = memberships.user_id
  WHERE ${REACHED_BY_INVITATION}`;

/** A room's hang, as its row keeps it. */
const HANG = `SELECT huddle_started_at, huddle_user_ids FROM rooms WHERE id = ?`;

/** Whether a room's settings allow hangs in it. */
const HANGS_ALLOWED = `SELECT huddles_allowed FROM rooms WHERE id = ?`;

/**
 * A DM's key: its people's ids, each once, sorted, as a JSON array, so each group of people has one key
 * whatever order they're named in, and `json_each` reads it back.
 */
const directKey = (memberIds: UserId[]) => JSON.stringify([...new Set(memberIds)].sort());

/**
 * Adds a DM, ?1, made by ?2 for the people ?3 is the key of, as of ?4, unless those people have one
 * already, or one of them has blocked ?2, answering it if it added it.
 */
const INSERT_DIRECT = `INSERT INTO rooms (id, kind, creator_id, direct_key, created_at, updated_at)
  SELECT ?1, 'direct', ?2, ?3, ?4, ?4 WHERE NOT EXISTS (SELECT 1 FROM blocks WHERE blocked_id = ?2 AND user_id IN (SELECT value FROM json_each(?3)))
  ON CONFLICT (direct_key) DO NOTHING RETURNING id`;

/**
 * Puts the people key ?3 names in DM ?1, as of ?2, if `INSERT_DIRECT` added it, at Campfire's
 * `default_involvement` for a DM, everything.
 */
const GRANT_DIRECT = `INSERT INTO memberships (room_id, user_id, involvement, created_at, updated_at)
  SELECT ?1, users.id, 'everything', ?2, ?2 FROM users
  WHERE users.id IN (SELECT value FROM json_each(?3)) AND EXISTS (SELECT 1 FROM rooms WHERE id = ?1)
  ON CONFLICT DO NOTHING`;

/** Everyone a new member's DMs welcome them to, as they join: everyone active but bots and guests. */
const WELCOMERS = `SELECT id, name FROM users WHERE status = ${ACTIVE} AND role <> ${BOT} AND guest = 0 ORDER BY id`;

/**
 * Starts the DMs ?1 lists, each `{ id, key, userId }` for one between newcomer ?2 and someone here
 * who's still active, as of ?3, welcoming ?2, unless those two have one already, answering the ones it
 * starts.
 */
const START_WELCOMES = `INSERT INTO rooms (id, kind, creator_id, direct_key, newcomer_id, created_at, updated_at)
  SELECT json_extract(value, '$.id'), 'direct', ?2, json_extract(value, '$.key'), ?2, ?3, ?3 FROM json_each(?1)
  WHERE EXISTS (SELECT 1 FROM users WHERE id = json_extract(value, '$.userId') AND status = ${ACTIVE})
  ON CONFLICT (direct_key) DO NOTHING RETURNING id`;

/** Puts both people in each DM ?1 lists that `START_WELCOMES` started, as of ?2, at everything, as `GRANT_DIRECT` does. */
const GRANT_WELCOMES = `INSERT INTO memberships (room_id, user_id, involvement, created_at, updated_at)
  SELECT rooms.id, people.value, 'everything', ?2, ?2
  FROM json_each(?1) AS welcomes JOIN rooms ON rooms.id = json_extract(welcomes.value, '$.id') JOIN json_each(rooms.direct_key) AS people
  WHERE true ON CONFLICT DO NOTHING`;

/**
 * Queues telling the search index who can read room ?1 as its kind changes to ?2, before it changes,
 * unless it's ?2 already (migrations/0080_pending_readers.sql), or queues it again, so that telling it of
 * the room as it was before doesn't settle it.
 */
const QUEUE_READERS_OF_KIND = `INSERT INTO pending_readers (room_id, due_at) SELECT id, 0 FROM rooms WHERE id = ?1 AND kind <> ?2
  ON CONFLICT (room_id) DO UPDATE SET version = version + 1, attempts = 0, due_at = 0`;

/** Each room the JSON array ?1 lists, with its kind and DM key, or none for a room there's no longer. */
const ROOMS_READERS = `SELECT asked.value AS roomId, rooms.kind, rooms.direct_key AS directKey FROM json_each(?1) AS asked LEFT JOIN rooms ON rooms.id = asked.value`;

/**
 * Up to ?2 of the rooms due by ?1 to have the search index hear who can read them again, those due
 * longest first, each with the version it's queued at, its kind and its DM key.
 */
const DUE_READERS = `SELECT pending_readers.room_id AS roomId, pending_readers.version, rooms.kind, rooms.direct_key AS directKey
  FROM pending_readers LEFT JOIN rooms ON rooms.id = pending_readers.room_id
  WHERE pending_readers.due_at <= ?1 ORDER BY pending_readers.due_at, pending_readers.room_id LIMIT ?2`;

/** A room, with its kind and DM key, as the Workspace keeps them, or none for a room there's no longer. */
interface ReadersRow {
  roomId: RoomId;
  kind: RoomKind | null;
  directKey: string | null;
}

/** Who can read the room `row` is of, as the search index keeps its words, or null for a room there's no longer. */
const readersOfRow = ({ roomId, kind, directKey }: ReadersRow): RoomReaders => ({
  roomId,
  readers: kind === null ? null : readersOf(kind, directKey === null ? null : (JSON.parse(directKey) as UserId[])),
});

/** The DM a key names, when it was last active, who it welcomes, and who's in it, by id. */
const DIRECT_WITH_KEY = `SELECT rooms.id AS room_id, ${ACTIVE_AT}, ${START}, users.id, users.name
  FROM rooms JOIN memberships ON memberships.room_id = rooms.id JOIN users ON users.id = memberships.user_id
  WHERE rooms.direct_key = ? ORDER BY memberships.user_id`;

/**
 * Queues revoking a session's sockets in every room its person is in, the only rooms it can have
 * sockets in, answering a row for each room.
 */
const QUEUE_SESSION_REVOCATIONS = `INSERT INTO pending_revocations (room_id, tag, code, due_at)
  SELECT memberships.room_id, ? || sessions.id, ?, ? FROM sessions JOIN memberships ON memberships.user_id = sessions.user_id
  WHERE sessions.token_digest = ? RETURNING id`;

/**
 * Whether a membership is that of someone suspended for their Memberful membership's lapsing, in a room
 * that's private already, which changing the room leaves be: its settings list only people active, and
 * the room is theirs again once their membership is renewed. Making an open room private takes them out,
 * as it does everyone else nobody chose for it. It's read before the room's kind changes.
 */
const KEPT_SUSPENDED_MEMBERSHIP = `EXISTS (SELECT 1 FROM users JOIN rooms ON rooms.id = memberships.room_id
  WHERE users.id = memberships.user_id AND users.status = ${SUSPENDED} AND rooms.kind = 'closed')`;

/**
 * Queues closing the sockets of everyone in a room but the people a JSON list names and anyone
 * suspended whose membership it keeps (`KEPT_SUSPENDED_MEMBERSHIP`), whom changing the room takes out of
 * it, answering a row for each. Their person tag closes all their sockets there.
 */
export const QUEUE_MEMBER_REVOCATIONS = `INSERT INTO pending_revocations (room_id, tag, code, due_at)
  SELECT room_id, user_id, ?, ? FROM memberships WHERE room_id = ? AND user_id NOT IN (SELECT value FROM json_each(?)) AND NOT ${KEPT_SUSPENDED_MEMBERSHIP}
  RETURNING id`;

/**
 * Queues closing the sockets of the people a JSON list names in a room, but anyone suspended whose
 * membership it keeps (`KEPT_SUSPENDED_MEMBERSHIP`), whom taking them out of it takes out, answering a row
 * for each.
 */
export const QUEUE_REVOCATIONS_OF_MEMBERS = `INSERT INTO pending_revocations (room_id, tag, code, due_at)
  SELECT room_id, user_id, ?, ? FROM memberships WHERE room_id = ? AND user_id IN (SELECT value FROM json_each(?)) AND NOT ${KEPT_SUSPENDED_MEMBERSHIP}
  RETURNING id`;

/**
 * Queues turning away, in a room that's open to everyone as it's made private, what the AI apps that
 * reach only open rooms were let send there (`OPEN_ROOMS_ONLY`), answering a row if it was open.
 */
const QUEUE_OPEN_ROOMS_ONLY_REVOCATION = `INSERT INTO pending_revocations (room_id, tag, code, due_at)
  SELECT id, ?, ?, ? FROM rooms WHERE id = ? AND kind = 'open'
  RETURNING id`;

/**
 * Queues revoking the sockets of each of someone's sessions in every room they're in, answering a row
 * for each session in each room. Session tags, rather than their person tag, so a delivery tried again
 * after they've signed in afresh leaves the new session's sockets open.
 */
const QUEUE_PERSON_SESSION_REVOCATIONS = `INSERT INTO pending_revocations (room_id, tag, code, due_at)
  SELECT memberships.room_id, ? || sessions.id, ?, ? FROM sessions JOIN memberships ON memberships.user_id = sessions.user_id
  WHERE sessions.user_id = ? RETURNING id`;

/**
 * Queues revoking someone's sockets in every room they're in by their person tag, answering a row for
 * each room, which also turns away what the Workspace let through as them before, such as an AI app's
 * message on its way. Only for an account that's gone for good: a delivery tried again after its person
 * signed in afresh would close the new session's sockets too.
 */
const QUEUE_PERSON_REVOCATIONS = `INSERT INTO pending_revocations (room_id, tag, code, due_at)
  SELECT room_id, user_id, ?, ? FROM memberships WHERE user_id = ? RETURNING id`;

/** The same, for every session of theirs but the one the last value names, which stays signed in. */
const QUEUE_OTHER_SESSION_REVOCATIONS = `INSERT INTO pending_revocations (room_id, tag, code, due_at)
  SELECT memberships.room_id, ? || sessions.id, ?, ? FROM sessions JOIN memberships ON memberships.user_id = sessions.user_id
  WHERE sessions.user_id = ? AND sessions.id <> ? RETURNING id`;

/** Revocations due by a time, those due longest first, up to a number of them. */
export const DUE_REVOCATIONS = `SELECT id, room_id AS roomId, tag, code FROM pending_revocations WHERE due_at <= ? ORDER BY due_at, id LIMIT ?`;

/**
 * The revocations due by a time that no delivery has tried yet, which a change has just queued: those
 * of the rooms queued last, up to a number of rooms (a call each), every row of each in the order they
 * were queued, since a socket closes with the first that names it. What a change delivers before it
 * answers (workspace.ts `closeQueuedSockets`).
 */
export const QUEUED_REVOCATIONS = `SELECT revocations.id, revocations.room_id AS roomId, revocations.tag, revocations.code
  FROM pending_revocations AS revocations
  JOIN (SELECT room_id, max(id) AS last FROM pending_revocations WHERE attempts = 0 AND due_at <= ?1 GROUP BY room_id ORDER BY last DESC LIMIT ?2) AS rooms
    ON rooms.room_id = revocations.room_id
  WHERE revocations.attempts = 0 AND revocations.due_at <= ?1
  ORDER BY rooms.last DESC, revocations.id`;

/**
 * Queues deleting someone's messages in every room they can have written in, answering a row for
 * each: every room but the DMs they aren't in, whose people never change.
 */
const QUEUE_PURGES = `INSERT INTO pending_purges (room_id, user_id, due_at)
  SELECT id, ?1, ?2 FROM rooms WHERE kind <> 'direct' OR id IN (SELECT room_id FROM memberships WHERE user_id = ?1) RETURNING id`;

/**
 * Records that a session's sockets come from an IP address, unless the session has ended since it was
 * checked, so that banning the address, or lifting the ban, finds the rooms that can hold them.
 */
const RECORD_SESSION_ADDRESS = `INSERT INTO session_addresses (session_id, ip_address) SELECT id, ?2 FROM sessions WHERE id = ?1
  ON CONFLICT DO NOTHING`;

/**
 * Each room that can hold a socket from an address, with the tag on the sockets from it, once each, of
 * the addresses `addresses` names: a room lets in only its members, so the rooms of the people whose
 * sessions came from it (`RECORD_SESSION_ADDRESS`).
 */
const roomsReachedFrom = (addresses: string) => `SELECT DISTINCT memberships.room_id, ?1 || session_addresses.ip_address, ?2, ?3
  FROM session_addresses JOIN sessions ON sessions.id = session_addresses.session_id JOIN memberships ON memberships.user_id = sessions.user_id
  WHERE session_addresses.ip_address IN (${addresses})`;

/**
 * Queues having the rooms that can hold a socket from an address in the JSON list ?4 close those
 * sockets, telling them to connect again, answering a row for each room and address: banning an
 * address changes what they may do, which the Workspace checks as they connect. Those of the person
 * ?5, whose ban it is, are left out, since their sessions' sockets close for good.
 */
export const QUEUE_ADDRESS_REVOCATIONS = `INSERT INTO pending_revocations (room_id, tag, code, due_at)
  ${roomsReachedFrom("SELECT value FROM json_each(?4)")} AND sessions.user_id <> ?5 RETURNING id`;

/** The same for the addresses the ban on the person ?4 blocks, which lifting it unblocks. */
export const QUEUE_UNBANNED_ADDRESS_REVOCATIONS = `INSERT INTO pending_revocations (room_id, tag, code, due_at)
  ${roomsReachedFrom("SELECT ip_address FROM bans WHERE user_id = ?4")} RETURNING id`;

/**
 * The purges a room can take: none while it has sockets left to close, which may be the banned person's,
 * who could write through one after their purge had finished. The outbox holds a revocation only until
 * its room answers, so this reads them all rather than keep an index.
 */
const PURGEABLE = `room_id NOT IN (SELECT room_id FROM pending_revocations)`;

/**
 * Purges due by a time that their rooms can take, those due longest first, up to a number of them, each
 * with whether its person deleted their account, which their row says.
 */
export const DUE_PURGES = `SELECT id, room_id AS roomId, user_id AS userId, lifted_at AS liftedAt,
    EXISTS (SELECT 1 FROM users WHERE users.id = pending_purges.user_id AND users.deleted_at IS NOT NULL) AS deletedAccount
  FROM pending_purges WHERE due_at <= ? AND ${PURGEABLE} ORDER BY due_at, id LIMIT ?`;

/** When the next purge a room can take is due. One waiting on its room's revocations is due once they've gone. */
export const NEXT_PURGE_DUE = `SELECT due_at FROM pending_purges WHERE ${PURGEABLE} ORDER BY due_at LIMIT 1`;

/** How long the outbox waits to deliver a row again after it fails, doubling each time up to the longest wait. */
const FIRST_RETRY_MS = 1_000;
const LONGEST_RETRY_MS = 5 * 60 * 1000;
/**
 * How many times a failed row's wait doubles before it stays at the longest: doubled this often, it's
 * past the longest already, and shifting the first wait by every failure would soon overflow. The outbox
 * never gives a row up. A revocation given up would leave the sockets it closes open, and able to write;
 * a room's deletion would leave its messages stored, with nothing left to delete them; a purge would
 * leave a banned person's messages up.
 */
const RETRY_DOUBLINGS = 10;

/**
 * Which of the join lines a JSON array ?2 lists, each `[user id, when they joined]`, room ?1 is still to
 * show: whoever joined is still in the room by the membership the line was queued with, and still active,
 * as they aren't once they're banned. Read through the memberships' primary key.
 */
const STANDING_JOIN_LINES = `SELECT memberships.user_id AS userId, memberships.created_at AS joinedAt
  FROM memberships JOIN users ON users.id = memberships.user_id
  WHERE memberships.room_id = ?1 AND users.status = ${ACTIVE}
    AND (memberships.user_id, memberships.created_at) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?2))`;

/** The join lines due by ?1, those due longest first, up to ?2, each with its joiner's name as it is now. */
const DUE_JOIN_LINES = `SELECT pending_join_lines.id, pending_join_lines.room_id AS roomId, users.id AS userId, users.name, pending_join_lines.joined_at AS joinedAt
  FROM pending_join_lines JOIN users ON users.id = pending_join_lines.user_id
  WHERE pending_join_lines.due_at <= ?1 ORDER BY pending_join_lines.due_at, pending_join_lines.id LIMIT ?2`;

/** Whether someone is in a room. */
export const MEMBERSHIP = `SELECT 1 FROM memberships WHERE room_id = ? AND user_id = ?`;

/** The direct conversation ?1, if its members are ?2 and ?3 alone, each of them active. */
const BETWEEN = `SELECT 1 FROM rooms WHERE id = ?1 AND kind = 'direct' AND (SELECT COUNT(*) FROM memberships WHERE room_id = ?1) = 2
  AND (SELECT COUNT(*) FROM memberships JOIN users ON users.id = memberships.user_id
    WHERE memberships.room_id = ?1 AND memberships.user_id IN (?2, ?3) AND users.status = ${ACTIVE}) = 2`;

/**
 * Whether someone is in a room, and whether a ban blocks the IP address they come from, in one go,
 * asked on every room socket's upgrade.
 */
export const ROOM_ACCESS = `SELECT EXISTS (SELECT 1 FROM memberships WHERE room_id = ? AND user_id = ?) AS member,
  EXISTS (SELECT 1 FROM bans WHERE ip_address = ?) AS banned`;

/**
 * Marks a room unread, as of a message, for its members who were in it when the message was written,
 * haven't hidden it, didn't write the message, haven't blocked whoever did and aren't among the people a
 * JSON list names, who are viewing it, answering a row for each, with when the first message they haven't
 * seen came and, in a DM, how many have come since. A room tells the Workspace of a message a moment
 * after it, and longer in a burst, so someone can join meanwhile, and a message from before they did is
 * never theirs to read. In a room it writes only the rows of those not marked already, which a message in
 * a DM writes too, to count it. Nothing changes once the Workspace has applied the message's event, so
 * one delivered again is applied once.
 */
export const MARK_UNREAD = `UPDATE memberships SET unread_at = coalesce(unread_at, ?1), unread_count = unread_count + 1
  WHERE room_id = ?2 AND created_at <= ?1 AND involvement <> 'invisible' AND user_id <> ?3
    AND (unread_at IS NULL OR EXISTS (SELECT 1 FROM rooms WHERE id = ?2 AND kind = 'direct'))
    AND user_id NOT IN (SELECT value FROM json_each(?4)) AND ?5 > (SELECT applied_seq FROM rooms WHERE id = ?2) AND NOT ${blockedBy("?3")}
  RETURNING user_id, unread_at, unread_count, mention_count`;

/**
 * Counts a mention for each of room ?1's members a message by ?2, numbered ?4 and written at ?5, notifies
 * with @channel or @everyone: those `MARK_UNREAD` marks, who were in the room by then, haven't hidden it,
 * aren't among the people the JSON list ?3 names, who are viewing it, and haven't blocked ?2, at Nothing
 * too, as Slack counts a muted channel's mentions. Once applied, the message counts for nobody again.
 */
export const COUNT_ROOM_MENTION = `UPDATE memberships SET mention_count = mention_count + 1
  WHERE room_id = ?1 AND created_at <= ?5 AND involvement <> 'invisible' AND user_id <> ?2 AND user_id NOT IN (SELECT value FROM json_each(?3))
    AND ?4 > (SELECT applied_seq FROM rooms WHERE id = ?1) AND NOT ${blockedBy("?2")}
  RETURNING user_id, unread_at, unread_count, mention_count`;

/**
 * Counts a mention, as `COUNT_ROOM_MENTION` does of a message written at ?6, for each of them the JSON
 * list ?5 names: whom the message mentions by name, and with @here those active. A DM counts all its
 * messages instead.
 */
export const COUNT_MENTIONS = `UPDATE memberships SET mention_count = mention_count + 1
  WHERE room_id = ?1 AND created_at <= ?6 AND involvement <> 'invisible' AND user_id <> ?2 AND user_id NOT IN (SELECT value FROM json_each(?3))
    AND user_id IN (SELECT value FROM json_each(?5)) AND NOT EXISTS (SELECT 1 FROM rooms WHERE id = ?1 AND kind = 'direct')
    AND ?4 > (SELECT applied_seq FROM rooms WHERE id = ?1) AND NOT ${blockedBy("?2")}
  RETURNING user_id, unread_at, unread_count, mention_count`;

/** A membership whose mark `MARK_UNREAD`, `MARK_READ` or a mention's count changed, as it is now. */
interface MarkRow {
  user_id: UserId;
  unread_at: string | null;
  unread_count: number;
  mention_count: number;
}

/** The mark `row` leaves, with its count where messages are `counted`, or else its mentions' count if it has any, or null for none. */
const markOf = (row: MarkRow, counted: boolean): Mark | null => {
  if (row.unread_at === null) return null;
  if (counted) return { at: row.unread_at, count: Math.max(row.unread_count, 1) };
  return { at: row.unread_at, ...(row.mention_count > 0 && { mentions: row.mention_count }) };
};

/** Clears someone's unread mark on a room, and its counts, answering a row if there was one, once for each event. */
export const MARK_READ = `UPDATE memberships SET unread_at = NULL, unread_count = 0, mention_count = 0
  WHERE room_id = ?1 AND user_id = ?2 AND unread_at IS NOT NULL AND ?3 > (SELECT applied_seq FROM rooms WHERE id = ?1)
  RETURNING user_id, unread_at, unread_count, mention_count`;

/**
 * Updates `thread_follows` for a reply ?10 (written at ?3 by ?4, numbered ?11) in thread ?2 of room ?1:
 * drives from existing active followers, the reply's computed participant/mention list ?7, and 1:1 DM
 * members (skipping explicitly unfollowed members unless they are the author or directly `@mentioned` in ?8).
 * Applies 3-way visibility: thread viewers (?5) or author clear unread state; room-only viewers (?6 on
 * `alsoSend` ?9 = 1) preserve existing unread state; unseen followers increment unread and mention counts
 * and pin `unread_at` / `unread_message_id` to the first unread reply.
 */
export const FOLLOW_REPLY = `INSERT INTO thread_follows (user_id, room_id, thread_id, following, replied_at, unread_at, unread_message_id, unread_count, mention_count)
  SELECT user_id, ?1, ?2, 1, ?3,
    CASE WHEN seen THEN NULL ELSE ?3 END,
    CASE WHEN seen THEN NULL ELSE ?10 END,
    CASE WHEN seen THEN 0 ELSE 1 END,
    CASE WHEN seen THEN 0 WHEN mentioned THEN 1 ELSE 0 END
  FROM (
    SELECT candidates.user_id,
      (candidates.user_id = ?4
        OR candidates.user_id IN (SELECT value FROM json_each(?5))
        OR (?9 = 1 AND candidates.user_id IN (SELECT value FROM json_each(?6)))) AS seen,
      (candidates.user_id IN (SELECT value FROM json_each(?8))) AS mentioned
    FROM (
      SELECT user_id FROM thread_follows WHERE room_id = ?1 AND thread_id = ?2 AND following = 1
      UNION ALL
      SELECT value AS user_id FROM json_each(?7)
        WHERE NOT EXISTS (SELECT 1 FROM thread_follows AS existing WHERE existing.user_id = value AND existing.room_id = ?1 AND existing.thread_id = ?2 AND existing.following = 1)
      UNION ALL
      SELECT dm_members.user_id FROM rooms AS dm
        JOIN memberships AS dm_members ON dm_members.room_id = dm.id
        WHERE dm.id = ?1 AND dm.kind = 'direct'
          AND (SELECT count(*) FROM memberships AS m2 WHERE m2.room_id = dm.id) <= 2
          AND dm_members.user_id NOT IN (SELECT value FROM json_each(?7))
          AND NOT EXISTS (SELECT 1 FROM thread_follows AS existing WHERE existing.user_id = dm_members.user_id AND existing.room_id = ?1 AND existing.thread_id = ?2 AND existing.following = 1)
    ) AS candidates
    JOIN memberships ON memberships.room_id = ?1 AND memberships.user_id = candidates.user_id
    LEFT JOIN thread_follows AS prior ON prior.user_id = candidates.user_id AND prior.room_id = ?1 AND prior.thread_id = ?2
    WHERE memberships.created_at <= ?3
      AND ?11 > (SELECT applied_seq FROM rooms WHERE id = ?1)
      AND NOT ${blockedBy("?4")}
      AND (prior.following IS NULL OR prior.following = 1
        OR candidates.user_id = ?4
        OR candidates.user_id IN (SELECT value FROM json_each(?8)))
  ) WHERE true
  ON CONFLICT (user_id, room_id, thread_id) DO UPDATE SET
    following = 1,
    replied_at = CASE WHEN thread_follows.replied_at IS NULL OR excluded.replied_at > thread_follows.replied_at THEN excluded.replied_at ELSE thread_follows.replied_at END,
    unread_at = CASE
      WHEN excluded.unread_count = 1 THEN coalesce(thread_follows.unread_at, excluded.unread_at)
      WHEN thread_follows.user_id = ?4 OR thread_follows.user_id IN (SELECT value FROM json_each(?5)) THEN NULL
      ELSE thread_follows.unread_at
    END,
    unread_message_id = CASE
      WHEN excluded.unread_count = 1 THEN coalesce(thread_follows.unread_message_id, excluded.unread_message_id)
      WHEN thread_follows.user_id = ?4 OR thread_follows.user_id IN (SELECT value FROM json_each(?5)) THEN NULL
      ELSE thread_follows.unread_message_id
    END,
    unread_count = CASE
      WHEN excluded.unread_count = 1 THEN thread_follows.unread_count + 1
      WHEN thread_follows.user_id = ?4 OR thread_follows.user_id IN (SELECT value FROM json_each(?5)) THEN 0
      ELSE thread_follows.unread_count
    END,
    mention_count = CASE
      WHEN excluded.unread_count = 1 THEN thread_follows.mention_count + excluded.mention_count
      WHEN thread_follows.user_id = ?4 OR thread_follows.user_id IN (SELECT value FROM json_each(?5)) THEN 0
      ELSE thread_follows.mention_count
    END
  RETURNING user_id, unread_count, following`;

/** Clears ?2's unread state on thread ?3 in room ?1 from a room log event numbered ?4, once applied. */
export const READ_THREAD = `UPDATE thread_follows SET unread_at = NULL, unread_message_id = NULL, unread_count = 0, mention_count = 0
  WHERE user_id = ?2 AND room_id = ?1 AND thread_id = ?3 AND unread_at IS NOT NULL AND ?4 > (SELECT applied_seq FROM rooms WHERE id = ?1)
  RETURNING user_id, 1 AS recount, following`;

/** Clears ?1's unread state on thread ?3 in room ?2 directly (from `POST .../read` without an `upTo` bound). */
export const MARK_THREAD_READ = `UPDATE thread_follows SET unread_at = NULL, unread_message_id = NULL, unread_count = 0, mention_count = 0
  WHERE user_id = ?1 AND room_id = ?2 AND thread_id = ?3 AND unread_at IS NOT NULL
  RETURNING user_id`;

/** Clears ?1's unread state on thread ?3 in room ?2 only if no reply newer than ?4 (`upTo`) has arrived. */
export const MARK_THREAD_READ_UP_TO = `UPDATE thread_follows SET unread_at = NULL, unread_message_id = NULL, unread_count = 0, mention_count = 0
  WHERE user_id = ?1 AND room_id = ?2 AND thread_id = ?3 AND unread_at IS NOT NULL AND replied_at <= ?4
  RETURNING user_id`;

/** Clears every unread followed thread of ?1's in rooms they haven't hidden (`POST /api/threads/read`). */
export const MARK_ALL_THREADS_READ = `UPDATE thread_follows SET unread_at = NULL, unread_message_id = NULL, unread_count = 0, mention_count = 0
  WHERE user_id = ?1 AND following = 1 AND unread_at IS NOT NULL AND replied_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM memberships WHERE memberships.user_id = thread_follows.user_id AND memberships.room_id = thread_follows.room_id AND memberships.involvement <> 'invisible')
  RETURNING thread_id`;

/** Deletes all follows for thread ?2 in room ?1 once deleted for good (event ?3). */
export const FORGET_THREAD = `DELETE FROM thread_follows
  WHERE room_id = ?1 AND thread_id = ?2 AND ?3 > (SELECT applied_seq FROM rooms WHERE id = ?1)
  RETURNING user_id, (following = 1 AND unread_at IS NOT NULL) AS recount, following`;

/** Resets reply/unread state when an undeleted parent ?2 in room ?1 loses its last reply (event ?3). */
export const EMPTY_THREAD = `UPDATE thread_follows
  SET replied_at = NULL, unread_at = NULL, unread_message_id = NULL, unread_count = 0, mention_count = 0
  WHERE room_id = ?1 AND thread_id = ?2 AND replied_at IS NOT NULL AND ?3 > (SELECT applied_seq FROM rooms WHERE id = ?1)
  RETURNING user_id, following AS recount, following`;

/**
 * Active followers of thread ?2 in room ?1 to nudge when a message in it changes (event ?3), whose newest
 * reply then came at ?4, recounting those whose unread replies all came after it, so were deleted.
 */
export const THREAD_CHANGED_FOLLOWERS = `SELECT user_id, coalesce(unread_at > ?4, 0) AS recount, 1 AS following FROM thread_follows
  WHERE room_id = ?1 AND thread_id = ?2 AND following = 1 AND ?3 > (SELECT applied_seq FROM rooms WHERE id = ?1)`;

/**
 * Keeps thread ?2 in room ?1 from seeming to have a reply newer than ?4, when its newest reply came as a
 * message in it changed (event ?3), as a reply deleted can have been, and clears the unread state of each
 * follower whose unread replies all came after it, which `THREAD_CHANGED_FOLLOWERS` read first.
 */
export const TRIM_THREAD = `UPDATE thread_follows SET
    replied_at = CASE WHEN replied_at > ?4 THEN ?4 ELSE replied_at END,
    unread_at = CASE WHEN unread_at > ?4 THEN NULL ELSE unread_at END,
    unread_message_id = CASE WHEN unread_at > ?4 THEN NULL ELSE unread_message_id END,
    unread_count = CASE WHEN unread_at > ?4 THEN 0 ELSE unread_count END,
    mention_count = CASE WHEN unread_at > ?4 THEN 0 ELSE mention_count END
  WHERE room_id = ?1 AND thread_id = ?2 AND (replied_at > ?4 OR unread_at > ?4) AND ?3 > (SELECT applied_seq FROM rooms WHERE id = ?1)`;

/** Manually follows thread ?3 in room ?2 for member ?1, storing its latest reply time ?4 (or NULL if 0 replies). */
export const FOLLOW_THREAD = `INSERT INTO thread_follows (user_id, room_id, thread_id, following, replied_at, unread_at, unread_message_id, unread_count, mention_count)
  SELECT ?1, ?2, ?3, 1, ?4, NULL, NULL, 0, 0
  WHERE EXISTS (SELECT 1 FROM memberships WHERE room_id = ?2 AND user_id = ?1)
  ON CONFLICT (user_id, room_id, thread_id) DO UPDATE SET
    following = 1,
    replied_at = CASE
      WHEN thread_follows.replied_at IS NULL THEN excluded.replied_at
      WHEN excluded.replied_at IS NULL THEN thread_follows.replied_at
      WHEN excluded.replied_at > thread_follows.replied_at THEN excluded.replied_at
      ELSE thread_follows.replied_at
    END
  RETURNING user_id`;

/** Explicitly unfollows thread ?3 in room ?2 for member ?1, clearing any unread/mention counts on it. */
export const UNFOLLOW_THREAD = `INSERT INTO thread_follows (user_id, room_id, thread_id, following, replied_at, unread_at, unread_message_id, unread_count, mention_count)
  SELECT ?1, ?2, ?3, 0, NULL, NULL, NULL, 0, 0
  WHERE EXISTS (SELECT 1 FROM memberships WHERE room_id = ?2 AND user_id = ?1)
  ON CONFLICT (user_id, room_id, thread_id) DO UPDATE SET
    following = 0,
    unread_at = NULL,
    unread_message_id = NULL,
    unread_count = 0,
    mention_count = 0
  RETURNING user_id`;

/**
 * Unread thread counts `[unread, mentions, badgeUnread]` for each user in JSON list ?1 across non-hidden
 * rooms, reading only the covering unread partial index.
 */
export const UNREAD_THREADS = `SELECT ids.value AS user_id, (
    SELECT json_array(
      count(*),
      coalesce(sum(thread_follows.mention_count), 0),
      coalesce(sum(CASE WHEN memberships.involvement <> 'nothing' OR thread_follows.mention_count > 0 THEN 1 ELSE 0 END), 0)
    )
    FROM thread_follows
    JOIN memberships ON memberships.user_id = thread_follows.user_id AND memberships.room_id = thread_follows.room_id
    WHERE thread_follows.user_id = ids.value AND thread_follows.following = 1 AND thread_follows.unread_at IS NOT NULL AND thread_follows.replied_at IS NOT NULL
      AND memberships.involvement <> 'invisible'
  ) AS counts
  FROM json_each(?1) AS ids`;

/** Members who have an unread followed thread in room ?1, read through the unread room partial index. */
export const UNREAD_THREAD_FOLLOWERS = `SELECT DISTINCT user_id FROM thread_follows
  WHERE room_id = ?1 AND following = 1 AND unread_at IS NOT NULL`;

const FOLLOWED_THREAD_COLUMNS = `thread_follows.room_id AS roomId, thread_follows.thread_id AS threadId,
  thread_follows.unread_count AS unread, thread_follows.mention_count AS mentions,
  thread_follows.unread_at AS unreadAt, thread_follows.unread_message_id AS unreadMessageId,
  thread_follows.replied_at AS repliedAt`;

/** Unread followed threads for ?1 in non-hidden rooms, newest reply first (zero-sort index scan). */
export const FOLLOWED_THREADS_UNREAD = `SELECT ${FOLLOWED_THREAD_COLUMNS}
  FROM thread_follows
  JOIN memberships ON memberships.user_id = thread_follows.user_id AND memberships.room_id = thread_follows.room_id
  WHERE thread_follows.user_id = ?1 AND thread_follows.following = 1 AND thread_follows.unread_at IS NOT NULL AND thread_follows.replied_at IS NOT NULL
    AND memberships.involvement <> 'invisible'
  ORDER BY thread_follows.replied_at DESC, thread_follows.thread_id DESC
  LIMIT ?2`;

/** Next page of unread followed threads for ?1 after cursor (?2, ?3), newest reply first. */
export const FOLLOWED_THREADS_UNREAD_AFTER = `SELECT ${FOLLOWED_THREAD_COLUMNS}
  FROM thread_follows
  JOIN memberships ON memberships.user_id = thread_follows.user_id AND memberships.room_id = thread_follows.room_id
  WHERE thread_follows.user_id = ?1 AND thread_follows.following = 1 AND thread_follows.unread_at IS NOT NULL AND thread_follows.replied_at IS NOT NULL
    AND (thread_follows.replied_at, thread_follows.thread_id) < (?2, ?3)
    AND memberships.involvement <> 'invisible'
  ORDER BY thread_follows.replied_at DESC, thread_follows.thread_id DESC
  LIMIT ?4`;

/** Read followed threads for ?1 in non-hidden rooms, newest reply first (zero-sort index scan). */
export const FOLLOWED_THREADS_READ = `SELECT ${FOLLOWED_THREAD_COLUMNS}
  FROM thread_follows
  JOIN memberships ON memberships.user_id = thread_follows.user_id AND memberships.room_id = thread_follows.room_id
  WHERE thread_follows.user_id = ?1 AND thread_follows.following = 1 AND thread_follows.unread_at IS NULL AND thread_follows.replied_at IS NOT NULL
    AND memberships.involvement <> 'invisible'
  ORDER BY thread_follows.replied_at DESC, thread_follows.thread_id DESC
  LIMIT ?2`;

/** Next page of read followed threads for ?1 after cursor (?2, ?3), newest reply first. */
export const FOLLOWED_THREADS_READ_AFTER = `SELECT ${FOLLOWED_THREAD_COLUMNS}
  FROM thread_follows
  JOIN memberships ON memberships.user_id = thread_follows.user_id AND memberships.room_id = thread_follows.room_id
  WHERE thread_follows.user_id = ?1 AND thread_follows.following = 1 AND thread_follows.unread_at IS NULL AND thread_follows.replied_at IS NOT NULL
    AND (thread_follows.replied_at, thread_follows.thread_id) < (?2, ?3)
    AND memberships.involvement <> 'invisible'
  ORDER BY thread_follows.replied_at DESC, thread_follows.thread_id DESC
  LIMIT ?4`;

/** Stored follow/unread state for user ?1 on thread ?3 in room ?2, plus whether room ?2 is a 1:1 DM. */
export const THREAD_STATE = `SELECT thread_follows.following,
    thread_follows.unread_at AS unreadAt,
    thread_follows.unread_message_id AS unreadMessageId,
    (rooms.kind = 'direct' AND (SELECT count(*) FROM memberships WHERE room_id = rooms.id) <= 2) AS directPair
  FROM rooms
  LEFT JOIN thread_follows ON thread_follows.user_id = ?1 AND thread_follows.room_id = rooms.id AND thread_follows.thread_id = ?3
  WHERE rooms.id = ?2`;

/** Every explicit follow or unfollow row user ?1 has in room ?2, via primary-key prefix. */
export const ROOM_THREAD_FOLLOWS = `SELECT thread_id, following FROM thread_follows WHERE user_id = ?1 AND room_id = ?2`;

interface ThreadCountsRow {
  user_id: UserId;
  counts: string;
}

const parseThreadCounts = (raw: string | undefined): ThreadCounts => {
  if (!raw) return { unread: 0, mentions: 0, badgeUnread: 0 };
  const [unread = 0, mentions = 0, badgeUnread = 0] = JSON.parse(raw) as [number, number, number];
  return { unread, mentions, badgeUnread };
};

/**
 * Everyone in DM ?1, to tell of a message in it, numbered ?2, that the Workspace hasn't applied yet,
 * and nobody for any other room or a message applied before.
 */
const TOLD_OF_DIRECT_MESSAGE = `SELECT user_id FROM memberships
  WHERE room_id = ?1 AND ?2 > (SELECT applied_seq FROM rooms WHERE id = ?1 AND kind = 'direct')`;

/**
 * Where a new message, numbered ?4 and written at ?7, by ?2 in room ?1 is pushed, to those of the room's
 * active members `whom` picks who were in it by then, as `MARK_UNREAD` marks: to the subscriptions of each
 * but its author, those who have blocked its author and the people a JSON list ?3 names, who are viewing
 * it, or its thread for a reply sent only there, those at all messages first, then those at @mentions,
 * each in the order they were saved. Guests are left out unless ?5 says they can stay signed in, and
 * anyone whose notifications are paused past ?6, now (`notPaused`). Each comes with the room, its author's
 * name and the count its push sets the badge to: how many of its owner's conversations Activity counts
 * (`badgeOf`). Nothing once the Workspace has applied the message's event.
 */
const pushesOfMessage = (whom: string, { table, columns }: PushTarget) => `SELECT ${columns},
    ${badgeOf("memberships.user_id")} AS badge,
    rooms.kind, rooms.name, (SELECT name FROM users AS authors WHERE authors.id = ?2) AS author_name
  FROM rooms
    JOIN memberships ON memberships.room_id = rooms.id
    JOIN users ON users.id = memberships.user_id
    JOIN ${table} ON ${table}.user_id = memberships.user_id
  WHERE ${reachedByMessage(whom)}
  ORDER BY memberships.involvement = 'mentions', ${table}.id`;

/**
 * Whom of room ?1's members a new message, numbered ?4 and written at ?7, by ?2 reaches, as
 * `pushesOfMessage` says, for the rows `memberships` and `users` read: those `whom` picks.
 */
const reachedByMessage = (whom: string) => `rooms.id = ?1 AND ?4 > rooms.applied_seq AND memberships.user_id <> ?2 AND memberships.created_at <= ?7 AND users.status = ${ACTIVE}
    AND (users.guest = 0 OR ?5 = 1) AND ${notPaused("?6")} AND memberships.user_id NOT IN (SELECT value FROM json_each(?3)) AND NOT ${blockedBy("?2")}
    AND ${whom}`;

/**
 * Whose apps a new message is sent to as a notification: whom it reaches, as `pushesOfMessage` pushes it
 * to their subscriptions, of those the JSON list `apps`, a parameter, names, whose apps show notifications
 * themselves. Each comes once, with the room and its author's name.
 */
const notificationsOfMessage = (whom: string, apps: string) => `SELECT memberships.user_id, rooms.kind, rooms.name,
    (SELECT name FROM users AS authors WHERE authors.id = ?2) AS author_name
  FROM rooms
    JOIN memberships ON memberships.room_id = rooms.id
    JOIN users ON users.id = memberships.user_id
  WHERE ${reachedByMessage(whom)} AND memberships.user_id IN (SELECT value FROM json_each(${apps}))`;

/**
 * Whom a top-level message reaches, for `MESSAGE_PUSHES` and `MESSAGE_NOTIFICATIONS`: those at all
 * messages, and those at @mentions whom it mentions (a JSON list ?8).
 */
const REACHED_BY_MESSAGE = `(memberships.involvement = 'everything'
    OR (memberships.involvement = 'mentions' AND memberships.user_id IN (SELECT value FROM json_each(?8))))`;

/**
 * Whom a reply in thread ?10 reaches, for `THREAD_REPLY_PUSHES` and `THREAD_REPLY_NOTIFICATIONS` (which
 * run after `FOLLOW_REPLY` in the same batch): those at all messages when also sent to the room (?8 = 1),
 * and those at @mentions or all messages whom it directly mentions (?9) or who follow thread ?10
 * (`thread_follows.following = 1`). Muted (`nothing`) and hidden (`invisible`) rooms stay silent.
 */
const REACHED_BY_THREAD_REPLY = `((memberships.involvement = 'everything' AND ?8 = 1) OR (memberships.involvement IN ('everything', 'mentions')
    AND (memberships.user_id IN (SELECT value FROM json_each(?9))
      OR EXISTS (SELECT 1 FROM thread_follows WHERE thread_follows.user_id = memberships.user_id AND thread_follows.room_id = ?1 AND thread_follows.thread_id = ?10 AND thread_follows.following = 1))))`;

/**
 * Whom a new message that notifies everyone in its room, as @channel does, and @everyone in an open room,
 * where everyone is, reaches, for `ROOM_MENTION_PUSHES` and `ROOM_MENTION_NOTIFICATIONS`: those at
 * @mentions or all messages, as a mention of each of them would.
 */
const REACHED_BY_ROOM_MENTION = `memberships.involvement IN ('everything', 'mentions')`;

/** Where a top-level message is pushed (`pushesOfMessage`), to those `REACHED_BY_MESSAGE` picks. */
export const MESSAGE_PUSHES = pushesOfMessage(REACHED_BY_MESSAGE, WEB_PUSH_TARGET);

/** Where a thread reply is pushed (`pushesOfMessage`), to those `REACHED_BY_THREAD_REPLY` picks. */
export const THREAD_REPLY_PUSHES = pushesOfMessage(REACHED_BY_THREAD_REPLY, WEB_PUSH_TARGET);

/** Where a new message that notifies everyone in its room is pushed (`pushesOfMessage`), to those `REACHED_BY_ROOM_MENTION` picks. */
export const ROOM_MENTION_PUSHES = pushesOfMessage(REACHED_BY_ROOM_MENTION, WEB_PUSH_TARGET);

/** The same as `MESSAGE_PUSHES`, to the devices of those it's pushed to, which the same rules choose. */
export const MESSAGE_DEVICE_PUSHES = pushesOfMessage(REACHED_BY_MESSAGE, DEVICE_PUSH_TARGET);

/** The same as `THREAD_REPLY_PUSHES`, to the devices of those it's pushed to. */
export const THREAD_REPLY_DEVICE_PUSHES = pushesOfMessage(REACHED_BY_THREAD_REPLY, DEVICE_PUSH_TARGET);

/** The same as `ROOM_MENTION_PUSHES`, to the devices of those it's pushed to. */
export const ROOM_MENTION_DEVICE_PUSHES = pushesOfMessage(REACHED_BY_ROOM_MENTION, DEVICE_PUSH_TARGET);

/** The statements finding where a new message is pushed: to browsers' subscriptions, and to devices. */
const WEB_MESSAGE_PUSHES = { room: ROOM_MENTION_PUSHES, reply: THREAD_REPLY_PUSHES, others: MESSAGE_PUSHES };
const DEVICE_MESSAGE_PUSHES = { room: ROOM_MENTION_DEVICE_PUSHES, reply: THREAD_REPLY_DEVICE_PUSHES, others: MESSAGE_DEVICE_PUSHES };

/** Whose apps a top-level message is sent to (`notificationsOfMessage`), of those a JSON list ?9 names, as `MESSAGE_PUSHES` pushes it. */
export const MESSAGE_NOTIFICATIONS = notificationsOfMessage(REACHED_BY_MESSAGE, "?9");

/** Whose apps a thread reply is sent to (`notificationsOfMessage`), of those a JSON list ?11 names, as `THREAD_REPLY_PUSHES` pushes it. */
export const THREAD_REPLY_NOTIFICATIONS = notificationsOfMessage(REACHED_BY_THREAD_REPLY, "?11");

/** Whose apps a new message that notifies everyone in its room is sent to, of those a JSON list ?8 names, as `ROOM_MENTION_PUSHES` pushes it. */
export const ROOM_MENTION_NOTIFICATIONS = notificationsOfMessage(REACHED_BY_ROOM_MENTION, "?8");

/**
 * The statement of `pushes` that finds where the new message of `event`, in room `roomId`, is pushed,
 * with the people a JSON list `seeing` names viewing it, as of `now`: `ROOM_MENTION_PUSHES` (or its
 * devices' statement) for one that notifies everyone in the room, `THREAD_REPLY_PUSHES` for a reply in a
 * thread, and `MESSAGE_PUSHES` for any other, which take those @here notifies, `activeIds`, as mentioned.
 */
function messagePushesOf(
  pushes: { room: string; reply: string; others: string },
  roomId: RoomId,
  event: RoomEvent & { message: PushedMessage },
  seeing: string,
  guests: boolean,
  activeIds: UserId[],
  now: string,
): Statement {
  return reachOf(pushes, roomId, event, seeing, guests, activeIds, now);
}

/**
 * The statement that finds whose apps the new message of `event` is sent to as a notification, as
 * `messagePushesOf` finds where it's pushed, of those a JSON list `apps` names.
 */
function messageNotificationsOf(
  roomId: RoomId,
  event: RoomEvent & { message: PushedMessage },
  seeing: string,
  guests: boolean,
  activeIds: UserId[],
  now: string,
  apps: string,
): Statement {
  return reachOf({ room: ROOM_MENTION_NOTIFICATIONS, reply: THREAD_REPLY_NOTIFICATIONS, others: MESSAGE_NOTIFICATIONS }, roomId, event, seeing, guests, activeIds, now, apps);
}

/**
 * The statement of `reaching` that finds whom the new message of `event` reaches, as `messagePushesOf`
 * says: `room` for one that notifies everyone in the room, `reply` for a reply in a thread, and `others`
 * for any other, given `after` once their parameters are.
 */
function reachOf(
  reaching: { room: string; reply: string; others: string },
  roomId: RoomId,
  { seq, userId, at, threadOnly, message }: RoomEvent & { message: PushedMessage },
  seeing: string,
  guests: boolean,
  activeIds: UserId[],
  now: string,
  ...after: string[]
): Statement {
  const shared = [roomId, userId, seeing, seq, guests ? 1 : 0, now, at] as const;
  if (notifiesEveryone(message)) return statement(reaching.room, ...shared, ...after);
  if (message.parentId !== undefined) {
    return statement(reaching.reply, ...shared, threadOnly ? 0 : 1, JSON.stringify(mentionedBy(message, activeIds)), message.parentId, ...after);
  }
  return statement(reaching.others, ...shared, JSON.stringify(mentionedBy(message, activeIds)), ...after);
}

/** Whether `message` notifies everyone in its room, as @channel does, and @everyone in an open room. */
const notifiesEveryone = (message: PushedMessage) => message.notifies === "channel" || message.notifies === "everyone";

/** Whom `message` mentions by name, and with @here those of `activeIds`, active now, once each. */
const mentionedBy = (message: PushedMessage, activeIds: UserId[]) => (message.notifies === "here" ? [...new Set([...message.mentionIds, ...activeIds])] : message.mentionIds);

/**
 * What counts the mentions a new message sent to room `roomId` makes of the members it notifies or
 * names, with `seeing`, who is viewing the room, and `activeIds`, whom @here notifies, or null for a
 * reply sent only to its thread, which marks the room for nobody, or a message that mentions nobody.
 */
function mentionCountsOf(roomId: RoomId, { seq, userId, at, threadOnly, message }: RoomEvent, seeing: string, activeIds: UserId[]): Statement | null {
  if (!message || threadOnly) return null;
  if (notifiesEveryone(message)) return statement(COUNT_ROOM_MENTION, roomId, userId, seeing, seq, at);
  const mentioned = mentionedBy(message, activeIds);
  return mentioned.length > 0 ? statement(COUNT_MENTIONS, roomId, userId, seeing, seq, JSON.stringify(mentioned), at) : null;
}

/**
 * What updates `thread_follows` for an event in room `roomId`, given `threadSeeing` (strictly thread
 * viewers) and `roomSeeing` (room viewers, used only on `alsoSend` replies): a reply marks/follows via
 * `FOLLOW_REPLY`, `thread-read` clears via `READ_THREAD`, `thread-gone` deletes via `FORGET_THREAD`,
 * `thread-emptied` resets via `EMPTY_THREAD`, and `thread-changed` looks up active followers to nudge
 * via `THREAD_CHANGED_FOLLOWERS`, before `threadTrimOf` trims what it says of the thread.
 */
function threadMarkOf(roomId: RoomId, event: RoomEvent, threadSeeing: string, roomSeeing: string): Statement | null {
  const { seq, kind, userId, at, threadOnly, message, threadId } = event;
  if (kind === "thread-read" && threadId !== undefined) return statement(READ_THREAD, roomId, userId, threadId, seq);
  if (kind === "thread-gone" && threadId !== undefined) return statement(FORGET_THREAD, roomId, threadId, seq);
  if (kind === "thread-emptied" && threadId !== undefined) return statement(EMPTY_THREAD, roomId, threadId, seq);
  if (kind === "thread-changed" && threadId !== undefined) return statement(THREAD_CHANGED_FOLLOWERS, roomId, threadId, seq, at);
  if (!isNewMessage(event) || message?.parentId === undefined) return null;
  const followers = [...new Set([...(message.followerIds ?? []), userId, ...message.mentionIds])];
  return statement(
    FOLLOW_REPLY,
    roomId,
    message.parentId,
    at,
    userId,
    threadSeeing,
    roomSeeing,
    JSON.stringify(followers),
    JSON.stringify(message.mentionIds),
    threadOnly ? 0 : 1,
    message.id,
    seq,
  );
}

/** What trims a thread's follows in room `roomId` to when its newest reply came, after a `thread-changed` event's nudge reads them. */
function threadTrimOf(roomId: RoomId, { seq, kind, at, threadId }: RoomEvent): Statement | null {
  return kind === "thread-changed" && threadId !== undefined ? statement(TRIM_THREAD, roomId, threadId, seq, at) : null;
}

/** How many people are in room ?1 but ?2, those whose accounts are active, but bots, which no mention notifies. */
const NOTIFIED_MEMBERS = `SELECT count(*) AS people FROM memberships JOIN users ON users.id = memberships.user_id
  WHERE memberships.room_id = ?1 AND memberships.user_id <> ?2 AND users.status = ${ACTIVE} AND users.role <> ${BOT}`;

/** How many of them the JSON array ?3 names, as @here notifies those active now. */
const NOTIFIED_ACTIVE_MEMBERS = `${NOTIFIED_MEMBERS} AND memberships.user_id IN (SELECT value FROM json_each(?3))`;

/**
 * Whether a message by ?2 in room ?1 can notify the room with a special mention: it's a room, not a DM,
 * that allows them, and ?2 isn't an AI agent, a bot without a token, as @ember and the agents
 * administrators make are. And whether it can with @everyone too: the room is open, so everyone is in it,
 * and ?2 isn't a guest, as Slack's guests can't use it. With whether ?2 is an administrator and the
 * account's settings, which can keep either to administrators.
 */
const NOTIFIES_ROOM = `SELECT rooms.kind = 'open' AND users.guest = 0 AS everyone, users.role = ${ADMINISTRATOR} AS administrator,
    (SELECT settings FROM accounts) AS settings
  FROM rooms, users
  WHERE rooms.id = ?1 AND rooms.kind <> 'direct' AND rooms.channel_mentions_allowed = 1 AND users.id = ?2
    AND NOT (users.role = ${BOT} AND users.bot_token IS NULL)`;

/**
 * Whether push subscription ?1 is still saved, for someone active who hasn't paused their notifications
 * past ?2, now. Its id is never another's, as AUTOINCREMENT numbers them.
 */
const PUSHABLE = `SELECT 1 FROM push_subscriptions JOIN users ON users.id = push_subscriptions.user_id
  WHERE push_subscriptions.id = ?1 AND users.status = ${ACTIVE} AND ${notPaused("?2")}`;

/** Whether device ?1 is still saved, for someone active whose notifications aren't paused past ?2, as `PUSHABLE` asks of a subscription. */
const DEVICE_PUSHABLE = `SELECT 1 FROM device_tokens JOIN users ON users.id = device_tokens.user_id
  WHERE device_tokens.id = ?1 AND users.status = ${ACTIVE} AND ${notPaused("?2")}`;

/** A subscription a push goes to, and the count it sets the badge to. */
export interface DeliveryRow {
  id: number;
  endpoint: string;
  p256dh_key: string;
  auth_key: string;
  badge: number;
}

/** A device a push goes to. */
export interface DeviceRow {
  id: number;
  token: string;
  environment: DeviceEnvironment;
  origin: string;
  user_id: UserId;
  platform: DevicePlatform;
}

/** A device as its owner sees it listed. */
const DEVICE_COLUMNS = `id, token, platform, environment, origin, device_name, updated_at`;

interface SavedDeviceRow {
  id: number;
  token: string;
  platform: DevicePlatform;
  environment: DeviceEnvironment;
  origin: string;
  device_name: string;
  updated_at: string;
}

const savedDeviceOf = (row: SavedDeviceRow): SavedDeviceToken => ({
  id: row.id,
  token: row.token,
  platform: row.platform,
  environment: row.environment,
  origin: row.origin,
  deviceName: row.device_name,
  updatedAt: row.updated_at,
});

/** The room a message's push is from, and its author's name. */
interface PushedRoomRow {
  kind: RoomKind;
  name: string | null;
  author_name: string;
}

/** The room an invitation's push is into, and the name of whoever invites. */
interface InvitedRoomRow {
  kind: RoomKind;
  name: string | null;
  inviter_name: string;
}

/** Someone a new message's notification is for, with its room and its author's name. */
interface NotifiedRow extends UserIdRow {
  kind: RoomKind;
  name: string | null;
  author_name: string;
}

/** Someone an invitation's notification is for, with its room and the name of whoever invites. */
interface InvitedRow extends UserIdRow {
  kind: RoomKind;
  name: string | null;
  inviter_name: string;
}
type PushRow = DeliveryRow & PushedRoomRow;

type InvitationPushRow = DeliveryRow & InvitedRoomRow;

/**
 * Someone's push subscription ?1, to send a test push to, with the count it sets the badge to, as
 * `MESSAGE_PUSHES` counts it, and nothing when it's someone else's, ?2 being whose it should be.
 */
const TEST_PUSH = `SELECT id, endpoint, p256dh_key, auth_key,
    ${badgeOf("push_subscriptions.user_id")} AS badge
  FROM push_subscriptions WHERE id = ?1 AND user_id = ?2`;

/** Someone's device ?1, to send a test push to, and nothing when it's someone else's, ?2 being whose it should be. */
const TEST_DEVICE_PUSH = `SELECT id, token, environment, origin, user_id, platform FROM device_tokens WHERE id = ?1 AND user_id = ?2`;

export const deviceDeliveryOf = (row: DeviceRow): DeviceDelivery => ({
  deviceId: row.id,
  token: row.token,
  environment: row.environment,
  origin: row.origin,
  userId: row.user_id,
  platform: row.platform,
});

export const deliveryOf = (row: DeliveryRow): PushDelivery => ({
  subscriptionId: row.id,
  endpoint: row.endpoint,
  p256dhKey: row.p256dh_key,
  authKey: row.auth_key,
  badge: row.badge,
});

/** Whether `id`, a parameter, is an active administrator's, as a statement asks of whoever it reads `users` for. */
const administratorIs = (id: string) => `EXISTS (SELECT 1 FROM users AS askers WHERE askers.id = ${id} AND askers.role = ${ADMINISTRATOR} AND askers.status = ${ACTIVE})`;

/**
 * Whether the user `users` reads is listed to `asker`, a parameter: anyone but an AI agent only
 * administrators' direct messages reach, deleted or not, which only an administrator is told of.
 */
const listedTo = (asker: string) => `(users.agent_access IS NOT 'admin-dms' OR ${administratorIs(asker)})`;

/**
 * Whether `asker`, a parameter, can ask the user `users` reads: anyone can, unless it's an AI agent kept
 * for administrators, which only an administrator mentions or writes to.
 */
const askedBy = (asker: string) => `(users.agent_access IS NULL OR ${administratorIs(asker)})`;

/**
 * Whether the bot `users` reads answers `asker` in room `room`, both parameters: any does, unless it's an
 * AI agent kept for administrators, which answers only an administrator, and one only their direct
 * messages reach only where everyone else in the room is an administrator, so that nobody else reads
 * what it says: no member, and nobody with the key of a bot there, which reads the room and is sent it.
 */
const answersTo = (asker: string, room: string) => `(users.agent_access IS NULL OR (${administratorIs(asker)}
    AND (users.agent_access <> 'admin-dms' OR NOT EXISTS (SELECT 1 FROM memberships AS others JOIN users AS people ON people.id = others.user_id
      WHERE others.room_id = ${room} AND others.user_id <> users.id AND people.role <> ${ADMINISTRATOR}))))`;

/**
 * The bots a new message, numbered ?4, by ?2 in room ?1 goes to: in a DM, the active bots in it, and in
 * any other room, the active bots in it whom the message mentions, a JSON list ?3, and the AI agent in its
 * conversation, if it has one that can be (`listening` 1); never its author. They're the bots with
 * webhooks, which it's delivered to, and @ember and the agents, which answer it (`answers` 1) unless a
 * bot wrote it, @ember or an agent among them, so that bots can't keep each other talking, or it's from
 * someone an agent kept for administrators doesn't answer (`answersTo`). Each comes with the room's name,
 * but a DM's, and the author's, and its id: a bot's webhook `BOT_WEBHOOK` reads once the delivery's turn
 * comes. Nothing once the Workspace has applied the message's event. Webhooks and agents are few, so
 * they're read first, with @ember, and each one's bot and membership found by their keys.
 */
export const MESSAGE_BOTS = `SELECT users.id, bots.answers,
    users.id NOT IN (SELECT value FROM json_each(?3)) AND NOT EXISTS (SELECT 1 FROM rooms WHERE id = ?1 AND kind = 'direct') AS listening,
    (SELECT name FROM rooms WHERE id = ?1 AND kind <> 'direct') AS room_name, (SELECT name FROM users AS authors WHERE authors.id = ?2) AS author_name
  FROM (SELECT user_id, 0 AS answers FROM webhooks UNION ALL SELECT '${ASSISTANT_ID}', 1 UNION ALL SELECT user_id, 1 FROM agents) AS bots
    CROSS JOIN users ON users.id = bots.user_id
  WHERE users.role = ${BOT} AND users.status = ${ACTIVE} AND users.id <> ?2
    AND (bots.answers = 0 OR NOT EXISTS (SELECT 1 FROM users AS authors WHERE authors.id = ?2 AND authors.role = ${BOT}))
    AND EXISTS (SELECT 1 FROM memberships WHERE memberships.room_id = ?1 AND memberships.user_id = users.id)
    AND (users.id IN (SELECT value FROM json_each(?3)) OR EXISTS (SELECT 1 FROM rooms WHERE id = ?1 AND kind = 'direct')
      OR (bots.answers = 1 AND users.agent_access IS NULL AND EXISTS (SELECT 1 FROM rooms WHERE id = ?1 AND kind <> 'direct' AND listener_id = users.id)))
    AND ${answersTo("?2", "?1")}
    AND ?4 > (SELECT applied_seq FROM rooms WHERE id = ?1)
  ORDER BY lower(users.name), users.id`;

/**
 * A bot a new message goes to, as `MESSAGE_BOTS` finds it, whether it answers it, as @ember and the
 * agents do, and whether it only hears it, as the AI agent in the room's conversation, which nobody asked.
 */
interface MessageBotRow {
  id: UserId;
  answers: number;
  listening: number;
  room_name: string | null;
  author_name: string;
}

/**
 * Where a new message goes, from the rows `MESSAGE_BOTS` found for it: to bots' webhooks, and to @ember
 * and the agents to answer, or to hear, with the thread it's in, if it's in one. One that asks @ember or
 * an agent something is theirs to answer, so the AI agent in the room's conversation doesn't hear it.
 */
function messageDeliveries({ userId, message }: RoomEvent, rows: MessageBotRow[]): Array<AssistantAsk & { answers: boolean }> {
  const asks = rows.some((row) => row.answers === 1 && row.listening === 0);
  const delivered = asks ? rows.filter((row) => row.answers === 0 || row.listening === 0) : rows;
  return delivered.map((row) => ({
    messageId: message!.id,
    author: { id: userId, name: row.author_name },
    roomName: row.room_name,
    botId: row.id,
    answers: row.answers === 1,
    ...(message!.parentId !== undefined && { threadId: message!.parentId }),
    ...(row.answers === 1 && row.listening === 1 && { listening: true as const }),
  }));
}

/**
 * Bot ?2's webhook, with its name and token now, and when its URL was saved, as a delivery to it in room
 * ?1 finds it when its turn comes and again before what the bot says back is posted: nothing once the
 * bot isn't an active one in the room with a webhook, as `MESSAGE_BOTS` would find none for it then.
 */
export const BOT_WEBHOOK = `SELECT users.name, users.bot_token, webhooks.url, webhooks.updated_at FROM users JOIN webhooks ON webhooks.user_id = users.id
  WHERE users.id = ?2 AND users.role = ${BOT} AND users.status = ${ACTIVE}
    AND EXISTS (SELECT 1 FROM memberships WHERE memberships.room_id = ?1 AND memberships.user_id = users.id)`;

/**
 * Who clicked a button in room ?1, ?2, by their name now, with the room's name, but a DM's, as a click's
 * delivery names them: nothing once they aren't an active member of the room.
 */
const CLICKER = `SELECT users.name, (SELECT name FROM rooms WHERE id = ?1 AND kind <> 'direct') AS room_name FROM users
  WHERE users.id = ?2 AND users.status = ${ACTIVE}
    AND EXISTS (SELECT 1 FROM memberships WHERE memberships.room_id = ?1 AND memberships.user_id = users.id)`;

/** Who clicked a button in room ?1, ?2, by their name now, and whether they run the workspace: nothing once they aren't an active member of the room. */
const ROOM_MEMBER = `SELECT users.name, users.role = ${ADMINISTRATOR} AS administrator FROM users
  WHERE users.id = ?2 AND users.status = ${ACTIVE}
    AND EXISTS (SELECT 1 FROM memberships WHERE memberships.room_id = ?1 AND memberships.user_id = users.id)`;

/** Whether a room's event is a new message: anyone's, or a bot's reply to a webhook delivery. */
const isNewMessage = ({ kind }: RoomEvent) => kind === "message" || kind === "reply";

/** Whether it's a new message in the room's timeline, as all but a reply sent only to its thread are. */
const isRoomMessage = (event: RoomEvent) => isNewMessage(event) && !event.threadOnly;

/** Records that the Workspace has applied room ?2's events up to ?1. */
const APPLIED = `UPDATE rooms SET applied_seq = ?1 WHERE id = ?2 AND applied_seq < ?1`;

/** Records that too, and that the room's latest message came at ?3, unless it has heard of a later one. */
const APPLIED_WITH_MESSAGE = `UPDATE rooms SET applied_seq = ?1, last_message_at = max(coalesce(last_message_at, ?3), ?3)
  WHERE id = ?2 AND applied_seq < ?1`;

/** Whether someone is one of the workspace's active administrators. */
export const ACTIVE_ADMINISTRATOR = `SELECT 1 FROM users WHERE id = ? AND role = ${ADMINISTRATOR} AND status = ${ACTIVE}`;

/** The active administrators, who alone hear of an AI agent only their direct messages reach. */
const ACTIVE_ADMINISTRATORS = `SELECT id AS user_id FROM users WHERE role = ${ADMINISTRATOR} AND status = ${ACTIVE}`;

/**
 * Renames the workspace and records when, unless it has that name already.
 */
const RENAME_ACCOUNT = `UPDATE accounts SET name = ?1, updated_at = ?2 WHERE name IS NOT ?1`;

/**
 * Sets the account's setting `key` to the JSON value ?1, and records when. The other settings stay, and
 * settings that aren't a JSON object start afresh.
 */
export const setSetting = (key: string) => `UPDATE accounts SET settings = json_set(
    CASE WHEN json_valid(settings) AND json_type(settings) = 'object' THEN settings ELSE '{}' END,
    '$.${key}', json(?1)
  ), updated_at = ?2`;
const SET_TAGLINE = setSetting("tagline");
const SET_HIDE_TRANSLATION_BUTTONS = setSetting("hide_translation_buttons");
const SET_RESTRICT_ROOM_CREATION = setSetting("restrict_room_creation_to_administrators");
const SET_RESTRICT_CHANNEL_MENTIONS = setSetting("restrict_channel_mentions_to_administrators");
const SET_RESTRICT_EVERYONE_MENTION = setSetting("restrict_everyone_mention_to_administrators");
const SET_WARN_BEFORE_NOTIFYING = setSetting("warn_before_notifying");
const SET_JOIN_MESSAGES = setSetting("join_messages");
const SET_HANG_CAMERAS = setSetting("huddle_cameras");
const SET_HANG_SCREENS = setSetting("huddle_screens");
const SET_HANG_VIDEO = setSetting("huddle_video");
const SET_THEME = setSetting("ember_theme");
const SET_CUSTOM_DOMAIN = setSetting("custom_domain");
const SET_JOIN_LINK = setSetting("join_link");
const SET_OPEN_SIGN_UP = setSetting("open_sign_up");
const SET_MEMBERFUL_JOIN = setSetting("memberful_join");
const SET_MEMBERFUL_SIGN_IN = setSetting("memberful_sign_in");
const SET_EMAIL_DOMAIN_SIGN_UP = setSetting("email_domain_sign_up");
const SET_EMAIL_DOMAINS = setSetting("email_domains");
const SET_EMAIL_FROM = setSetting("email_from");
const SET_RESEND_API_KEY = setSetting("resend_api_key");
const SET_TURNSTILE_KEYS = setSetting("turnstile_keys");
const SET_MEMBERFUL_KEYS = setSetting("memberful_keys");
const SET_HANGS = setSetting("huddles");
const SET_SSO = setSetting("sso");
const SET_SSO_JOIN = setSetting("sso_join");
const SET_SSO_SIGN_IN = setSetting("sso_sign_in");
const SET_ASSISTANT = setSetting("assistant");

/**
 * Sets the account's setting `key` to the JSON value ?1, as `setSetting` does, but without recording
 * when: for what pages don't show, so that the logo's address, which goes by when the account changed,
 * stays as it is.
 */
const rememberSetting = (key: string) => `UPDATE accounts SET settings = json_set(
    CASE WHEN json_valid(settings) AND json_type(settings) = 'object' THEN settings ELSE '{}' END,
    '$.${key}', json(?1)
  )`;
const REMEMBER_DEPLOYED_ADDRESS = rememberSetting("deployed_address");
const REMEMBER_ASSISTANT = rememberSetting("assistant");
const REMEMBER_ASSISTANT_LIMITS = rememberSetting("assistant_limits");
const REMEMBER_ASSISTANT_INSTRUCTIONS = rememberSetting("assistant_instructions");
const REMEMBER_ASSISTANT_PROMPT_TEMPLATE = rememberSetting("assistant_prompt_template");
const REMEMBER_ASSISTANT_WELCOMES = rememberSetting("assistant_welcomes");
const REMEMBER_OTHER_ADDRESSES = rememberSetting("other_addresses");
const REMEMBER_BLOCKED_WORDS = rememberSetting("blocked_words");

/** Navigation icon changes as the merge patch `CHANGE_NAVIGATION_ICONS` takes them: null for a slot's default. */
const navigationIconsPatch = (changes: NavigationIconChanges) => Object.fromEntries(Object.entries(changes).map(([slot, icon]) => [slot, icon || null]));

/**
 * Changes the slots the JSON object ?1 names in the account's navigation icons, and records when: a slot
 * whose icon is null has its default again. As a merge patch it leaves the other slots, and the other
 * settings, as they are, and navigation icons that aren't an object start afresh.
 */
const CHANGE_NAVIGATION_ICONS = `UPDATE accounts SET settings = json_set(
    CASE WHEN json_valid(settings) AND json_type(settings) = 'object' THEN settings ELSE '{}' END,
    '$.ember_navigation_icons',
    json_patch(
      CASE WHEN json_valid(settings) AND json_type(settings, '$.ember_navigation_icons') = 'object'
        THEN json_extract(settings, '$.ember_navigation_icons') ELSE '{}' END,
      ?1
    )
  ), updated_at = ?2`;

/** Saves the workspace's custom CSS as typed and records when, unless it's that already. */
const CHANGE_CUSTOM_STYLES = `UPDATE accounts SET custom_styles = ?1, updated_at = ?2 WHERE custom_styles IS NOT ?1`;

/** Gives the join link a new code and records when. */
const CHANGE_JOIN_CODE = `UPDATE accounts SET join_code = ?, updated_at = ?`;

/**
 * The rooms someone, ?1, can star: the ones they're in and haven't hidden, but not DMs.
 */
const STARRABLE_ROOMS = `SELECT memberships.room_id FROM memberships JOIN rooms ON rooms.id = memberships.room_id
  WHERE memberships.user_id = ?1 AND memberships.involvement <> 'invisible' AND rooms.kind <> 'direct'`;

/** Whether room ?2 is one of them, found by its membership's key. */
const STARRABLE = `EXISTS (SELECT 1 FROM memberships JOIN rooms ON rooms.id = memberships.room_id
  WHERE memberships.room_id = ?2 AND memberships.user_id = ?1 AND memberships.involvement <> 'invisible' AND rooms.kind <> 'direct')`;

/** Whether ?1 has starred room ?2. */
const STARRED = `EXISTS (SELECT 1 FROM favorites WHERE user_id = ?1 AND room_id = ?2)`;

/**
 * Stars room ?2 for ?1 after their other stars, if they can star it and, counting only the rooms they
 * can star, have fewer stars than they can have. A room they've starred already keeps its place.
 */
const STAR = `INSERT INTO favorites (user_id, room_id, position)
  SELECT ?1, ?2, (SELECT coalesce(max(position) + 1, 0) FROM favorites WHERE user_id = ?1)
  WHERE ${STARRABLE} AND (SELECT count(*) FROM favorites WHERE user_id = ?1 AND room_id IN (${STARRABLE_ROOMS})) < ${MAX_FAVORITES}
  ON CONFLICT DO NOTHING`;

/** Unstars room ?2 for ?1, if they can star it. */
const UNSTAR = `DELETE FROM favorites WHERE user_id = ?1 AND room_id = ?2 AND ${STARRABLE}`;

/**
 * What follows a change to someone's stars, once `saved` says it did what was asked: dropping ?1's stars
 * on rooms they can't star now, and counting the change, answering the new version.
 */
const afterStarring = (saved: string) => ({
  drop: `DELETE FROM favorites WHERE user_id = ?1 AND room_id NOT IN (${STARRABLE_ROOMS}) AND ${saved}`,
  count: `UPDATE users SET favorites_version = favorites_version + 1 WHERE id = ?1 AND ${saved} RETURNING favorites_version AS version`,
});
/** A star stands only if it was allowed, and an unstar only needs the room to be one they can star. */
const AFTER_STAR = afterStarring(`${STARRABLE} AND ${STARRED}`);
const AFTER_UNSTAR = afterStarring(STARRABLE);

/** The rooms ?1 has starred and can star, in the order they starred them. */
const FAVORITES_FOR_USER = `SELECT room_id FROM favorites WHERE user_id = ?1 AND room_id IN (${STARRABLE_ROOMS}) ORDER BY position`;

/** Which of a hang's sounds someone hears, as their row keeps each: 1 until they turn it off. */
const HANG_SOUNDS = `huddle_music AS music, huddle_chimes AS chimes, huddle_ring AS ring`;

interface HangSoundsRow {
  music: number;
  chimes: number;
  ring: number;
}

const hangSoundsOf = ({ music, chimes, ring }: HangSoundsRow): HangSounds => ({ music: music === 1, chimes: chimes === 1, ring: ring === 1 });

/** Whether a sound is turned on, 1, or off, 0, or left as it is, null. */
const turned = (on: boolean | undefined) => (on === undefined ? null : on ? 1 : 0);

/**
 * Turns the music of a hang on or off for ?1, as ?2 says, its chimes as ?3 does and its ring as ?4
 * does, each staying as it is at null, answering which they hear then. Nothing is kept for someone who
 * has deleted their account, whose row keeps none of their picks.
 */
const SET_HANG_SOUNDS = `UPDATE users SET huddle_music = coalesce(?2, huddle_music), huddle_chimes = coalesce(?3, huddle_chimes), huddle_ring = coalesce(?4, huddle_ring)
  WHERE id = ?1 AND deleted_at IS NULL RETURNING ${HANG_SOUNDS}`;

/**
 * Keeps ?2 as the theme ?1 chose, or null for the workspace's, answering it. Nothing is kept for someone
 * who has deleted their account, whose row keeps none of their picks.
 */
const SET_THEME_OF = `UPDATE users SET theme = ?2 WHERE id = ?1 AND deleted_at IS NULL RETURNING theme`;

/** Pauses ?2's notifications until ?1, an ISO time, or resumes them at null. */
const PAUSE_NOTIFICATIONS = `UPDATE users SET notifications_paused_until = ?1 WHERE id = ?2`;

/**
 * The versions of ?'s stars and blocks, whether they're given the welcome card: whether they're an
 * active administrator who hasn't dismissed it, and which of a hang's sounds they hear.
 */
const SIDEBAR_USER = `SELECT favorites_version AS version, blocks_version, role = ${ADMINISTRATOR} AND status = ${ACTIVE} AS administrator,
    role = ${ADMINISTRATOR} AND status = ${ACTIVE} AND invitation_dismissed_at IS NULL AS invited, ${HANG_SOUNDS}
  FROM users WHERE id = ?`;

interface SidebarUserRow extends HangSoundsRow {
  version: number;
  blocks_version: number;
  administrator: number;
  invited: number;
}

/** Records that ?2 dismissed the welcome card at ?1, unless they had already. */
const DISMISS_INVITATION = `UPDATE users SET invitation_dismissed_at = ?1 WHERE id = ?2 AND invitation_dismissed_at IS NULL`;

/** ?1's notification level in room ?2, if they're in it. */
const INVOLVEMENT = `SELECT involvement FROM memberships WHERE user_id = ?1 AND room_id = ?2`;

/**
 * Counts a change to ?1's stars when level ?3 hides room ?2, which they've starred, or shows it again,
 * since their stars leave out the rooms they've hidden. It runs before the level changes, to compare.
 */
const COUNT_HIDDEN_STAR = `UPDATE users SET favorites_version = favorites_version + 1 WHERE id = ?1
  AND EXISTS (SELECT 1 FROM favorites WHERE user_id = ?1 AND room_id = ?2)
  AND EXISTS (SELECT 1 FROM memberships WHERE user_id = ?1 AND room_id = ?2 AND (involvement = 'invisible') <> (?3 = 'invisible'))
  RETURNING favorites_version AS version`;

/** Gives ?1 level ?3 in room ?2, if they're in it. */
const SET_INVOLVEMENT = `UPDATE memberships SET involvement = ?3 WHERE user_id = ?1 AND room_id = ?2 RETURNING involvement`;

/**
 * Records that ?1 blocked ?2 at ?4, unless they had already, or ?2 is ?1, with their level in the DM
 * that key ?3 names, theirs with ?2 alone, if they have it and it isn't hidden, for unblocking to give back.
 */
const BLOCK = `INSERT INTO blocks (user_id, blocked_id, created_at, direct_involvement)
  SELECT ?1, users.id, ?4, (SELECT memberships.involvement FROM rooms JOIN memberships ON memberships.room_id = rooms.id
      WHERE rooms.direct_key = ?3 AND memberships.user_id = ?1 AND memberships.involvement <> 'invisible')
  FROM users WHERE users.id = ?2 AND users.id <> ?1
  ON CONFLICT DO NOTHING`;

/**
 * Hides from ?1's sidebar the DM that key ?2 names, theirs with ?3 alone, when they blocked ?3 at ?4,
 * answering it if it did. Blocking them again leaves be a DM they've shown since or started after.
 */
const HIDE_BLOCKED_DIRECT = `UPDATE memberships SET involvement = 'invisible'
  WHERE user_id = ?1 AND room_id = (SELECT id FROM rooms WHERE direct_key = ?2) AND involvement <> 'invisible'
    AND EXISTS (SELECT 1 FROM blocks WHERE user_id = ?1 AND blocked_id = ?3 AND created_at = ?4)
  RETURNING room_id, involvement`;

/**
 * Shows ?1's DM that key ?2 names, theirs with ?3 alone, at the level it had before blocking ?3 hid it,
 * if it's hidden still, answering it if it did. It runs before the block goes, to read that level.
 */
const SHOW_UNBLOCKED_DIRECT = `UPDATE memberships SET involvement = (SELECT direct_involvement FROM blocks WHERE user_id = ?1 AND blocked_id = ?3)
  WHERE user_id = ?1 AND room_id = (SELECT id FROM rooms WHERE direct_key = ?2) AND involvement = 'invisible'
    AND EXISTS (SELECT 1 FROM blocks WHERE user_id = ?1 AND blocked_id = ?3 AND direct_involvement IS NOT NULL)
  RETURNING room_id, involvement`;

/** Counts a change to ?'s blocks. */
const COUNT_BLOCKS_CHANGE = `UPDATE users SET blocks_version = blocks_version + 1 WHERE id = ? RETURNING blocks_version AS version`;

/** How many open reports someone, ?, sees, which leave out the reports of them, if they're an active administrator (reports/store.ts). */
export const OPEN_REPORTS_OF_ADMINISTRATOR = `SELECT (SELECT count(*) FROM reports WHERE handled_at IS NULL AND subject_id <> users.id) AS open
  FROM users WHERE id = ? AND role = ${ADMINISTRATOR} AND status = ${ACTIVE}`;

/** Whom ? has blocked, in the order they blocked them. */
export const BLOCKED_BY_USER = `SELECT blocked_id FROM blocks WHERE user_id = ? ORDER BY created_at, blocked_id`;

/** Counts a change to the blocks of everyone who has blocked ?, answering each. */
const COUNT_BLOCKERS_CHANGE = `UPDATE users SET blocks_version = blocks_version + 1
  WHERE id IN (SELECT user_id FROM blocks WHERE blocked_id = ?) RETURNING id, blocks_version AS version`;

/** Whom everyone who has blocked ?1 has blocked but them, each in the order they blocked them. */
const BLOCKED_BY_BLOCKERS = `SELECT user_id, blocked_id FROM blocks
  WHERE user_id IN (SELECT user_id FROM blocks WHERE blocked_id = ?1) AND blocked_id <> ?1
  ORDER BY user_id, created_at, blocked_id`;

/**
 * The names of the people a JSON array ?2 names who have blocked ?1, by name, for refusing a DM ?1 starts
 * with them (`notTakingDirects`).
 */
const BLOCKERS_OF = `SELECT users.name FROM blocks JOIN users ON users.id = blocks.user_id
  WHERE blocks.blocked_id = ?1 AND blocks.user_id IN (SELECT value FROM json_each(?2)) ORDER BY lower(users.name), users.id`;

/**
 * Whether ?2, a JSON array of distinct room ids, is exactly the rooms ?1 has starred and can star, so
 * that an order from a tab that hasn't heard of a star or unstar since can't undo it. The ids go in as
 * one value, since there can be thousands.
 */
const THEIR_STARS = `(SELECT count(*) FROM json_each(?2)) = (SELECT count(*) FROM favorites WHERE user_id = ?1 AND room_id IN (${STARRABLE_ROOMS}))
  AND NOT EXISTS (SELECT 1 FROM json_each(?2) WHERE value NOT IN (SELECT room_id FROM favorites WHERE user_id = ?1 AND room_id IN (${STARRABLE_ROOMS})))`;

/**
 * Puts ?1's stars in the order ?2 lists them, if it lists exactly their stars. Their stars on rooms they
 * can't star now, which ?2 leaves out, are dropped after it.
 */
const REORDER_STARS = `UPDATE favorites SET position = listed.key FROM json_each(?2) AS listed
  WHERE favorites.user_id = ?1 AND favorites.room_id = listed.value AND ${THEIR_STARS}`;
const AFTER_REORDER = afterStarring(THEIR_STARS);

/**
 * Whether ?1 can put ?2, a JSON array of distinct room ids, in the shared order: they're an active
 * administrator, and each room is one in their sidebar, not a DM. The ids go in as one value, since
 * there can be thousands.
 */
const MAY_ORDER_ROOMS = `SELECT EXISTS (SELECT 1 FROM users WHERE id = ?1 AND role = ${ADMINISTRATOR} AND status = ${ACTIVE})
  AND NOT EXISTS (SELECT 1 FROM json_each(?2) WHERE value NOT IN (${STARRABLE_ROOMS})) AS allowed`;

/** The shared order, each room with whether it's one ?1 could order. */
const SHARED_ORDER_FOR_ADMINISTRATOR = `SELECT id, id IN (${STARRABLE_ROOMS}) AS orderable FROM rooms
  WHERE shared_position IS NOT NULL ORDER BY shared_position`;

/** Takes the rooms ?1, a JSON array of their ids, leaves out of the shared order out of it. */
const UNRANK_ROOMS = `UPDATE rooms SET shared_position = NULL
  WHERE shared_position IS NOT NULL AND id NOT IN (SELECT value FROM json_each(?1))`;

/** Gives each room ?1, a JSON array of their ids, lists its place there in the shared order, unless it has it already. */
const RANK_ROOMS = `UPDATE rooms SET shared_position = listed.key FROM json_each(?1) AS listed
  WHERE rooms.id = listed.value AND rooms.shared_position IS NOT listed.key`;

/** The rooms ?1 is in that the shared order ranks, in its order, as their sidebar has them. */
const SHARED_ORDER_FOR_USER = `SELECT rooms.id FROM memberships JOIN rooms ON rooms.id = memberships.room_id
  WHERE memberships.user_id = ?1 AND rooms.shared_position IS NOT NULL ORDER BY rooms.shared_position`;

/**
 * The shared order once an administrator has put the rooms they could order in the order `roomIds` lists
 * them, given the order `saved` as it is: each place held by a room they could order goes to the next of
 * `roomIds` in turn, or goes once `roomIds` runs out; the rooms they couldn't order, which another
 * administrator may have placed, keep their places; and the rest of `roomIds` follow.
 */
export function mergedSharedOrder(saved: Array<{ id: RoomId; orderable: boolean }>, roomIds: RoomId[]): RoomId[] {
  const listed = roomIds.values();
  const merged = saved.flatMap(({ id, orderable }) => {
    if (!orderable) return [id];
    const next = listed.next();
    return next.done ? [] : [next.value];
  });
  return [...merged, ...listed];
}

/**
 * Every section, in the sidebar's order: by place, and of two in one place, as the places a merged
 * order leaves can be, the one made first first.
 */
const SECTIONS = `SELECT id, name FROM sections ORDER BY position, id`;

/** The rooms ?1 is in that are in a section, with the section's id, in the order `ROOMS_FOR_USER` lists them. */
export const ROOM_SECTIONS_FOR_USER = `SELECT rooms.id, rooms.section_id FROM memberships JOIN rooms ON rooms.id = memberships.room_id
  WHERE memberships.user_id = ?1 AND rooms.section_id IS NOT NULL ORDER BY memberships.created_at, rooms.created_at, rooms.id`;

/** A section's name, as two sections can't have it: with ASCII letters in either case alike, as SQLite's NOCASE compares them. */
const NAMED = (name: string) => `name = ${name} COLLATE NOCASE`;

/** The section named ?1, if one is. */
const SECTION_NAMED = `SELECT id, name FROM sections WHERE ${NAMED("?1")}`;

/** Whether section ?1 is there. */
const SECTION_FOUND = `SELECT EXISTS (SELECT 1 FROM sections WHERE id = ?1) AS found`;

/** Section ?1, if it's there. */
const SECTION = `SELECT id, name FROM sections WHERE id = ?1`;

/** How many sections there are. */
const SECTION_COUNT = `SELECT count(*) AS count FROM sections`;

/**
 * Makes section ?1, named ?2, at ?3, after the rest, unless there are ?4 already or one has its name,
 * answering its id when it made it.
 */
const INSERT_SECTION = `INSERT INTO sections (id, name, position, created_at, updated_at)
  SELECT ?1, ?2, coalesce((SELECT max(position) + 1 FROM sections), 0), ?3, ?3
  WHERE (SELECT count(*) FROM sections) < ?4 AND NOT EXISTS (SELECT 1 FROM sections WHERE ${NAMED("?2")})
  RETURNING id`;

/** Whether a section but ?1 is named ?2. */
const SECTION_NAME_TAKEN = `SELECT EXISTS (SELECT 1 FROM sections WHERE id <> ?1 AND ${NAMED("?2")}) AS taken`;

/** Renames section ?1 to ?2 at ?3, unless that's its name already or another has it, answering its id when it renamed it. */
const RENAME_SECTION = `UPDATE sections SET name = ?2, updated_at = ?3
  WHERE id = ?1 AND name IS NOT ?2 AND NOT EXISTS (SELECT 1 FROM sections AS other WHERE other.id <> ?1 AND other.${NAMED("?2")})
  RETURNING id`;

/** Leaves the rooms in section ?1 in none. */
const EMPTY_SECTION = `UPDATE rooms SET section_id = NULL WHERE section_id = ?1`;

/** Deletes section ?1, answering its id if it was there. */
const DELETE_SECTION = `DELETE FROM sections WHERE id = ?1 RETURNING id`;

/**
 * Puts room ?1 in section ?2, or in none for null, unless it's there already or the section isn't,
 * answering the room's id when it moved.
 */
const PUT_ROOM_IN_SECTION = `UPDATE rooms SET section_id = ?2
  WHERE id = ?1 AND section_id IS NOT ?2 AND (?2 IS NULL OR EXISTS (SELECT 1 FROM sections WHERE id = ?2)) RETURNING id`;

/** Gives each section ?1, a JSON array of their ids, lists its place there, unless it has it already. */
const ORDER_SECTIONS = `UPDATE sections SET position = listed.key FROM json_each(?1) AS listed
  WHERE sections.id = listed.value AND sections.position IS NOT listed.key`;

/**
 * Puts each room ?1, a JSON array of `[room's id, section's id or null]`, places in its section, or in
 * none for null, unless it's there already or the section isn't, and but for a room in a section that
 * ?2, a JSON array of the sections' ids the layout lists, doesn't list, as one made since, which a
 * layout from before it knows nothing of. The list goes in as one value, since there can be thousands of
 * rooms, and as one list, since `json_each` finds nothing by its place.
 */
export const PLACE_ROOMS = `UPDATE rooms SET section_id = placed.section_id
  FROM (SELECT json_extract(value, '$[0]') AS room_id, json_extract(value, '$[1]') AS section_id FROM json_each(?1)) AS placed
  WHERE rooms.id = placed.room_id AND rooms.section_id IS NOT placed.section_id
    AND (placed.section_id IS NULL OR placed.section_id IN (SELECT id FROM sections))
    AND (rooms.section_id IS NULL OR rooms.section_id IN (SELECT value FROM json_each(?2)))`;

/**
 * The sections `sections` lists, in its order, each with which of the rooms `rooms` lists are in it:
 * every section when `everySection` says so, as for an administrator, or else those with one.
 */
export function sidebarSectionsOf(sections: Section[], rooms: RoomSectionRow[], everySection: boolean): SidebarSection[] {
  const roomsIn = Map.groupBy(
    rooms.filter((room) => room.section_id !== null),
    (room) => room.section_id!,
  );
  return sections.flatMap(({ id, name }) => {
    const roomIds = (roomsIn.get(id) ?? []).map((room) => room.id);
    return everySection || roomIds.length > 0 ? [{ id, name, roomIds }] : [];
  });
}

/** The sections `sections` lists, in its order, each with how many of the rooms `rooms` lists are in it. */
const sectionOptionsOf = (sections: Section[], rooms: RoomSectionRow[]): SectionOption[] =>
  sidebarSectionsOf(sections, rooms, true).map(({ roomIds, ...section }) => ({ ...section, rooms: roomIds.length }));

/**
 * The sections once an administrator has put them in the order `listed` lists them, given the order
 * `saved` has them in: the ones listed that are there, in that order, then the rest, made since the
 * administrator's list was, in the order they had.
 */
export function mergedSectionOrder(saved: SectionId[], listed: SectionId[]): SectionId[] {
  const there = new Set(saved);
  const placed = listed.filter((id) => there.has(id));
  const named = new Set(placed);
  return [...placed, ...saved.filter((id) => !named.has(id))];
}

/**
 * The statements that put the sections in the order `sections` lists them, given the order `saved` has
 * them in, and each of the rooms `roomIds` lists in the section `sections` puts it in, or in none, but
 * the rooms in a section it doesn't list, which stay there.
 */
function placing(roomIds: RoomId[], sections: NonNullable<RoomLayout["sections"]>, saved: Section[]): Statement[] {
  const sectionOf = new Map(sections.flatMap((section) => section.roomIds.map((roomId) => [roomId, section.id] as const)));
  const listed = sections.map((section) => section.id);
  return [
    statement(ORDER_SECTIONS, JSON.stringify(mergedSectionOrder(saved.map((section) => section.id), listed))),
    statement(PLACE_ROOMS, JSON.stringify(roomIds.map((roomId) => [roomId, sectionOf.get(roomId) ?? null])), JSON.stringify(listed)),
  ];
}

/** The section a change puts a room in, or null for none, and whether it's new, to make first. */
export interface ChosenSection {
  section: Section | null;
  made: boolean;
}

/** The statements that make the section `chosen` puts a room in, if it's new, at `now`. */
const makingSection = (chosen: ChosenSection | null, now: string): Statement[] =>
  chosen?.made && chosen.section ? [statement(INSERT_SECTION, chosen.section.id, chosen.section.name, now, MAX_SECTIONS)] : [];

/** Everyone active who can be put in a room, by name: all but an AI agent only administrators' direct messages reach, which is in none. */
export const ACTIVE_PEOPLE = `SELECT id, name FROM users WHERE status = ${ACTIVE} AND agent_access IS NOT 'admin-dms' ORDER BY lower(name), id`;

/**
 * What the people directory lists of whoever `users` reads, as `DirectoryRow` has it, with whether they're
 * an AI agent: a bot without a token, as @ember and the agents administrators make are and chat bots never
 * are, deleted agents too, whose answers stay, and whom an agent not everyone can ask is kept for
 * (migrations/0063_agent_access.sql).
 */
const DIRECTORY_COLUMNS = `users.id, users.name, users.username, users.bio, users.website, users.role, users.status, users.updated_at,
  (users.avatar_variant IS NOT NULL AND users.avatar_invert_dark = 1) AS avatar_invert_dark,
  (users.role = ${BOT} AND users.bot_token IS NULL) AS agent, users.agent_access, users.notifications_paused_until`;

/** Everyone ?1 is told of, for the people directory: removed and banned people too, whose messages stay (`listedTo`). */
const DIRECTORY = `SELECT ${DIRECTORY_COLUMNS} FROM users WHERE ${listedTo("?1")} ORDER BY id`;

/** Someone active, as the directory lists them. */
const ACTIVE_PERSON = `SELECT ${DIRECTORY_COLUMNS} FROM users WHERE id = ? AND status = ${ACTIVE}`;

/** The same, or someone suspended for their membership's lapsing, as an administrator can remove them too. */
const REMOVABLE_PERSON = `SELECT ${DIRECTORY_COLUMNS} FROM users WHERE id = ? AND status IN (${ACTIVE}, ${SUSPENDED})`;

/** Whether the user `users` reads is no agent's: the AI assistant tab looks after agents, as it does @ember, not Chat bots. */
const NOT_AN_AGENT = `NOT EXISTS (SELECT 1 FROM agents WHERE agents.user_id = users.id)`;

/**
 * The active bots, by name, with their tokens. @ember and the agents aren't among them: the AI assistant
 * tab looks after them, not Chat bots.
 */
const ACTIVE_BOTS = `SELECT ${DIRECTORY_COLUMNS}, bot_token FROM users
  WHERE status = ${ACTIVE} AND role = ${BOT} AND id <> '${ASSISTANT_ID}' AND ${NOT_AN_AGENT} ORDER BY lower(name), id`;

/**
 * The rooms the active bots are in but their DMs, by name, as the bots page lists each bot's.
 */
const ACTIVE_BOTS_ROOMS = `SELECT memberships.user_id, rooms.id, rooms.name
  FROM users JOIN memberships ON memberships.user_id = users.id JOIN rooms ON rooms.id = memberships.room_id
  WHERE users.status = ${ACTIVE} AND users.role = ${BOT} AND users.id <> '${ASSISTANT_ID}' AND ${NOT_AN_AGENT} AND rooms.kind <> 'direct'
  ORDER BY lower(rooms.name), rooms.id`;

/**
 * An active bot, with its token, its avatar, where its webhook delivers, and whether it's kept to the
 * open rooms picked. @ember and the agents aren't, as above.
 */
const ACTIVE_BOT = `SELECT ${DIRECTORY_COLUMNS}, users.bot_token, users.avatar_key, users.avatar_variant, webhooks.url AS webhook_url, users.rooms_picked
  FROM users LEFT JOIN webhooks ON webhooks.user_id = users.id
  WHERE users.id = ? AND users.status = ${ACTIVE} AND users.role = ${BOT} AND users.id <> '${ASSISTANT_ID}' AND ${NOT_AN_AGENT}`;

/**
 * Active bot ?2's token, with whether it's in room ?1, and its webhook's URL and when that was saved, if
 * it has one.
 */
const ACTIVE_BOT_KEY = `SELECT users.id, users.name, users.bot_token, webhooks.url AS webhook_url, webhooks.updated_at AS webhook_saved_at,
    EXISTS (SELECT 1 FROM memberships WHERE memberships.room_id = ?1 AND memberships.user_id = users.id) AS member
  FROM users LEFT JOIN webhooks ON webhooks.user_id = users.id
  WHERE users.id = ?2 AND users.status = ${ACTIVE} AND users.role = ${BOT}`;

/** The rooms a bot is in but its DMs, by name, with whether each is open. */
const BOT_ROOMS = `SELECT rooms.id, rooms.name, rooms.kind FROM memberships JOIN rooms ON rooms.id = memberships.room_id
  WHERE memberships.user_id = ? AND rooms.kind <> 'direct' ORDER BY lower(rooms.name), rooms.id`;

/** What the AI assistant tab lists of an agent, of its user and its row. */
const AGENT_COLUMNS = `${DIRECTORY_COLUMNS},
  agents.description, agents.model, agents.model_name, agents.web_tools, agents.every_open_room`;

/** The active agents, by name, as the AI assistant tab lists them. */
const ACTIVE_AGENTS = `SELECT ${AGENT_COLUMNS} FROM agents JOIN users ON users.id = agents.user_id
  WHERE users.status = ${ACTIVE} ORDER BY lower(users.name), users.id`;

/** The open rooms each active agent kept to the open rooms picked is in, by name. */
const KEPT_AGENTS_ROOMS = `SELECT memberships.user_id, rooms.id, rooms.name
  FROM agents JOIN users ON users.id = agents.user_id JOIN memberships ON memberships.user_id = agents.user_id JOIN rooms ON rooms.id = memberships.room_id
  WHERE agents.every_open_room = 0 AND users.status = ${ACTIVE} AND rooms.kind = 'open' ORDER BY lower(rooms.name), rooms.id`;

/** The active agents ?1 can ask (`askedBy`), by name, as Available Agents lists them: as the people directory does, with what each does. */
const AVAILABLE_AGENTS = `SELECT ${DIRECTORY_COLUMNS}, agents.description, agents.every_open_room FROM agents JOIN users ON users.id = agents.user_id
  WHERE users.status = ${ACTIVE} AND ${askedBy("?1")} ORDER BY lower(users.name), users.id`;

/**
 * The rooms but DMs each active agent kept to the open rooms picked shares with ?1, by name: the open
 * rooms it's in, which everyone is in, and the private rooms it was put in that they're in too.
 */
const AVAILABLE_AGENTS_ROOMS = `SELECT theirs.user_id, rooms.id, rooms.name
  FROM agents JOIN users ON users.id = agents.user_id JOIN memberships AS theirs ON theirs.user_id = agents.user_id JOIN rooms ON rooms.id = theirs.room_id
  WHERE agents.every_open_room = 0 AND users.status = ${ACTIVE} AND rooms.kind <> 'direct'
    AND EXISTS (SELECT 1 FROM memberships AS mine WHERE mine.room_id = theirs.room_id AND mine.user_id = ?1)
  ORDER BY lower(rooms.name), rooms.id`;

/** An active agent as its page shows it, with its avatar and who last changed it. */
const ACTIVE_AGENT = `SELECT ${AGENT_COLUMNS}, users.avatar_key, users.avatar_variant,
    agents.instructions, agents.prompt_template, agents.format, agents.thinking_levels, agents.thinking, agents.answer_length,
    agents.updated_by AS changed_by, changers.name AS changed_by_name, agents.updated_at AS changed_at
  FROM agents JOIN users ON users.id = agents.user_id JOIN users AS changers ON changers.id = agents.updated_by
  WHERE agents.user_id = ? AND users.status = ${ACTIVE}`;

/**
 * Agent ?2 as a question ?3 asked it in room ?1 finds it, when its turn comes and again before its answer
 * is posted: its name, its model, and how it answers. Nothing unless it's an active agent in the room
 * that answers them there (`answersTo`), so that turning Ember AI off, deleting the agent, taking it out
 * of the room, keeping it for administrators or making whoever asked a member stops what's on its way.
 */
export const ANSWERING_AGENT = `SELECT users.name, agents.model, agents.instructions, agents.prompt_template, agents.format, agents.thinking_levels, agents.thinking,
    agents.answer_length, agents.web_tools
  FROM agents JOIN users ON users.id = agents.user_id
  WHERE agents.user_id = ?2 AND users.status = ${ACTIVE} AND EXISTS (SELECT 1 FROM memberships WHERE memberships.room_id = ?1 AND memberships.user_id = ?2)
    AND ${answersTo("?3", "?1")}`;

/** The open rooms someone is in, by name. */
const OPEN_ROOMS_OF = `SELECT rooms.id, rooms.name FROM memberships JOIN rooms ON rooms.id = memberships.room_id
  WHERE memberships.user_id = ? AND rooms.kind = 'open' ORDER BY lower(rooms.name), rooms.id`;

/** Every agent, active or not, as the directory lists it. */
const AGENTS_LISTED = `SELECT ${DIRECTORY_COLUMNS} FROM agents JOIN users ON users.id = agents.user_id`;

/** An agent, active or not, as its page shows it to everyone, with who made it. */
const AGENT_PROFILE = `SELECT agents.description, agents.model, agents.model_name, agents.created_by, makers.name AS created_by_name
  FROM agents JOIN users AS makers ON makers.id = agents.created_by WHERE agents.user_id = ?`;

/** What makes a bot an agent, ?12 being 1 to put it in every open room, made by ?13. */
const INSERT_AGENT = `INSERT INTO agents (user_id, description, instructions, model, model_name, format, thinking, answer_length, web_tools,
    prompt_template, thinking_levels, every_open_room, created_by, updated_by, created_at, updated_at)
  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13, ?14, ?14)`;

/** Has the agents that ask a model in a format ask it in another, with the levels of thinking it takes there, without recording a change to them. */
const MOVE_AGENTS_MODEL = `UPDATE agents SET format = ?, thinking_levels = ? WHERE model = ? AND format = ?`;

/** Changes an agent's setup, and records who changed it, and when. */
const CHANGE_AGENT = `UPDATE agents SET description = ?2, instructions = ?3, model = ?4, model_name = ?5, format = ?6, thinking = ?7, answer_length = ?8,
  web_tools = ?9, prompt_template = ?10, thinking_levels = ?11, updated_by = ?12, updated_at = ?13 WHERE user_id = ?1`;

/** Keeps whom agent ?2 is for on its user: 'admins', 'admin-dms', or null for everyone. */
const KEEP_AGENT_FOR = `UPDATE users SET agent_access = ?1 WHERE id = ?2`;

/** Puts ?1 in the open rooms the JSON list ?2 names, of those there are, keeping the memberships it has. */
const GRANT_PICKED_ROOMS = `INSERT INTO memberships (room_id, user_id, created_at, updated_at)
  SELECT rooms.id, ?1, ?3, ?3 FROM json_each(?2) AS picked JOIN rooms ON rooms.id = picked.value WHERE rooms.kind = 'open' ON CONFLICT DO NOTHING`;

/** Takes ?1 out of the open rooms the JSON list ?2 doesn't name. */
const LEAVE_UNPICKED_ROOMS = `DELETE FROM memberships WHERE user_id = ?1 AND room_id NOT IN (SELECT value FROM json_each(?2))
  AND EXISTS (SELECT 1 FROM rooms WHERE rooms.id = memberships.room_id AND rooms.kind = 'open')`;

/**
 * Queues turning away, with code ?3, due at ?4, what ?1 was let send to the open rooms it's in that the
 * JSON list ?2 doesn't name, which `LEAVE_UNPICKED_ROOMS` then takes it out of, answering a row for each.
 */
const QUEUE_UNPICKED_ROOM_REVOCATIONS = `INSERT INTO pending_revocations (room_id, tag, code, due_at)
  SELECT memberships.room_id, ?1, ?3, ?4 FROM memberships JOIN rooms ON rooms.id = memberships.room_id
  WHERE memberships.user_id = ?1 AND rooms.kind = 'open' AND memberships.room_id NOT IN (SELECT value FROM json_each(?2))
  RETURNING id`;

/**
 * Keeps the open rooms each active agent kept to the open rooms picked is in, as Ember AI is turned off,
 * so that turning it on again puts it back in them.
 */
const KEEP_AGENTS_ROOMS = `UPDATE agents SET kept_rooms = (SELECT json_group_array(memberships.room_id) FROM memberships JOIN rooms ON rooms.id = memberships.room_id
    WHERE memberships.user_id = agents.user_id AND rooms.kind = 'open')
  WHERE every_open_room = 0 AND EXISTS (SELECT 1 FROM users WHERE users.id = agents.user_id AND users.status = ${ACTIVE})`;

/** Takes every agent out of every room but its DMs, as `LEAVE_SHARED_ROOMS` takes someone. */
const AGENTS_LEAVE_SHARED_ROOMS = `DELETE FROM memberships WHERE user_id IN (SELECT user_id FROM agents)
  AND EXISTS (SELECT 1 FROM rooms WHERE rooms.id = memberships.room_id AND rooms.kind <> 'direct')`;

/** Deactivates every active agent, recording when. */
const DEACTIVATE_AGENTS = `UPDATE users SET status = ${DEACTIVATED}, updated_at = ? WHERE status = ${ACTIVE} AND id IN (SELECT user_id FROM agents)`;

/** Lets every agent back, as turning Ember AI on does, recording when. */
const ACTIVATE_AGENTS = `UPDATE users SET status = ${ACTIVE}, updated_at = ? WHERE status = ${DEACTIVATED} AND id IN (SELECT user_id FROM agents)`;

/** Puts each agent kept to the open rooms picked back in the ones it was in when Ember AI was turned off, of those still open. */
const RESTORE_AGENTS_ROOMS = `INSERT INTO memberships (room_id, user_id, created_at, updated_at)
  SELECT rooms.id, agents.user_id, ?1, ?1 FROM agents, json_each(agents.kept_rooms) AS kept JOIN rooms ON rooms.id = kept.value
  WHERE agents.every_open_room = 0 AND rooms.kind = 'open' ON CONFLICT DO NOTHING`;

/** Puts each agent that's in every open room in all of them, keeping the memberships it has. */
const GRANT_OPEN_ROOMS_TO_AGENTS = `INSERT INTO memberships (room_id, user_id, created_at, updated_at)
  SELECT rooms.id, agents.user_id, ?1, ?1 FROM agents, rooms WHERE agents.every_open_room = 1 AND rooms.kind = 'open' ON CONFLICT DO NOTHING`;

/**
 * Adds @ember, the bot Ember AI answers as, without a token, so its key opens nothing, or lets it back,
 * as it was, once it was turned off, so that its answers stay its own.
 */
const ACTIVATE_ASSISTANT = `INSERT INTO users (id, name, role, created_at, updated_at) VALUES (?1, ?2, ${BOT}, ?3, ?3)
  ON CONFLICT (id) DO UPDATE SET status = ${ACTIVE}, updated_at = excluded.updated_at WHERE status <> ${ACTIVE}`;

/** Adds a bot, with its avatar. */
const INSERT_BOT = `INSERT INTO users (id, name, role, bot_token, avatar_key, avatar_variant, avatar_invert_dark, created_at, updated_at) VALUES (?, ?, ${BOT}, ?, ?, ?, ?, ?, ?)`;

/**
 * Has a bot's webhook deliver to ?2, adding one if it has none, and records when, unless it delivers
 * there already.
 */
const SAVE_WEBHOOK = `INSERT INTO webhooks (user_id, url, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)
  ON CONFLICT (user_id) DO UPDATE SET url = excluded.url, updated_at = excluded.updated_at WHERE url <> excluded.url`;

/** Renames a bot and records when, unless that's its name already. */
const RENAME_BOT = `UPDATE users SET name = ?1, updated_at = ?2 WHERE id = ?3 AND name <> ?1`;

/** Gives a bot a new token, and records when. */
const CHANGE_BOT_TOKEN = `UPDATE users SET bot_token = ?, updated_at = ? WHERE id = ?`;

/**
 * Records a search, by its key (@ember/protocol `searchKey`), as someone's newest: a search they have
 * already moves to the front, rather than being added again.
 */
const RECORD_SEARCH = `INSERT INTO recent_searches (user_id, search, position)
  VALUES (?1, ?2, (SELECT coalesce(max(position), 0) + 1 FROM recent_searches WHERE user_id = ?1))
  ON CONFLICT (user_id, search) DO UPDATE SET position = excluded.position`;

/**
 * Forgets someone's searches past their newest ?2 + 1, as Campfire's `trim_recent_searches` does, which
 * it runs as it adds one. With no more than that, the subquery finds none to keep the rest newer than,
 * and nothing goes.
 */
const TRIM_SEARCHES = `DELETE FROM recent_searches WHERE user_id = ?1
  AND position < (SELECT position FROM recent_searches WHERE user_id = ?1 ORDER BY position DESC LIMIT 1 OFFSET ?2)`;

/** Someone's recent searches, newest first, by their keys. */
const RECENT_SEARCHES_FOR_USER = `SELECT search FROM recent_searches WHERE user_id = ? ORDER BY position DESC LIMIT ?`;

/** Forgets someone's recent searches, and those from before searches had filters (migrations/0048_recent_searches.sql). */
const forgettingSearches = (userId: UserId): Statement[] => [
  statement(`DELETE FROM recent_searches WHERE user_id = ?`, userId),
  statement(`DELETE FROM searches WHERE user_id = ?`, userId),
];

/** A recent search from its key, or null for one that isn't a search. */
function recentSearchOf(key: string): Search | null {
  try {
    const search = parseSearch(JSON.parse(key));
    return typeof search === "string" ? null : search.search;
  } catch {
    return null;
  }
}

/**
 * Saves a browser's push subscription for someone, with its user agent, or, when they've saved one at
 * the same endpoint before, records that it was saved again, with the keys and user agent it has now. It
 * saves nothing once their session ?7, which was checked first, has ended, answering a row only if it
 * saves: on D1 a password reset can end the session in between, and a subscription saved after would
 * outlive it.
 */
const SAVE_PUSH_SUBSCRIPTION = `INSERT INTO push_subscriptions (user_id, endpoint, p256dh_key, auth_key, user_agent, created_at, updated_at)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?6 WHERE EXISTS (SELECT 1 FROM sessions WHERE id = ?7 AND user_id = ?1)
  ON CONFLICT (user_id, endpoint) DO UPDATE SET p256dh_key = excluded.p256dh_key, auth_key = excluded.auth_key,
    user_agent = excluded.user_agent, updated_at = excluded.updated_at
  RETURNING id`;

/**
 * Forgets someone's, ?1's, push subscription with the P-256 key ?2, but the one at ?3 they're saving, as
 * they save it in session ?4, if it hasn't ended: the one the same browser had at the address its page
 * moved from to Ember's custom domain, which would have every push come twice. A key is one browser's,
 * where a user agent can be every Mac's on the same Chrome, so no other browser's goes.
 */
const FORGET_REPLACED_PUSH_SUBSCRIPTION = `DELETE FROM push_subscriptions WHERE user_id = ?1 AND p256dh_key = ?2 AND endpoint <> ?3
  AND EXISTS (SELECT 1 FROM sessions WHERE id = ?4 AND user_id = ?1)`;

/**
 * Forgets someone's push subscriptions past the ?2 they saved most recently, so that saving many can't
 * have a message that notifies them pushed as many times.
 */
const TRIM_PUSH_SUBSCRIPTIONS = `DELETE FROM push_subscriptions WHERE user_id = ?1
  AND id NOT IN (SELECT id FROM push_subscriptions WHERE user_id = ?1 ORDER BY updated_at DESC, id DESC LIMIT ?2)`;

/**
 * Forgets the subscriptions with endpoint ?2 of whoever's session has the token digest ?1, as signing out
 * does in Campfire (`destroy_by`), before the session ends.
 */
const FORGET_SESSION_PUSH_ENDPOINT = `DELETE FROM push_subscriptions
  WHERE user_id = (SELECT user_id FROM sessions WHERE token_digest = ?1) AND endpoint = ?2`;

/**
 * Forgets device token ?1 if someone other than ?2 saved it, as ?2 saves it in their session ?3, if it
 * hasn't ended: a device signed in to another account no longer hears the previous one's pushes.
 */
const MOVE_DEVICE_TOKEN = `DELETE FROM device_tokens WHERE token = ?1 AND user_id <> ?2
  AND EXISTS (SELECT 1 FROM sessions WHERE id = ?3 AND user_id = ?2)`;

/**
 * Saves a device's token for someone, ?1, in their session ?2, with its platform, environment, the
 * address it knows the server by and its name, or, when they've saved it before, records that it was
 * saved again, in this session, as it is now. It saves nothing once the session has ended, answering the
 * device only if it saves.
 */
const SAVE_DEVICE_TOKEN = `INSERT INTO device_tokens (user_id, session_id, token, platform, environment, origin, device_name, created_at, updated_at)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8 WHERE EXISTS (SELECT 1 FROM sessions WHERE id = ?2 AND user_id = ?1)
  ON CONFLICT (token) DO UPDATE SET session_id = excluded.session_id, platform = excluded.platform, environment = excluded.environment,
    origin = excluded.origin, device_name = excluded.device_name, updated_at = excluded.updated_at
  RETURNING ${DEVICE_COLUMNS}`;

/** Forgets someone's devices past the ?2 they saved most recently, as `TRIM_PUSH_SUBSCRIPTIONS` does browsers'. */
const TRIM_DEVICE_TOKENS = `DELETE FROM device_tokens WHERE user_id = ?1
  AND id NOT IN (SELECT id FROM device_tokens WHERE user_id = ?1 ORDER BY updated_at DESC, id DESC LIMIT ?2)`;

/** Gives someone a role and records when. */
const CHANGE_ROLE = `UPDATE users SET role = ?, updated_at = ? WHERE id = ?`;

/**
 * Takes someone out of every room but their DMs, which they stay in. It looks up each of their rooms,
 * where `room_id IN (SELECT ...)` would read them all.
 */
const LEAVE_SHARED_ROOMS = `DELETE FROM memberships WHERE user_id = ?
  AND EXISTS (SELECT 1 FROM rooms WHERE rooms.id = memberships.room_id AND rooms.kind <> 'direct')`;

/**
 * Marks someone removed and records when, writing the first value before each "@" of their email
 * address, which frees it. No email address stays none.
 */
const DEACTIVATE = `UPDATE users SET status = ${DEACTIVATED}, email_address = replace(email_address, '@', ?), updated_at = ? WHERE id = ?`;

/**
 * Deletes someone's account, ?3's, recording when, ?2: their row stays, deactivated, as a removed
 * person's does, so the rooms and DMs they were in still name somebody, but called ?1, with no email
 * address, password, username, bio, website, avatar or picks of theirs, and no longer an administrator. Their
 * username is free for anyone then, as their email address is.
 */
const DELETE_ACCOUNT = `UPDATE users SET name = ?1, status = ${DEACTIVATED}, role = ${MEMBER}, email_address = NULL, email_verified_at = NULL, password_digest = NULL, username = NULL, bio = NULL, website = NULL,
  avatar_key = NULL, avatar_variant = NULL, avatar_invert_dark = 0, assistant_thinking = NULL, assistant_answer_length = NULL, assistant_model = NULL,
  huddle_music = 1, huddle_chimes = 1, huddle_ring = 1, notifications_paused_until = NULL, invitation_dismissed_at = NULL, theme = NULL, deleted_at = ?2, updated_at = ?2 WHERE id = ?3`;

/**
 * Takes what the reports of someone, ?2, kept of them (reports/store.ts) once they've deleted their
 * account: a message's text, the people it mentions, its file and cards, or their bio, and their name,
 * calling them ?1 as `DELETE_ACCOUNT` does. Who reported it, why, when, and how it was handled stay.
 */
export const CLEAR_REPORTS_OF = `UPDATE reports SET subject = CASE WHEN message_id IS NULL
    THEN json_set(json_remove(subject, '$.person.website'), '$.person.name', ?1, '$.person.bio', NULL, '$.person.accountDeleted', json('true'))
    ELSE json_set(json_remove(subject, '$.message.attachment', '$.message.cards'), '$.message.creator.name', ?1, '$.message.body', '',
      '$.message.plainText', '', '$.message.mentions', json('[]'), '$.message.accountDeleted', json('true'))
  END
  WHERE subject_id = ?2 RETURNING id`;

/** Someone as the directory lists them, whatever their status. */
const PERSON = `SELECT ${DIRECTORY_COLUMNS} FROM users WHERE id = ?`;

/** The same, unless they deleted their account, which no ban, nor lifting one, brings back. */
const BANNABLE_PERSON = `SELECT ${DIRECTORY_COLUMNS} FROM users WHERE id = ? AND deleted_at IS NULL`;

/** The same, with the avatar they've uploaded, or a bot was given. */
const PERSON_WITH_AVATAR = `SELECT ${DIRECTORY_COLUMNS}, avatar_key, avatar_variant FROM users WHERE id = ?`;

/**
 * The IP addresses recorded on someone's sessions, each once, without none or blanks.
 */
const SESSION_IP_ADDRESSES = `SELECT DISTINCT ip_address FROM sessions WHERE user_id = ? AND trim(ip_address) <> ''`;

/** Someone as the directory lists them, with their email address, whatever their status. */
const PERSON_WITH_PROFILE = `SELECT ${DIRECTORY_COLUMNS}, email_address FROM users WHERE id = ?`;

/** The same, with the avatar they've uploaded, and whether they have a password, which people without one keep as none or blank. */
const OWN_PROFILE = `SELECT ${DIRECTORY_COLUMNS}, email_address, avatar_key, avatar_variant,
    coalesce(password_digest, '') <> '' AS password, NOT ${NEEDS_NO_MEMBERSHIP} AS membership_needed,
    (SELECT json_group_array(json_object('issuer', issuer, 'subject', subject, 'name', identities.name, 'emailAddress', identities.email_address))
      FROM identities WHERE identities.user_id = users.id) AS accounts,
    assistant_thinking, assistant_answer_length, assistant_model
  FROM users WHERE id = ?`;

/** How much someone picked for @ember to think, how long its answers to them are, and the model it answers them with. */
const ASSISTANT_PICKS = `SELECT assistant_thinking, assistant_answer_length, assistant_model FROM users WHERE id = ?`;

/**
 * Changes the dials someone picks a level of, ?1 and ?2, a null one staying as it is, and when ?3 is 1,
 * the model they pick, to ?4, or to none with null.
 */
const CHANGE_ASSISTANT_PICKS = `UPDATE users SET assistant_thinking = coalesce(?1, assistant_thinking), assistant_answer_length = coalesce(?2, assistant_answer_length),
    assistant_model = CASE WHEN ?3 = 1 THEN ?4 ELSE assistant_model END
  WHERE id = ?5`;

/** What a row's `assistant_thinking`, `assistant_answer_length` and `assistant_model` say someone picked. */
const assistantPicksOf = (row: PickColumns): AssistantPicks => ({
  thinking: levelIn(THINKING_LEVELS, row.assistant_thinking),
  length: levelIn(ANSWER_LENGTHS, row.assistant_answer_length),
  model: row.assistant_model,
});

interface PickColumns {
  assistant_thinking: string | null;
  assistant_answer_length: string | null;
  assistant_model: string | null;
}

/** Gives someone an avatar, or none, recording when, which changes its address. */
const CHANGE_AVATAR = `UPDATE users SET avatar_key = ?, avatar_variant = ?, updated_at = ? WHERE id = ?`;

/** Gives someone an avatar and sets whether it inverts in dark mode, recording when. */
const CHANGE_AVATAR_WITH_INVERT = `UPDATE users SET avatar_key = ?, avatar_variant = ?, avatar_invert_dark = ?, updated_at = ? WHERE id = ?`;

/** Takes away someone's avatar and clears its dark-mode inversion, recording when. */
const REMOVE_AVATAR = `UPDATE users SET avatar_key = NULL, avatar_variant = NULL, avatar_invert_dark = 0, updated_at = ? WHERE id = ?`;

/** Changes whether someone's uploaded avatar inverts its colors in dark mode, recording when, unless it already matches. */
const CHANGE_AVATAR_INVERT_DARK = `UPDATE users SET avatar_invert_dark = ?1, updated_at = ?2 WHERE id = ?3 AND avatar_invert_dark <> ?1`;

/** Gives the workspace a logo, or none, and records when. */
const CHANGE_LOGO = `UPDATE accounts SET logo_key = ?, logo_variant = ?, updated_at = ?`;

/** Reserves a picture's key, or queues R2 deleting what it keeps there, at a time. */
const QUEUE_PICTURE_DELETION = `INSERT INTO pending_picture_deletions (object_key, due_at) VALUES (?, ?)`;

/** Takes a picture's reservation, now that someone has it, so R2 keeps it. */
const KEEP_PICTURE = `DELETE FROM pending_picture_deletions WHERE object_key = ?`;

/**
 * Saves someone's profile and records when, keeping their password unless given a new one's digest, and
 * forgetting that they proved their email address once it's another.
 */
const CHANGE_PROFILE = `UPDATE users SET name = ?1, username = ?2, email_address = ?3, bio = ?4, website = ?5, password_digest = coalesce(?6, password_digest),
    updated_at = ?7, email_verified_at = CASE WHEN email_address IS ?3 THEN email_verified_at END
  WHERE id = ?8`;

/** The same, with whether each is in a room, for its settings. */
export const ACTIVE_PEOPLE_IN_ROOM = `SELECT users.id, users.name, memberships.user_id IS NOT NULL AS member
  FROM users LEFT JOIN memberships ON memberships.room_id = ? AND memberships.user_id = users.id
  WHERE users.status = ${ACTIVE} AND users.agent_access IS NOT 'admin-dms' ORDER BY lower(users.name), users.id`;

/** The people with the ids in a JSON array, whatever their status. */
export const PEOPLE_WITH_IDS = `SELECT id, name FROM users WHERE id IN (SELECT value FROM json_each(?))`;

/**
 * The rooms but DMs a JSON array ? names, each with its name if it's open, which everyone is in, and
 * otherwise with none: a private room's name isn't read for whoever may read what mentions it.
 */
const MENTIONED_ROOMS = `SELECT id, CASE WHEN kind = 'open' THEN name END AS name FROM rooms
  WHERE id IN (SELECT value FROM json_each(?)) AND kind <> 'direct'`;

/**
 * The people a JSON array ?1 names whom ?2 can start a DM with, whatever their status: anyone, but an AI
 * agent kept for administrators, which only an administrator writes to, and one only their direct
 * messages reach only while everyone else named is an administrator, so that nobody else is shown it:
 * no member, and no bot, another agent included, as whoever has a bot's key reads the rooms it's in.
 */
export const DIRECT_PEOPLE = `SELECT users.id, users.name FROM users
  WHERE users.id IN (SELECT value FROM json_each(?1))
    AND (users.agent_access IS NULL OR (${administratorIs("?2")}
      AND (users.agent_access <> 'admin-dms' OR NOT EXISTS (SELECT 1 FROM users AS others
        WHERE others.id IN (SELECT value FROM json_each(?1)) AND others.id <> users.id AND others.role <> ${ADMINISTRATOR}))))`;

/** The same, as the people directory lists them. */
const DIRECTORY_WITH_IDS = `SELECT ${DIRECTORY_COLUMNS} FROM users WHERE id IN (SELECT value FROM json_each(?))`;

/** How many people the mentions prompt offers: the first page of them, the only one Lexxy asks for. */
export const MENTIONABLE_PAGE = 20;

/**
 * Active people whose names contain ?1, or whose usernames start with it, by name, whom ?2 can ask
 * (`askedBy`). It's `LIKE`, so only ASCII letters ignore case, `%` and `_` match anything, and "" matches
 * everyone.
 */
const MENTIONABLE_PEOPLE = `SELECT ${DIRECTORY_COLUMNS} FROM users
  WHERE status = ${ACTIVE} AND (name LIKE '%' || ?1 || '%' OR username LIKE ?1 || '%') AND ${askedBy("?2")}
  ORDER BY lower(name), id LIMIT ${MENTIONABLE_PAGE}`;

/** The same of room ?2's members (`Current.user.rooms.find(room_id).users`), for ?3. */
const MENTIONABLE_MEMBERS = `SELECT ${DIRECTORY_COLUMNS}
  FROM memberships JOIN users ON users.id = memberships.user_id
  WHERE memberships.room_id = ?2 AND users.status = ${ACTIVE} AND (users.name LIKE '%' || ?1 || '%' OR users.username LIKE ?1 || '%')
    AND ${askedBy("?3")}
  ORDER BY lower(users.name), users.id LIMIT ${MENTIONABLE_PAGE}`;

/** How many people of one name `peopleNamed` finds, and the room's search finds what they wrote, as names aren't unique. */
export const NAMESAKES = 5;

/** The first few people named ?1, by id, with ASCII letters in either case alike, as SQLite's NOCASE compares them. */
const PEOPLE_NAMED = `SELECT id FROM users WHERE name = ?1 COLLATE NOCASE ORDER BY id LIMIT ${NAMESAKES}`;

/** Whether someone in a room can change it: administrators and the room's creator can. */
const CAN_ADMINISTER = `(users.role = ${ADMINISTRATOR} OR rooms.creator_id = users.id) AS can_administer`;

/** Whether they can turn hangs on or off in it: only administrators can, as a Slack workspace's owners and admins can in a channel. */
const CAN_CHANGE_HANGS = `users.role = ${ADMINISTRATOR} AS can_change_hangs`;

/** Whether they can allow @channel, @here and @everyone in it or not: only administrators can, as for hangs. */
const CAN_CHANGE_CHANNEL_MENTIONS = `users.role = ${ADMINISTRATOR} AS can_change_channel_mentions`;

/**
 * A room someone is in, unless it's a DM, whether they can change it, turn hangs on or off in it and
 * allow @channel, @here and @everyone there or not, and its section.
 */
export const ROOM_TO_CHANGE = `SELECT rooms.id, rooms.kind, rooms.name, rooms.icon, rooms.huddles_allowed, rooms.channel_mentions_allowed, ${LISTENER}, rooms.listener_id, rooms.section_id,
    sections.name AS section_name, ${CAN_ADMINISTER}, ${CAN_CHANGE_HANGS}, ${CAN_CHANGE_CHANNEL_MENTIONS}
  FROM memberships JOIN rooms ON rooms.id = memberships.room_id JOIN users ON users.id = memberships.user_id
    LEFT JOIN sections ON sections.id = rooms.section_id
  WHERE memberships.room_id = ? AND memberships.user_id = ? AND rooms.kind <> 'direct'`;

/**
 * Whether anyone but ?2 who could open room ?1 is in it: no bot can, nor can someone banned, whose
 * membership stays, and someone suspended can again once their membership is renewed.
 */
const ANOTHER_PERSON_IN_ROOM = `SELECT EXISTS (SELECT 1 FROM memberships JOIN users ON users.id = memberships.user_id
  WHERE memberships.room_id = ?1 AND memberships.user_id <> ?2 AND users.role <> ${BOT} AND users.status IN (${ACTIVE}, ${SUSPENDED})) AS found`;

/** A room someone is in, DMs included, by its kind, and whether they can change it. */
const ROOM_TO_DELETE = `SELECT rooms.kind, ${CAN_ADMINISTER}
  FROM memberships JOIN rooms ON rooms.id = memberships.room_id JOIN users ON users.id = memberships.user_id
  WHERE memberships.room_id = ? AND memberships.user_id = ?`;

// Memberships are granted with one statement for everyone, rather than a row at a time, since both
// backends bind at most 100 values a statement. A WHERE clause comes before each ON CONFLICT, which
// SQLite would otherwise read as part of a join.

/** Puts someone new in every open room. */
const GRANT_OPEN_ROOMS_TO_USER = `INSERT INTO memberships (room_id, user_id, created_at, updated_at)
  SELECT id, ?, ?, ? FROM rooms WHERE kind = 'open' ON CONFLICT DO NOTHING`;

/**
 * Puts every active person in an open room, keeping the memberships they already have, and answers whom
 * it put in. Agents and chat bots kept to the open rooms an administrator picked stay out, as do the
 * agents only administrators' direct messages reach.
 */
const GRANT_ROOM_TO_ACTIVE_USERS = `INSERT INTO memberships (room_id, user_id, created_at, updated_at)
  SELECT ?, id, ?, ? FROM users WHERE status = ${ACTIVE} AND agent_access IS NOT 'admin-dms' AND rooms_picked IS NULL
    AND NOT EXISTS (SELECT 1 FROM agents WHERE agents.user_id = users.id AND agents.every_open_room = 0)
  ON CONFLICT DO NOTHING RETURNING user_id`;

/** Puts someone whose ban is lifted in every open room, as joining does, unless they're a chat bot kept to the open rooms picked. */
const GRANT_OPEN_ROOMS_TO_UNBANNED = `INSERT INTO memberships (room_id, user_id, created_at, updated_at)
  SELECT rooms.id, users.id, ?2, ?2 FROM rooms, users WHERE rooms.kind = 'open' AND users.id = ?1 AND users.rooms_picked IS NULL ON CONFLICT DO NOTHING`;

/**
 * Adds one of first run's open rooms, made by ?3, unless the workspace has an open room of its name
 * already, as the old preview has its general and random from before the Workspace kept a list.
 */
const INSERT_FIRST_ROOM = `INSERT INTO rooms (id, kind, name, creator_id, created_at, updated_at)
  SELECT ?1, 'open', ?2, ?3, ?4, ?4 WHERE NOT EXISTS (SELECT 1 FROM rooms WHERE kind = 'open' AND name = ?2)`;

/** Puts every active person in one of first run's rooms, if it was added: one it found has them already, being open. */
const GRANT_FIRST_ROOM = `INSERT INTO memberships (room_id, user_id, created_at, updated_at)
  SELECT rooms.id, users.id, ?, ? FROM rooms, users WHERE rooms.id = ? AND users.status = ${ACTIVE} ON CONFLICT DO NOTHING`;

/** The oldest open room with a name, which first run opens: the one it added, or the one it found. */
const OPEN_ROOM_NAMED = `SELECT id, kind, name, icon FROM rooms WHERE kind = 'open' AND name = ? ORDER BY created_at, id LIMIT 1`;

/**
 * Puts the people a JSON list names in a room, whatever their status, and answers whom it put in: none
 * of them an AI agent only administrators' direct messages reach, which is in no room.
 */
const GRANT_ROOM_TO_USERS = `INSERT INTO memberships (room_id, user_id, created_at, updated_at)
  SELECT ?, id, ?, ? FROM users WHERE id IN (SELECT value FROM json_each(?)) AND agent_access IS NOT 'admin-dms'
  ON CONFLICT DO NOTHING RETURNING user_id`;

/**
 * Whether someone just put in a room is to have a join line there (`Message.joined`), as Slack says who
 * joins a channel: an active person, not a bot, an AI agent or a guest, in a room that isn't a DM, while
 * ?4 says every room shows them, as Show a message when people join rooms does, or else in a private
 * room, or an open one of `JOIN_LINE_ROOM_SIZE` people or fewer, which counts no further.
 */
const SHOWS_JOIN_LINE = `users.status = ${ACTIVE} AND users.role <> ${BOT} AND users.guest = 0 AND rooms.kind <> 'direct'
  AND (?4 OR rooms.kind = 'closed' OR (SELECT 1 FROM memberships AS everyone WHERE everyone.room_id = rooms.id LIMIT 1 OFFSET ${JOIN_LINE_ROOM_SIZE}) IS NULL)`;

/** Queues the join lines, due at ?3, of newcomer ?1 in the rooms they were put in at ?2 (`SHOWS_JOIN_LINE`). */
const QUEUE_JOIN_LINES_OF_NEWCOMER = `INSERT INTO pending_join_lines (room_id, user_id, joined_at, due_at)
  SELECT rooms.id, users.id, ?2, ?3 FROM memberships JOIN rooms ON rooms.id = memberships.room_id JOIN users ON users.id = memberships.user_id
  WHERE memberships.user_id = ?1 AND memberships.created_at = ?2 AND ${SHOWS_JOIN_LINE}`;

/** Queues the join lines, due at ?3, of the people a JSON list ?5 names whom room ?1 took in at ?2 (`SHOWS_JOIN_LINE`). */
const QUEUE_JOIN_LINES_IN_ROOM = `INSERT INTO pending_join_lines (room_id, user_id, joined_at, due_at)
  SELECT rooms.id, users.id, ?2, ?3 FROM memberships JOIN rooms ON rooms.id = memberships.room_id JOIN users ON users.id = memberships.user_id
  WHERE memberships.room_id = ?1 AND memberships.user_id IN (SELECT value FROM json_each(?5)) AND memberships.created_at = ?2 AND ${SHOWS_JOIN_LINE}`;

/** Queues `userId`'s join lines in the rooms they were put in at `now` as they joined (`QUEUE_JOIN_LINES_OF_NEWCOMER`), due then. */
const queueingJoinLinesOf = (userId: UserId, now: string, everywhere: boolean) => statement(QUEUE_JOIN_LINES_OF_NEWCOMER, userId, now, Date.parse(now), Number(everywhere));

/** Queues the join lines of the people `userIds`, a JSON list, names whom room `roomId` took in at `now` (`QUEUE_JOIN_LINES_IN_ROOM`), due then. */
const queueingJoinLinesIn = (roomId: RoomId, userIds: string, now: string, everywhere: boolean) =>
  statement(QUEUE_JOIN_LINES_IN_ROOM, roomId, now, Date.parse(now), Number(everywhere), userIds);

/** Takes everyone but the people a JSON list names and anyone suspended whose membership it keeps (`KEPT_SUSPENDED_MEMBERSHIP`) out of a room, and answers whom. */
export const REVOKE_ROOM_FROM_OTHERS = `DELETE FROM memberships WHERE room_id = ? AND user_id NOT IN (SELECT value FROM json_each(?)) AND NOT ${KEPT_SUSPENDED_MEMBERSHIP}
  RETURNING user_id`;

/** Takes the people a JSON list names out of a room, but anyone suspended whose membership it keeps (`KEPT_SUSPENDED_MEMBERSHIP`), and answers whom. */
export const REVOKE_ROOM_FROM_USERS = `DELETE FROM memberships WHERE room_id = ? AND user_id IN (SELECT value FROM json_each(?)) AND NOT ${KEPT_SUSPENDED_MEMBERSHIP}
  RETURNING user_id`;

/** Who's in a room, which the memberships' key finds. */
export const ROOM_MEMBERS = `SELECT user_id FROM memberships WHERE room_id = ?`;

/** Whether the shared order ranks a room. */
const ROOM_RANKED = `SELECT shared_position IS NOT NULL AS ranked FROM rooms WHERE id = ?`;

/**
 * Renames a room, changes its kind, sets its icon, says whether it allows hangs, and @channel, @here
 * and @everyone, and picks the AI agent in its conversation, keeping whichever is null as it is, and
 * records when, unless nothing changes. An icon of "" is the default `#`, stored as null, and a listener
 * of "" none.
 */
const UPDATE_ROOM = `UPDATE rooms SET name = coalesce(?1, name), kind = coalesce(?2, kind),
    icon = CASE WHEN ?3 IS NULL THEN icon ELSE nullif(?3, '') END, huddles_allowed = coalesce(?6, huddles_allowed),
    channel_mentions_allowed = coalesce(?7, channel_mentions_allowed), listener_id = CASE WHEN ?8 IS NULL THEN listener_id ELSE nullif(?8, '') END,
    updated_at = ?4
  WHERE id = ?5 AND (name IS NOT coalesce(?1, name) OR kind IS NOT coalesce(?2, kind)
    OR icon IS NOT CASE WHEN ?3 IS NULL THEN icon ELSE nullif(?3, '') END OR huddles_allowed IS NOT coalesce(?6, huddles_allowed)
    OR channel_mentions_allowed IS NOT coalesce(?7, channel_mentions_allowed)
    OR listener_id IS NOT CASE WHEN ?8 IS NULL THEN listener_id ELSE nullif(?8, '') END) RETURNING id`;

/** Of the rooms a JSON list names, those that are neither registered nor deleted. */
const UNREGISTERED_ROOMS = `SELECT DISTINCT value AS id FROM json_each(?)
  WHERE value NOT IN (SELECT id FROM rooms) AND value NOT IN (SELECT id FROM deleted_rooms)`;

/** Keeps the people a JSON list of `{id, name}` names as deactivated guests, unless they're already here. */
const INSERT_FORMER_GUESTS = `INSERT INTO users (id, name, status, guest, created_at, updated_at)
  SELECT json_extract(value, '$.id'), json_extract(value, '$.name'), ${DEACTIVATED}, 1, ?, ? FROM json_each(?) WHERE true
  ON CONFLICT DO NOTHING`;

/** A tool read from a connected app, as the apps table keeps it: as its page shows it, with the JSON Schema of what it takes and a fingerprint of those. */
export interface StoredAppTool {
  name: string;
  title: string | null;
  description: string;
  takes: Record<string, unknown>;
  fingerprint: string;
}

/** What reading an app's server found, as the apps table keeps it. */
export interface StoredAppRead {
  serverName: string | null;
  tools: StoredAppTool[];
  toolsLeftOut: number;
}

/**
 * A connected app as the apps table keeps it: its token sealed, or null without one, what was read
 * from its server, who connected it, if they're still known, and, for one an administrator signed in
 * to, who and when, with the sign-in sealed, or null once it has ended, the client Ember signed
 * in as, when an administrator gave one: its ID, and what the service knows it by, sealed, and the
 * scopes its server has asked for since that the sign-in doesn't allow.
 */
export interface StoredApp extends StoredAppRead {
  id: AppId;
  name: string;
  url: string;
  sealedToken: string | null;
  toolsReadAt: string;
  connectedBy: { id: UserId; name: string } | null;
  sealedSignIn: string | null;
  signedIn: { by: { id: UserId; name: string } | null; at: string } | null;
  signInClient: SignInClient | null;
  scopeWanted: string | null;
}

/** The client an administrator gave for Ember to sign in to an app as: its ID, and what the service knows it by, sealed for the app. */
export interface SignInClient {
  id: string;
  sealed: string;
}

/** A sign-in to keep for an app: sealed for it, who signed in, and the client an administrator gave for it, if they gave one. */
export interface NewAppSignIn {
  sealed: string;
  by: UserId;
  client: SignInClient | null;
}

/**
 * A sign-in under way, from when an administrator, `userId`, is sent to an app's authorization server
 * until their browser comes back with `state`: for the connected app `appId`, or, with null, for one
 * to connect by `name` at `url`, with what the sign-in needs to finish, sealed. One that's `own` is
 * anyone's, to a connected app, for themselves.
 */
export interface PendingAppSignIn {
  state: string;
  userId: UserId;
  appId: AppId | null;
  name: string;
  url: string;
  sealedSignIn: string;
  own: boolean;
}

/** A connected app Ember signs in to, with the sign-in someone has made to it themselves, if they have: when, sealed, or null once it has ended, and what its server has asked for beyond it. */
export interface OwnAppSignIn {
  appId: AppId;
  appName: string;
  url: string;
  signedIn: { at: string; sealed: string | null; scopeWanted: string | null } | null;
}

/** An app to connect, by `connectedBy`. */
export interface NewStoredApp extends StoredAppRead {
  id: AppId;
  name: string;
  url: string;
  sealedToken: string | null;
  /** The sign-in it's connected with, if it's connected by one: sealed, with the client an administrator gave for it, if they gave one. */
  signIn?: Omit<NewAppSignIn, "by">;
  connectedBy: UserId;
  now: string;
}

/** A change to a connected app by `changedBy`: what's left out stays as it is, and `read` is what its server answered when it was read again. */
export interface AppChange {
  name?: string;
  url?: string;
  sealedToken?: string | null;
  read?: StoredAppRead;
  /** The agents' picks that what was read changes (`ChangedPicks`). */
  picks?: ChangedPicks[];
  changedBy: UserId;
  now: string;
}

/**
 * A connected app's tool as it was picked for an agent: its app, its name there, and its fingerprint
 * then. One set aside was found described another way when picks were saved, and stays set aside, the
 * agent without it, however its server describes it later, until it's picked again. One always allowed
 * is called without asking first, which one set aside never is.
 */
export interface StoredToolPick {
  appId: AppId;
  name: string;
  fingerprint: string;
  setAside?: true;
  alwaysAllowed?: true;
}

/** The tools picked for one agent, with what it's called, @ember's name before it has answered, as it has no user till then, and the picks as they're `stored`. */
export interface AgentToolPicks {
  agent: { id: UserId; name: string };
  picks: StoredToolPick[];
  stored: string;
}

/** An agent's picks as reading an app's tools leaves them, `picks`, kept only while they're still `stored` as they were when that was worked out. */
export interface ChangedPicks {
  agentId: UserId;
  stored: string;
  picks: StoredToolPick[];
}

interface AppRow {
  id: AppId;
  name: string;
  url: string;
  token: string | null;
  server_name: string | null;
  tools: string;
  tools_left_out: number;
  tools_read_at: string;
  connected_by_id: UserId | null;
  connected_by_name: string | null;
  sign_in: string | null;
  signed_in_at: string | null;
  signed_in_by_id: UserId | null;
  signed_in_by_name: string | null;
  sign_in_client_id: string | null;
  sign_in_client: string | null;
  scope_wanted: string | null;
}

const APPS = `SELECT apps.id, apps.name, apps.url, apps.token, apps.server_name, apps.tools, apps.tools_left_out, apps.tools_read_at,
  users.id AS connected_by_id, users.name AS connected_by_name,
  apps.sign_in, apps.signed_in_at, signers.id AS signed_in_by_id, signers.name AS signed_in_by_name, apps.sign_in_client_id, apps.sign_in_client, apps.scope_wanted
  FROM apps LEFT JOIN users ON users.id = apps.created_by LEFT JOIN users AS signers ON signers.id = apps.signed_in_by`;

const APP = `${APPS} WHERE apps.id = ?`;

/** Each connected app Ember signs in to, with the sign-in the person bound first has made to it themselves, if they have. */
const OWN_APP_SIGN_INS = `SELECT apps.id, apps.name, apps.url, own.signed_in_at, own.sign_in, own.scope_wanted
  FROM apps LEFT JOIN own_app_sign_ins AS own ON own.app_id = apps.id AND own.user_id = ?
  WHERE apps.signed_in_at IS NOT NULL`;

interface OwnAppSignInRow {
  id: AppId;
  name: string;
  url: string;
  signed_in_at: string | null;
  sign_in: string | null;
  scope_wanted: string | null;
}

const ownAppSignIn = (row: OwnAppSignInRow): OwnAppSignIn => ({
  appId: row.id,
  appName: row.name,
  url: row.url,
  signedIn: row.signed_in_at === null ? null : { at: row.signed_in_at, sealed: row.sign_in, scopeWanted: row.scope_wanted },
});

/** A connected app as `APP` reads it. */
const storedApp = (row: AppRow): StoredApp => ({
  id: row.id,
  name: row.name,
  url: row.url,
  sealedToken: row.token,
  serverName: row.server_name,
  tools: JSON.parse(row.tools) as StoredAppTool[],
  toolsLeftOut: row.tools_left_out,
  toolsReadAt: row.tools_read_at,
  connectedBy: row.connected_by_id !== null && row.connected_by_name !== null ? { id: row.connected_by_id, name: row.connected_by_name } : null,
  sealedSignIn: row.sign_in,
  signedIn:
    row.signed_in_at === null ? null : { by: row.signed_in_by_id !== null && row.signed_in_by_name !== null ? { id: row.signed_in_by_id, name: row.signed_in_by_name } : null, at: row.signed_in_at },
  signInClient: row.sign_in_client_id !== null && row.sign_in_client !== null ? { id: row.sign_in_client_id, sealed: row.sign_in_client } : null,
  scopeWanted: row.scope_wanted,
});

/** How many sign-ins to apps can be under way at once: beginning another forgets the one begun longest ago. */
const MAX_PENDING_APP_SIGN_INS = 20;

/** How many sign-ins people make to apps themselves can be under way at once, each person's latest: they're counted apart, so that they never crowd out an administrator's. */
const MAX_PENDING_OWN_APP_SIGN_INS = 100;

export class WorkspaceStore {
  constructor(private readonly db: Db) {}

  /** The workspace's account, or null until first run creates it. */
  async account(): Promise<JoinableAccount | null> {
    const [row] = await this.db.all<{
      name: string;
      join_code: string;
      settings: string | null;
      custom_styles: string | null;
      updated_at: string;
      logo_key: string | null;
      logo_variant: string | null;
    }>(`SELECT name, join_code, settings, custom_styles, updated_at, logo_key, logo_variant FROM accounts`);
    if (!row) return null;
    const settings = storedSettings(row.settings);
    return {
      name: row.name,
      joinCode: row.join_code,
      tagline: taglineIn(settings),
      hideTranslationButtons: hidesTranslationButtons(settings),
      customStyles: row.custom_styles ?? "",
      restrictRoomCreation: restrictsRoomCreation(settings),
      restrictChannelMentions: restrictsChannelMentions(settings),
      restrictEveryoneMention: restrictsEveryoneMention(settings),
      warnBeforeNotifying: warnsBeforeNotifying(settings),
      joinMessages: showsJoinMessages(settings),
      huddleCameras: showsHangCameras(settings),
      huddleScreens: sharesHangScreens(settings),
      huddleVideo: hangVideoIn(settings),
      theme: themeIn(settings),
      customDomain: customDomainIn(settings),
      joinLink: joinsWithLinkIn(settings),
      openSignUp: signsUpOpenlyIn(settings),
      memberfulJoin: joinsWithMemberfulIn(settings),
      memberfulSignIn: signsInWithMemberful(settings),
      ssoJoin: joinsWithSsoIn(settings),
      ssoSignIn: signsInWithSsoIn(settings),
      emailDomainSignUp: signsUpWithEmailDomainIn(settings),
      emailDomains: emailDomainsIn(settings),
      navigationIcons: navigationIconsIn(settings),
      updatedAt: row.updated_at,
      storedLogo: row.logo_key === null ? null : { key: row.logo_key, variant: row.logo_variant },
      emailFrom: emailFromIn(settings),
      resendApiKey: resendApiKeyIn(settings),
      turnstileKeys: turnstileKeysIn(settings),
      memberfulKeys: memberfulKeysIn(settings),
      assistant: assistantIn(settings),
      assistantMost: assistantMostIn(settings),
      assistantInstructions: assistantInstructionsIn(settings),
      assistantPromptTemplate: assistantPromptTemplateIn(settings),
      assistantWelcomes: welcomesNewcomers(settings),
      huddles: huddlesIn(settings),
      sso: ssoIn(settings),
      outsideAi: isPresent(settings?.outside_ai),
      deployedAddress: deployedAddressIn(settings),
      otherAddresses: otherAddressesIn(settings),
      blockedWords: blockedWordsIn(settings),
    };
  }

  /**
   * Changes the workspace's name, tagline, settings, theme, custom domain and the ones it moved away from,
   * navigation icons, From address, Resend API key, Turnstile's keys, Memberful's, hangs' SFU app, the
   * single sign-on provider, email domains and blocked words, as `change` has them, in one batch.
   * Memberful's settings are stored both at once, so that an account from before `memberful_join` reads
   * as they're saved, and so are single sign-on's. Blocked words aren't recorded as a change, since pages
   * don't show them, so the logo's address stays as it is.
   */
  async changeAccount(
    {
      name,
      tagline,
      hideTranslationButtons,
      restrictRoomCreation,
      restrictChannelMentions,
      restrictEveryoneMention,
      warnBeforeNotifying,
      joinMessages,
      huddleCameras,
      huddleScreens,
      huddleVideo,
      theme,
      customDomain,
      otherAddresses,
      joinLink,
      openSignUp,
      memberful,
      emailDomainSignUp,
      emailDomains,
      navigationIcons,
      emailFrom,
      resendApiKey,
      turnstileKeys,
      memberfulKeys,
      huddles: hangs,
      sso,
      ssoSwitches,
      blockedWords,
    }: AccountChange,
    now: string,
  ): Promise<void> {
    await this.db.batch([
      ...(name === undefined ? [] : [statement(RENAME_ACCOUNT, name, now)]),
      ...(tagline === undefined ? [] : [statement(SET_TAGLINE, JSON.stringify(tagline), now)]),
      ...(hideTranslationButtons === undefined ? [] : [statement(SET_HIDE_TRANSLATION_BUTTONS, JSON.stringify(hideTranslationButtons), now)]),
      ...(restrictRoomCreation === undefined ? [] : [statement(SET_RESTRICT_ROOM_CREATION, JSON.stringify(restrictRoomCreation), now)]),
      ...(restrictChannelMentions === undefined ? [] : [statement(SET_RESTRICT_CHANNEL_MENTIONS, JSON.stringify(restrictChannelMentions), now)]),
      ...(restrictEveryoneMention === undefined ? [] : [statement(SET_RESTRICT_EVERYONE_MENTION, JSON.stringify(restrictEveryoneMention), now)]),
      ...(warnBeforeNotifying === undefined ? [] : [statement(SET_WARN_BEFORE_NOTIFYING, JSON.stringify(warnBeforeNotifying), now)]),
      ...(joinMessages === undefined ? [] : [statement(SET_JOIN_MESSAGES, JSON.stringify(joinMessages), now)]),
      ...(huddleCameras === undefined ? [] : [statement(SET_HANG_CAMERAS, JSON.stringify(huddleCameras), now)]),
      ...(huddleScreens === undefined ? [] : [statement(SET_HANG_SCREENS, JSON.stringify(huddleScreens), now)]),
      ...(huddleVideo === undefined ? [] : [statement(SET_HANG_VIDEO, JSON.stringify(huddleVideo), now)]),
      ...(theme === undefined ? [] : [statement(SET_THEME, JSON.stringify(theme), now)]),
      ...(customDomain === undefined ? [] : [statement(SET_CUSTOM_DOMAIN, JSON.stringify(customDomain), now)]),
      ...(otherAddresses === undefined ? [] : [statement(REMEMBER_OTHER_ADDRESSES, JSON.stringify(otherAddresses))]),
      ...(joinLink === undefined ? [] : [statement(SET_JOIN_LINK, JSON.stringify(joinLink), now)]),
      ...(openSignUp === undefined ? [] : [statement(SET_OPEN_SIGN_UP, JSON.stringify(openSignUp), now)]),
      ...(memberful === undefined
        ? []
        : [statement(SET_MEMBERFUL_JOIN, JSON.stringify(memberful.memberfulJoin), now), statement(SET_MEMBERFUL_SIGN_IN, JSON.stringify(memberful.memberfulSignIn), now)]),
      ...(emailDomainSignUp === undefined ? [] : [statement(SET_EMAIL_DOMAIN_SIGN_UP, JSON.stringify(emailDomainSignUp), now)]),
      ...(emailDomains === undefined ? [] : [statement(SET_EMAIL_DOMAINS, JSON.stringify(emailDomains), now)]),
      ...(navigationIcons === undefined ? [] : [statement(CHANGE_NAVIGATION_ICONS, JSON.stringify(navigationIconsPatch(navigationIcons)), now)]),
      ...(emailFrom === undefined ? [] : [statement(SET_EMAIL_FROM, JSON.stringify(emailFrom), now)]),
      ...(resendApiKey === undefined ? [] : [statement(SET_RESEND_API_KEY, JSON.stringify(resendApiKey), now)]),
      ...(turnstileKeys === undefined ? [] : [statement(SET_TURNSTILE_KEYS, JSON.stringify(turnstileKeys && { site_key: turnstileKeys.siteKey, secret_key: turnstileKeys.sealedSecretKey }), now)]),
      ...(memberfulKeys === undefined
        ? []
        : [statement(SET_MEMBERFUL_KEYS, JSON.stringify(memberfulKeys && { site: memberfulKeys.site, client_id: memberfulKeys.clientId, secrets: memberfulKeys.sealedSecrets }), now)]),
      ...(hangs === undefined ? [] : [statement(SET_HANGS, JSON.stringify(hangs && storedHangs(hangs)), now)]),
      ...(sso === undefined ? [] : [statement(SET_SSO, JSON.stringify(storedSso(sso)), now)]),
      ...(ssoSwitches === undefined
        ? []
        : [statement(SET_SSO_JOIN, JSON.stringify(ssoSwitches.ssoJoin), now), statement(SET_SSO_SIGN_IN, JSON.stringify(ssoSwitches.ssoSignIn), now)]),
      ...(blockedWords === undefined ? [] : [statement(REMEMBER_BLOCKED_WORDS, JSON.stringify(blockedWords))]),
    ]);
  }

  /** Remembers `address` as where a deploy puts Ember, which pages don't show. */
  async rememberDeployedAddress(address: string): Promise<void> {
    await this.db.run(REMEMBER_DEPLOYED_ADDRESS, JSON.stringify(address));
  }

  /** Remembers `addresses` as the custom domains Ember has moved away from, which pages don't show. */
  async rememberOtherAddresses(addresses: string[]): Promise<void> {
    await this.db.run(REMEMBER_OTHER_ADDRESSES, JSON.stringify(addresses));
  }

  /** Saves the workspace's custom CSS. */
  async changeCustomStyles(customStyles: string, now: string): Promise<void> {
    await this.db.run(CHANGE_CUSTOM_STYLES, customStyles, now);
  }

  /** Gives the join link a new code, so the old one joins no more. */
  async changeJoinCode(joinCode: string, now: string): Promise<void> {
    await this.db.run(CHANGE_JOIN_CODE, joinCode, now);
  }

  /** Whether someone is one of the workspace's active administrators, as they are when this asks. */
  async isAdministrator(userId: UserId): Promise<boolean> {
    return (await this.db.all(ACTIVE_ADMINISTRATOR, userId)).length > 0;
  }

  /** The active administrators' ids. */
  async administratorIds(): Promise<UserId[]> {
    return userIdsOf(await this.db.all<UserIdRow>(ACTIVE_ADMINISTRATORS));
  }

  /**
   * Creates the workspace: the account, its first administrator, open rooms that take in every active
   * person, and the administrator's session, who also joins every other open room. It adds `rooms` in
   * order, all made at once, so the first is the workspace's first room by its id, except any the
   * workspace has an open room of the same name for already, and answers the first, which opens. If
   * there's an account already, its singleton guard refuses the first statement, and so the whole batch.
   */
  async createWorkspace(
    account: NewAccount,
    administrator: NewPerson,
    rooms: Array<Pick<SharedRoom, "id" | "name">>,
    sessionId: string,
    tokenDigest: string,
    client: Client,
    now: string,
  ): Promise<SharedRoom> {
    const results = await this.db.batch([
      statement(`INSERT INTO accounts (id, name, join_code, settings, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`, account.id, account.name, account.joinCode, NEW_ACCOUNT_SETTINGS, now, now),
      statement(
        `INSERT INTO users (id, name, email_address, password_digest, role, avatar_key, avatar_variant, created_at, updated_at) VALUES (?, ?, ?, ?, ${ADMINISTRATOR}, ?, ?, ?, ?)`,
        administrator.id,
        administrator.name,
        administrator.emailAddress,
        administrator.passwordDigest,
        administrator.avatar?.key ?? null,
        administrator.avatar?.variant ?? null,
        now,
        now,
      ),
      ...keeping(administrator.avatar),
      ...rooms.flatMap((room) => [statement(INSERT_FIRST_ROOM, room.id, room.name, administrator.id, now), statement(GRANT_FIRST_ROOM, now, now, room.id)]),
      statement(GRANT_OPEN_ROOMS_TO_USER, administrator.id, now, now),
      statement(INSERT_SESSION, sessionId, administrator.id, tokenDigest, client.ip, client.userAgent, now, now, now),
      statement(OPEN_ROOM_NAMED, rooms[0]!.name),
    ]);
    return (results.at(-1) as SharedRoom[])[0]!;
  }

  /**
   * Adds someone who joined with the join link as a member, with their session, in every open room,
   * queueing their join lines there, which every room shows while `joinLinesEverywhere` says so
   * (`SHOWS_JOIN_LINE`), recording who invited them, if they joined with an invitation, and starts the
   * DMs `welcomes` lists to welcome them, answering the ones it started. Any invitation to their email
   * address is accepted, and the links to it spent, whichever way they joined. If someone has their
   * email address already, the address's unique index refuses the first statement, and so the whole
   * batch, which leaves the links as they were.
   */
  async createMember(
    person: NewPerson,
    welcomes: Welcome[],
    sessionId: string,
    tokenDigest: string,
    client: Client,
    now: string,
    joinLinesEverywhere: boolean,
  ): Promise<DirectRoom[]> {
    const results = await this.db.batch([
      statement(
        `INSERT INTO users (id, name, email_address, password_digest, avatar_key, avatar_variant, invited_by, email_verified_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        person.id,
        person.name,
        person.emailAddress,
        person.passwordDigest,
        person.avatar?.key ?? null,
        person.avatar?.variant ?? null,
        person.invitedBy ?? null,
        person.emailVerified ? now : null,
        now,
        now,
      ),
      ...keeping(person.avatar),
      statement(INSERT_SESSION, sessionId, person.id, tokenDigest, client.ip, client.userAgent, now, now, now),
      statement(GRANT_OPEN_ROOMS_TO_USER, person.id, now, now),
      queueingJoinLinesOf(person.id, now, joinLinesEverywhere),
      statement(SPEND_EMAIL_LINKS, person.emailAddress),
      ...welcoming(person.id, welcomes, now),
    ]);
    return welcomedBy(person, welcomes, results.at(-2) as Array<{ id: RoomId }>, now);
  }

  /**
   * Adds someone who signed in with `account`, an account elsewhere, by `via`, as a member with no
   * password, linked to it, with their session, in every open room, queueing their join lines there,
   * spending the links to their email address and starting the DMs `welcomes` lists, as `createMember`
   * adds someone who joins. If someone
   * has their email address already, or the account is linked to someone already, a unique index refuses
   * its statement, and so the whole batch.
   */
  async createLinkedMember(
    person: NewLinkedPerson,
    account: LinkedAccount,
    via: "memberful" | "sso",
    checkedAt: number,
    welcomes: Welcome[],
    sessionId: string,
    tokenDigest: string,
    client: Client,
    now: string,
    kept: SignInKept,
    joinLinesEverywhere: boolean,
  ): Promise<DirectRoom[]> {
    const results = await this.db.batch([
      statement(
        `INSERT INTO users (id, name, username, email_address, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
        person.id,
        person.name,
        person.username,
        person.emailAddress,
        now,
        now,
      ),
      statement(
        `INSERT INTO identities (issuer, subject, user_id, checked_at, created_at, updated_at, name, email_address, via) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        account.issuer,
        account.subject,
        person.id,
        checkedAt,
        now,
        now,
        account.name,
        account.emailAddress,
        via,
      ),
      ...this.keepingRefresh(account, kept),
      statement(INSERT_IDENTITY_SESSION, sessionId, person.id, tokenDigest, client.ip, client.userAgent, now, account.issuer, kept.sid),
      statement(GRANT_OPEN_ROOMS_TO_USER, person.id, now, now),
      queueingJoinLinesOf(person.id, now, joinLinesEverywhere),
      statement(SPEND_EMAIL_LINKS, person.emailAddress),
      ...welcoming(person.id, welcomes, now),
    ]);
    return welcomedBy(person, welcomes, results.at(-2) as Array<{ id: RoomId }>, now);
  }

  /** Everyone already here whom a DM is to welcome someone who joins to (`WELCOMERS`). */
  async welcomers(): Promise<User[]> {
    return this.db.all<User>(WELCOMERS);
  }

  /** The room @ember welcomes the people who join in (`WELCOME_ROOM`), or null while there's none. */
  async welcomeRoom(): Promise<RoomId | null> {
    const [room] = await this.db.all<{ id: RoomId }>(WELCOME_ROOM);
    return room?.id ?? null;
  }

  /**
   * The person the account elsewhere that `issuer` and `subject` name is linked to, whatever their status,
   * or null for nobody, and whether an account of theirs at one of `otherWays` lets them in.
   */
  async linkedPerson(issuer: string, subject: string, otherWays: OtherWays): Promise<LinkedPerson | null> {
    return (await this.linkedPeople(issuer, [subject], otherWays)).get(subject) ?? null;
  }

  /** The people the accounts at `issuer` with `subjects` are linked to, whatever their status, by subject, leaving out those linked to nobody, as `linkedPerson` finds them. */
  async linkedPeople(issuer: string, subjects: string[], { checked, refreshed }: OtherWays): Promise<Map<string, LinkedPerson>> {
    const rows = await this.db.all<{ subject: string; id: UserId; status: number; membership_needed: number; checked_at: number; otherwise_let_in: number }>(
      LINKED_PEOPLE,
      issuer,
      JSON.stringify(subjects),
      JSON.stringify(checked),
      JSON.stringify(refreshed),
    );
    return new Map(
      rows.map((row) => [
        row.subject,
        {
          userId: row.id,
          status: STATUSES[row.status] ?? "active",
          membershipNeeded: row.membership_needed === 1,
          checkedAt: row.checked_at,
          otherwiseLetIn: row.otherwise_let_in === 1,
        },
      ]),
    );
  }

  /**
   * Starts a session for someone who signed in with `account`, an account elsewhere that's linked to
   * them, unless they've stopped being active, keeping what the account says of itself now, and what
   * `kept` says of the provider's word.
   */
  async startLinkedSession(
    userId: UserId,
    sessionId: string,
    tokenDigest: string,
    client: Client,
    now: string,
    account: LinkedAccount,
    kept: SignInKept,
  ): Promise<StoredSession | null> {
    const results = await this.db.batch([
      statement(INSERT_LINKED_SESSION, sessionId, tokenDigest, client.ip, client.userAgent, now, userId, account.issuer, kept.sid),
      statement(REFRESH_IDENTITY, account.issuer, account.subject, account.name, account.emailAddress, now),
      ...this.keepingRefresh(account, kept),
      statement(SESSION, tokenDigest),
    ]);
    const [row] = results.at(-1) as SessionRow[];
    return row ? storedSession(row) : null;
  }

  /**
   * Keeps what `account`, an account elsewhere linked already, says of itself now, and the refresh token
   * `kept` has, if it has one, as starting a session with it does, for a sign-in that starts none.
   */
  async keepLinkedAccount(account: LinkedAccount, kept: SignInKept, now: string): Promise<void> {
    await this.db.batch([statement(REFRESH_IDENTITY, account.issuer, account.subject, account.name, account.emailAddress, now), ...this.keepingRefresh(account, kept)]);
  }

  /** The statement that keeps the refresh token `kept` has for `account`, if it has one, to ask the provider with when it's due. */
  private keepingRefresh(account: LinkedAccount, kept: SignInKept): Statement[] {
    return kept.refresh ? [statement(KEEP_REFRESH_TOKEN, account.issuer, account.subject, kept.refresh.sealedToken, kept.refresh.dueAt)] : [];
  }

  /**
   * Links `account`, at the single sign-on provider or the Memberful site, as `via` says, to whoever here
   * has `emailAddress`, which the provider says it verified, or a code Ember emailed proved the member's,
   * whatever its case, its membership read at `checkedAt`: only if one person does, who can have an
   * account connected and isn't connected to another there. Answers whom it linked it to.
   */
  async linkVerifiedEmail(account: LinkedAccount, via: "memberful" | "sso", emailAddress: string, checkedAt: number, now: string): Promise<UserId | null> {
    const { issuer, subject, name, emailAddress: shown } = account;
    const [row] = await this.db.all<{ user_id: UserId }>(LINK_VERIFIED_EMAIL, issuer, subject, checkedAt, now, name, shown, emailAddress, via);
    return row?.user_id ?? null;
  }

  /** The people with sessions a back-channel logout from `issuer` ends (`endLoggedOutSessions`), as it names them. */
  async loggedOutPeople(issuer: string, loggedOut: LoggedOut): Promise<UserId[]> {
    const { subject, sid } = loggedOut;
    const startedBy = new Date(loggedOut.startedBy).toISOString();
    const rows = await this.db.all<{ user_id: UserId }>(`SELECT DISTINCT sessions.user_id FROM sessions WHERE ${loggedOutBy(loggedOut)}`, issuer, sid, subject, startedBy);
    if (subject === null || rows.length > 0) return rows.map((row) => row.user_id);
    // Whoever the account is linked to, though they have no session it signed in, whose cached ones may be.
    const [linked] = await this.db.all<{ user_id: UserId }>(`SELECT user_id FROM identities WHERE issuer = ? AND subject = ?`, issuer, subject);
    return linked ? [linked.user_id] : [];
  }

  /**
   * Ends the sessions signed in with an account at `issuer` that `loggedOut` names, in one transaction:
   * queues closing their sockets with `code` in every room their people are in, due at `dueAt`, and
   * forgets the push subscriptions of anyone it leaves without a session. Answers the sessions it ended,
   * and whether it queued any revocations.
   */
  async endLoggedOutSessions(issuer: string, named: LoggedOut, code: CloseCode, dueAt: number): Promise<LoggedOutSessions> {
    const loggedOut = loggingOut(loggedOutBy(named));
    const { subject, sid } = named;
    const startedBy = new Date(named.startedBy).toISOString();
    const [queued, , ended] = await this.db.batch([
      // Before the sessions go, which each finds what it does by.
      statement(loggedOut.queue, issuer, sid, subject, startedBy, SESSION_TAG_PREFIX, code, dueAt),
      statement(loggedOut.forgetPushes, issuer, sid, subject, startedBy),
      statement(loggedOut.end, issuer, sid, subject, startedBy),
    ]);
    return { ended: (ended as Array<{ id: string; user_id: UserId }>).map((row) => ({ id: row.id, userId: row.user_id })), queued: queued!.length > 0 };
  }

  /**
   * Forgets the refresh tokens of every issuer but `issuer`, the provider's, as nothing asks with them,
   * and answers up to `limit` of those at `issuer` due by `now`, those due longest first.
   */
  async dueRefreshes(issuer: string, now: number, limit: number): Promise<DueRefresh[]> {
    const [, due] = await this.db.batch([
      statement(`UPDATE identities SET refresh_token = NULL, refresh_due_at = NULL WHERE refresh_due_at IS NOT NULL AND issuer <> ?`, issuer),
      statement(
        `SELECT subject, refresh_token, refresh_failing_since FROM identities WHERE refresh_due_at <= ? AND issuer = ? AND refresh_token IS NOT NULL ORDER BY refresh_due_at LIMIT ?`,
        now,
        issuer,
        limit,
      ),
    ]);
    return (due as Array<{ subject: string; refresh_token: string; refresh_failing_since: number | null }>).map((row) => ({
      subject: row.subject,
      sealedToken: row.refresh_token,
      failingSince: row.refresh_failing_since,
    }));
  }

  /**
   * Puts the refresh token `sealedToken` back for the account at `issuer` with `subject`, due at `dueAt`,
   * with since when the provider hasn't answered for it, `failingSince`, as acting on settling it failed,
   * unless a sign-in has kept another since.
   */
  async restoreRefresh(issuer: string, subject: string, sealedToken: string, dueAt: number, failingSince: number | null): Promise<void> {
    await this.db.run(
      `UPDATE identities SET refresh_token = ?3, refresh_due_at = ?4, refresh_failing_since = ?5 WHERE issuer = ?1 AND subject = ?2 AND refresh_token IS NULL`,
      issuer,
      subject,
      sealedToken,
      dueAt,
      failingSince,
    );
  }

  /**
   * Puts off asking with the refresh tokens due by `now` until `until`, keeping them, as while there's no
   * provider to ask, which may be back, as once a secret that didn't open is set up again.
   */
  async putOffRefreshes(now: number, until: number): Promise<void> {
    await this.db.run(`UPDATE identities SET refresh_due_at = ? WHERE refresh_due_at <= ?`, until, now);
  }

  /**
   * Keeps what asking the provider with the refresh token `asked` came to, for the account at `issuer`
   * with `subject`: the token it gave in its place, sealed, or `asked` again, to ask with at `dueAt`, with
   * since when it hasn't answered, `failingSince`, if it hasn't, or neither, once it no longer takes it.
   * Unless a sign-in has kept another since, which stays. Whether it kept it.
   */
  async settleRefresh(issuer: string, subject: string, asked: string, next: { sealedToken: string; dueAt: number; failingSince?: number } | null): Promise<boolean> {
    const settled = await this.db.all(
      `UPDATE identities SET refresh_token = ?4, refresh_due_at = ?5, refresh_failing_since = ?6 WHERE issuer = ?1 AND subject = ?2 AND refresh_token = ?3 RETURNING subject`,
      issuer,
      subject,
      asked,
      next?.sealedToken ?? null,
      next?.dueAt ?? null,
      next?.failingSince ?? null,
    );
    return settled.length > 0;
  }

  /**
   * Keeps `stateDigest`, started at `now`, for connecting the account of `userId` to one at `issuer`,
   * forgetting those started before `expiredBefore`, which can no longer connect anything. Whether it's
   * kept: not unless they're active, neither a guest nor a bot, their password's digest is still
   * `passwordDigest`, or "" for none, as it was checked, and they aren't connected to an account there.
   */
  async startConnection(stateDigest: string, userId: UserId, passwordDigest: string, issuer: string, now: number, expiredBefore: number): Promise<boolean> {
    const [, started] = await this.db.batch([
      statement(`DELETE FROM pending_identities WHERE created_at < ?`, expiredBefore),
      statement(START_CONNECTION, stateDigest, now, userId, passwordDigest, issuer),
    ]);
    return started!.length > 0;
  }

  /**
   * Takes the connection `stateDigest` started, if it started one, for good, answering whose it is, the
   * digest of the password that started it, and when it was started.
   */
  async takeConnection(stateDigest: string): Promise<(Connecting & { startedAt: number }) | null> {
    const [row] = await this.db.all<{ user_id: UserId; password_digest: string; created_at: number }>(
      `DELETE FROM pending_identities WHERE state_digest = ? RETURNING user_id, password_digest, created_at`,
      stateDigest,
    );
    return row ? { userId: row.user_id, passwordDigest: row.password_digest, startedAt: row.created_at } : null;
  }

  /**
   * Whether `userId` can have an account elsewhere connected, as an active person, neither a guest nor a
   * bot, can: if so, whether they need a membership, as everyone does but administrators and the people
   * they invited, and the subject of their account at `issuer`, if they have one there already.
   */
  async connectingPerson(userId: UserId, issuer: string): Promise<{ membershipNeeded: boolean; subject: string | null } | null> {
    const [row] = await this.db.all<{ membership_needed: number; subject: string | null }>(CONNECTING_PERSON, userId, issuer);
    return row ? { membershipNeeded: row.membership_needed === 1, subject: row.subject } : null;
  }

  /**
   * Links `account`, an account elsewhere that signs in by `via`, to the person `connecting` is for, its
   * membership read at `checkedAt`, unless they've stopped being able to have one connected, or their
   * password has changed since it checked out. Whether it's linked. A unique index refuses it for an
   * account linked to anyone already, or a second account of theirs at its issuer.
   */
  async connectIdentity(
    { userId, passwordDigest }: Connecting,
    account: LinkedAccount,
    via: "memberful" | "sso",
    checkedAt: number,
    lapsed: boolean,
    now: string,
    kept: SignInKept,
  ): Promise<boolean> {
    const { issuer, subject, name, emailAddress } = account;
    const [connected] = await this.db.batch([
      statement(CONNECT_IDENTITY, issuer, subject, checkedAt, now, userId, passwordDigest, name, emailAddress, lapsed ? 1 : 0, via),
      ...this.keepingRefresh(account, kept),
    ]);
    return connected!.length > 0;
  }

  /**
   * Unlinks the account at `issuer` from `userId`, while their password's digest is still
   * `passwordDigest`, as the Worker checked it, and in the same transaction ends the sessions and
   * forgets the push subscriptions `ended` says, queuing closing those sessions' sockets, and forgets
   * the connections their browsers started and haven't finished, and ends the sign-in links the session
   * it keeps has shown, as a new password does. Each statement checks both, so a password changed
   * meanwhile, or an account disconnected already, changes nothing. Answers whether it was unlinked, and
   * whether it queued any.
   */
  async disconnectIdentity(userId: UserId, issuer: string, passwordDigest: string, ended: EndedByPassword): Promise<Disconnection> {
    const [queued, , , , , , unlinked] = await this.db.batch([
      // Before their sessions go, which it finds their sockets by, and before the link, which each checks.
      statement(QUEUE_DISCONNECTED_SESSION_REVOCATIONS, userId, issuer, passwordDigest, SESSION_TAG_PREFIX, ended.code, ended.dueAt, ended.kept),
      statement(`DELETE FROM sessions WHERE user_id = ?1 AND id <> ?4 AND ${DISCONNECTING}`, userId, issuer, passwordDigest, ended.kept),
      statement(`UPDATE sessions SET transfers_since = ?5 WHERE id = ?4 AND ${DISCONNECTING}`, userId, issuer, passwordDigest, ended.kept, ended.dueAt),
      statement(`DELETE FROM push_subscriptions WHERE user_id = ?1 AND endpoint IS NOT ?4 AND ${DISCONNECTING}`, userId, issuer, passwordDigest, ended.pushEndpoint),
      statement(`DELETE FROM pending_identities WHERE user_id = ?1 AND ${DISCONNECTING}`, userId, issuer, passwordDigest),
      statement(`DELETE FROM memberful_connection_codes WHERE user_id = ?1 AND ${DISCONNECTING}`, userId, issuer, passwordDigest),
      statement(DISCONNECT_IDENTITY, userId, issuer, passwordDigest),
    ]);
    return { disconnected: unlinked!.length > 0, queued: queued!.length > 0 };
  }

  /** Whether anyone, whatever their status, has an account at `issuer` linked to them. */
  async anyoneLinked(issuer: string): Promise<boolean> {
    return (await this.db.all(`SELECT 1 FROM identities WHERE issuer = ? LIMIT 1`, issuer)).length > 0;
  }

  /**
   * A Memberful site anyone here, whatever their status, has an account at linked to them, the first if
   * there are several, or null while nobody has. A single sign-on provider's issuer never is one.
   */
  async linkedSite(): Promise<string | null> {
    const [linked] = await this.db.all<{ issuer: string }>(`SELECT issuer FROM identities WHERE via = 'memberful' LIMIT 1`);
    return linked?.issuer ?? null;
  }

  /** Whether anyone has exactly this email address, whatever their status. */
  async hasEmailAddress(emailAddress: string): Promise<boolean> {
    return (await this.db.all(`SELECT 1 FROM users WHERE email_address = ?`, emailAddress)).length > 0;
  }

  /** Which of `emailAddresses`, no more than `INVITATIONS_AT_ONCE`, someone has, whatever its case or their status, in lowercase. */
  async takenEmailAddresses(emailAddresses: string[]): Promise<Set<string>> {
    const rows = await this.db.all<{ email_address: string }>(TAKEN_EMAIL_ADDRESSES, JSON.stringify(emailAddresses));
    return new Set(rows.map((row) => row.email_address));
  }

  /** The invitations no one has accepted, newest first. */
  async invitations(): Promise<EmailInvitation[]> {
    return (await this.db.all<InvitationRow>(INVITATIONS)).map(invitationOf);
  }

  /**
   * Invites each address in `links` from `invitedBy`, with a link whose digest it gives, made at `now`
   * and working until `expiresAt`, in place of the link of any invitation it has already. Answers each
   * invitation's id, in order: the one given, or the one it had.
   */
  async saveInvitations(links: Array<{ id: string; emailAddress: string; tokenDigest: string }>, invitedBy: UserId, now: string, expiresAt: string): Promise<string[]> {
    if (links.length === 0) return [];
    const saved = await this.db.batch(links.map(({ id, emailAddress, tokenDigest }) => statement(SAVE_INVITATION, id, tokenDigest, emailAddress, invitedBy, now, expiresAt)));
    return saved.map((rows) => (rows as Array<{ id: string }>)[0]!.id);
  }

  /**
   * Gives the invitation with `id` a link whose digest is `tokenDigest`, made at `now` and working until
   * `expiresAt`, from `invitedBy`, in place of the one it had, answering its address, or null once it's
   * been accepted or revoked.
   */
  async renewInvitation(id: string, tokenDigest: string, invitedBy: UserId, now: string, expiresAt: string): Promise<string | null> {
    const [row] = await this.db.all<{ email_address: string }>(RENEW_INVITATION, id, tokenDigest, now, expiresAt, invitedBy);
    return row?.email_address ?? null;
  }

  /** Records what came of emailing each link, by its digest: sent at `now`, or the refusal, unless a newer link has taken its place. */
  async recordDeliveries(deliveries: Array<{ tokenDigest: string; refusal: string | null }>, now: string): Promise<void> {
    if (deliveries.length === 0) return;
    await this.db.batch(deliveries.map(({ tokenDigest, refusal }) => statement(RECORD_DELIVERY, tokenDigest, refusal === null ? now : null, refusal)));
  }

  /** Revokes the invitation with `id`, answering whether there was one to revoke. */
  async revokeInvitation(id: string): Promise<boolean> {
    return (await this.db.all(`DELETE FROM email_links WHERE id = ? AND kind = ${INVITATION} RETURNING id`, id)).length > 0;
  }

  /**
   * The link whose digest is `tokenDigest`, if it hasn't expired at `now`: what it is, the address it's
   * for, and who sent it, if it's an invitation.
   */
  async emailLinkFor(tokenDigest: string, now: string): Promise<{ kind: EmailLinkKind; emailAddress: string; invitedBy: UserId | null } | null> {
    const [row] = await this.db.all<{ kind: EmailLinkKind; email_address: string; invited_by: UserId | null }>(
      `SELECT kind, email_address, invited_by FROM email_links WHERE token_digest = ? AND expires_at > ?`,
      tokenDigest,
      now,
    );
    return row ? { kind: row.kind, emailAddress: row.email_address, invitedBy: row.invited_by } : null;
  }

  /**
   * Counts a time someone asked Ember to email `emailAddress`, whatever its case, at `now`: a link to join
   * with it at the email domains, or a code to reset its password or sign in with Memberful. Answers how
   * many times it's been asked for in the hour its count is of, and when that hour began, which starts
   * again once `since` is past, when the counts whose hour is over are forgotten.
   */
  async countEmailRequest(emailAddress: string, now: string, since: string): Promise<{ count: number; countedSince: string }> {
    const [, counted] = await this.db.batch([statement(FORGET_EMAIL_LINK_REQUESTS, since), statement(COUNT_EMAIL_LINK_REQUEST, emailAddress, now, since)]);
    const [row] = counted as Array<{ count: number; counted_since: string }>;
    return { count: row!.count, countedSince: row!.counted_since };
  }

  /** How many times `countEmailRequest` has counted `emailAddress` in the hour its count is of, if that hour began after `since`, and else 0. */
  async emailRequestsOf(emailAddress: string, since: string): Promise<number> {
    const [row] = await this.db.all<{ count: number }>(EMAIL_LINK_REQUESTS_OF, emailAddress, since);
    return row?.count ?? 0;
  }

  /** Takes back a time `countEmailRequest` counted `emailAddress` in the hour that began at `countedSince`, unless its count has started again since. */
  async uncountEmailRequest(emailAddress: string, countedSince: string): Promise<void> {
    await this.db.run(UNCOUNT_EMAIL_LINK_REQUEST, emailAddress, countedSince);
  }

  /**
   * Gives `emailAddress` a new link to join with at the email domains, whose digest is `tokenDigest`,
   * made at `now` and working until `expiresAt`, in place of any it had, keeping that one's id, or else
   * with `id`, deleting in the same batch the links that stopped working by `now`, which nobody joined
   * with, so that those nobody uses don't pile up.
   */
  async saveEmailDomainLink(id: string, emailAddress: string, tokenDigest: string, now: string, expiresAt: string): Promise<void> {
    await this.db.batch([statement(FORGET_EXPIRED_EMAIL_DOMAIN_LINKS, now), statement(SAVE_EMAIL_DOMAIN_LINK, id, tokenDigest, emailAddress, now, expiresAt)]);
  }

  /**
   * Keeps `reset`, the code someone was emailed to reset their password, in place of any they had,
   * deleting in the same batch the codes that stopped working by the time it was made, which nobody
   * used, so that those don't pile up.
   */
  async savePasswordReset({ userId, codeDigest, emailAddress, passwordDigest, createdAt, expiresAt }: SavedPasswordReset): Promise<void> {
    await this.db.batch([
      statement(FORGET_EXPIRED_PASSWORD_RESETS, createdAt),
      statement(SAVE_PASSWORD_RESET, userId, codeDigest, emailAddress, passwordDigest, createdAt, expiresAt),
    ]);
  }

  /**
   * Counts a try of the code to reset a password that works, at `now`, for the active person whose email
   * address is `emailAddress` (exact match, or unambiguous case-insensitive match), while it has tries
   * left, answering its digest to check the code tried against, or null while no code works for them,
   * whoever they are. Either way it changes what's stored (`passingChange`), so that how soon it answers
   * doesn't say which.
   */
  async tryPasswordReset(emailAddress: string, now: string): Promise<string | null> {
    const results = await this.db.batch([
      ...passingChange(),
      statement(TRY_PASSWORD_RESET_EXACT, emailAddress, now, PASSWORD_RESET_CODE_TRIES),
      statement(TRY_PASSWORD_RESET_LOWER, emailAddress, now, PASSWORD_RESET_CODE_TRIES),
    ]);
    const exact = results.at(-2) as Array<{ code_digest: string }>;
    const lower = results.at(-1) as Array<{ code_digest: string }>;
    return (exact[0] ?? lower[0])?.code_digest ?? null;
  }

  /**
   * Whose the code to reset a password whose digest is `codeDigest` is, and their stored email address,
   * while it works for `emailAddress` (exact or unambiguous case-insensitive match) at `now`, or null.
   * Resetting their password spends it (`resetPassword`).
   */
  async passwordResetHolder(emailAddress: string, codeDigest: string, now: string): Promise<{ userId: UserId; emailAddress: string } | null> {
    const [exact, lower] = (await this.db.batch([
      statement(PASSWORD_RESET_HOLDER_EXACT, emailAddress, now, codeDigest),
      statement(PASSWORD_RESET_HOLDER_LOWER, emailAddress, now, codeDigest),
    ])) as [Array<{ user_id: UserId; email_address: string }>, Array<{ user_id: UserId; email_address: string }>];
    const row = exact[0] ?? lower[0];
    return row ? { userId: row.user_id, emailAddress: row.email_address } : null;
  }

  /**
   * Keeps `code`, the code Ember emailed an address to sign in with Memberful, in place of any it had,
   * deleting in the same batch the codes that stopped working by the time it was made, which nobody used,
   * so that those don't pile up.
   */
  async saveMemberfulCode({ emailAddress, codeDigest, site, createdAt, expiresAt }: SavedMemberfulCode): Promise<void> {
    await this.db.batch([statement(FORGET_EXPIRED_MEMBERFUL_CODES, createdAt), statement(SAVE_MEMBERFUL_CODE, emailAddress, codeDigest, site, createdAt, expiresAt)]);
  }

  /**
   * Counts a try of the code to sign in with Memberful that works, at `now`, for `emailAddress`, whatever
   * its case, while it has tries left, answering its digest, to check the code tried against, and the site
   * it was emailed for, or null while no code works for the address. Either way it changes what's stored
   * (`passingChange`), so that how soon it answers doesn't say which.
   */
  async tryMemberfulCode(emailAddress: string, now: string): Promise<{ codeDigest: string; site: string } | null> {
    const results = await this.db.batch([...passingChange(), statement(TRY_MEMBERFUL_CODE, emailAddress, now, PASSWORD_RESET_CODE_TRIES)]);
    const [row] = results.at(-1) as Array<{ code_digest: string; site: string }>;
    return row ? { codeDigest: row.code_digest, site: row.site } : null;
  }

  /** Spends the code to sign in with Memberful whose digest is `codeDigest`, while it works for `emailAddress` at `now`, answering whether it did. */
  async spendMemberfulCode(emailAddress: string, codeDigest: string, now: string): Promise<boolean> {
    return (await this.db.all(SPEND_MEMBERFUL_CODE, emailAddress, now, codeDigest)).length > 0;
  }

  /**
   * Keeps `code`, a code Ember emailed the address a Memberful account has for someone here to connect
   * that account to theirs, in place of any they had, unless they can't connect one anymore or their
   * password has changed since it checked out, deleting in the same batch the codes that stopped working
   * by the time it was made, which nobody used.
   */
  async saveMemberfulConnectionCode({ userId, passwordDigest, emailAddress, codeDigest, site, createdAt, expiresAt }: SavedMemberfulConnectionCode): Promise<void> {
    await this.db.batch([
      statement(FORGET_EXPIRED_MEMBERFUL_CONNECTION_CODES, createdAt),
      statement(SAVE_MEMBERFUL_CONNECTION_CODE, userId, passwordDigest, emailAddress, codeDigest, site, createdAt, expiresAt),
    ]);
  }

  /**
   * Counts a try of the code that works, at `now`, for `userId` to connect the Memberful account with
   * `emailAddress`, whatever its case, while it has tries left, answering its digest, to check the code
   * tried against, the site it was emailed for and the password it goes with, or null while none works.
   * It writes whether or not there's one, since one is kept only for an address a member has, which how
   * soon it answers mustn't say to someone who asked for codes for others' addresses (`passingChange`).
   */
  async tryMemberfulConnectionCode(userId: UserId, emailAddress: string, now: string): Promise<TriedMemberfulConnectionCode | null> {
    const results = await this.db.batch([...passingChange(), statement(TRY_MEMBERFUL_CONNECTION_CODE, userId, emailAddress, now, PASSWORD_RESET_CODE_TRIES)]);
    const [row] = results.at(-1) as Array<{ code_digest: string; site: string; password_digest: string }>;
    return row ? { codeDigest: row.code_digest, site: row.site, passwordDigest: row.password_digest } : null;
  }

  /** Spends `userId`'s code to connect a Memberful account whose digest is `codeDigest`, while it works at `now`, answering whether it did. */
  async spendMemberfulConnectionCode(userId: UserId, codeDigest: string, now: string): Promise<boolean> {
    return (await this.db.all(SPEND_MEMBERFUL_CONNECTION_CODE, userId, now, codeDigest)).length > 0;
  }

  /** Whether `userId` may sign in with a password while Memberful is members only, as an active administrator, or someone who joined with an invitation, may. */
  async signsInWhileMembersOnly(userId: UserId): Promise<boolean> {
    return (await this.db.all(`SELECT 1 FROM users WHERE id = ? AND status = ${ACTIVE} AND ${NEEDS_NO_MEMBERSHIP}`, userId)).length > 0;
  }

  /** How many people, bots aside, have joined since `since`, whatever their status, counting no further than `most`. */
  async peopleJoinedSince(since: string, most: number): Promise<number> {
    const [row] = await this.db.all<{ joined: number }>(PEOPLE_JOINED_SINCE, since, BOT, most);
    return row?.joined ?? 0;
  }

  /** Adds a guest, who has a name but no way to sign in again, together with their session and open rooms. */
  async createGuest(user: User, sessionId: string, tokenDigest: string, client: Client, now: string): Promise<void> {
    await this.db.batch([
      statement(`INSERT INTO users (id, name, guest, created_at, updated_at) VALUES (?, ?, 1, ?, ?)`, user.id, user.name, now, now),
      statement(INSERT_SESSION, sessionId, user.id, tokenDigest, client.ip, client.userAgent, now, now, now),
      statement(GRANT_OPEN_ROOMS_TO_USER, user.id, now, now),
    ]);
  }

  /** The session a token's digest names, if its person is still active. */
  async findSession(tokenDigest: string): Promise<StoredSession | null> {
    const [row] = await this.db.all<SessionRow>(SESSION, tokenDigest);
    return row ? storedSession(row) : null;
  }

  /**
   * The active person whose email address is exactly `emailAddress`, and their password's digest. People
   * without a password never sign in with one.
   */
  async passwordFor(emailAddress: string): Promise<{ userId: UserId; passwordDigest: string } | null> {
    return passwordIn(await this.db.all<PasswordRow>(PASSWORD_FOR, emailAddress));
  }

  /**
   * Resolves `emailAddress` unambiguously for a password reset request (exact match first, or
   * case-insensitive when only one user has it in any case), returning an active non-bot user with or
   * without a password, or null. Always writes via `passingChange` so response timing says nothing of
   * who has an account.
   */
  async passwordResetTarget(emailAddress: string): Promise<PasswordResetTarget | null> {
    const results = await this.db.batch([
      ...passingChange(),
      statement(RESET_TARGET_EXACT, emailAddress),
      statement(RESET_TARGET_LOWER, emailAddress),
    ]);
    const exact = results.at(-2) as ResetTargetRow[];
    const lower = results.at(-1) as ResetTargetRow[];
    const row = exact[0] ?? (lower.length === 1 ? lower[0] : undefined);
    if (!row || row.status !== ACTIVE || ROLES[row.role] === "bot" || !row.email_address) return null;
    if (row.password_digest) return { kind: "password", userId: row.id, emailAddress: row.email_address, passwordDigest: row.password_digest };
    return { kind: "passwordless", userId: row.id, emailAddress: row.email_address };
  }

  /** The external identity issuers linked to `userId`. */
  async identityIssuersOf(userId: UserId): Promise<string[]> {
    const rows = await this.db.all<{ issuer: string }>(IDENTITY_ISSUERS, userId);
    return rows.map((row) => row.issuer);
  }

  /**
   * Starts a session for someone who signed in with the password `passwordDigest` is the digest of,
   * unless they've stopped being active since, or their password has been reset, or, while `membersOnly`
   * says Memberful is members only, they're neither an administrator nor someone who joined with an
   * invitation, and keeps `rehash`, a digest made now of the same password, in its place when there is one.
   */
  async startSession(
    userId: UserId,
    passwordDigest: string,
    rehash: string | null,
    membersOnly: boolean,
    sessionId: string,
    tokenDigest: string,
    client: Client,
    now: string,
  ): Promise<StoredSession | null> {
    const results = await this.db.batch([
      statement(INSERT_SESSION_IF_UNCHANGED, sessionId, tokenDigest, client.ip, client.userAgent, now, now, now, userId, passwordDigest, membersOnly ? 1 : 0),
      ...(rehash === null ? [] : [statement(REHASH_PASSWORD, rehash, userId, passwordDigest)]),
      statement(SESSION, tokenDigest),
    ]);
    const [row] = results[results.length - 1] as SessionRow[];
    return row ? storedSession(row) : null;
  }

  /**
   * Starts a session for someone who opened a sign-in link for them that the session `shownBy` showed
   * at `shownAt`, unless they're no longer active, or are a guest while `guests` says guests can't stay
   * signed in, or that session has ended, has ended the links it showed until then, or is neither theirs
   * nor an active administrator's.
   */
  async startTransferredSession(
    userId: UserId,
    shownBy: string,
    shownAt: number,
    guests: boolean,
    sessionId: string,
    tokenDigest: string,
    client: Client,
    now: string,
  ): Promise<StoredSession | null> {
    const [, [row]] = (await this.db.batch([
      statement(INSERT_TRANSFERRED_SESSION, sessionId, tokenDigest, client.ip, client.userAgent, now, userId, guests ? 1 : 0, shownBy, shownAt),
      statement(SESSION, tokenDigest),
    ])) as [unknown[], SessionRow[]];
    return row ? storedSession(row) : null;
  }

  /** Records that the session is in use from `client`. */
  async touchSession(id: string, client: Client, now: string): Promise<void> {
    await this.db.run(
      `UPDATE sessions SET last_active_at = ?, ip_address = ?, user_agent = ?, updated_at = ? WHERE id = ?`,
      now,
      client.ip,
      client.userAgent,
      now,
      id,
    );
  }

  /**
   * Ends the session a token's digest names, and in the same transaction queues closing its sockets
   * with `code` in every room its person is in, due at `dueAt`, and forgets its person's push
   * subscriptions with the endpoint `pushEndpoint`, the browser's that's signing out. Answers whether it
   * queued any.
   */
  async endSession(tokenDigest: string, code: CloseCode, dueAt: number, pushEndpoint: string | null): Promise<boolean> {
    const [queued] = await this.db.batch([
      statement(QUEUE_SESSION_REVOCATIONS, SESSION_TAG_PREFIX, code, dueAt, tokenDigest),
      ...(pushEndpoint === null ? [] : [statement(FORGET_SESSION_PUSH_ENDPOINT, tokenDigest, pushEndpoint)]),
      statement(`DELETE FROM sessions WHERE token_digest = ?`, tokenDigest),
    ]);
    return queued!.length > 0;
  }

  /**
   * Whoever has exactly the email address `emailAddress`, whatever their status, and whether they're a
   * bot or active.
   */
  async personWithEmailAddress(emailAddress: string): Promise<{ id: UserId; bot: boolean; active: boolean } | null> {
    const [row] = await this.db.all<{ id: UserId; role: number; status: number }>(`SELECT id, role, status FROM users WHERE email_address = ?`, emailAddress);
    return row ? { id: row.id, bot: ROLES[row.role] === "bot", active: row.status === ACTIVE } : null;
  }

  /**
   * Gives someone the password `passwordDigest` is the digest of, recording when, and ends all their
   * sessions, keeping their role and status, and forgets their push subscriptions, the accounts
   * elsewhere their old password started connecting, or connected (`UNLINK_ON_RESET`), and any
   * code they were emailed to reset it. In the same transaction it queues closing each session's
   * sockets with `code` in every room they're in, due at `dueAt`, as signing out does. Answers whether
   * it queued any.
   */
  async resetPassword(userId: UserId, passwordDigest: string, code: CloseCode, dueAt: number, now: string): Promise<boolean> {
    const [queued] = await this.db.batch([
      statement(QUEUE_PERSON_SESSION_REVOCATIONS, SESSION_TAG_PREFIX, code, dueAt, userId),
      statement(UNLINK_ON_RESET, userId),
      statement(`UPDATE users SET password_digest = ?, updated_at = ? WHERE id = ?`, passwordDigest, now, userId),
      statement(`DELETE FROM sessions WHERE user_id = ?`, userId),
      statement(`DELETE FROM push_subscriptions WHERE user_id = ?`, userId),
      statement(`DELETE FROM pending_identities WHERE user_id = ?`, userId),
      statement(`DELETE FROM memberful_connection_codes WHERE user_id = ?`, userId),
      statement(`DELETE FROM password_resets WHERE user_id = ?`, userId),
    ]);
    return queued!.length > 0;
  }

  /**
   * Removes someone from the workspace, in one transaction: queues closing each of their sessions'
   * sockets with `code` in every room they're in, DMs included, due at `dueAt`, takes them out of every
   * room but their DMs, ends their sessions, forgets their recent searches, their push subscriptions,
   * any pending password reset code, the sign-ins they made to apps and the AI apps connected as them,
   * and marks them removed, recording when, with `-deactivated-<uuid>` before each "@" of their email
   * address. Their messages, boosts, DMs, role and avatar stay. Answers whether it queued any.
   */
  async removePerson(userId: UserId, uuid: string, code: CloseCode, dueAt: number, now: string): Promise<boolean> {
    const [queued] = await this.db.batch([
      // Before they leave the rooms it finds their sockets in.
      statement(QUEUE_PERSON_SESSION_REVOCATIONS, SESSION_TAG_PREFIX, code, dueAt, userId),
      statement(LEAVE_SHARED_ROOMS, userId),
      statement(`DELETE FROM sessions WHERE user_id = ?`, userId),
      ...forgettingSearches(userId),
      statement(`DELETE FROM push_subscriptions WHERE user_id = ?`, userId),
      statement(`DELETE FROM password_resets WHERE user_id = ?`, userId),
      statement(`DELETE FROM own_app_sign_ins WHERE user_id = ?`, userId),
      statement(`DELETE FROM outside_spent_tokens WHERE connection_id IN (SELECT id FROM outside_connections WHERE user_id = ?)`, userId),
      statement(`DELETE FROM outside_connections WHERE user_id = ?`, userId),
      statement(DEACTIVATE, `-deactivated-${uuid}@`, now, userId),
    ]);
    return queued!.length > 0;
  }

  /**
   * Deletes someone's account, in one transaction: queues closing their sockets with `code` in every
   * room they're in, DMs included, turning away whatever was let through as them before, and deleting
   * their messages and boosts in every room they can have written in, all due at `dueAt`, then forgets
   * everything of theirs that removing them does, and the rooms they starred, the people they blocked and
   * who blocked them, the accounts elsewhere they connected, the sign-ins they were making to apps and any
   * code they were emailed to reset their password, and what the reports of them kept of them, and queues
   * R2 deleting their avatar, `avatar`, if they have one, due then too. Their row stays, as `DELETE_ACCOUNT`
   * leaves it, recording when, `now`, and so do their DMs, which name them, and the reports of them, as
   * `CLEAR_REPORTS_OF` leaves them. Answers whether it queued any revocations or purges, whom everyone
   * who had blocked them has blocked now, and whether any report was of them.
   */
  async deleteAccount(userId: UserId, avatar: string | null, code: CloseCode, dueAt: number, now: string): Promise<DeletedAccount> {
    const [revocations, purges, counted, blocked, cleared] = (await this.db.batch([
      // Before they leave the rooms, which it finds their sockets in.
      statement(QUEUE_PERSON_REVOCATIONS, code, dueAt, userId),
      statement(QUEUE_PURGES, userId, dueAt),
      // Before the blocks go, which it finds who blocked them by.
      statement(COUNT_BLOCKERS_CHANGE, userId),
      statement(BLOCKED_BY_BLOCKERS, userId),
      statement(CLEAR_REPORTS_OF, DELETED_PERSON_NAME, userId),
      statement(LEAVE_SHARED_ROOMS, userId),
      statement(`DELETE FROM sessions WHERE user_id = ?`, userId),
      ...forgettingSearches(userId),
      statement(`DELETE FROM push_subscriptions WHERE user_id = ?`, userId),
      statement(`DELETE FROM favorites WHERE user_id = ?`, userId),
      statement(`DELETE FROM thread_follows WHERE user_id = ?`, userId),
      statement(`DELETE FROM blocks WHERE user_id = ?1 OR blocked_id = ?1`, userId),
      statement(`DELETE FROM identities WHERE user_id = ?`, userId),
      statement(`DELETE FROM pending_identities WHERE user_id = ?`, userId),
      statement(`DELETE FROM memberful_connection_codes WHERE user_id = ?`, userId),
      statement(`DELETE FROM password_resets WHERE user_id = ?`, userId),
      statement(`DELETE FROM app_sign_ins WHERE user_id = ?`, userId),
      statement(`DELETE FROM own_app_sign_ins WHERE user_id = ?`, userId),
      statement(`DELETE FROM outside_spent_tokens WHERE connection_id IN (SELECT id FROM outside_connections WHERE user_id = ?)`, userId),
      statement(`DELETE FROM outside_connections WHERE user_id = ?`, userId),
      ...(avatar ? [statement(QUEUE_PICTURE_DELETION, avatar, dueAt)] : []),
      statement(DELETE_ACCOUNT, DELETED_PERSON_NAME, now, userId),
    ])) as [unknown[], unknown[], Array<{ id: UserId; version: number }>, Array<BlockedRow & { user_id: UserId }>, unknown[], ...unknown[][]];
    const blockedBy = Map.groupBy(blocked, (row) => row.user_id);
    return {
      queued: revocations.length > 0 || purges.length > 0,
      blockers: counted.map(({ id, version }) => ({ userId: id, blocks: { userIds: (blockedBy.get(id) ?? []).map((row) => row.blocked_id), version } })),
      reportsCleared: cleared.length > 0,
    };
  }

  /**
   * Bans someone, in one transaction: queues closing each of their sessions' sockets with `code` in
   * every room they're in, due at `dueAt`, blocks each of `ipAddresses`, ends their sessions, marks them
   * banned, recording when, unless they were already, and queues deleting their messages in every room
   * they can have written in, due then too. It queues having the rooms that can hold anyone else's
   * sockets from those addresses tell them to reconnect, due then as well, so they come back able only
   * to read, and forgets the sign-ins they made to apps and the AI apps connected as them. Their
   * memberships, role and avatar stay. Answers whether it queued anything.
   */
  async banPerson(userId: UserId, ipAddresses: string[], code: CloseCode, reconnect: CloseCode, dueAt: number, now: string): Promise<boolean> {
    const [revocations, , reconnections, , , purges] = (await this.db.batch([
      // Before their sessions go, which it finds their sockets by.
      statement(QUEUE_PERSON_SESSION_REVOCATIONS, SESSION_TAG_PREFIX, code, dueAt, userId),
      statement(`INSERT INTO bans (user_id, ip_address, created_at, updated_at) SELECT ?, value, ?, ? FROM json_each(?)`, userId, now, now, JSON.stringify(ipAddresses)),
      statement(QUEUE_ADDRESS_REVOCATIONS, ADDRESS_TAG_PREFIX, reconnect, dueAt, JSON.stringify(ipAddresses), userId),
      statement(`DELETE FROM sessions WHERE user_id = ?`, userId),
      statement(`UPDATE users SET status = ${BANNED}, updated_at = ? WHERE id = ? AND status <> ${BANNED}`, now, userId),
      statement(QUEUE_PURGES, userId, dueAt),
      statement(`DELETE FROM password_resets WHERE user_id = ?`, userId),
      statement(`DELETE FROM own_app_sign_ins WHERE user_id = ?`, userId),
      statement(`DELETE FROM outside_spent_tokens WHERE connection_id IN (SELECT id FROM outside_connections WHERE user_id = ?)`, userId),
      statement(`DELETE FROM outside_connections WHERE user_id = ?`, userId),
    ])) as unknown[][];
    return revocations!.length > 0 || reconnections!.length > 0 || purges!.length > 0;
  }

  /**
   * Lifts someone's ban: unblocks their IP addresses and makes them active, recording when, unless they
   * were already, whatever their status was, and puts them in every open room, as joining does, those
   * made or opened while they were banned among them, unless they're a chat bot kept to the open rooms
   * picked, whose rooms kept it while it was banned. The rooms yet to delete their messages delete
   * only those written by then, at once. It queues having the rooms that can hold sockets from those
   * addresses tell them to reconnect, due at `dueAt`, so they come back able to change things again,
   * unless another ban blocks them too. Answers whether it queued anything.
   */
  async unbanPerson(userId: UserId, reconnect: CloseCode, dueAt: number, now: string): Promise<boolean> {
    const [reconnections] = (await this.db.batch([
      // Before the bans go, which it finds the addresses by.
      statement(QUEUE_UNBANNED_ADDRESS_REVOCATIONS, ADDRESS_TAG_PREFIX, reconnect, dueAt, userId),
      statement(`DELETE FROM bans WHERE user_id = ?`, userId),
      statement(`UPDATE users SET status = ${ACTIVE}, updated_at = ? WHERE id = ? AND status <> ${ACTIVE}`, now, userId),
      statement(GRANT_OPEN_ROOMS_TO_UNBANNED, userId, now),
      // The outbox holds a row only until its room answers, so this reads it all rather than keep an index.
      statement(`UPDATE pending_purges SET lifted_at = ? WHERE user_id = ? AND lifted_at IS NULL`, now, userId),
    ])) as unknown[][];
    return reconnections!.length > 0;
  }

  /**
   * Suspends the active member `userId`, whose membership of the Memberful site `issuer` has lapsed, as
   * their account there with `subject` was read at `readAt`, in one transaction: queues closing each of
   * their sessions' sockets with `code` in every room they're in, due at `dueAt`, as removing them does,
   * ends their sessions, forgets their push subscriptions, marks them suspended, recording when, and
   * records the read. Their rooms, messages, role and avatar stay, for when it's renewed. Answers whether
   * it queued any.
   */
  async suspendPerson(userId: UserId, issuer: string, subject: string, readAt: number, code: CloseCode, dueAt: number, now: string): Promise<boolean> {
    const [queued] = await this.db.batch([
      // Before their sessions go, which it finds their sockets by.
      statement(QUEUE_PERSON_SESSION_REVOCATIONS, SESSION_TAG_PREFIX, code, dueAt, userId),
      statement(`DELETE FROM sessions WHERE user_id = ?`, userId),
      statement(`DELETE FROM push_subscriptions WHERE user_id = ?`, userId),
      statement(`DELETE FROM password_resets WHERE user_id = ?`, userId),
      statement(`UPDATE users SET status = ${SUSPENDED}, updated_at = ? WHERE id = ? AND status = ${ACTIVE}`, now, userId),
      statement(STAMP_MEMBERSHIPS, issuer, JSON.stringify([subject]), readAt, 1),
    ]);
    return queued!.length > 0;
  }

  /**
   * Lets back the suspended member `userId`, whose membership of the Memberful site `issuer` is renewed,
   * as their account there with `subject` was read at `readAt`, in one transaction: makes them active,
   * recording when, puts them in the open rooms made while they were suspended, as joining puts someone
   * in every open room, and records the read.
   */
  async restorePerson(userId: UserId, issuer: string, subject: string, readAt: number, now: string): Promise<void> {
    await this.db.batch([
      statement(`UPDATE users SET status = ${ACTIVE}, updated_at = ? WHERE id = ? AND status = ${SUSPENDED}`, now, userId),
      statement(GRANT_OPEN_ROOMS_TO_USER, userId, now, now),
      statement(STAMP_MEMBERSHIPS, issuer, JSON.stringify([subject]), readAt, 0),
    ]);
  }

  /** Records that the memberships of the accounts at `issuer` with `subjects` were read at `readAt`, lapsed or not, unless they were since. */
  async stampMemberships(issuer: string, subjects: string[], readAt: number, lapsed: boolean): Promise<void> {
    if (subjects.length > 0) await this.db.run(STAMP_MEMBERSHIPS, issuer, JSON.stringify(subjects), readAt, lapsed ? 1 : 0);
  }

  /** Every IP address a ban blocks. */
  async bannedAddresses(): Promise<string[]> {
    return (await this.db.all<{ ip_address: string }>(`SELECT DISTINCT ip_address FROM bans`)).map((row) => row.ip_address);
  }

  /** The IP addresses recorded on someone's sessions, which banning them blocks. */
  async sessionIpAddresses(userId: UserId): Promise<string[]> {
    return (await this.db.all<{ ip_address: string }>(SESSION_IP_ADDRESSES, userId)).map((row) => row.ip_address);
  }

  /** Up to `limit` of the purges due by `now` whose rooms have no sockets left to close, those due longest first. */
  async duePurges(now: number, limit: number): Promise<PendingPurge[]> {
    return (await this.db.all<PendingPurgeRow>(DUE_PURGES, now, limit)).map((row) => ({ ...row, deletedAccount: row.deletedAccount === 1 }));
  }

  /**
   * Forgets the purges `finished` names, makes the ones `unfinished` names due again at `now`, and puts
   * off the ones `failed` names, each for twice as long as the time before, up to the longest wait. It
   * never gives one up, which would leave a banned person's messages up.
   */
  async settlePurges(finished: number[], unfinished: number[], failed: number[], now: number): Promise<void> {
    await this.db.batch([
      statement(`DELETE FROM pending_purges WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(finished)),
      statement(`UPDATE pending_purges SET attempts = 0, due_at = ? WHERE id IN (SELECT value FROM json_each(?))`, now, JSON.stringify(unfinished)),
      // As a revocation's wait.
      statement(
        `UPDATE pending_purges SET attempts = attempts + 1, due_at = ? + min(?, ? << min(attempts, ?)) WHERE id IN (SELECT value FROM json_each(?))`,
        now,
        LONGEST_RETRY_MS,
        FIRST_RETRY_MS,
        RETRY_DOUBLINGS,
        JSON.stringify(failed),
      ),
    ]);
  }

  /** Up to `limit` of the revocations due by `now`, those due longest first. */
  async dueRevocations(now: number, limit: number): Promise<PendingRevocation[]> {
    return this.db.all<PendingRevocation>(DUE_REVOCATIONS, now, limit);
  }

  /**
   * The revocations due by `now` that no delivery has tried yet, in up to `limit` rooms, those queued
   * last first and every row of each: what a change has just queued.
   */
  async queuedRevocations(now: number, limit: number): Promise<PendingRevocation[]> {
    return this.db.all<PendingRevocation>(QUEUED_REVOCATIONS, now, limit);
  }

  /**
   * Forgets the revocations `delivered` names, and puts off the ones `failed` names, each for twice as
   * long as the time before, up to the longest wait, for as long as it takes: it never gives one up,
   * which would leave the sockets it closes open, or a deleted room's messages stored.
   */
  async settleRevocations(delivered: number[], failed: number[], now: number): Promise<void> {
    await this.db.batch([
      statement(`DELETE FROM pending_revocations WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(delivered)),
      statement(
        `UPDATE pending_revocations SET attempts = attempts + 1, due_at = ? + min(?, ? << min(attempts, ?)) WHERE id IN (SELECT value FROM json_each(?))`,
        now,
        LONGEST_RETRY_MS,
        FIRST_RETRY_MS,
        RETRY_DOUBLINGS,
        JSON.stringify(failed),
      ),
    ]);
  }

  /** Up to `limit` of the join lines due by `now`, those due longest first. */
  async dueJoinLines(now: number, limit: number): Promise<PendingJoinLine[]> {
    const rows = await this.db.all<JoinLineRow>(DUE_JOIN_LINES, now, limit);
    return rows.map(({ id, roomId, userId, name, joinedAt }) => ({ id, roomId, user: { id: userId, name }, joinedAt }));
  }

  /** Those of room `roomId`'s join lines `lines` that it's still to show (`STANDING_JOIN_LINES`). */
  async standingJoinLines(roomId: RoomId, lines: PendingJoinLine[]): Promise<PendingJoinLine[]> {
    const listed = JSON.stringify(lines.map(({ user, joinedAt }) => [user.id, joinedAt]));
    const rows = await this.db.all<{ userId: UserId; joinedAt: string }>(STANDING_JOIN_LINES, roomId, listed);
    const standing = new Set(rows.map(({ userId, joinedAt }) => `${userId} ${joinedAt}`));
    return lines.filter(({ user, joinedAt }) => standing.has(`${user.id} ${joinedAt}`));
  }

  /**
   * Forgets the join lines `delivered` names, and puts off the ones `failed` names, each for twice as long
   * as the time before, up to the longest wait, as a revocation's.
   */
  async settleJoinLines(delivered: number[], failed: number[], now: number): Promise<void> {
    await this.db.batch([
      statement(`DELETE FROM pending_join_lines WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(delivered)),
      statement(
        `UPDATE pending_join_lines SET attempts = attempts + 1, due_at = ? + min(?, ? << min(attempts, ?)) WHERE id IN (SELECT value FROM json_each(?))`,
        now,
        LONGEST_RETRY_MS,
        FIRST_RETRY_MS,
        RETRY_DOUBLINGS,
        JSON.stringify(failed),
      ),
    ]);
  }

  /** When `userId` joined room `roomId`, as the join line the outbox holds for them there says, or null when it holds none. */
  async pendingJoinLine(roomId: RoomId, userId: UserId): Promise<string | null> {
    const [row] = await this.db.all<{ joined_at: string }>(`SELECT joined_at FROM pending_join_lines WHERE room_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1`, roomId, userId);
    return row?.joined_at ?? null;
  }

  /** Up to `limit` of the rooms due by `now` to have the search index take all their messages, those due longest first. */
  async dueReindexes(now: number, limit: number): Promise<RoomId[]> {
    const rows = await this.db.all<{ room_id: RoomId }>(`SELECT room_id FROM pending_reindexes WHERE due_at <= ? ORDER BY due_at, room_id LIMIT ?`, now, limit);
    return rows.map((row) => row.room_id);
  }

  /**
   * Forgets the reindexes `delivered` names, and puts off the ones `failed` names, each for twice as
   * long as the time before, up to the longest wait. It never gives one up, which would leave the room's
   * messages out of searches.
   */
  async settleReindexes(delivered: RoomId[], failed: RoomId[], now: number): Promise<void> {
    await this.db.batch([
      statement(`DELETE FROM pending_reindexes WHERE room_id IN (SELECT value FROM json_each(?))`, JSON.stringify(delivered)),
      // As a purge's wait.
      statement(
        `UPDATE pending_reindexes SET attempts = attempts + 1, due_at = ? + min(?, ? << min(attempts, ?)) WHERE room_id IN (SELECT value FROM json_each(?))`,
        now,
        LONGEST_RETRY_MS,
        FIRST_RETRY_MS,
        RETRY_DOUBLINGS,
        JSON.stringify(failed),
      ),
    ]);
  }

  /** Who can read each of the rooms `roomIds` names, as the search index keeps their words. */
  async roomReaders(roomIds: RoomId[]): Promise<RoomReaders[]> {
    return (await this.db.all<ReadersRow>(ROOMS_READERS, JSON.stringify(roomIds))).map(readersOfRow);
  }

  /**
   * Up to `limit` of the rooms due by `now` to have the search index hear who can read them again, as
   * their kind changed, those due longest first, with who can read each now and the version it's queued at.
   */
  async dueReaders(now: number, limit: number): Promise<Array<RoomReaders & { version: number }>> {
    const rows = await this.db.all<ReadersRow & { version: number }>(DUE_READERS, now, limit);
    return rows.map((row) => ({ ...readersOfRow(row), version: row.version }));
  }

  /**
   * Forgets the rooms `delivered` names, and puts off the ones `failed` names, each for twice as long as
   * the time before, up to the longest wait, as a reindex's, but for a room queued again since, at a
   * version they don't name, which is due again at once.
   */
  async settleReaders(delivered: Array<{ roomId: RoomId; version: number }>, failed: Array<{ roomId: RoomId; version: number }>, now: number): Promise<void> {
    const queued = (rooms: Array<{ roomId: RoomId; version: number }>) => JSON.stringify(rooms.map(({ roomId, version }) => [roomId, version]));
    const named = `(room_id, version) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))`;
    await this.db.batch([
      statement(`DELETE FROM pending_readers WHERE ${named}`, queued(delivered)),
      statement(
        `UPDATE pending_readers SET attempts = attempts + 1, due_at = ? + min(?, ? << min(attempts, ?)) WHERE ${named}`,
        now,
        LONGEST_RETRY_MS,
        FIRST_RETRY_MS,
        RETRY_DOUBLINGS,
        queued(failed),
      ),
    ]);
  }

  /**
   * Queues checking the membership of the account at the Memberful site `issuer` with `subject`, due at
   * `now`, as a webhook about it came then, if it's linked to a member whose membership counts, and makes
   * the site's catch-up due by `nextCatchUp`, if anyone here is linked to an account there.
   */
  async queueMembershipCheck(issuer: string, subject: string, now: number, nextCatchUp: number): Promise<void> {
    await this.db.batch([statement(QUEUE_MEMBERSHIP_CHECK, issuer, subject, now), statement(SCHEDULE_MEMBERSHIP_CATCH_UP, issuer, nextCatchUp)]);
  }

  /** Makes the catch-up of the memberships at the Memberful site `issuer` due by `dueAt`, if anyone here is linked to an account there. */
  async scheduleMembershipCatchUp(issuer: string, dueAt: number): Promise<void> {
    await this.db.run(SCHEDULE_MEMBERSHIP_CATCH_UP, issuer, dueAt);
  }

  /** Makes the catch-up of the memberships at the Memberful site `issuer` due at `dueAt`, unless one is due already, if anyone here is linked to an account there. */
  async startMembershipCatchUp(issuer: string, dueAt: number): Promise<void> {
    await this.db.run(START_MEMBERSHIP_CATCH_UP, issuer, dueAt);
  }

  /**
   * Forgets the membership checks and catch-ups of every Memberful site but `site`, all of them for null,
   * as nothing checks them, and the catch-up of `site` while nobody here is linked to an account there,
   * as one started before anyone was may be, then, if the catch-up of `site` is due by `now`, queues
   * checking every membership there that counts and makes the next due at `nextCatchUp`, and answers up
   * to `limit` of its checks due by `now`, those due longest first.
   */
  async dueMembershipChecks(site: string | null, now: number, nextCatchUp: number, limit: number): Promise<MembershipCheck[]> {
    const results = await this.db.batch([
      statement(`DELETE FROM membership_checks WHERE issuer IS NOT ?`, site),
      statement(`DELETE FROM membership_catch_ups WHERE issuer IS NOT ?1 OR NOT ${ANYONE_LINKED}`, site),
      statement(QUEUE_MEMBERSHIP_CATCH_UP, site, now),
      statement(`UPDATE membership_catch_ups SET due_at = ? WHERE issuer = ? AND due_at <= ?`, nextCatchUp, site, now),
      statement(`SELECT subject, attempts FROM membership_checks WHERE issuer = ? AND due_at <= ? ORDER BY due_at, subject LIMIT ?`, site, now, limit),
    ]);
    return results[4] as MembershipCheck[];
  }

  /**
   * Forgets the checks of the accounts at the Memberful site `issuer` with `subjects`, which it answered
   * for as read at `readAt`, but those queued again since, which are checked again. When it didn't answer
   * (null), puts them off instead, each for twice as long as the time before, up to the longest wait, as
   * a revocation is, for as long as it takes.
   */
  async settleMembershipChecks(issuer: string, subjects: string[], readAt: number | null, now: number): Promise<void> {
    const checked = JSON.stringify(subjects);
    if (readAt !== null) {
      await this.db.run(`DELETE FROM membership_checks WHERE issuer = ? AND subject IN (SELECT value FROM json_each(?)) AND queued_at <= ?`, issuer, checked, readAt);
      return;
    }
    await this.db.run(
      `UPDATE membership_checks SET attempts = attempts + 1, due_at = ? + min(?, ? << min(attempts, ?)) WHERE issuer = ? AND subject IN (SELECT value FROM json_each(?))`,
      now,
      LONGEST_RETRY_MS,
      FIRST_RETRY_MS,
      RETRY_DOUBLINGS,
      issuer,
      checked,
    );
  }

  /**
   * When the outbox's next revocation, purge, reindex, join line, change of who can read a room, picture
   * deletion, membership check or refresh is due, if any is waiting, leaving out the purges waiting on
   * their rooms' revocations, which are due no sooner.
   */
  async nextDeliveryDue(): Promise<number | null> {
    const [row] = await this.db.all<{
      revocation: number | null;
      purge: number | null;
      reindex: number | null;
      joinLine: number | null;
      readers: number | null;
      picture: number | null;
      membership: number | null;
      catchUp: number | null;
      refresh: number | null;
    }>(
      `SELECT (SELECT min(due_at) FROM pending_revocations) AS revocation, (${NEXT_PURGE_DUE}) AS purge, (SELECT min(due_at) FROM pending_reindexes) AS reindex,
        (SELECT min(due_at) FROM pending_join_lines) AS joinLine, (SELECT min(due_at) FROM pending_readers) AS readers, (SELECT min(due_at) FROM pending_picture_deletions) AS picture, (SELECT min(due_at) FROM membership_checks) AS membership,
        (SELECT min(due_at) FROM membership_catch_ups) AS catchUp, (SELECT min(refresh_due_at) FROM identities) AS refresh`,
    );
    const due = [row?.revocation, row?.purge, row?.reindex, row?.joinLine, row?.readers, row?.picture, row?.membership, row?.catchUp, row?.refresh].filter((time) => typeof time === "number");
    return due.length > 0 ? Math.min(...due) : null;
  }

  /**
   * What someone's search needs: the rooms they're in, with the people in their DMs, as their sidebar
   * lists them, and their recent searches, newest first, having first recorded the search whose key is
   * `recording` as their newest, when it's given, in the same transaction.
   */
  async searcherOf(userId: UserId, recording: string | null): Promise<{ rooms: Room[]; recent: Search[] }> {
    const records = recording === null ? [] : [statement(RECORD_SEARCH, userId, recording), statement(TRIM_SEARCHES, userId, RECENT_SEARCHES - 1)];
    const results = await this.db.batch([
      ...records,
      statement(ROOMS_FOR_USER, userId),
      statement(DIRECT_MEMBERS_FOR_USER, userId),
      statement(RECENT_SEARCHES_FOR_USER, userId, RECENT_SEARCHES),
    ]);
    const [rows, members, recent] = results.slice(records.length) as [SidebarRow[], DirectMemberRow[], Array<{ search: string }>];
    const membersByRoom = Map.groupBy(members, (member) => member.room_id);
    return { rooms: rows.map((row) => roomOf(row, membersByRoom.get(row.id))), recent: recent.flatMap((row) => recentSearchOf(row.search) ?? []) };
  }

  /** Forgets all of someone's recent searches. */
  async clearSearches(userId: UserId): Promise<void> {
    await this.db.batch(forgettingSearches(userId));
  }

  /**
   * Saves a browser's push subscription for someone, with its user agent, or records that they saved it
   * again, and forgets theirs past the `MAX_PUSH_SUBSCRIPTIONS` saved most recently, and the one with
   * the P-256 key `replacing`, which it replaces. Answers whether it saved it, which it doesn't once their
   * session `sessionId` has ended.
   */
  async savePushSubscription(
    userId: UserId,
    sessionId: string,
    { endpoint, p256dhKey, authKey }: PushSubscriptionKeys,
    userAgent: string | null,
    replacing: string | null,
    now: string,
  ): Promise<boolean> {
    const [saved] = await this.db.batch([
      statement(SAVE_PUSH_SUBSCRIPTION, userId, endpoint, p256dhKey, authKey, userAgent, now, sessionId),
      ...(replacing === null ? [] : [statement(FORGET_REPLACED_PUSH_SUBSCRIPTION, userId, replacing, endpoint, sessionId)]),
      statement(TRIM_PUSH_SUBSCRIPTIONS, userId, MAX_PUSH_SUBSCRIPTIONS),
    ]);
    return saved!.length > 0;
  }

  /**
   * Saves a device's token for someone in their session `sessionId`, taking it from whoever else saved
   * it, or records that they saved it again, and forgets theirs past the `MAX_DEVICE_TOKENS` saved most
   * recently. Answers the device, or null once the session has ended. Its session ending forgets it.
   */
  async saveDeviceToken(userId: UserId, sessionId: string, { token, platform, environment, origin, deviceName = "" }: DeviceTokenSave, now: string): Promise<SavedDeviceToken | null> {
    const [, saved] = (await this.db.batch([
      statement(MOVE_DEVICE_TOKEN, token, userId, sessionId),
      statement(SAVE_DEVICE_TOKEN, userId, sessionId, token, platform, environment, origin, deviceName, now),
      statement(TRIM_DEVICE_TOKENS, userId, MAX_DEVICE_TOKENS),
    ])) as [unknown[], SavedDeviceRow[], unknown[]];
    const [row] = saved;
    return row ? savedDeviceOf(row) : null;
  }

  /** Someone's devices, oldest first. */
  async deviceTokensOf(userId: UserId): Promise<SavedDeviceToken[]> {
    return (await this.db.all<SavedDeviceRow>(`SELECT ${DEVICE_COLUMNS} FROM device_tokens WHERE user_id = ? ORDER BY id`, userId)).map(savedDeviceOf);
  }

  /** Where a test push to someone's device `id` goes, or null if it isn't theirs or there's no such device. */
  async testDeviceDelivery(userId: UserId, id: number): Promise<DeviceDelivery | null> {
    const [row] = await this.db.all<DeviceRow>(TEST_DEVICE_PUSH, id, userId);
    return row ? deviceDeliveryOf(row) : null;
  }

  /** Deletes someone's device `id`, if it's theirs, answering whether it was. */
  async deleteDeviceToken(userId: UserId, id: number): Promise<boolean> {
    return (await this.db.all(`DELETE FROM device_tokens WHERE id = ? AND user_id = ? RETURNING id`, id, userId)).length > 0;
  }

  /** The platform of someone's device `id`, or null if it isn't theirs or there's no such device. */
  async devicePlatformOf(userId: UserId, id: number): Promise<DevicePlatform | null> {
    const [row] = await this.db.all<{ platform: DevicePlatform }>(`SELECT platform FROM device_tokens WHERE id = ? AND user_id = ?`, id, userId);
    return row ? row.platform : null;
  }

  /** Whether device `id` is still saved, for someone active whose notifications aren't paused (`DEVICE_PUSHABLE`). */
  async devicePushable(id: number): Promise<boolean> {
    return (await this.db.all(DEVICE_PUSHABLE, id, new Date().toISOString())).length > 0;
  }

  /** Forgets the devices with `ids`, which APNs has said are gone or whose tokens are bad. */
  async forgetDeviceTokens(ids: number[]): Promise<void> {
    await this.db.run(`DELETE FROM device_tokens WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids));
  }

  /** Someone's push subscriptions, oldest first. */
  async pushSubscriptionsOf(userId: UserId): Promise<StoredPushSubscription[]> {
    const rows = await this.db.all<{ id: number; endpoint: string; user_agent: string | null }>(
      `SELECT id, endpoint, user_agent FROM push_subscriptions WHERE user_id = ? ORDER BY id`,
      userId,
    );
    return rows.map((row) => ({ id: row.id, endpoint: row.endpoint, userAgent: row.user_agent }));
  }

  /**
   * Where a test push to someone's push subscription `id` goes, with how many of their conversations
   * are marked unread for its badge, or null if it isn't theirs or there's no such subscription.
   */
  async testPushDelivery(userId: UserId, id: number): Promise<PushDelivery | null> {
    const [row] = await this.db.all<DeliveryRow>(TEST_PUSH, id, userId);
    return row ? deliveryOf(row) : null;
  }

  /** Deletes someone's push subscription `id`, if it's theirs. */
  async deletePushSubscription(userId: UserId, id: number): Promise<void> {
    await this.db.run(`DELETE FROM push_subscriptions WHERE id = ? AND user_id = ?`, id, userId);
  }

  /**
   * The rooms someone is in, with their unread marks and the people in their DMs, the ones they've
   * starred, the hangs going on in their rooms, whom they've blocked, the workspace's first room, if
   * there is one yet and they're given the welcome card: an active administrator who hasn't dismissed it,
   * how many open reports they see, if they're an active administrator, and the sections, every one for
   * an active administrator, or else the ones with a room of theirs.
   */
  async roomsFor(userId: UserId): Promise<SidebarRooms> {
    const [rows, [original], starred, [user], members, blocked, [reports], sections, [threads]] = (await this.db.batch([
      statement(ROOMS_FOR_USER, userId),
      statement(ORIGINAL_ROOM),
      statement(FAVORITES_FOR_USER, userId),
      statement(SIDEBAR_USER, userId),
      statement(DIRECT_MEMBERS_FOR_USER, userId),
      statement(BLOCKED_BY_USER, userId),
      statement(OPEN_REPORTS_OF_ADMINISTRATOR, userId),
      statement(SECTIONS),
      statement(UNREAD_THREADS, JSON.stringify([userId])),
    ])) as [SidebarRow[], Array<{ id: RoomId }>, Array<{ room_id: RoomId }>, SidebarUserRow[], DirectMemberRow[], BlockedRow[], Array<{ open: number }>, Section[], ThreadCountsRow[]];
    const membersByRoom = Map.groupBy(members, (member) => member.room_id);
    const { unread: unreadThreads, mentions: threadMentions, badgeUnread: badgeUnreadThreads } = parseThreadCounts(threads?.counts);
    return {
      rooms: rows.map((row) => sidebarRoom(row, membersByRoom.get(row.id))),
      favorites: { rooms: starred.map((row) => row.room_id), version: user?.version ?? 0 },
      sharedOrder: sharedOrderOf(rows),
      sections: sidebarSectionsOf(sections, rows, user?.administrator === 1),
      hangs: liveHangsIn(rows),
      blocks: { userIds: blocked.map((row) => row.blocked_id), version: user?.blocks_version ?? 0 },
      huddleSounds: user ? hangSoundsOf(user) : ALL_HANG_SOUNDS,
      invitationRoomId: user?.invited === 1 ? (original?.id ?? null) : null,
      openReports: reports?.open ?? null,
      unreadThreads,
      threadMentions,
      badgeUnreadThreads,
    };
  }

  /**
   * Has `userId` block `blockedId` as of `now`, in one transaction, hiding their DM with them alone from
   * their sidebar, unless it's hidden already, and keeping its level for unblocking to give back. Answers
   * whom they've blocked now, and the DM, when it hid it. Blocking someone again changes nothing, and
   * nobody can block themselves.
   */
  async block(userId: UserId, blockedId: UserId, now: string): Promise<ChangedBlocks> {
    const key = directKey([userId, blockedId]);
    const [, hidden, [counted], blocked] = (await this.db.batch([
      statement(BLOCK, userId, blockedId, key, now),
      statement(HIDE_BLOCKED_DIRECT, userId, key, blockedId, now),
      statement(COUNT_BLOCKS_CHANGE, userId),
      statement(BLOCKED_BY_USER, userId),
    ])) as [unknown[], DirectLevelRow[], Array<{ version: number }>, BlockedRow[]];
    return blocksChange(blocked, counted, hidden);
  }

  /**
   * Has `userId` unblock `blockedId`, in one transaction, giving their DM with them alone the level it
   * had before blocking hid it, if it's hidden still. Answers whom they've blocked now, and the DM, when
   * it showed it again.
   */
  async unblock(userId: UserId, blockedId: UserId): Promise<ChangedBlocks> {
    const key = directKey([userId, blockedId]);
    const [shown, , [counted], blocked] = (await this.db.batch([
      statement(SHOW_UNBLOCKED_DIRECT, userId, key, blockedId),
      statement(`DELETE FROM blocks WHERE user_id = ? AND blocked_id = ?`, userId, blockedId),
      statement(COUNT_BLOCKS_CHANGE, userId),
      statement(BLOCKED_BY_USER, userId),
    ])) as [DirectLevelRow[], unknown[], Array<{ version: number }>, BlockedRow[]];
    return blocksChange(blocked, counted, shown);
  }

  /**
   * Keeps room `roomId`'s hang as the room reported it at `at`, by its own clock: `hang`, or nobody
   * in it once it's null, and the report's time, even when the hang kept was that already. Answers
   * who's in the room, to hear of it, when the report changed the hang kept, and the time of the
   * latest report instead, when that's no earlier than this one. A room that's gone keeps nothing.
   */
  async reportHuddle(roomId: RoomId, at: number, hang: LiveHang | null): Promise<ReportedHang> {
    const [[before], changed, members] = (await this.db.batch([
      statement(HANG_REPORTED_AT, roomId),
      statement(REPORT_HANG, roomId, at, hang?.startedAt ?? "", hang ? JSON.stringify(hang.userIds) : NOBODY),
      statement(MEMBERS_TO_TELL_OF_HANG, roomId, at),
      statement(KEEP_REPORT_TIME, roomId, at),
    ])) as [Array<{ huddle_reported_at: number }>, unknown[], UserIdRow[], unknown[]];
    if (before && before.huddle_reported_at >= at) return { memberIds: null, outdatedBy: before.huddle_reported_at };
    return { memberIds: changed.length > 0 ? userIdsOf(members) : null, outdatedBy: null };
  }

  /**
   * Who of `userIds` an invitation into room `roomId`'s hang by `by` reaches: those in the room who
   * hear its @mentions of them or more and haven't blocked `by`.
   */
  async hangInvitees(roomId: RoomId, by: UserId, userIds: UserId[]): Promise<UserId[]> {
    return userIdsOf(await this.db.all<UserIdRow>(HANG_INVITEES, roomId, JSON.stringify(userIds), by));
  }

  /**
   * The pushes of an invitation into room `roomId`'s hang by `by`, to those of `userIds` it reaches
   * who have saved a subscription or a device, as `pushing` asks for each, and haven't paused their
   * notifications, and to guests only if `guests` says they can stay signed in.
   */
  async invitationPushes(roomId: RoomId, by: UserId, userIds: UserId[], guests: boolean, pushing: Pushing): Promise<InvitationPush[]> {
    const now = new Date().toISOString();
    const pushed = async <Row>(on: boolean, to: string) => (on ? this.db.all<Row>(to, roomId, by, JSON.stringify(userIds), guests ? 1 : 0, now) : []);
    const [rows, devices] = await Promise.all([
      pushed<InvitationPushRow>(pushing.web, INVITATION_PUSHES),
      pushed<DeviceRow & InvitedRoomRow>(pushing.devices, INVITATION_DEVICE_PUSHES),
    ]);
    return invitationPushes(roomId, rows, devices);
  }

  /**
   * The notification of an invitation into room `roomId`'s hang by `by`, as `invitationPushes` would
   * push it, for the apps of those of `userIds` it reaches: none when it reaches nobody.
   */
  async invitationNotifications(roomId: RoomId, by: UserId, userIds: UserId[], guests: boolean): Promise<AppNotifications[]> {
    const now = new Date().toISOString();
    const rows = await this.db.all<InvitedRow>(INVITATION_NOTIFICATIONS, roomId, by, JSON.stringify(userIds), guests ? 1 : 0, now);
    if (rows.length === 0) return [];
    const [{ kind, name, inviter_name }] = rows as [InvitedRow];
    return [{ id: `hang:${roomId}:${crypto.randomUUID()}`, notification: invitationPayload(roomId, { kind, name }, inviter_name), userIds: userIdsOf(rows) }];
  }

  /** The hang going on in a room, or null when none is. */
  async liveHang(roomId: RoomId): Promise<LiveHang | null> {
    const [row] = await this.db.all<HangRow>(HANG, roomId);
    return row ? liveHangOf(row) : null;
  }

  /** Whether a room's settings allow hangs in it, which those of a room the Workspace doesn't know do. */
  async roomAllowsHangs(roomId: RoomId): Promise<boolean> {
    const [row] = await this.db.all<HangsAllowedRow>(HANGS_ALLOWED, roomId);
    return !row || allowsHangs(row);
  }

  /**
   * Brings the list of the hangs that are over in step with what room `roomId` says of its hangs'
   * messages, in one transaction: each one the list has (`isListed`) is listed as it is now, and any
   * other goes from it. Answers who's in the room, to hear of it, when that changed what's listed, and
   * null when it didn't, as when the room says again what it said. A room that's gone lists nothing.
   */
  async applyHuddleChanges(roomId: RoomId, changes: HangChange[]): Promise<UserId[] | null> {
    const listed = changes.filter(isListed).map(({ messageId, over, replies }) => ({ messageId, ...over, replies }));
    const unlisted = changes.filter((change) => !isListed(change)).map(({ messageId }) => messageId);
    const [added, removed, members] = (await this.db.batch([
      statement(LIST_HANGS, roomId, JSON.stringify(listed)),
      statement(UNLIST_HANGS, roomId, JSON.stringify(unlisted)),
      statement(ROOM_MEMBERS, roomId),
    ])) as [unknown[], unknown[], UserIdRow[]];
    return added.length + removed.length > 0 ? userIdsOf(members) : null;
  }

  /** The hangs that are over in the rooms someone is in and hasn't hidden, the latest to have started first, as many as the Hangs page lists. */
  async pastHuddles(userId: UserId): Promise<PastHang[]> {
    const rows = await this.db.all<PastHangRow>(PAST_HANGS_FOR_USER, userId, PAST_HANGS_LISTED);
    return rows.map((row) => ({ ...row, userIds: JSON.parse(row.userIds) as UserId[] }));
  }

  /**
   * Turns each of a hang's sounds that `changes` names on or off for someone, the rest staying as they
   * are, answering which they hear then, or null for nobody, or someone who has deleted their account.
   */
  async setHuddleSounds(userId: UserId, changes: HangSoundChanges): Promise<HangSounds | null> {
    const [row] = await this.db.all<HangSoundsRow>(SET_HANG_SOUNDS, userId, turned(changes.music), turned(changes.chimes), turned(changes.ring));
    return row ? hangSoundsOf(row) : null;
  }

  /**
   * Keeps `theme` as the one someone chose, or null for the workspace's, answering it, or undefined for
   * nobody, or someone who has deleted their account.
   */
  async setTheme(userId: UserId, theme: ThemeName | null): Promise<ThemeName | null | undefined> {
    const [row] = await this.db.all<{ theme: string | null }>(SET_THEME_OF, userId, theme);
    return row && (isThemeName(row.theme) ? row.theme : null);
  }

  /**
   * Pauses `userId`'s notifications until `until`, an ISO time, or resumes them with null, answering them
   * as the people directory lists them then, or null for nobody.
   */
  async pauseNotifications(userId: UserId, until: string | null): Promise<DirectoryEntry | null> {
    const [, [row]] = (await this.db.batch([statement(PAUSE_NOTIFICATIONS, until, userId), statement(PERSON, userId)])) as [unknown, DirectoryRow[]];
    return row ? directoryEntry(row) : null;
  }

  /** Records that someone has dismissed the welcome card, at `now`, unless they had already. */
  async dismissInvitation(userId: UserId, now: string): Promise<void> {
    await this.db.run(DISMISS_INVITATION, now, userId);
  }

  /**
   * Puts the rooms in administrator `userId`'s sidebar, DMs aside, in the shared order in the order
   * `roomIds` lists them, as saving it on workspace settings does, merged with the order as
   * `mergedSharedOrder` says, or clears the order when `roomIds` is empty, and when the layout has
   * `sections`, puts the sections in their order, merged as `mergedSectionOrder` says, and each of those
   * rooms in the section that lists it, or in none. Answers the rooms they're in that the order ranks,
   * in its order, and every section, as their sidebar lists them then, or null, having changed nothing,
   * unless they're an active administrator and every room is one they could order, and the order holds
   * at most `MAX_SHARED_ORDER` rooms. The Workspace makes this change one at a time with the others that
   * change who can see a room or order them, or change the sections, so nothing changes what the first
   * batch read before the second.
   */
  async setSharedOrder(userId: UserId, { roomIds, sections }: RoomLayout): Promise<SavedRoomLayout | null> {
    const [[may], saved, savedSections] = (await this.db.batch([
      statement(MAY_ORDER_ROOMS, userId, JSON.stringify(roomIds)),
      statement(SHARED_ORDER_FOR_ADMINISTRATOR, userId),
      statement(SECTIONS),
    ])) as [Array<{ allowed: number }>, Array<{ id: RoomId; orderable: number }>, Section[]];
    if (may?.allowed !== 1) return null;
    const merged = roomIds.length === 0 ? [] : mergedSharedOrder(saved.map((row) => ({ id: row.id, orderable: row.orderable === 1 })), roomIds);
    if (merged.length > MAX_SHARED_ORDER) return null;
    const listed = JSON.stringify(merged);
    const results = await this.db.batch([
      statement(UNRANK_ROOMS, listed),
      statement(RANK_ROOMS, listed),
      ...(sections ? placing(roomIds, sections, savedSections) : []),
      statement(SHARED_ORDER_FOR_USER, userId),
      statement(SECTIONS),
      statement(ROOM_SECTIONS_FOR_USER, userId),
    ]);
    const [ranked, sectionRows, placed] = results.slice(-3) as [Array<{ id: RoomId }>, Section[], RoomSectionRow[]];
    return { sharedOrder: ranked.map((row) => row.id), sections: sidebarSectionsOf(sectionRows, placed, true) };
  }

  /** Every section, in order, with how many of the rooms `userId` is in are in it, as New room offers them. */
  async sectionOptions(userId: UserId): Promise<SectionOption[]> {
    const [sections, rooms] = (await this.db.batch([statement(SECTIONS), statement(ROOM_SECTIONS_FOR_USER, userId)])) as [Section[], RoomSectionRow[]];
    return sectionOptionsOf(sections, rooms);
  }

  /** The section named `name`, as no two can be, if one is, and how many sections there are. */
  async sectionNamed(name: string): Promise<{ section: Section | null; count: number }> {
    const [[section], [counted]] = (await this.db.batch([statement(SECTION_NAMED, name), statement(SECTION_COUNT)])) as [Section[], Array<{ count: number }>];
    return { section: section ?? null, count: counted!.count };
  }

  /** Section `id`, if it's there. */
  async section(id: SectionId): Promise<Section | null> {
    const [section] = await this.db.all<Section>(SECTION, id);
    return section ?? null;
  }

  /**
   * Makes `section`, after the rest, at `now`, unless there are `MAX_SECTIONS` already or one has its
   * name, answering whether it made it.
   */
  async makeSection(section: Section, now: string): Promise<boolean> {
    return (await this.db.all(INSERT_SECTION, section.id, section.name, now, MAX_SECTIONS)).length > 0;
  }

  /**
   * Renames section `id` to `name` at `now`, answering "renamed", "unchanged" when that's its name
   * already, "taken" when another section has it, or "not found".
   */
  async renameSection(id: SectionId, name: string, now: string): Promise<"renamed" | "unchanged" | "taken" | "not found"> {
    const [[found], [taken], renamed] = (await this.db.batch([
      statement(SECTION_FOUND, id),
      statement(SECTION_NAME_TAKEN, id, name),
      statement(RENAME_SECTION, id, name, now),
    ])) as [Array<{ found: number }>, Array<{ taken: number }>, unknown[]];
    if (found!.found !== 1) return "not found";
    if (taken!.taken === 1) return "taken";
    return renamed.length > 0 ? "renamed" : "unchanged";
  }

  /** Deletes section `id`, leaving its rooms in none, in one transaction, answering whether it was there. */
  async deleteSection(id: SectionId): Promise<boolean> {
    const [, deleted] = (await this.db.batch([statement(EMPTY_SECTION, id), statement(DELETE_SECTION, id)])) as unknown[][];
    return deleted!.length > 0;
  }

  /**
   * Puts someone's stars in the order `roomIds` lists them, as dragging one does in the sidebar, in one
   * transaction that also drops their stars on rooms they can't star any more. Answers their stars as
   * they are then, or null, having changed nothing, when `roomIds` isn't exactly the rooms they've
   * starred and can star.
   */
  async setFavoriteOrder(userId: UserId, roomIds: RoomId[]): Promise<Favorites | null> {
    const listed = JSON.stringify(roomIds);
    const [, , [saved], starred] = (await this.db.batch([
      statement(REORDER_STARS, userId, listed),
      statement(AFTER_REORDER.drop, userId, listed),
      statement(AFTER_REORDER.count, userId, listed),
      statement(FAVORITES_FOR_USER, userId),
    ])) as [unknown[], unknown[], Array<{ version: number }>, Array<{ room_id: RoomId }>];
    return saved ? { rooms: starred.map((row) => row.room_id), version: saved.version } : null;
  }

  /**
   * Stars room `roomId` for someone, after their other stars, or unstars it, in one transaction that
   * also drops their stars on rooms they can't star any more. Answers their stars as they are then, or
   * null, having changed nothing, when they can't star the room, a DM or one they've hidden or aren't
   * in, or have as many stars as they can have.
   */
  async setFavorite(userId: UserId, roomId: RoomId, favorite: boolean): Promise<Favorites | null> {
    const after = favorite ? AFTER_STAR : AFTER_UNSTAR;
    const [, , [saved], starred] = (await this.db.batch([
      statement(favorite ? STAR : UNSTAR, userId, roomId),
      statement(after.drop, userId, roomId),
      statement(after.count, userId, roomId),
      statement(FAVORITES_FOR_USER, userId),
    ])) as [unknown[], unknown[], Array<{ version: number }>, Array<{ room_id: RoomId }>];
    return saved ? { rooms: starred.map((row) => row.room_id), version: saved.version } : null;
  }

  /**
   * Gives someone level `involvement` in room `roomId`, answering it, with their stars as they are then
   * when hiding the room or showing it again changed them. Answers "not found" when they aren't in the
   * room, and "invalid" for no level at all, having changed nothing.
   */
  async setInvolvement(
    userId: UserId,
    roomId: RoomId,
    involvement: Involvement | null,
  ): Promise<{ involvement: Involvement; favorites: Favorites | null } | "not found" | "invalid"> {
    if (involvement === null) return (await this.db.all(INVOLVEMENT, userId, roomId)).length > 0 ? "invalid" : "not found";
    const [[counted], [saved], starred] = (await this.db.batch([
      statement(COUNT_HIDDEN_STAR, userId, roomId, involvement),
      statement(SET_INVOLVEMENT, userId, roomId, involvement),
      statement(FAVORITES_FOR_USER, userId),
    ])) as [Array<{ version: number }>, Array<{ involvement: Involvement }>, Array<{ room_id: RoomId }>];
    if (!saved) return "not found";
    const favorites = counted ? { rooms: starred.map((row) => row.room_id), version: counted.version } : null;
    return { involvement: saved.involvement, favorites };
  }

  /**
   * Applies `events` from room `roomId`'s log, in order and in one transaction, with `viewerIds`, who
   * is viewing the room, or for a message whose event names its own `viewerIds`, those: a message marks
   * it unread for the members who aren't, in a DM counting it for them too, and in a room counting it for
   * those it mentions, by name, or as @channel and @everyone mention everyone and @here those of
   * `activeIds`, and a read clears the reader's mark and counts. The latest message also records when the
   * room was last active. A reply sent only to its thread does none of that, and isn't pushed to those its
   * event's `viewerIds` say are viewing the thread, in place of those viewing the room. Those the Workspace
   * has applied before change nothing. Answers whose marks changed, in a DM whose counts did, and in a room
   * whose mentions did, and how each is marked now, and, when a message has come in a DM, when the latest
   * did and everyone in the DM, to tell. As `pushing` asks, it answers each new message's pushes to
   * subscriptions, devices or both too, found just after its marks, so that a push's badge counts them and
   * none of the events after it, to guests only if `guests` says they can stay signed in, and to nobody
   * whose notifications are paused, a message that notifies the room going to everyone in it for @channel
   * and @everyone, as a mention of each of them, and to those of `activeIds` in it for @here. It answers
   * the bots' webhooks each new message is delivered to, but for a bot's reply to one, which reaches the
   * room as any message does but goes to no webhook. A message marks, counts and pushes for nobody who
   * joined the room after it was written, as someone can before the room tells the Workspace of it.
   * Whether or not it's pushing, it answers the notifications of each new message for the apps of those of
   * `apps` it reaches as it would push them, apps that show notifications themselves.
   */
  async applyRoomEvents(
    roomId: RoomId,
    events: RoomEvent[],
    viewerIds: UserId[],
    pushing: Pushing = NOT_PUSHING,
    guests = false,
    activeIds: UserId[] = [],
    apps: UserId[] = [],
  ): Promise<AppliedEvents> {
    const viewers = JSON.stringify(viewerIds);
    const last = events.at(-1)!.seq;
    const message = events.findLast(isRoomMessage);
    // When the latest message came, which a clock behind can make earlier than one logged before it.
    const messageAt = message && events.reduce((latest, event) => (isRoomMessage(event) && event.at > latest ? event.at : latest), message.at);
    const now = new Date().toISOString();
    const notifying = apps.length > 0 ? JSON.stringify(apps) : null;
    const statements: Statement[] = [];
    const applied = events.map((event) => {
      const { seq, kind, userId, at } = event;
      const seeing = event.viewerIds === undefined ? viewers : JSON.stringify(event.viewerIds);
      const mark = isNewMessage(event)
        ? event.threadOnly
          ? null
          : statement(MARK_UNREAD, at, roomId, userId, seeing, seq)
        : kind === "read"
          ? statement(MARK_READ, roomId, userId, seq)
          : null;
      const marks = mark && statements.push(mark) - 1;
      const threadSeeing = event.threadViewerIds !== undefined ? JSON.stringify(event.threadViewerIds) : event.threadOnly ? seeing : "[]";
      const threadMark = threadMarkOf(roomId, event, threadSeeing, seeing);
      const followed = threadMark && statements.push(threadMark) - 1;
      const trim = threadTrimOf(roomId, event);
      if (trim) statements.push(trim);
      const counting = mentionCountsOf(roomId, event, seeing, activeIds);
      const mentioned = counting && statements.push(counting) - 1;
      const mentions = event.message ? JSON.stringify(event.message.mentionIds) : null;
      const pushed = event.message && { ...event, message: event.message };
      const pushes = pushing.web && pushed ? statements.push(messagePushesOf(WEB_MESSAGE_PUSHES, roomId, pushed, seeing, guests, activeIds, now)) - 1 : null;
      const devices = pushing.devices && pushed ? statements.push(messagePushesOf(DEVICE_MESSAGE_PUSHES, roomId, pushed, seeing, guests, activeIds, now)) - 1 : null;
      const notified = notifying !== null && pushed ? statements.push(messageNotificationsOf(roomId, pushed, seeing, guests, activeIds, now, notifying)) - 1 : null;
      // A bot's reply is never delivered to webhooks, as Campfire posts one without delivering it, nor is
      // @ember's answer, which is a reply too.
      const bots = kind === "message" && mentions !== null ? statements.push(statement(MESSAGE_BOTS, roomId, userId, mentions, seq)) - 1 : null;
      return { event, marks, mentioned, pushes, devices, notified, bots, followed };
    });
    const told = statements.length;
    statements.push(...(message ? [statement(TOLD_OF_DIRECT_MESSAGE, roomId, message.seq), statement(APPLIED_WITH_MESSAGE, last, roomId, messageAt!)] : [statement(APPLIED, last, roomId)]));
    const results = await this.db.batch(statements);
    const toldIds = message ? userIdsOf(results[told] as UserIdRow[]) : [];
    // Only a DM's people are told of its messages, and only a DM counts them.
    const counted = toldIds.length > 0;
    // Each member's mark as the last of the event's statements to change it leaves it.
    const marks = new Map<UserId, Mark | null>();
    for (const { marks: at, mentioned } of applied) {
      for (const changed of [at, mentioned]) {
        if (changed === null) continue;
        for (const row of results[changed] as MarkRow[]) marks.set(row.user_id, markOf(row, counted));
      }
    }
    const rowsAt = <Row>(at: number | null) => (at === null ? [] : (results[at] as Row[]));
    const pushes = applied.flatMap(({ event, pushes, devices }) =>
      pushes === null && devices === null ? [] : messagePushes(roomId, event, rowsAt<PushRow>(pushes), rowsAt<DeviceRow & PushedRoomRow>(devices)),
    );
    const notifications = applied.flatMap(({ event, notified: at }) => (at === null ? [] : messageNotifications(roomId, event, results[at] as NotifiedRow[])));
    const deliveries = applied.flatMap(({ event, bots: at }) => (at === null ? [] : messageDeliveries(event, results[at] as MessageBotRow[])));
    const webhooks = deliveries.flatMap(({ answers, ...delivery }) => (answers ? [] : [delivery]));
    const asks = deliveries.flatMap(({ answers, ...ask }) => (answers ? [ask] : []));
    const recounted: UserId[] = [];
    const nudged: UserId[] = [];
    const followedByThread = new Map<string, Set<UserId>>();
    for (const { event, followed: at } of applied) {
      if (at === null) continue;
      if (event.message?.parentId !== undefined) {
        const threadId = event.message.parentId;
        const mentioned = new Set(event.message.mentionIds);
        for (const row of results[at] as Array<{ user_id: UserId; unread_count: number; following: number }>) {
          if (row.unread_count <= 1 || mentioned.has(row.user_id)) recounted.push(row.user_id);
          else if (row.following === 1) nudged.push(row.user_id);
          if (row.following === 1 && (row.user_id === event.userId || mentioned.has(row.user_id))) {
            let users = followedByThread.get(threadId);
            if (!users) followedByThread.set(threadId, (users = new Set()));
            users.add(row.user_id);
          }
        }
      } else {
        for (const row of results[at] as Array<{ user_id: UserId; recount: number; following: number }>) {
          if (row.recount === 1) recounted.push(row.user_id);
          else if (row.following === 1) nudged.push(row.user_id);
        }
      }
    }
    const counts = await this.unreadThreadsOf(recounted);
    const nudgedUnique = [...new Set(nudged)].filter((id) => !counts.has(id));
    const followed = [...followedByThread].map(([threadId, users]) => ({ threadId, userIds: [...users] }));
    return {
      marks,
      active: toldIds.length > 0 ? { at: messageAt!, userIds: toldIds } : null,
      pushes,
      notifications,
      webhooks,
      asks,
      threads: { counts, nudged: nudgedUnique, followed },
    };
  }

  /** Unread thread counts for each of `userIds` (`UNREAD_THREADS`), each once, or empty map without any. */
  async unreadThreadsOf(userIds: UserId[]): Promise<Map<UserId, ThreadCounts>> {
    if (userIds.length === 0) return new Map();
    const rows = await this.db.all<ThreadCountsRow>(UNREAD_THREADS, JSON.stringify([...new Set(userIds)]));
    return new Map(rows.map((row) => [row.user_id, parseThreadCounts(row.counts)]));
  }

  /** Members who currently have an unread followed thread in room `roomId` (`UNREAD_THREAD_FOLLOWERS`). */
  async unreadThreadFollowers(roomId: RoomId): Promise<UserId[]> {
    return userIdsOf(await this.db.all<UserIdRow>(UNREAD_THREAD_FOLLOWERS, roomId));
  }

  /**
   * One page of the threads `userId` follows in non-hidden rooms: unread threads pinned first, then read
   * threads, newest reply first within each group, using zero-sort index scans and an opaque cursor.
   */
  async followedThreads(userId: UserId, cursor: ThreadCursor | null = null, limit = THREADS_PAGE_SIZE): Promise<{ threads: ThreadFollow[]; next: string | null }> {
    let rows: ThreadFollow[];
    if (cursor === null) {
      const [unread, read] = (await this.db.batch([
        statement(FOLLOWED_THREADS_UNREAD, userId, limit + 1),
        statement(FOLLOWED_THREADS_READ, userId, limit + 1),
      ])) as [ThreadFollow[], ThreadFollow[]];
      rows = [...unread, ...read];
    } else if (cursor.unread) {
      const [unread, read] = (await this.db.batch([
        statement(FOLLOWED_THREADS_UNREAD_AFTER, userId, cursor.repliedAt, cursor.threadId, limit + 1),
        statement(FOLLOWED_THREADS_READ, userId, limit + 1),
      ])) as [ThreadFollow[], ThreadFollow[]];
      rows = [...unread, ...read];
    } else {
      rows = await this.db.all<ThreadFollow>(FOLLOWED_THREADS_READ_AFTER, userId, cursor.repliedAt, cursor.threadId, limit + 1);
    }
    const hasMore = rows.length > limit;
    const threads = rows.slice(0, limit);
    const last = threads.at(-1);
    const next = hasMore && last ? encodeThreadCursor({ unread: last.unreadAt !== null, repliedAt: last.repliedAt, threadId: last.threadId }) : null;
    return { threads, next };
  }

  /** Stored follow and unread state for `userId` on thread `threadId` in room `roomId`, plus 1:1 DM flag. */
  async threadState(userId: UserId, roomId: RoomId, threadId: string): Promise<ThreadState> {
    const [row] = await this.db.all<{ following: number | null; unreadAt: string | null; unreadMessageId: string | null; directPair: number }>(
      THREAD_STATE,
      userId,
      roomId,
      threadId,
    );
    if (!row) return { following: null, unreadAt: null, unreadMessageId: null, directPair: false };
    return {
      following: row.following === null ? null : row.following === 1,
      unreadAt: row.unreadAt,
      unreadMessageId: row.unreadMessageId,
      directPair: row.directPair === 1,
    };
  }

  /** All explicitly/auto followed and explicitly unfollowed thread ids for `userId` in `roomId`, or null if not a member. */
  async roomThreadFollows(userId: UserId, roomId: RoomId): Promise<RoomThreadFollows | null> {
    const [member, rows] = (await this.db.batch([
      statement(MEMBERSHIP, roomId, userId),
      statement(ROOM_THREAD_FOLLOWS, userId, roomId),
    ])) as [unknown[], Array<{ thread_id: string; following: number }>];
    if (member.length === 0) return null;
    const following: string[] = [];
    const unfollowed: string[] = [];
    for (const row of rows) {
      if (row.following === 1) following.push(row.thread_id);
      else unfollowed.push(row.thread_id);
    }
    return { following, unfollowed };
  }

  /**
   * Manually follows or unfollows `threadId` in `roomId` for `userId`, returning their updated unread
   * thread counts, or null if they aren't a member of `roomId`.
   */
  async setThreadFollow(userId: UserId, roomId: RoomId, threadId: string, following: boolean, repliedAt: string | null): Promise<{ counts: ThreadCounts } | null> {
    const [saved, [countsRow]] = (await this.db.batch([
      following ? statement(FOLLOW_THREAD, userId, roomId, threadId, repliedAt) : statement(UNFOLLOW_THREAD, userId, roomId, threadId),
      statement(UNREAD_THREADS, JSON.stringify([userId])),
    ])) as [UserIdRow[], ThreadCountsRow[]];
    if (saved.length === 0) return null;
    return { counts: parseThreadCounts(countsRow?.counts) };
  }

  /**
   * Marks `threadId` in `roomId` read for `userId` (optionally bounded by `replied_at <= upTo`), returning
   * whether an unread mark was cleared along with updated counts, or null if they aren't a member.
   */
  async markThreadRead(userId: UserId, roomId: RoomId, threadId: string, upTo?: string): Promise<{ cleared: boolean; counts: ThreadCounts } | null> {
    const [member, cleared, [countsRow]] = (await this.db.batch([
      statement(MEMBERSHIP, roomId, userId),
      upTo === undefined ? statement(MARK_THREAD_READ, userId, roomId, threadId) : statement(MARK_THREAD_READ_UP_TO, userId, roomId, threadId, upTo),
      statement(UNREAD_THREADS, JSON.stringify([userId])),
    ])) as [unknown[], UserIdRow[], ThreadCountsRow[]];
    if (member.length === 0) return null;
    return { cleared: cleared.length > 0, counts: parseThreadCounts(countsRow?.counts) };
  }

  /** Marks all unread followed threads in non-hidden rooms read for `userId`. Answers whether any were cleared. */
  async markAllThreadsRead(userId: UserId): Promise<boolean> {
    const cleared = await this.db.all<{ thread_id: string }>(MARK_ALL_THREADS_READ, userId);
    return cleared.length > 0;
  }

  /** Whether push subscription `id` is still saved, for someone active whose notifications aren't paused (`PUSHABLE`). */
  async pushable(id: number): Promise<boolean> {
    return (await this.db.all(PUSHABLE, id, new Date().toISOString())).length > 0;
  }

  /** Forgets the push subscriptions with `ids`, which the push service has said are gone or can never be pushed to. */
  async forgetPushSubscriptions(ids: number[]): Promise<void> {
    await this.db.run(`DELETE FROM push_subscriptions WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids));
  }

  async isMember(roomId: RoomId, userId: UserId): Promise<boolean> {
    return (await this.db.all(MEMBERSHIP, roomId, userId)).length > 0;
  }

  /**
   * The special mentions that notify room `roomId` when `userId` makes them: @here and @channel in a
   * room that isn't a DM and allows them, from anyone but an AI agent, and @everyone too in an open
   * room, from anyone but a guest; none otherwise. Either can be kept to administrators.
   */
  async notifyingMentions(roomId: RoomId, userId: UserId): Promise<SpecialMention[]> {
    const [room] = await this.db.all<{ everyone: number; administrator: number; settings: string | null }>(NOTIFIES_ROOM, roomId, userId);
    if (!room) return [];
    const settings = storedSettings(room.settings);
    const mayUse = (restricted: boolean) => !restricted || room.administrator === 1;
    return SPECIAL_MENTIONS.filter((mention) =>
      mention === "everyone" ? room.everyone === 1 && mayUse(restrictsEveryoneMention(settings)) : mayUse(restrictsChannelMentions(settings)),
    );
  }

  /** How many people are in room `roomId` but `userId`, and how many of them the list `activeIds` names, as @here notifies. */
  async notifiedCounts(roomId: RoomId, userId: UserId, activeIds: UserId[]): Promise<{ everyone: number; active: number }> {
    const [[everyone], [active]] = (await this.db.batch([
      statement(NOTIFIED_MEMBERS, roomId, userId),
      statement(NOTIFIED_ACTIVE_MEMBERS, roomId, userId, JSON.stringify(activeIds)),
    ])) as [[{ people: number }], [{ people: number }]];
    return { everyone: everyone!.people, active: active!.people };
  }

  /** The ids of the first few people named `name`, ignoring the case of ASCII letters (`PEOPLE_NAMED`). */
  async peopleNamed(name: string): Promise<UserId[]> {
    return (await this.db.all<{ id: UserId }>(PEOPLE_NAMED, name)).map(({ id }) => id);
  }

  /** The kind of room `roomId`, a DM's too, or null when there's no such room. */
  async roomKind(roomId: RoomId): Promise<RoomKind | null> {
    const [row] = await this.db.all<{ kind: RoomKind }>(`SELECT kind FROM rooms WHERE id = ?`, roomId);
    return row?.kind ?? null;
  }

  /** Whether room `roomId` is a direct conversation between `userId` and `otherId` alone, each an active member of it. */
  async isBetween(roomId: RoomId, userId: UserId, otherId: UserId): Promise<boolean> {
    return (await this.db.all(BETWEEN, roomId, userId, otherId)).length > 0;
  }

  /**
   * Whether `userId` is in room `roomId`, and whether a ban blocks `ipAddress`, if there is one. Asked
   * for their session `sessionId`, it first records that the session comes from the address, if the
   * room tags what it lets in with it (`taggedAddress`), in the same transaction, so that a ban of the
   * address saved once this has read finds the session's rooms.
   */
  async roomAccess(roomId: RoomId, userId: UserId, ipAddress: string | null, sessionId: string | null = null): Promise<{ member: boolean; banned: boolean }> {
    const tagged = taggedAddress(ipAddress);
    const recording = sessionId !== null && tagged !== null ? [statement(RECORD_SESSION_ADDRESS, sessionId, tagged)] : [];
    const [row] = (await this.db.batch([...recording, statement(ROOM_ACCESS, roomId, userId, ipAddress)])).at(-1) as Array<{ member: number; banned: number }>;
    return { member: row!.member === 1, banned: row!.banned === 1 };
  }

  /** Everyone active who can be put in a room, by name (`ACTIVE_PEOPLE`). */
  async activePeople(): Promise<User[]> {
    return this.db.all<User>(ACTIVE_PEOPLE);
  }

  /** The people with `ids` who exist, active or not. */
  async peopleWithIds(ids: UserId[]): Promise<User[]> {
    return this.db.all<User>(PEOPLE_WITH_IDS, JSON.stringify(ids));
  }

  /** The rooms but DMs with `ids` that exist, each named if it's open, and with a null name if it's private. */
  async mentionedRooms(ids: RoomId[]): Promise<{ id: RoomId; name: string | null }[]> {
    return this.db.all<{ id: RoomId; name: string | null }>(MENTIONED_ROOMS, JSON.stringify(ids));
  }

  /** The people with `ids` who exist, active or not, whom `askerId` can start a DM with (`DIRECT_PEOPLE`). */
  async directPeople(ids: UserId[], askerId: UserId): Promise<User[]> {
    return this.db.all<User>(DIRECT_PEOPLE, JSON.stringify(ids), askerId);
  }

  /** The people with `ids`, whatever their status, as the people directory lists them. */
  async directoryEntries(ids: UserId[]): Promise<DirectoryEntry[]> {
    return (await this.db.all<DirectoryRow>(DIRECTORY_WITH_IDS, JSON.stringify(ids))).map(directoryEntry);
  }

  /**
   * The first page of the active people whose names contain `query`, by name, whom `askerId` can ask:
   * room `roomId`'s members, or anyone's when it's null.
   */
  async mentionable(query: string, roomId: RoomId | null, askerId: UserId): Promise<DirectoryEntry[]> {
    const rows =
      roomId === null ? await this.db.all<DirectoryRow>(MENTIONABLE_PEOPLE, query, askerId) : await this.db.all<DirectoryRow>(MENTIONABLE_MEMBERS, query, roomId, askerId);
    return rows.map(directoryEntry);
  }

  /** Everyone `askerId` is told of, whatever their status, for the people directory. */
  async directory(askerId: UserId): Promise<DirectoryEntry[]> {
    return (await this.db.all<DirectoryRow>(DIRECTORY, askerId)).map(directoryEntry);
  }

  /** Someone as the people directory lists them, whatever their status, or null if nobody has id `userId`. */
  async person(userId: UserId): Promise<DirectoryEntry | null> {
    const [row] = await this.db.all<DirectoryRow>(PERSON, userId);
    return row ? directoryEntry(row) : null;
  }

  /** Someone a ban, or lifting one, can find: anyone with the id, as `person` reads them, unless they deleted their account. */
  async bannablePerson(userId: UserId): Promise<DirectoryEntry | null> {
    const [row] = await this.db.all<DirectoryRow>(BANNABLE_PERSON, userId);
    return row ? directoryEntry(row) : null;
  }

  /** Someone active, as the people directory lists them, or null unless `userId` is someone active. */
  async activePerson(userId: UserId): Promise<DirectoryEntry | null> {
    const [row] = await this.db.all<DirectoryRow>(ACTIVE_PERSON, userId);
    return row ? directoryEntry(row) : null;
  }

  /** Someone active, or suspended for their membership's lapsing, as the people directory lists them, or null for anyone else: whom removing finds. */
  async removablePerson(userId: UserId): Promise<DirectoryEntry | null> {
    const [row] = await this.db.all<DirectoryRow>(REMOVABLE_PERSON, userId);
    return row ? directoryEntry(row) : null;
  }

  /** Gives someone `role`, recording when. */
  async changeRole(userId: UserId, role: PersonRole, now: string): Promise<void> {
    await this.db.run(CHANGE_ROLE, ROLES.indexOf(role), now, userId);
  }

  /** The active bots, by name, each with its token and its rooms but DMs, read together. */
  async activeBots(): Promise<StoredBot[]> {
    const [bots, rooms] = (await this.db.batch([statement(ACTIVE_BOTS), statement(ACTIVE_BOTS_ROOMS)])) as [BotRow[], Array<BotRoom & { user_id: UserId }>];
    const roomsOf = Map.groupBy(rooms, (room) => room.user_id);
    return bots.map((row) => storedBot(row, (roomsOf.get(row.id) ?? []).map(({ id, name }) => ({ id, name }))));
  }

  /** The active bot `botId`, with its token, whether it's in room `roomId` and its webhook, or null unless it's one. */
  async activeBotKey(botId: UserId, roomId: RoomId): Promise<BotKey | null> {
    const [row] = await this.db.all<User & { bot_token: string | null; webhook_url: string | null; webhook_saved_at: string | null; member: number }>(
      ACTIVE_BOT_KEY,
      roomId,
      botId,
    );
    if (!row) return null;
    const webhook = row.webhook_url === null || row.webhook_saved_at === null ? null : { url: row.webhook_url, savedAt: row.webhook_saved_at };
    return { bot: { id: row.id, name: row.name }, token: row.bot_token, member: row.member === 1, webhook };
  }

  /** Bot `botId`'s webhook as a delivery to it in room `roomId` finds it now, or null unless it's an active bot in the room with one. */
  async botWebhook(roomId: RoomId, botId: UserId): Promise<BotWebhook | null> {
    const [row] = await this.db.all<{ name: string; bot_token: string | null; url: string; updated_at: string }>(BOT_WEBHOOK, roomId, botId);
    return row ? { bot: { id: botId, name: row.name }, token: row.bot_token, url: row.url, savedAt: row.updated_at } : null;
  }

  /**
   * Bot `botId`'s webhook as a delivery to it in room `roomId` finds it now, with who clicked, `clickerId`,
   * and the room's name, or null for a DM's: null unless the bot has one there and whoever clicked is an
   * active member of the room.
   */
  async clickWebhook(roomId: RoomId, botId: UserId, clickerId: UserId): Promise<(BotWebhook & { clicker: User; roomName: string | null }) | null> {
    const [[bot], [clicker]] = (await this.db.batch([statement(BOT_WEBHOOK, roomId, botId), statement(CLICKER, roomId, clickerId)])) as [
      Array<{ name: string; bot_token: string | null; url: string; updated_at: string }>,
      Array<{ name: string; room_name: string | null }>,
    ];
    if (!bot || !clicker) return null;
    return { bot: { id: botId, name: bot.name }, token: bot.bot_token, url: bot.url, savedAt: bot.updated_at, clicker: { id: clickerId, name: clicker.name }, roomName: clicker.room_name };
  }

  /** The active member `userId` of room `roomId`, by their name now, and whether they're an administrator, or null unless they're one. */
  async roomMember(roomId: RoomId, userId: UserId): Promise<{ member: User; administrator: boolean } | null> {
    const [row] = await this.db.all<{ name: string; administrator: number }>(ROOM_MEMBER, roomId, userId);
    return row ? { member: { id: userId, name: row.name }, administrator: row.administrator === 1 } : null;
  }

  /**
   * The active bot `botId`, with its token, its rooms but DMs, where its webhook delivers and the open
   * rooms it's kept to, if it's kept to the ones picked, or null unless it's one.
   */
  async activeBot(botId: UserId): Promise<StoredBotSettings | null> {
    const [[row], rooms] = (await this.db.batch([statement(ACTIVE_BOT, botId), statement(BOT_ROOMS, botId)])) as [
      Array<BotRow & AvatarColumns & { webhook_url: string | null; rooms_picked: number | null }>,
      Array<BotRoom & { kind: string }>,
    ];
    if (!row) return null;
    const open = rooms.flatMap(({ id, name, kind }) => (kind === "open" ? [{ id, name }] : []));
    return { ...storedBot(row, rooms.map(({ id, name }) => ({ id, name }))), avatar: avatarOf(row), webhookUrl: row.webhook_url, pickedRooms: row.rooms_picked === 1 ? open : null };
  }

  /**
   * Adds a bot, with its webhook if it has somewhere to deliver and its avatar if it has one, in every
   * open room or the ones it's kept to, in one batch.
   */
  async createBot({ id, name, token, webhookUrl, avatar, avatarInvertDark, rooms }: NewStoredBot, now: string): Promise<void> {
    await this.db.batch([
      statement(INSERT_BOT, id, name, token, avatar?.key ?? null, avatar?.variant ?? null, avatarInvertDark ? 1 : 0, now, now),
      ...keeping(avatar),
      ...(webhookUrl === null ? [] : [statement(SAVE_WEBHOOK, id, webhookUrl, now)]),
      ...botRoomsChange(id, rooms, now),
    ]);
  }

  /**
   * Changes a bot, in one batch: its webhook first, which delivers to `webhookUrl`, or goes when that's
   * "", then its name, then its avatar, as `changeAvatar` gives someone theirs, then whether its avatar
   * inverts in dark mode, then the open rooms it's in (`botRoomsChange`), queuing turning away what it
   * was let send to those it leaves, with `code`, due at `dueAt`, as taking someone out of a private room
   * does. What's left out stays as it is. Answers whether it queued any revocations.
   */
  async changeBot(
    botId: UserId,
    { name, webhookUrl, rooms, avatarInvertDark }: BotChanges,
    code: CloseCode,
    dueAt: number,
    now: string,
    avatar: AvatarChange | null,
  ): Promise<boolean> {
    // First, while the rooms it leaves still have it.
    const revocations = rooms ? [statement(QUEUE_UNPICKED_ROOM_REVOCATIONS, botId, JSON.stringify(rooms), code, dueAt)] : [];
    const [revoked] = (await this.db.batch([
      ...revocations,
      ...(webhookUrl === undefined ? [] : [webhookUrl ? statement(SAVE_WEBHOOK, botId, webhookUrl, now) : statement(`DELETE FROM webhooks WHERE user_id = ?`, botId)]),
      ...(name === undefined ? [] : [statement(RENAME_BOT, name, now, botId)]),
      ...(avatar ? avatarChange(botId, avatar.avatar, avatar.previous, now, avatar.dueAt, avatarInvertDark) : []),
      ...(!avatar && avatarInvertDark !== undefined ? [statement(CHANGE_AVATAR_INVERT_DARK, avatarInvertDark ? 1 : 0, now, botId)] : []),
      ...(rooms === undefined ? [] : botRoomsChange(botId, rooms, now)),
    ])) as unknown[][];
    return revocations.length > 0 && revoked!.length > 0;
  }

  /** Gives a bot a new token, recording when, so its old key no longer works. */
  async changeBotToken(botId: UserId, token: string, now: string): Promise<void> {
    await this.db.run(CHANGE_BOT_TOKEN, token, now, botId);
  }

  /** The active agents, by name, each with the open rooms it's in, if it's kept to the ones picked, read together. */
  async activeAgents(): Promise<StoredAgent[]> {
    const [agents, rooms] = (await this.db.batch([statement(ACTIVE_AGENTS), statement(KEPT_AGENTS_ROOMS)])) as [AgentRow[], Array<AgentRoom & { user_id: UserId }>];
    const roomsOf = Map.groupBy(rooms, (room) => room.user_id);
    return agents.map((row) => storedAgent(row, (roomsOf.get(row.id) ?? []).map(({ id, name }) => ({ id, name }))));
  }

  /** The active agent `agentId` as its page shows it, with the open rooms it's in, or null unless it's one. */
  async activeAgent(agentId: UserId): Promise<StoredAgentSettings | null> {
    const [[row], rooms] = (await this.db.batch([statement(ACTIVE_AGENT, agentId), statement(OPEN_ROOMS_OF, agentId)])) as [AgentSettingsRow[], AgentRoom[]];
    return row ? storedAgentSettings(row, rooms) : null;
  }

  /**
   * The active agents `askerId` can ask, by name, as Available Agents lists them, each with the rooms it
   * shares with them, if it's kept to the open rooms picked, and before them @ember as the people
   * directory lists it, or null while Ember AI is off, read together.
   */
  async availableAgents(askerId: UserId): Promise<{ ember: DirectoryEntry | null; agents: AvailableStoredAgent[] }> {
    const [[ember], agents, rooms] = (await this.db.batch([
      statement(ACTIVE_PERSON, ASSISTANT_ID),
      statement(AVAILABLE_AGENTS, askerId),
      statement(AVAILABLE_AGENTS_ROOMS, askerId),
    ])) as [DirectoryRow[], Array<DirectoryRow & Pick<AgentRow, "description" | "every_open_room">>, Array<AgentRoom & { user_id: UserId }>];
    const roomsOf = Map.groupBy(rooms, (room) => room.user_id);
    return {
      ember: ember ? directoryEntry(ember) : null,
      agents: agents.map((row) => ({
        ...directoryEntry(row),
        description: row.description,
        access: keptForIn(row.agent_access) ?? "everyone",
        rooms: row.every_open_room === 1 ? null : (roomsOf.get(row.id) ?? []).map(({ id, name }) => ({ id, name })),
      })),
    };
  }

  /**
   * Agent `agentId` as a question `askerId` asked it in room `roomId` finds it (`ANSWERING_AGENT`), or null
   * unless it's an active agent there that answers them.
   */
  async answeringAgent(roomId: RoomId, agentId: UserId, askerId: UserId): Promise<AnsweringAgent | null> {
    const [row] = await this.db.all<AnsweringColumns & { name: string; model: string }>(ANSWERING_AGENT, roomId, agentId, askerId);
    return row ? { name: row.name, model: row.model, ...answeringOf(row) } : null;
  }

  /** What agent `agentId`'s page tells everyone of it, whether Ember AI is on or off, or null unless it's an agent. */
  async agentProfile(agentId: UserId): Promise<AgentProfile | null> {
    const [row] = await this.db.all<{ description: string; model: string; model_name: string; created_by: UserId; created_by_name: string }>(AGENT_PROFILE, agentId);
    return row ? { description: row.description, model: row.model, modelName: row.model_name, setUpBy: { id: row.created_by, name: row.created_by_name } } : null;
  }

  /** The models the agents answer with, whether Ember AI is on or off, each with a format an agent asks it in, once each. */
  async agentModels(): Promise<Pick<AssistantModel, "id" | "format">[]> {
    const rows = await this.db.all<{ model: string; format: string }>(`SELECT DISTINCT model, format FROM agents`);
    return rows.map((row) => ({ id: row.model, format: agentsFormatIn(row.format) }));
  }

  /** Every agent, whether Ember AI is on or off, as the people directory lists it. */
  async agentEntries(): Promise<DirectoryEntry[]> {
    return (await this.db.all<DirectoryRow>(AGENTS_LISTED)).map(directoryEntry);
  }

  /** Whether `userId` is an agent's, whether Ember AI is on or off. */
  async isAgent(userId: UserId): Promise<boolean> {
    return (await this.db.all(`SELECT 1 FROM agents WHERE user_id = ?`, userId)).length > 0;
  }

  /**
   * The names of everyone but `userId` who's active, or can be again with the name they have: people,
   * bots and agents active, and people banned, whom lifting the ban lets back, or suspended for their
   * membership's lapsing, whom renewing it does. And everyone else's usernames, whatever their status, as
   * a username stays its person's, and lifting a ban lets back even someone removed.
   */
  async namesInUse(userId: UserId | null): Promise<string[]> {
    const rows = await this.db.all<{ name: string }>(
      `SELECT name FROM users WHERE status IN (${ACTIVE}, ${BANNED}, ${SUSPENDED}) AND id IS NOT ?1
        UNION ALL SELECT username FROM users WHERE username IS NOT NULL AND id IS NOT ?1`,
      userId,
    );
    return rows.map((row) => row.name);
  }

  /** Whether anyone but `userId`, whatever their status, has `username`. */
  async hasUsername(username: string, userId: UserId): Promise<boolean> {
    return (await this.db.all(`SELECT 1 FROM users WHERE username = ? AND id <> ?`, username, userId)).length > 0;
  }

  /**
   * The usernames that start with `start`, whatever their owners' status: a range of the index on them,
   * since `{` sorts after every character a username can have.
   */
  async usernamesStartingWith(start: string): Promise<string[]> {
    const rows = await this.db.all<{ username: string }>(`SELECT username FROM users WHERE username >= ?1 AND username < ?1 || '{'`, start);
    return rows.map((row) => row.username);
  }

  /**
   * Adds an agent as `agent` has it, in one batch: a bot without a token, so that no key opens anything as
   * it, with its avatar if it has one, whom it's kept for, unless everyone can ask it, what makes it an
   * agent, and its memberships of every open room, or of the open rooms picked, of those there are: of
   * none, for one only administrators' direct messages reach.
   */
  async createAgent({ id, name, avatar, avatarInvertDark, access, rooms: picked, createdBy, ...setup }: NewStoredAgent, now: string): Promise<void> {
    const rooms = access === "admin-dms" ? [] : picked;
    await this.db.batch([
      statement(INSERT_BOT, id, name, null, avatar?.key ?? null, avatar?.variant ?? null, avatarInvertDark ? 1 : 0, now, now),
      ...(access === "everyone" ? [] : [statement(KEEP_AGENT_FOR, access, id)]),
      ...keeping(avatar),
      statement(INSERT_AGENT, id, ...agentColumns(setup), rooms === null ? 1 : 0, createdBy, now),
      rooms === null ? statement(GRANT_OPEN_ROOMS_TO_USER, id, now, now) : statement(GRANT_PICKED_ROOMS, id, JSON.stringify(rooms), now),
    ]);
  }

  /**
   * Changes agent `agentId` as `change` has it, in one batch: its name, its avatar, as `changeAvatar` gives
   * someone theirs, whether its avatar inverts in dark mode, its setup, recording who changed it, and when,
   * whom it's kept for, and the open rooms it's in: every one, or just the ones picked, keeping the rooms
   * it's in that aren't open, or none at all, private rooms neither, once only administrators' direct
   * messages reach it.
   */
  async changeAgent(agentId: UserId, { name, setup, access, rooms, avatar, avatarInvertDark, changedBy }: StoredAgentChange, now: string): Promise<void> {
    await this.db.batch([
      ...(name === undefined ? [] : [statement(RENAME_BOT, name, now, agentId)]),
      ...(avatar ? avatarChange(agentId, avatar.avatar, avatar.previous, now, avatar.dueAt, avatarInvertDark) : []),
      ...(!avatar && avatarInvertDark !== undefined ? [statement(CHANGE_AVATAR_INVERT_DARK, avatarInvertDark ? 1 : 0, now, agentId)] : []),
      statement(CHANGE_AGENT, agentId, ...agentColumns(setup), changedBy, now),
      ...(access === undefined ? [] : [statement(KEEP_AGENT_FOR, keptForOf(access), agentId)]),
      ...(access === "admin-dms" ? leaveEveryRoom(agentId) : rooms === undefined ? [] : roomsChange(agentId, rooms, now)),
    ]);
  }

  /**
   * Deletes agent `agentId`, in one batch: forgets what made it an agent and the tools picked for it,
   * and the rooms whose conversation picked it pick nobody, takes it out of every room but its DMs, and
   * deactivates it, recording when, as deleting a bot does. Its messages and avatar stay.
   */
  async deleteAgent(agentId: UserId, now: string): Promise<void> {
    await this.db.batch([
      statement(`DELETE FROM agents WHERE user_id = ?`, agentId),
      statement(`DELETE FROM agent_tools WHERE agent_id = ?`, agentId),
      statement(`UPDATE rooms SET listener_id = NULL WHERE listener_id = ?`, agentId),
      statement(LEAVE_SHARED_ROOMS, agentId),
      statement(`UPDATE users SET status = ${DEACTIVATED}, updated_at = ? WHERE id = ? AND status = ${ACTIVE}`, now, agentId),
    ]);
  }

  /** The tools picked for every agent that has any, @ember among them, by the agents' names: at most one row an agent. */
  async everyAgentsToolPicks(): Promise<AgentToolPicks[]> {
    const rows = await this.db.all<{ agent_id: UserId; name: string | null; tools: string }>(
      `SELECT agent_tools.agent_id, users.name, agent_tools.tools FROM agent_tools LEFT JOIN users ON users.id = agent_tools.agent_id
       ORDER BY users.name COLLATE NOCASE, agent_tools.agent_id`,
    );
    return rows.map(({ agent_id, name, tools }) => ({ agent: { id: agent_id, name: name ?? ASSISTANT_NAME }, picks: JSON.parse(tools) as StoredToolPick[], stored: tools }));
  }

  /** Every connected app, by name, with its sealed token and the tools read from it. */
  async apps(): Promise<StoredApp[]> {
    const rows = await this.db.all<AppRow>(`${APPS} ORDER BY apps.name COLLATE NOCASE, apps.id`);
    return rows.map(storedApp);
  }

  /** The tools picked for the agent `agentId`, @ember or an agent, as they were picked. */
  async toolPicks(agentId: UserId): Promise<StoredToolPick[]> {
    const [row] = await this.db.all<{ tools: string }>(`SELECT tools FROM agent_tools WHERE agent_id = ?`, agentId);
    return row ? (JSON.parse(row.tools) as StoredToolPick[]) : [];
  }

  /** Has `picks` be every tool the agent `agentId` may use, picked by `pickedBy`. */
  async pickTools(agentId: UserId, picks: StoredToolPick[], pickedBy: UserId, now: string): Promise<void> {
    await this.db.run(
      `INSERT INTO agent_tools (agent_id, tools, updated_by, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (agent_id) DO UPDATE SET tools = excluded.tools, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      agentId,
      JSON.stringify(picks),
      pickedBy,
      now,
    );
  }

  /** How many apps are connected. */
  async appCount(): Promise<number> {
    const [row] = await this.db.all<{ count: number }>(`SELECT COUNT(*) AS count FROM apps`);
    return row?.count ?? 0;
  }

  /** The connected app `appId`, with its sealed token and the tools read from it, or null unless there's one. */
  async app(appId: AppId): Promise<StoredApp | null> {
    const [row] = await this.db.all<AppRow>(APP, appId);
    return row ? storedApp(row) : null;
  }

  /** Connects `app`, unless as many apps as there can be, `most`, are connected already, answering whether it did. */
  async connectApp(app: NewStoredApp, most: number): Promise<boolean> {
    const { id, name, url, sealedToken, signIn, serverName, tools, toolsLeftOut, connectedBy, now } = app;
    const signedIn = signIn ? [signIn.sealed, connectedBy, now, signIn.client?.id ?? null, signIn.client?.sealed ?? null] : [null, null, null, null, null];
    const [connected] = (await this.db.batch([
      statement(
        `INSERT INTO apps (id, name, url, token, server_name, tools, tools_left_out, tools_read_at, created_by, updated_by, created_at, updated_at, sign_in, signed_in_by, signed_in_at, sign_in_client_id, sign_in_client)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM apps) < ? RETURNING id`,
        ...[id, name, url, sealedToken, serverName, JSON.stringify(tools), toolsLeftOut, now, connectedBy, connectedBy, now, now, ...signedIn, most],
      ),
    ])) as [unknown[]];
    return connected.length > 0;
  }

  /**
   * Keeps a sign-in to the connected app `appId`, made by `signIn.by`, in place of any it had, and of its
   * token, with the client it was made as, if an administrator gave one, what was `read` from its server
   * with it and the agents' `picks` that changes, in one batch, while the app is still asked at `url`:
   * answers whether it was. What its server asked for beyond the last sign-in is forgotten, as this one
   * asked for it.
   */
  async signInToApp(appId: AppId, signIn: NewAppSignIn, { serverName, tools, toolsLeftOut }: StoredAppRead, picks: ChangedPicks[], url: string, now: string): Promise<boolean> {
    const [signedIn] = (await this.db.batch([
      statement(
        `UPDATE apps SET token = NULL, sign_in = ?, signed_in_by = ?, signed_in_at = ?, sign_in_client_id = ?, sign_in_client = ?, scope_wanted = NULL,
           server_name = ?, tools = ?, tools_left_out = ?, tools_read_at = ?, updated_by = ?, updated_at = ?
         WHERE id = ? AND url = ? RETURNING id`,
        ...[signIn.sealed, signIn.by, now, signIn.client?.id ?? null, signIn.client?.sealed ?? null, serverName, JSON.stringify(tools), toolsLeftOut, now, signIn.by, now, appId, url],
      ),
      ...picks.map(({ agentId, stored, picks: changed }) =>
        statement(
          `UPDATE agent_tools SET tools = ? WHERE agent_id = ? AND tools = ? AND EXISTS (SELECT 1 FROM apps WHERE id = ? AND url = ? AND sign_in = ?)`,
          ...[JSON.stringify(changed), agentId, stored, appId, url, signIn.sealed],
        ),
      ),
    ])) as [unknown[]];
    return signedIn.length > 0;
  }

  /**
   * Has the sign-in the connected app `appId` keeps be `sealed`, with the tokens its authorization
   * server gave in place of the last, or null once it has ended, while it's still the one that was
   * asked with, `was`: answers whether it was.
   */
  async keepAppSignIn(appId: AppId, sealed: string | null, was: string): Promise<boolean> {
    const [kept] = (await this.db.batch([statement(`UPDATE apps SET sign_in = ? WHERE id = ? AND sign_in = ? RETURNING id`, sealed, appId, was)])) as [unknown[]];
    return kept.length > 0;
  }

  /** Keeps `scope`, what the server of the connected app `appId` has asked for beyond Ember's sign-in to it, while that's still the one made at `signedInAt`. */
  async keepAppScopeWanted(appId: AppId, scope: string, signedInAt: string): Promise<void> {
    await this.db.batch([statement(`UPDATE apps SET scope_wanted = ? WHERE id = ? AND signed_in_at = ?`, scope, appId, signedInAt)]);
  }

  /**
   * Keeps `pending`, a sign-in under way, until `expiresAt`, forgetting those that have expired by
   * `now`, and the ones of its kind begun longest ago once there are more than Ember keeps. One that's
   * someone's `own` takes the place of any other of theirs that was under way.
   */
  async beginAppSignIn({ state, userId, appId, name, url, sealedSignIn, own }: PendingAppSignIn, expiresAt: string, now: string): Promise<void> {
    const kind = own ? 1 : 0;
    await this.db.batch([
      own ? statement(`DELETE FROM app_sign_ins WHERE expires_at <= ? OR (own = 1 AND user_id = ?)`, now, userId) : statement(`DELETE FROM app_sign_ins WHERE expires_at <= ?`, now),
      statement(
        `INSERT INTO app_sign_ins (state, user_id, app_id, name, url, sign_in, expires_at, own) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ...[state, userId, appId, name, url, sealedSignIn, expiresAt, kind],
      ),
      statement(
        `DELETE FROM app_sign_ins WHERE own = ?1 AND state NOT IN (SELECT state FROM app_sign_ins WHERE own = ?1 ORDER BY expires_at DESC, state LIMIT ?2)`,
        ...[kind, own ? MAX_PENDING_OWN_APP_SIGN_INS : MAX_PENDING_APP_SIGN_INS],
      ),
    ]);
  }

  /** Takes the sign-in under way that `userId` began and whose browser came back with `state`, if it hasn't expired by `now`: it's finished once. */
  async takeAppSignIn(state: string, userId: UserId, now: string): Promise<PendingAppSignIn | null> {
    const [taken] = (await this.db.batch([
      statement(`DELETE FROM app_sign_ins WHERE state = ? AND user_id = ? AND expires_at > ? RETURNING app_id, name, url, sign_in, own`, state, userId, now),
    ])) as [Array<{ app_id: AppId | null; name: string; url: string; sign_in: string; own: number }>];
    const row = taken[0];
    return row ? { state, userId, appId: row.app_id, name: row.name, url: row.url, sealedSignIn: row.sign_in, own: row.own === 1 } : null;
  }

  /** Whether the sign-in under way that `userId` began, and whose browser came back with `state`, is their own, or null when there's none that hasn't expired by `now`. */
  async isOwnAppSignIn(state: string, userId: UserId, now: string): Promise<boolean | null> {
    const [row] = await this.db.all<{ own: number }>(`SELECT own FROM app_sign_ins WHERE state = ? AND user_id = ? AND expires_at > ?`, state, userId, now);
    return row ? row.own === 1 : null;
  }

  /** The connected apps Ember signs in to, by name, each with the sign-in `userId` has made to it themselves, if they have. */
  async ownAppSignIns(userId: UserId): Promise<OwnAppSignIn[]> {
    return (await this.db.all<OwnAppSignInRow>(`${OWN_APP_SIGN_INS} ORDER BY lower(apps.name), apps.id`, userId)).map(ownAppSignIn);
  }

  /** The connected app `appId`, if Ember signs in to it, with the sign-in `userId` has made to it themselves, if they have, or null for any other app. */
  async ownAppSignIn(appId: AppId, userId: UserId): Promise<OwnAppSignIn | null> {
    const [row] = await this.db.all<OwnAppSignInRow>(`${OWN_APP_SIGN_INS} AND apps.id = ?`, userId, appId);
    return row ? ownAppSignIn(row) : null;
  }

  /**
   * Keeps `sealed`, the sign-in `userId` made to the connected app `appId` themselves, in place of any
   * they had, and forgets what its server asked for beyond that one, while the app is still asked at
   * `url` and is one Ember signs in to: answers whether it was.
   */
  async signInToAppAsSelf(appId: AppId, userId: UserId, sealed: string, url: string, now: string): Promise<boolean> {
    const [signedIn] = (await this.db.batch([
      statement(
        `INSERT INTO own_app_sign_ins (app_id, user_id, sign_in, signed_in_at)
         SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM apps WHERE id = ?1 AND url = ?5 AND signed_in_at IS NOT NULL)
         ON CONFLICT (app_id, user_id) DO UPDATE SET sign_in = excluded.sign_in, signed_in_at = excluded.signed_in_at, scope_wanted = NULL RETURNING app_id`,
        ...[appId, userId, sealed, now, url],
      ),
    ])) as [unknown[]];
    return signedIn.length > 0;
  }

  /**
   * Has the sign-in `userId` keeps to the connected app `appId` be `sealed`, with the tokens its
   * authorization server gave in place of the last, or null once it has ended, while it's still the
   * one that was asked with, `was`: answers whether it was.
   */
  async keepOwnAppSignIn(appId: AppId, userId: UserId, sealed: string | null, was: string): Promise<boolean> {
    const [kept] = (await this.db.batch([
      statement(`UPDATE own_app_sign_ins SET sign_in = ? WHERE app_id = ? AND user_id = ? AND sign_in = ? RETURNING app_id`, sealed, appId, userId, was),
    ])) as [unknown[]];
    return kept.length > 0;
  }

  /** Keeps `scope`, what the server of the connected app `appId` has asked for beyond the sign-in `userId` made to it themselves, while that's still the one made at `signedInAt`. */
  async keepOwnAppScopeWanted(appId: AppId, userId: UserId, scope: string, signedInAt: string): Promise<void> {
    await this.db.batch([statement(`UPDATE own_app_sign_ins SET scope_wanted = ? WHERE app_id = ? AND user_id = ? AND signed_in_at = ?`, scope, appId, userId, signedInAt)]);
  }

  /** Forgets the sign-in `userId` made to the connected app `appId` themselves, answering it, sealed, or null once it had ended, or undefined when they had none. */
  async forgetOwnAppSignIn(appId: AppId, userId: UserId): Promise<string | null | undefined> {
    const [forgotten] = (await this.db.batch([statement(`DELETE FROM own_app_sign_ins WHERE app_id = ? AND user_id = ? RETURNING sign_in`, appId, userId)])) as [Array<{ sign_in: string | null }>];
    return forgotten[0] ? forgotten[0].sign_in : undefined;
  }

  /**
   * Changes the connected app `appId` as `change` has it, by `changedBy`: its name, its server's address
   * and its sealed token, null for none, each kept when left out, and what was read from its server
   * again, if it was, with the agents' picks that changes, in the same batch.
   */
  async changeApp(appId: AppId, { name, url, sealedToken, read, picks = [], changedBy, now }: AppChange): Promise<void> {
    const statements = [
      statement(`UPDATE apps SET name = COALESCE(?, name), url = COALESCE(?, url), updated_by = ?, updated_at = ? WHERE id = ?`, name ?? null, url ?? null, changedBy, now, appId),
    ];
    if (sealedToken !== undefined) statements.push(statement(`UPDATE apps SET token = ? WHERE id = ?`, sealedToken, appId));
    if (read) {
      const { serverName, tools, toolsLeftOut } = read;
      statements.push(statement(`UPDATE apps SET server_name = ?, tools = ?, tools_left_out = ?, tools_read_at = ? WHERE id = ?`, serverName, JSON.stringify(tools), toolsLeftOut, now, appId));
      for (const { agentId, stored, picks: changed } of picks) {
        statements.push(statement(`UPDATE agent_tools SET tools = ? WHERE agent_id = ? AND tools = ?`, JSON.stringify(changed), agentId, stored));
      }
    }
    await this.db.batch(statements);
  }

  /**
   * Keeps what was read from the server of the app `appId` again, with the agents' `picks` that
   * changes, in one batch, while it's still asked at `url` with `sealedToken`, signed in to when it
   * was, if it was, changing nothing else of it: whether it was kept.
   */
  async keepAppRead(
    appId: AppId,
    { serverName, tools, toolsLeftOut }: StoredAppRead,
    picks: ChangedPicks[],
    { url, sealedToken, signedInAt }: { url: string; sealedToken: string | null; signedInAt: string | null },
    now: string,
  ): Promise<boolean> {
    const asked = [appId, url, sealedToken, signedInAt];
    const [kept] = await this.db.batch([
      statement(
        `UPDATE apps SET server_name = ?, tools = ?, tools_left_out = ?, tools_read_at = ? WHERE id = ? AND url = ? AND token IS ? AND signed_in_at IS ? RETURNING id`,
        ...[serverName, JSON.stringify(tools), toolsLeftOut, now, ...asked],
      ),
      ...picks.map(({ agentId, stored, picks: changed }) =>
        statement(
          `UPDATE agent_tools SET tools = ? WHERE agent_id = ? AND tools = ? AND EXISTS (SELECT 1 FROM apps WHERE id = ? AND url = ? AND token IS ? AND signed_in_at IS ?)`,
          ...[JSON.stringify(changed), agentId, stored, ...asked],
        ),
      ),
    ]);
    return kept!.length > 0;
  }

  /**
   * Disconnects the app `appId`, forgetting any sign-in to it that's under way, and the ones people
   * made to it themselves: answers where its server was, the sign-in Ember kept to it, sealed, if it
   * kept one, and those people kept, each sealed, with whose it was, or null when there's no such app.
   */
  async disconnectApp(appId: AppId): Promise<(Pick<StoredApp, "url" | "sealedSignIn"> & { own: Array<{ userId: UserId; sealed: string }> }) | null> {
    const [disconnected, , own] = (await this.db.batch([
      statement(`DELETE FROM apps WHERE id = ? RETURNING url, sign_in`, appId),
      statement(`DELETE FROM app_sign_ins WHERE app_id = ?`, appId),
      statement(`DELETE FROM own_app_sign_ins WHERE app_id = ? RETURNING user_id, sign_in`, appId),
    ])) as [Array<Pick<AppRow, "url" | "sign_in">>, unknown[], Array<{ user_id: UserId; sign_in: string | null }>];
    if (!disconnected[0]) return null;
    const kept = own.flatMap(({ user_id: userId, sign_in: sealed }) => (sealed === null ? [] : [{ userId, sealed }]));
    return { url: disconnected[0].url, sealedSignIn: disconnected[0].sign_in, own: kept };
  }

  /**
   * Turns Ember AI on as `assistant` has it, or changes it while it's on, in one batch: saves it in the
   * account's settings, recording when, adds @ember, or lets it back as it was, and puts it in every open
   * room, as someone who joins is, and lets every agent back, in every open room, or the ones picked it
   * was in when Ember AI was turned off, of those still open.
   */
  async turnOnAssistant(assistant: SavedAssistant, now: string): Promise<void> {
    await this.db.batch([
      statement(SET_ASSISTANT, assistantSetting(assistant), now),
      statement(ACTIVATE_ASSISTANT, ASSISTANT_ID, ASSISTANT_NAME, now),
      statement(GRANT_OPEN_ROOMS_TO_USER, ASSISTANT_ID, now, now),
      // The agents come back as they were when it was turned off, and while it's on, these change nothing.
      statement(ACTIVATE_AGENTS, now),
      statement(RESTORE_AGENTS_ROOMS, now),
      statement(GRANT_OPEN_ROOMS_TO_AGENTS, now),
      statement(`UPDATE agents SET kept_rooms = NULL WHERE kept_rooms IS NOT NULL`),
    ]);
  }

  /**
   * Turns Ember AI off, in one batch: forgets how it asked AI Gateway, recording when, and deactivates
   * @ember as removing someone does, taking it out of every room but its DMs. It has no sessions to end,
   * nor an email address to free. Its messages stay. Every agent goes the same way, its setup kept, and
   * with it the open rooms it's in, if it's kept to the ones picked.
   */
  async turnOffAssistant(now: string): Promise<void> {
    await this.db.batch([
      statement(SET_ASSISTANT, assistantSetting(null), now),
      statement(LEAVE_SHARED_ROOMS, ASSISTANT_ID),
      statement(`UPDATE users SET status = ${DEACTIVATED}, updated_at = ? WHERE id = ? AND status = ${ACTIVE}`, now, ASSISTANT_ID),
      // Before they leave the rooms it keeps.
      statement(KEEP_AGENTS_ROOMS),
      statement(AGENTS_LEAVE_SHARED_ROOMS),
      statement(DEACTIVATE_AGENTS, now),
    ]);
  }

  /** Someone with their email address, whatever their status, or null if nobody has id `userId`. */
  async personWithProfile(userId: UserId): Promise<ProfileEntry | null> {
    const [row] = await this.db.all<DirectoryRow & { email_address: string | null }>(PERSON_WITH_PROFILE, userId);
    return row ? { ...directoryEntry(row), emailAddress: row.email_address } : null;
  }

  /**
   * Saves someone's profile, and a new password when `passwordDigest` is one's, recording when. With a
   * new password, in the same transaction it ends the sessions and forgets the push subscriptions
   * `ended` says, queuing closing those sessions' sockets, ends the sign-in links the session it keeps
   * has shown, and forgets the accounts elsewhere their old password started connecting, or connected, if
   * they had one and keep an email address to sign in with (`UNLINK_ON_NEW_PASSWORD`). Answers whether it
   * queued any.
   */
  async changeProfile(userId: UserId, { name, username, emailAddress, bio, website, passwordDigest }: ProfileChange, now: string, ended: EndedByPassword | null): Promise<boolean> {
    const change = statement(CHANGE_PROFILE, name, username, emailAddress, bio, website, passwordDigest, now, userId);
    if (!ended) {
      await this.db.batch([change]);
      return false;
    }
    const [queued] = await this.db.batch([
      // Before their sessions go, which it finds their sockets by.
      statement(QUEUE_OTHER_SESSION_REVOCATIONS, SESSION_TAG_PREFIX, ended.code, ended.dueAt, userId, ended.kept),
      statement(`DELETE FROM sessions WHERE user_id = ? AND id <> ?`, userId, ended.kept),
      statement(`UPDATE sessions SET transfers_since = ? WHERE id = ?`, ended.dueAt, ended.kept),
      statement(`DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint IS NOT ?`, userId, ended.pushEndpoint),
      statement(`DELETE FROM pending_identities WHERE user_id = ?`, userId),
      statement(`DELETE FROM memberful_connection_codes WHERE user_id = ?`, userId),
      statement(`DELETE FROM password_resets WHERE user_id = ?`, userId),
      statement(UNLINK_ON_NEW_PASSWORD, userId, emailAddress),
      change,
    ]);
    return queued!.length > 0;
  }

  /** What whoever has id `userId` signs in with, whatever their status, or null if nobody does. */
  async signInOf(userId: UserId): Promise<StoredSignIn | null> {
    const [row] = await this.db.all<{ email_address: string | null; password_digest: string | null }>(
      `SELECT email_address, password_digest FROM users WHERE id = ?`,
      userId,
    );
    return row ? { emailAddress: row.email_address, passwordDigest: row.password_digest || null } : null;
  }

  /** What the avatar of whoever has id `userId` is drawn from, whatever their status, or null if nobody does. */
  async avatarOwner(userId: UserId): Promise<AvatarOwner | null> {
    const [row] = await this.db.all<{ name: string; role: number; agent_access: string | null } & AvatarColumns>(
      `SELECT name, role, avatar_key, avatar_variant, agent_access FROM users WHERE id = ?`,
      userId,
    );
    return row ? { name: row.name, bot: ROLES[row.role] === "bot", avatar: avatarOf(row), keptFor: keptForIn(row.agent_access) } : null;
  }

  /** Someone with the avatar they've uploaded, or a bot was given, whatever their status, or null if nobody has id `userId`. */
  async personWithAvatar(userId: UserId): Promise<PicturedEntry | null> {
    const [row] = await this.db.all<DirectoryRow & AvatarColumns>(PERSON_WITH_AVATAR, userId);
    return row ? { ...directoryEntry(row), avatar: avatarOf(row) } : null;
  }

  /** Someone with their profile and the avatar they've uploaded, whatever their status, or null if nobody has id `userId`. */
  async ownProfile(userId: UserId): Promise<OwnProfileEntry | null> {
    const [row] = await this.db.all<DirectoryRow & AvatarColumns & PickColumns & { email_address: string | null; password: number; membership_needed: number; accounts: string }>(
      OWN_PROFILE,
      userId,
    );
    if (!row) return null;
    const accounts = JSON.parse(row.accounts) as LinkedAccount[];
    const membershipNeeded = row.membership_needed === 1;
    return { ...directoryEntry(row), emailAddress: row.email_address, avatar: avatarOf(row), password: row.password === 1, membershipNeeded, accounts, picks: assistantPicksOf(row) };
  }

  /** How much `userId` picked for @ember to think, how long its answers to them are and the model it answers them with, or null for nobody. */
  async assistantPicks(userId: UserId): Promise<AssistantPicks | null> {
    const [row] = await this.db.all<PickColumns>(ASSISTANT_PICKS, userId);
    return row ? assistantPicksOf(row) : null;
  }

  /** Changes what `userId` picks of @ember's dials and its model to `changes`, keeping what they leave out. */
  async changeAssistantPicks(userId: UserId, changes: YourAssistantChanges): Promise<void> {
    await this.db.run(CHANGE_ASSISTANT_PICKS, changes.thinking ?? null, changes.length ?? null, changes.model === undefined ? 0 : 1, changes.model ?? null, userId);
  }

  /**
   * Changes Ember AI while it's on to `assistant`, the most each of @ember's dials goes to for anyone's
   * questions to `most`, what Ember adds to @ember's instructions to `instructions`, what it adds around
   * them to `promptTemplate`, null for its own, and whether @ember welcomes the people who join to
   * `welcomes`, in one batch, without recording when, as no page's address goes by any of them.
   */
  async changeAssistant(assistant: SavedAssistant, most: AnswerLevels, instructions: string, promptTemplate: string | null, welcomes: boolean): Promise<void> {
    await this.db.batch([
      statement(REMEMBER_ASSISTANT, assistantSetting(assistant)),
      statement(REMEMBER_ASSISTANT_LIMITS, JSON.stringify(most)),
      statement(REMEMBER_ASSISTANT_INSTRUCTIONS, JSON.stringify(instructions)),
      statement(REMEMBER_ASSISTANT_PROMPT_TEMPLATE, JSON.stringify(promptTemplate)),
      statement(REMEMBER_ASSISTANT_WELCOMES, JSON.stringify(welcomes)),
    ]);
  }

  /**
   * Saves Ember AI as `assistant` has it, without recording when, and has each agent whose model and
   * format a move of `moves` names asked as the move says, in one batch.
   */
  async moveModels(assistant: SavedAssistant, moves: readonly MovedModel[]): Promise<void> {
    await this.db.batch([
      statement(REMEMBER_ASSISTANT, assistantSetting(assistant)),
      ...moves.map(({ id, from, format, thinkingLevels }) => statement(MOVE_AGENTS_MODEL, format, JSON.stringify(thinkingLevels), id, from)),
    ]);
  }

  /**
   * Gives someone `avatar`, which R2 has stored under a key reserved for it, or takes theirs away with
   * null, recording when, and queues R2 deleting the one they had, `previous`, at `dueAt`. With
   * `invertDark`, sets whether the avatar inverts in dark mode too; taking the avatar away always clears it.
   */
  async changeAvatar(userId: UserId, avatar: StoredPicture | null, previous: string | null, now: string, dueAt: number, invertDark?: boolean): Promise<void> {
    await this.db.batch(avatarChange(userId, avatar, previous, now, dueAt, invertDark));
  }

  /** Changes whether someone's uploaded avatar inverts its colors in dark mode, recording when. */
  async changeAvatarInvertDark(userId: UserId, invertDark: boolean, now: string): Promise<void> {
    await this.db.run(CHANGE_AVATAR_INVERT_DARK, invertDark ? 1 : 0, now, userId);
  }

  /**
   * Gives the workspace `logo`, which R2 has stored under a key reserved for it, or takes its logo away
   * with null, recording when, and queues R2 deleting the one it had, `previous`, at `dueAt`.
   */
  async changeLogo(logo: StoredPicture | null, previous: string | null, now: string, dueAt: number): Promise<void> {
    await this.db.batch([
      statement(CHANGE_LOGO, logo?.key ?? null, logo?.variant ?? null, now),
      ...keeping(logo),
      ...(previous ? [statement(QUEUE_PICTURE_DELETION, previous, dueAt)] : []),
    ]);
  }

  /**
   * Reserves `key` for a picture R2 is about to store, until `dueAt`, when R2 deletes whatever is there
   * unless someone or the workspace has been given the picture by then.
   */
  async reservePicture(key: string, dueAt: number): Promise<void> {
    await this.db.run(QUEUE_PICTURE_DELETION, key, dueAt);
  }

  /** Up to `limit` of the keys due by `now` whose pictures R2 is to delete, those due longest first. */
  async duePictureDeletions(now: number, limit: number): Promise<string[]> {
    const rows = await this.db.all<{ object_key: string }>(
      `SELECT object_key FROM pending_picture_deletions WHERE due_at <= ? ORDER BY due_at, object_key LIMIT ?`,
      now,
      limit,
    );
    return rows.map((row) => row.object_key);
  }

  /**
   * Forgets the pictures `deleted` names, and puts off the ones `failed` names, each for twice as long as
   * the time before, up to the longest wait. It never gives one up, which would leave the picture in R2.
   */
  async settlePictureDeletions(deleted: string[], failed: string[], now: number): Promise<void> {
    await this.db.batch([
      statement(`DELETE FROM pending_picture_deletions WHERE object_key IN (SELECT value FROM json_each(?))`, JSON.stringify(deleted)),
      // As a purge's wait.
      statement(
        `UPDATE pending_picture_deletions SET attempts = attempts + 1, due_at = ? + min(?, ? << min(attempts, ?)) WHERE object_key IN (SELECT value FROM json_each(?))`,
        now,
        LONGEST_RETRY_MS,
        FIRST_RETRY_MS,
        RETRY_DOUBLINGS,
        JSON.stringify(failed),
      ),
    ]);
  }

  /**
   * Room `roomId`, unless it's a DM or someone isn't in it, whether they can change it, turn hangs on or
   * off in it, allow @channel, @here and @everyone there or not and pick the AI agent in its
   * conversation, the one its settings picked, even while it can't be in it, or null, and its section.
   */
  async roomToChange(
    roomId: RoomId,
    userId: UserId,
  ): Promise<{
    room: SharedRoom;
    canAdminister: boolean;
    canChangeHuddles: boolean;
    canChangeChannelMentions: boolean;
    canChangeListener: boolean;
    listenerPicked: UserId | null;
    section: Section | null;
  } | null> {
    const [row] = await this.db.all<RoomToChangeRow>(ROOM_TO_CHANGE, roomId, userId);
    return row ? roomToChange(row) : null;
  }

  /**
   * The same, with everyone active who can be put in a room and whether they're in it, for whoever can
   * change it, the sections to put it in, and for an administrator while Ember AI is on, the AI agents
   * that can be in its conversation, read together.
   */
  async roomSettings(roomId: RoomId, userId: UserId): Promise<RoomSettings | null> {
    const [[row], people, sections, rooms, listeners, [picked], [assistant]] = (await this.db.batch([
      statement(ROOM_TO_CHANGE, roomId, userId),
      statement(ACTIVE_PEOPLE_IN_ROOM, roomId),
      statement(SECTIONS),
      statement(ROOM_SECTIONS_FOR_USER, userId),
      statement(ROOM_LISTENERS, roomId),
      statement(PICKED_LISTENER, roomId),
      statement(ASSISTANT_ON),
    ])) as [RoomToChangeRow[], Array<User & { member: number }>, Section[], RoomSectionRow[], User[], User[], [{ found: number }]];
    if (!row) return null;
    const { canChangeListener, listenerPicked: _, ...settings } = roomToChange(row);
    // The agent picked that can't be in the conversation now, which the room leaves out.
    const unavailable = picked && settings.room.listener === undefined ? { id: picked.id, name: picked.name } : null;
    return {
      ...settings,
      ...(canChangeListener && assistant.found === 1 && { listeners, ...(unavailable && { unavailableListener: unavailable }) }),
      people: people.map((person) => ({ ...person, member: person.member === 1 })),
      sections: settings.canAdminister ? sectionOptionsOf(sections, rooms) : [],
    };
  }

  /** Whether `agentId` can be the AI agent in the conversation of room `roomId` (`canListen`). */
  async canListen(roomId: RoomId, agentId: UserId): Promise<boolean> {
    return (await this.db.all<User>(ROOM_LISTENERS, roomId)).some(({ id }) => id === agentId);
  }

  /** Whether the bot `botId` is the AI agent in the conversation of room `roomId`, as its settings picked it, while it can be (`canListen`). */
  async listensIn(roomId: RoomId, botId: UserId): Promise<boolean> {
    return (await this.db.all(LISTENER_IN, roomId, botId)).length > 0;
  }

  /**
   * The rooms whose settings picked `botId` for their conversation, or any AI agent for null, as everyone
   * in them sees them now, with the agent in it while it can be (`LISTENER`), and who's in each.
   */
  async roomsListened(botId: UserId | null): Promise<Array<{ room: SharedRoom; memberIds: UserId[] }>> {
    const rows = botId === null ? await this.db.all<SharedRoomRow>(ROOMS_LISTENED) : await this.db.all<SharedRoomRow>(ROOMS_LISTENED_BY, botId);
    return Promise.all(rows.map(async (row) => ({ room: sharedRoomOf(row), memberIds: userIdsOf(await this.db.all<UserIdRow>(ROOM_MEMBERS, row.id)) })));
  }

  /**
   * Makes `changes` to a room in one transaction: renames it, allows hangs, and @channel, @here and
   * @everyone, in it or not, picks the AI agent in its conversation, or none, puts it in the section
   * `section` chooses, making that first if it's new,
   * and makes it open to everyone active, or private to just the people `memberIds` names, taking anyone
   * else out but those suspended in a room that was private already, whom its settings don't list, and
   * queueing closing their sockets there with `code`, due at `dueAt`, and telling the search index who
   * can read it if its kind changes. Whoever a private room's settings put in has a join line queued
   * there, as Slack says who was added to a channel; nobody making a room open does, as converting a
   * Slack channel to public adds nobody. Answers what it changed, who's in the room then, and whether the
   * shared order ranks it.
   */
  async changeRoom(
    roomId: RoomId,
    changes: RoomChanges,
    section: ChosenSection | null,
    code: CloseCode,
    dueAt: number,
    now: string,
    joinLinesEverywhere: boolean,
  ): Promise<SavedRoomChange> {
    const update = statement(
      UPDATE_ROOM,
      changes.name ?? null,
      changes.kind ?? null,
      changes.icon ?? null,
      now,
      roomId,
      changes.huddles === undefined ? null : Number(changes.huddles),
      changes.channelMentions === undefined ? null : Number(changes.channelMentions),
      // "" for none, as for the icon.
      changes.listener === undefined ? null : (changes.listener ?? ""),
    );
    const members = statement(ROOM_MEMBERS, roomId);
    const ranked = statement(ROOM_RANKED, roomId);
    const listening = statement(ROOM_LISTENER, roomId);
    // After the rest, so each change reads its answers where it did before sections.
    const sectioning = [...makingSection(section, now), ...(section ? [statement(PUT_ROOM_IN_SECTION, roomId, section.section?.id ?? null)] : [])];
    const changing = async (statements: Statement[]) => {
      const answers = (await this.db.batch([...statements, ...sectioning])) as UserIdRow[][];
      return { answers, sectionChanged: section !== null && answers.at(-1)!.length > 0 };
    };
    if (changes.kind === "open") {
      const queued = statement(QUEUE_READERS_OF_KIND, roomId, "open");
      const grant = statement(GRANT_ROOM_TO_ACTIVE_USERS, roomId, now, now);
      const {
        answers: [, updated, added, after, rank, listener],
        sectionChanged,
      } = await changing([queued, update, grant, members, ranked, listening]);
      return {
        roomChanged: updated!.length > 0,
        sectionChanged,
        memberIds: userIdsOf(after!),
        addedIds: userIdsOf(added!),
        removedIds: [],
        madePrivate: false,
        ranked: isRanked(rank!),
        listener: listenerOf(listener!),
      };
    }
    if (changes.kind !== "closed") {
      const {
        answers: [updated, after, listener],
        sectionChanged,
      } = await changing([update, members, listening]);
      // Nobody new is in it, so nobody's sidebar has left it out.
      return { roomChanged: updated!.length > 0, sectionChanged, memberIds: userIdsOf(after!), addedIds: [], removedIds: [], madePrivate: false, ranked: false, listener: listenerOf(listener!) };
    }
    const memberIds = JSON.stringify(changes.memberIds);
    // Whether it was open, and whom it takes out, are read before the room's kind changes, which says whether anyone suspended stays.
    const {
      answers: [madePrivate, , removed, , updated, added, , after, rank, listener],
      sectionChanged,
    } = await changing([
      statement(QUEUE_OPEN_ROOMS_ONLY_REVOCATION, OPEN_ROOMS_ONLY, code, dueAt, roomId),
      statement(QUEUE_MEMBER_REVOCATIONS, code, dueAt, roomId, memberIds),
      statement(REVOKE_ROOM_FROM_OTHERS, roomId, memberIds),
      statement(QUEUE_READERS_OF_KIND, roomId, "closed"),
      update,
      statement(GRANT_ROOM_TO_USERS, roomId, now, now, memberIds),
      queueingJoinLinesIn(roomId, memberIds, now, joinLinesEverywhere),
      members,
      ranked,
      listening,
    ]);
    return {
      roomChanged: updated!.length > 0,
      sectionChanged,
      memberIds: userIdsOf(after!),
      addedIds: userIdsOf(added!),
      removedIds: userIdsOf(removed!),
      madePrivate: madePrivate!.length > 0,
      ranked: isRanked(rank!),
      listener: listenerOf(listener!),
    };
  }

  /**
   * Puts the people `addedIds` names in private room `roomId`, queueing their join lines there, and takes
   * those `removedIds` names out, but anyone suspended whose membership it keeps, in one transaction,
   * leaving everyone else as they are, and queues closing the sockets there of whoever it takes out with
   * `code`, due at `dueAt`. Answers whom it changed, who's in the room then, and whether the shared order
   * ranks it.
   */
  async changeMembers(
    roomId: RoomId,
    { addedIds, removedIds }: MembersChange,
    code: CloseCode,
    dueAt: number,
    now: string,
    joinLinesEverywhere: boolean,
  ): Promise<SavedRoomChange> {
    const removing = JSON.stringify(removedIds);
    const adding = JSON.stringify(addedIds);
    const [, removed, added, , after, rank, listener] = (await this.db.batch([
      statement(QUEUE_REVOCATIONS_OF_MEMBERS, code, dueAt, roomId, removing),
      statement(REVOKE_ROOM_FROM_USERS, roomId, removing),
      statement(GRANT_ROOM_TO_USERS, roomId, now, now, adding),
      queueingJoinLinesIn(roomId, adding, now, joinLinesEverywhere),
      statement(ROOM_MEMBERS, roomId),
      statement(ROOM_RANKED, roomId),
      statement(ROOM_LISTENER, roomId),
    ])) as UserIdRow[][];
    return {
      roomChanged: false,
      sectionChanged: false,
      memberIds: userIdsOf(after!),
      addedIds: userIdsOf(added!),
      removedIds: userIdsOf(removed!),
      madePrivate: false,
      ranked: isRanked(rank!),
      listener: listenerOf(listener!),
    };
  }

  /** Whether anyone but `userId` who could open room `roomId` is in it. */
  async anotherPersonInRoom(roomId: RoomId, userId: UserId): Promise<boolean> {
    const [row] = await this.db.all<{ found: number }>(ANOTHER_PERSON_IN_ROOM, roomId, userId);
    return row!.found === 1;
  }

  /** Takes someone out of a room, and in the same transaction queues closing their sockets there with `code`, due at `dueAt`. */
  async leaveRoom(roomId: RoomId, userId: UserId, code: CloseCode, dueAt: number): Promise<void> {
    await this.db.batch([
      statement(`INSERT INTO pending_revocations (room_id, tag, code, due_at) VALUES (?, ?, ?, ?)`, roomId, userId, code, dueAt),
      statement(`DELETE FROM memberships WHERE room_id = ? AND user_id = ?`, roomId, userId),
    ]);
  }

  /** The kind of room `roomId`, DMs included, and whether someone can change it, unless they aren't in it. */
  async roomToDelete(roomId: RoomId, userId: UserId): Promise<{ kind: SidebarRoom["kind"]; canAdminister: boolean } | null> {
    const [row] = await this.db.all<{ kind: SidebarRoom["kind"]; can_administer: number }>(ROOM_TO_DELETE, roomId, userId);
    return row ? { kind: row.kind, canAdminister: row.can_administer === 1 } : null;
  }

  /**
   * Deletes a room and who is in it, and in the same transaction queues closing every socket in it with
   * `code`, due at `dueAt`, in place of whatever else the outbox had for it. The room's own object
   * deletes its messages when that reaches it. The room is remembered as deleted, so registering
   * `LEGACY_ROOMS` doesn't bring it back. Answers who was in it.
   */
  async deleteRoom(roomId: RoomId, code: CloseCode, dueAt: number, now: string): Promise<UserId[]> {
    const [, , members] = (await this.db.batch([
      // Queued before the rest go, so it takes an id none of them had: SQLite numbers a row after the
      // largest id left, and the alarm settles what it delivered by id, so taking the id of one it's
      // delivering now would settle the deletion with it.
      statement(`INSERT INTO pending_revocations (room_id, tag, code, due_at) VALUES (?, ?, ?, ?)`, roomId, EVERYONE, code, dueAt),
      statement(`DELETE FROM pending_revocations WHERE room_id = ? AND tag <> ?`, roomId, EVERYONE),
      statement(`DELETE FROM memberships WHERE room_id = ? RETURNING user_id`, roomId),
      // Its messages all go, a banned person's with them, and the search index forgets them.
      statement(`DELETE FROM pending_purges WHERE room_id = ?`, roomId),
      statement(`DELETE FROM pending_reindexes WHERE room_id = ?`, roomId),
      statement(`DELETE FROM pending_readers WHERE room_id = ?`, roomId),
      statement(`DELETE FROM pending_join_lines WHERE room_id = ?`, roomId),
      statement(`DELETE FROM rooms WHERE id = ?`, roomId),
      statement(`INSERT INTO deleted_rooms (id, deleted_at) VALUES (?, ?) ON CONFLICT DO NOTHING`, roomId, now),
    ])) as UserIdRow[][];
    return userIdsOf(members!);
  }

  /**
   * Adds a room and its people: everyone active for an open room, or just `memberIds` for a closed one,
   * in the section `section` chooses, if it's there, making that first if it's new, or in none. Answers
   * who's in it.
   */
  async createRoom(room: SharedRoom, creatorId: UserId, memberIds: UserId[] | null, section: ChosenSection | null, now: string): Promise<UserId[]> {
    const answers = (await this.db.batch([
      ...makingSection(section, now),
      statement(
        `INSERT INTO rooms (id, kind, name, icon, section_id, creator_id, created_at, updated_at) VALUES (?, ?, ?, ?, (SELECT id FROM sections WHERE id = ?), ?, ?, ?)`,
        room.id,
        room.kind,
        room.name,
        room.icon,
        section?.section?.id ?? null,
        creatorId,
        now,
        now,
      ),
      memberIds ? statement(GRANT_ROOM_TO_USERS, room.id, now, now, JSON.stringify(memberIds)) : statement(GRANT_ROOM_TO_ACTIVE_USERS, room.id, now, now),
    ])) as UserIdRow[][];
    return userIdsOf(answers.at(-1)!);
  }

  /**
   * The DM whose people are exactly the ones `memberIds` names, who all exist, adding it as `roomId`,
   * made by `creatorId`, if they have none, in one transaction. Answers it, and whether it added it, or,
   * when it would add it but someone it names has blocked `creatorId`, the name of the first of them by
   * name, having added nothing.
   */
  async startDirect(roomId: RoomId, creatorId: UserId, memberIds: UserId[], now: string): Promise<{ room: DirectRoom; started: boolean } | { refusedBy: string }> {
    const key = directKey(memberIds);
    const [added, , members, blockers] = (await this.db.batch([
      statement(INSERT_DIRECT, roomId, creatorId, key, now),
      statement(GRANT_DIRECT, roomId, now, key),
      statement(DIRECT_WITH_KEY, key),
      statement(BLOCKERS_OF, creatorId, key),
    ])) as [unknown[], unknown[], KeyedDirectMemberRow[], Array<{ name: string }>];
    const [first] = members;
    if (!first) return { refusedBy: blockers[0]!.name };
    return { room: directOf(first.room_id, first.active_at, members, first), started: added!.length > 0 };
  }

  /** Of the rooms `ids` names, the ones that aren't registered yet and were never deleted. The ids go as one JSON value. */
  async unregisteredRooms(ids: RoomId[]): Promise<RoomId[]> {
    const rows = await this.db.all<{ id: RoomId }>(UNREGISTERED_ROOMS, JSON.stringify(ids));
    return rows.map((row) => row.id);
  }

  /**
   * Registers a room from before the Workspace kept a list as an open room everyone is in, named for
   * its old address, keeps the people who wrote or reacted in it as deactivated guests, and queues having
   * the search index take its messages.
   */
  async registerLegacyRoom(id: RoomId, authors: User[], now: string): Promise<void> {
    await this.db.batch([
      statement(INSERT_FORMER_GUESTS, now, now, JSON.stringify(authors)),
      statement(`INSERT INTO rooms (id, kind, name, created_at, updated_at) VALUES (?, 'open', ?, ?, ?) ON CONFLICT DO NOTHING`, id, id, now, now),
      statement(GRANT_ROOM_TO_ACTIVE_USERS, id, now, now),
      statement(`INSERT INTO pending_reindexes (room_id, due_at) VALUES (?, 0) ON CONFLICT DO NOTHING`, id),
    ]);
  }
}
