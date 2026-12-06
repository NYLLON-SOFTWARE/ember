import {
  AVATAR_PATH,
  CANT_EMAIL_CODES,
  CloseCode,
  CURRENT_PASSWORD_NEEDED,
  CURRENT_PASSWORD_WRONG,
  DELETION_NAME_NEEDED,
  DELETION_PASSWORD_NEEDED,
  EMAIL_DOMAIN_NEEDS_EMAIL,
  EMAIL_SIGN_UP_PATH,
  HISTORY_PAGE_SIZE,
  INVITATION_PATH,
  LOGO_PATH,
  LOGO_TOO_LARGE,
  MAX_EMAIL_ADDRESS_LENGTH,
  MAX_ID_LENGTH,
  MAX_THREAD_CARD_REPLIES,
  MEMBERFUL_CALLBACK_PATH,
  MEMBERFUL_CODE_UNCHECKED,
  MEMBERFUL_CONNECTION_CODES_OFF,
  MEMBERFUL_CONNECTION_CODES_PATH,
  MEMBERFUL_CONNECTION_NO_MEMBER,
  MEMBERFUL_CONNECTIONS_PATH,
  MEMBERFUL_DISCONNECT_PASSWORD_NEEDED,
  MEMBERFUL_DISCONNECT_WITHOUT_EMAIL,
  MEMBERFUL_DISCONNECT_WITHOUT_PASSWORD,
  MEMBERFUL_NOT_CONNECTED,
  MEMBERFUL_PASSWORD_NEEDED,
  MEMBERFUL_SIGN_IN_PATH,
  MEMBERFUL_SIGN_IN_PROBLEMS,
  MEMBERFUL_WEBHOOK_PATH,
  NAME_RESERVED,
  NO_EMAIL_DOMAINS,
  ONLY_ADMINISTRATOR,
  PASSWORD_RESET_PATH,
  PASSWORD_RESET_CODE_WRONG,
  PASSWORD_RESETS_LIMITED,
  PASSWORD_WITH_MEMBERFUL,
  isPasswordTooLong,
  isReservedName,
  isRoomId,
  isSectionId,
  mailboxOf,
  MAX_SECTIONS,
  NOT_A_LISTENER,
  notTakingDirects,
  OPEN_WITH_MEMBERFUL,
  parseAccountChanges,
  parseAccountDeletion,
  parseCustomDomainCheck,
  parseCustomStyles,
  parseFavoriteOrder,
  parseInvolvementChange,
  parseMemberfulDisconnection,
  parseMemberfulCodeSignIn,
  parseMemberfulConnectionCodeRequest,
  parseMembersChange,
  parseRoomLayout,
  parseNewDirect,
  parseNewRoom,
  parseNotificationsPause,
  parseProfileChanges,
  parseResendApiKey,
  parseRoleChange,
  parseSendingDomainCheck,
  parseRoomChanges,
  parseSectionName,
  parseThemeChoice,
  parseThreadFollowBody,
  parseThreadReadBody,
  parseThreadReplyBody,
  parseTurnstileKeysChange,
  PROFILE_PATH,
  SIGN_IN_LIMITED,
  SIGN_IN_REJECTED,
  signOutEndpointOf,
  signsInElsewhereOnly,
  SIGN_UP_PATH,
  THREAD_PREVIEW_REPLIES,
  TRANSFER_PATH,
  TURNSTILE_CHECK_PATH,
  USERNAME_TAKEN,
  workspacePageOf,
  type Account,
  type Bootstrap,
  type ChangedBlocks,
  type ChangedPerson,
  type CustomDomainCheck,
  type CustomDomainLookup,
  type CustomStyles,
  type Directory,
  type EmailSettings,
  type Favorites,
  type FollowedThread,
  type FollowedThreads,
  type Involvement,
  type MemberfulAccount,
  type MemberfulStatus,
  type NewJoinCode,
  type NewRoomForm,
  type NotificationsPaused,
  type NotifiedCounts,
  type PersonAnswer,
  type ProfileAnswer,
  type ReleaseCheck,
  type ResendDomains,
  type RoomId,
  type RoomSettings,
  type RoomThreadFollows,
  type SavedRoomLayout,
  type Section,
  type SectionId,
  type SendingDomainCheck,
  type ThemeChoice,
  type SentTestEmail,
  type Sidebar,
  type StartedDirect,
  type ThreadRepliesPage,
  type ThreadReplyCreated,
  type TurnstileSettings,
  type UserId,
  type WorkspaceSettings,
} from "@ember/protocol";
import { agentsName } from "@ember/protocol/agents";
import { BLOCKED_WORDS_REFUSED } from "@ember/protocol/blocked-words";
import { parseHuddleSoundChanges, type HuddleSoundsChanged, type PastHuddles } from "@ember/protocol/huddles";
import { OUTSIDE_AUTHORIZE_PATH } from "@ember/protocol/outside";
import { parseNewReport, parseReportHandling, type HandledReports, type Reports } from "@ember/protocol/reports";
import {
  MEMBERFUL_WITH_SSO,
  OPEN_WITH_SSO,
  PASSWORD_WITH_SSO,
  SSO_CALLBACK_PATH,
  SSO_CONNECTIONS_PATH,
  SSO_DISCONNECT_PASSWORD_NEEDED,
  SSO_DISCONNECT_WITHOUT_EMAIL,
  SSO_DISCONNECT_WITHOUT_PASSWORD,
  SSO_LOGOUT_PATH,
  SSO_NOT_CONNECTED,
  SSO_PASSWORD_NEEDED,
  SSO_SETTINGS_PATH,
  SSO_SIGN_IN_PATH,
  SSO_SIGN_IN_PROBLEMS,
  SSO_WITH_MEMBERFUL,
  type ElsewhereConnection,
  type SsoStatus,
} from "@ember/protocol/sso";
import { mentionPromptItem, specialMentionPromptItem, type SpecialMention } from "@ember/richtext";
import { isAccountLogoPath, showAccountLogo, storeLogo } from "./account-logo";
import {
  clientOf,
  credentialsFor,
  credentialsOf,
  expiredSessionCookie,
  isCrossSite,
  isHttps,
  isReadFromAnotherSite,
  isSameOriginUpgrade,
  newSessionToken,
  sessionCookie,
  sessionToken,
  signOut,
  tokenDigest,
} from "./auth";
import { directoryOf } from "./avatar-tokens";
import {
  appPage,
  beginAppSignIn,
  beginNewAppSignIn,
  beginOwnAppSignIn,
  changeApp,
  clientDocument,
  connectApp,
  disconnectApp,
  finishAppSignIn,
  listApps,
  pickAgentTools,
  readAppTools,
  showAgentTools,
  showApp,
  signOutOfApp,
} from "./apps/api";
import { answerOutsideAsk, changeOutsideAi, describeOutsideAsk, disconnectOutside, isOutsideRegistration, outsideAction, outsideConnectPage } from "./outside/api";
import { CLIENT_DOCUMENT_PATH } from "./apps/oauth";
import { agentPage, changeAgent, createAgent, deleteAgent, listAgents, listAvailableAgents, removeAgentAvatar, showAgent, tryAgent } from "./assistant/agents";
import {
  addAssistantModel,
  changeAssistantAvatar,
  changeAssistantSettings,
  changeWebSearch,
  changeYourAssistant,
  deployedAccountIdOf,
  forgetAssistant,
  listOfferedModels,
  removeAssistantAvatar,
  removeAssistantModel,
  saveAssistant,
} from "./assistant/settings";
import { eachAtMost, ROOMS_AT_ONCE } from "./at-once";
import { avatarTokenOf, showAvatar, storeAvatar } from "./avatars";
import type { BanProblem } from "./bans";
import { BodyTooLarge, jsonBodyOf } from "./bodies";
import { botPage, changeBot, createBot, deleteBot, listBots, resetBotKey, showBot } from "./bots/accounts";
import { botAction, exception, isBotPath, withoutBotKeys } from "./bots/api";
import { ADDRESS_HEADER, AUTHORIZED_AT_HEADER, BANNED_HEADER, HUDDLE_HEADER, MESSAGE_GONE, ROOM_HEADER, SESSION_HEADER, USER_HEADER } from "./chat-room";
import { sharedDb } from "./db";
import { guestSignIn, type Env } from "./env";
import { failed, notFound } from "./error-pages";
import { jsonWithETag } from "./etag";
import { fileAddressOf, serveFile } from "./files/serving";
import { pictureFormOf } from "./files/pictures";
import { completeUpload, NO_STORAGE, startUpload, uploadPart, uploadPreview } from "./files/uploads";
import { CSP_REPORT_PATH, cspReport } from "./csp";
import { addressRefusal, answerProbe, deployedAddressOf, lookUpDns, originFor, probeOf, reachOf } from "./custom-domain";
import { redirectToHttps, requiresHttps, withHeaders } from "./headers";
import { health, isUpPath, up } from "./health";
import { forgetHuddleRelay, forgetHuddles, saveHuddleRelay, saveHuddles } from "./huddles/settings";
import { finishSsoSignIn, forgetSso, saveSso, ssoBackchannelLogout, ssoConnectionFor, ssoRefusal, startSsoSignIn } from "./sso";
import { invite, lookUpEmailLink, resendInvitation, revokeInvitation } from "./invitations";
import { askForEmailLink, emailSignUpPage, invitationPage, join, joinCodeOf, joinPage, joinWithEmailLink, signUp, signUpPage } from "./join";
import { checkResendApiKey, listResendDomains, type KeyRefusal } from "./mail";
import { manifest, manifestFormatOf } from "./manifest";
import {
  finishMemberfulSignIn,
  memberfulConnectionFor,
  memberfulRefusal,
  memberfulSiteFor,
  memberfulWebhook,
  saveMemberfulKeys,
  startMemberfulSignIn,
  withDeployedMemberful,
} from "./memberful";
import { deployedMemberfulOf } from "./memberful-api";
import { askForMemberfulCode, memberfulApiFor, memberfulConnectionCodeDigest, newMemberfulConnectionCode, signInWithMemberfulCode } from "./memberful-codes";
import { anyOtherPage, formAnswer } from "./pages";
import { askForPasswordReset, passwordResetPage, resetPasswordWithCode } from "./password-resets";
import { DUMMY_DIGEST, passwordHasher } from "./passwords";
import { webPush } from "./push/keys";
import { deletePushSubscription, listPushSubscriptions, savePushSubscription, sendTestNotification } from "./push/subscriptions";
import { showQrCode } from "./qr-code";
import { RECOVERY_PATH, resetPassword } from "./recovery";
import { releaseCheck } from "./releases";
import { urlOf } from "./request-url";
import { addressTag, sessionTag, taggedAddress } from "./revocations";
import { clientIpOf } from "./runtime";
import { clearSearches, recordSearch, searchMessages } from "./searches";
import { isOnboardedToEmailSending } from "./sending-domain";
import { checkSetup, firstRun, isSetupPath, setupAccessOf, setupPage, setupPlaceholdersOf } from "./setup";
import { closedAtOnce } from "./sockets";
import { MessageStore, readThreadsAcrossRooms, type ThreadSnapshot } from "./store";
import { newTransferId, transferPage, transferSession } from "./transfers";
import { refusalOfTurnstileKeys, turnstileCheckPage, turnstileKeysOf } from "./turnstile";
import { unfurlLink } from "./unfurl";
import { isFromUnsupportedBrowser, unsupportedBrowserPage } from "./unsupported-browser";
import { platformOf } from "./user-agent";
import { versionOf } from "./version";
import type { SsoProvider } from "./sso-provider";
import {
  ACCOUNT_BEFORE_SETUP,
  CREDENTIALS_HEADER,
  signInNeededWith,
  workspace,
  type Credentials,
  type OnlyWay,
  type SectionRefusal,
  type SignInElsewhere,
  type YourProfile,
} from "./workspace";
import { parseThreadCursor } from "./workspace-store";

export { AppConnector } from "./apps/connector";
export { OutsideAi } from "./outside/endpoint";
export { ChatRoom } from "./chat-room";
export { PasswordHasher } from "./passwords";
export { SearchIndex } from "./search-index";
export { Unfurler } from "./unfurl";
export { Workspace } from "./workspace";

const MAX_NAME_LENGTH = 48;
/** The alert for a room someone can't open, whether it's missing or they aren't in it. */
const ROOM_NOT_FOUND = "Room not found or inaccessible";
const INVOLVEMENT_REFUSED = "Notification level must be mentions, everything, nothing or invisible";

const json = (data: unknown, init?: ResponseInit) => Response.json(data, init);
const problem = (status: number, message: string) => json({ error: message }, { status });

/** Signs in with an email address and password, or with just a name when the body gives one. */
async function signIn(request: Request, env: Env): Promise<Response> {
  // Any JSON value parses, null and numbers included, so don't assume an object.
  const body: unknown = await jsonBodyOf(request);
  const fields = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  return "name" in fields ? signInGuest(fields.name, request, env) : signInWithPassword(fields, request, env);
}

/**
 * The sign-in: every attempt counts against its network's limit before anything is checked, and an
 * unknown email address costs a password check too, so the answer's timing doesn't say who has an
 * account. While Memberful is members only, only an administrator signs in with a password. Anyone else
 * whose password checks out goes on to connect their Memberful account, as 202 says, to come back to
 * `returnTo` signed in, until they have one connected, and hears 403 once they have.
 */
async function signInWithPassword({ emailAddress, password, returnTo }: Record<string, unknown>, request: Request, env: Env): Promise<Response> {
  // A blank password is refused before any lookup, and so is one longer than the form sends, which
  // nobody can have, or an email address longer than any account's, which the Workspace would otherwise
  // be sent whole.
  const given =
    typeof emailAddress === "string" &&
    emailAddress.length <= MAX_EMAIL_ADDRESS_LENGTH &&
    typeof password === "string" &&
    password !== "" &&
    !isPasswordTooLong(password);
  const ip = clientIpOf(request, env) ?? "unknown";
  const found = await workspace(env).beginSignIn(ip, given ? emailAddress : null);
  if (found === "limited") return problem(429, SIGN_IN_LIMITED);
  if (!given) return problem(401, SIGN_IN_REJECTED);

  const { matches, rehash } = await passwordHasher(env).verify(password, found?.passwordDigest ?? DUMMY_DIGEST);
  const token = newSessionToken();
  const digest = await tokenDigest(token, env.SESSION_SECRET);
  const client = clientOf(request, env);
  let user = found && matches ? await workspace(env).startSession(found.userId, found.passwordDigest, rehash, digest, client) : null;
  // Two sign-ins with the same password can arrive together while its digest is one from before
  // scrypt: the first keeps a new digest, and the second finds the one it checked gone. Its password
  // is checked against the digest kept now, which a reset meanwhile would have left unlike it.
  if (!user && found && matches && rehash !== null && given) {
    const kept = await workspace(env).passwordKept(emailAddress);
    if (kept && (await passwordHasher(env).verify(password, kept.passwordDigest)).matches) {
      user = await workspace(env).startSession(kept.userId, kept.passwordDigest, null, digest, client);
    }
  }
  if (typeof user === "string") {
    const connecting = found && (await connectionsFor(request, env, user, found.userId, found.passwordDigest, returnTo));
    return connecting ? connectionAnswer(connecting) : problem(403, signInNeededWith(user));
  }
  if (!user) return problem(401, SIGN_IN_REJECTED);
  return json({ user }, { status: 201, headers: { "Set-Cookie": sessionCookie(request, token) } });
}

/**
 * Signs someone in with just a name, as someone new every time, when EMBER_GUEST_SIGN_IN allows it,
 * unless Memberful is members only, or single sign-on the only way in, or the name is @ember's or an
 * agent's, or has a word Blocked words keeps out.
 */
async function signInGuest(given: unknown, request: Request, env: Env): Promise<Response> {
  if (!guestSignIn(env)) return problem(403, "Signing in with just a name is turned off");
  const name = typeof given === "string" ? given.trim() : "";
  if (!name || name.length > MAX_NAME_LENGTH) return problem(422, `Name must be 1 to ${MAX_NAME_LENGTH} characters`);
  if (isReservedName(name)) return problem(422, NAME_RESERVED);

  const token = newSessionToken();
  const user = await workspace(env).signInGuest(name, await tokenDigest(token, env.SESSION_SECRET), clientOf(request, env));
  if (user === "agent's name") return problem(422, agentsName(name));
  if (user === "blocked words") return problem(422, BLOCKED_WORDS_REFUSED);
  if (typeof user === "string") return problem(403, signInNeededWith(user));
  return json({ user }, { status: 201, headers: { "Set-Cookie": sessionCookie(request, token) } });
}

/**
 * What the app asks first: whether Ember is set up yet, who this browser is signed in as, the key
 * browsers subscribe to push notifications with, and the platform its notification setup help is for.
 */
async function bootstrap(request: Request, env: Env): Promise<Response> {
  const token = sessionToken(request);
  const deployedMemberful = deployedMemberfulOf(env);
  const [{ account, user, signInWithMemberful, signInWithSso, passwordResetCodes, turnstileSiteKey }, push] = await Promise.all([
    workspace(env).bootstrap(token ? await credentialsFor(token, request, env) : null, deployedMemberful?.site ?? null, deployedAddressOf(request)),
    webPush(env),
  ]);
  const body: Bootstrap = {
    setup: account ? "complete" : "pending",
    setupAccess: setupAccessOf(request, env),
    setupPlaceholders: setupPlaceholdersOf(env),
    guestSignIn: guestSignIn(env) && !(account && signsInElsewhereOnly(account)),
    signInWithMemberful,
    // The keys an administrator gives always have the API key, and the deployment's may lack it.
    memberfulCodes: signInWithMemberful && passwordResetCodes && (deployedMemberful === null || deployedMemberful.apiKey !== null),
    signInWithSso,
    // The deployment's keys take the place of any an administrator gave.
    turnstileSiteKey: turnstileKeysOf(env)?.siteKey ?? turnstileSiteKey,
    passwordResetCodes,
    account: account ?? ACCOUNT_BEFORE_SETUP,
    version: versionOf(env),
    vapidPublicKey: push.on ? push.keys.publicKey : null,
    platform: platformOf(request.headers.get("User-Agent")),
    ...(env.HOST && { host: env.HOST }),
    user,
  };
  const headers = new Headers({ "Cache-Control": "no-store" });
  // The app asks every time it loads, so sending the cookie again keeps it from expiring while it's in use.
  if (user && token) headers.set("Set-Cookie", sessionCookie(request, token));
  return json(body, { headers });
}

async function me(request: Request, env: Env): Promise<Response> {
  const token = sessionToken(request);
  const user = token ? await workspace(env).me(await credentialsFor(token, request, env)) : null;
  if (!token || !user) return problem(401, "Not signed in");
  // The app asks every time it loads, so sending the cookie again keeps it from expiring while it's in use.
  return json({ user }, { headers: { "Set-Cookie": sessionCookie(request, token) } });
}

/**
 * Workspace settings, which anyone signed in may see, read-only unless they're an administrator, with
 * the Memberful site whose members can sign in, and whether Ember hears its webhooks, and where
 * Turnstile's keys come from, the deployment's keys taking the place of any an administrator gave, and,
 * for administrators, the Cloudflare account Ember is deployed to. They hold the join code, which no
 * cache should keep, as the sidebar's invitation does.
 */
async function workspaceSettings(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const settings = credentials && (await workspace(env).workspaceSettings(credentials));
  if (!settings) return problem(401, "Not signed in");
  if (settings === "not set up") return problem(404, "Ember isn't set up yet");
  const deployment = {
    turnstile: turnstileOf(env, settings.turnstile),
    cloudflareAccountId: settings.canAdminister ? deployedAccountIdOf(env) : null,
  };
  return json({ ...withDeployedMemberful(env, settings), ...deployment } satisfies WorkspaceSettings, { headers: { "Cache-Control": "no-store" } });
}

/** Where Turnstile's keys come from: the deployment's secrets, which take the place of any others, or else `saved`, as the Workspace has those an administrator gave. */
const turnstileOf = (env: Env, saved: TurnstileSettings["turnstile"]): TurnstileSettings["turnstile"] => (turnstileKeysOf(env) ? "secret" : saved);

/**
 * Gives Ember a Turnstile widget's keys to check people with, as Set up Turnstile does once the widget's
 * check has passed in its dialog, after who's asking, as changing the workspace does, and once siteverify
 * takes that check's token with the secret key, which says the keys are one widget's, and that it checks
 * people here, answering where Ember's keys come from then. A key that can't be one, or that siteverify
 * refuses, is refused on its field.
 */
async function saveTurnstileKeys(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const administrator = credentials && (await workspace(env).canAdminister(credentials));
  if (!credentials || administrator === null) return problem(401, "Not signed in");
  if (!administrator) return problem(403, "Only administrators can change the workspace");
  const keys = parseTurnstileKeysChange(await jsonBodyOf(request));
  if ("error" in keys) return formAnswer(keys, 422);
  const refusal = await refusalOfTurnstileKeys(env, keys.secretKey, keys.turnstileToken, clientOf(request, env).ip);
  if (refusal) return formAnswer({ error: refusal.error, ...(refusal.field && { field: refusal.field }) }, refusal.status);
  return turnstileAnswer(env, await workspace(env).changeTurnstileKeys(credentials, { siteKey: keys.siteKey, secretKey: keys.secretKey }));
}

/** Takes away the Turnstile widget's keys Ember was given, as turning off the Turnstile card's switch does, answering where Ember's keys come from then. */
async function forgetTurnstileKeys(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  return turnstileAnswer(env, credentials && (await workspace(env).changeTurnstileKeys(credentials, null)));
}

/** The answer to changing Turnstile's keys: where Ember's keys come from then, or who can't. */
function turnstileAnswer(env: Env, changed: { saved: boolean } | "forbidden" | null): Response {
  if (!changed) return problem(401, "Not signed in");
  if (changed === "forbidden") return problem(403, "Only administrators can change the workspace");
  return json({ turnstile: turnstileOf(env, changed.saved ? "saved" : null) } satisfies TurnstileSettings, { headers: { "Cache-Control": "no-store" } });
}

/**
 * Sends the administrator asking a test email, as Admin's Email tab's Send me a test email does,
 * answering the address it went to, or why it wasn't sent, with the status the Workspace gives that.
 */
async function sendTestEmail(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const ember = workspace(env);
  const sent = credentials && (await ember.sendTestEmail(credentials, originFor(request, (await ember.account())?.customDomain ?? null)));
  if (!sent) return problem(401, "Not signed in");
  if (sent === "forbidden") return problem(403, "Only administrators can change the workspace");
  return "refusal" in sent ? problem(sent.status, sent.refusal) : json(sent satisfies SentTestEmail);
}

/**
 * Gives Ember a Resend API key to send email with, as Admin's Email tab does, once Resend takes it
 * (`checkResendApiKey`), after who's asking, as changing the workspace does, answering how Ember sends
 * email then.
 */
async function saveResendApiKey(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const administrator = credentials && (await workspace(env).canAdminister(credentials));
  if (!credentials || administrator === null) return problem(401, "Not signed in");
  if (!administrator) return problem(403, "Only administrators can change the workspace");
  const key = parseResendApiKey(await jsonBodyOf(request));
  if (typeof key === "string") return problem(422, key);
  const refusal = await checkResendApiKey(env, key.apiKey);
  if (refusal) return problem(refusal.status, refusal.refusal);
  return emailSettingsAnswer(await workspace(env).changeResendApiKey(credentials, key.apiKey));
}

/**
 * Lists the sending domains of Ember's active Resend API key, as Admin's Email tab asks, after who's
 * asking, as changing the workspace does.
 */
async function resendDomains(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const key = credentials && (await workspace(env).resendApiKeyForAdmin(credentials));
  if (!key) return problem(401, "Not signed in");
  if (key === "forbidden") return problem(403, "Only administrators can change the workspace");
  const apiKey = env.RESEND_API_KEY?.trim() || key.apiKey;
  if (apiKey === null) return problem(422, "No Resend API key is configured.");
  return resendDomainsAnswer(await listResendDomains(env, apiKey));
}

/**
 * Lists the sending domains of the Resend API key an administrator pasted into Admin's Email tab before
 * saving it, after who's asking, as saving one does.
 */
async function checkResendDomains(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const administrator = credentials && (await workspace(env).canAdminister(credentials));
  if (!credentials || administrator === null) return problem(401, "Not signed in");
  if (!administrator) return problem(403, "Only administrators can change the workspace");
  const key = parseResendApiKey(await jsonBodyOf(request));
  if (typeof key === "string") return problem(422, key);
  return resendDomainsAnswer(await listResendDomains(env, key.apiKey));
}

/** What listing Resend's domains answers: the account's domains, or why Resend refused it. */
function resendDomainsAnswer(result: ResendDomains | KeyRefusal): Response {
  if ("refusal" in result) return problem(result.status, result.refusal);
  return json(result satisfies ResendDomains, { headers: { "Cache-Control": "no-store" } });
}

/**
 * Checks whether a domain is onboarded to Cloudflare Email Sending, as Admin's Email tab asks once a
 * From address is typed there, after who's asking, as changing the workspace does.
 */
async function checkSendingDomain(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const administrator = credentials && (await workspace(env).canAdminister(credentials));
  if (administrator === null) return problem(401, "Not signed in");
  if (!administrator) return problem(403, "Only administrators can change the workspace");
  const check = parseSendingDomainCheck(await jsonBodyOf(request));
  if (typeof check === "string") return problem(422, check);
  return json({ onboarded: await isOnboardedToEmailSending(check.domain) } satisfies SendingDomainCheck, { headers: { "Cache-Control": "no-store" } });
}

/** Takes away the Resend API key Ember was given, as Admin's Email tab does when Cloudflare Email Service is chosen instead, answering how Ember sends email then. */
async function forgetResendApiKey(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  return emailSettingsAnswer(credentials && (await workspace(env).changeResendApiKey(credentials, null)));
}

/** The answer to changing how Ember sends email: how it does then, or who can't. */
function emailSettingsAnswer(email: EmailSettings | "forbidden" | null): Response {
  if (!email) return problem(401, "Not signed in");
  if (email === "forbidden") return problem(403, "Only administrators can change the workspace");
  return json(email satisfies EmailSettings, { headers: { "Cache-Control": "no-store" } });
}

/** Gives the join link a new code, as an administrator's Regenerate join link does, answering it. */
async function regenerateJoinCode(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const regenerated = credentials && (await workspace(env).regenerateJoinCode(credentials));
  if (!regenerated) return problem(401, "Not signed in");
  if (regenerated === "forbidden") return problem(403, "Only administrators can change the workspace");
  return json(regenerated satisfies NewJoinCode, { headers: { "Cache-Control": "no-store" } });
}

/**
 * Refuses `emailFrom` while Ember has an active Resend API key and `emailFrom`'s domain isn't verified in
 * that Resend account. Checks admin access via `resendApiKeyForAdmin` first so non-admins hear 401/403
 * without contacting Resend.
 */
async function emailFromRefusal(emailFrom: string | null | undefined, env: Env, credentials: Credentials): Promise<KeyRefusal | null> {
  if (typeof emailFrom !== "string") return null;
  const key = await workspace(env).resendApiKeyForAdmin(credentials);
  if (!key || key === "forbidden") return null;
  const apiKey = env.RESEND_API_KEY?.trim() || key.apiKey;
  if (apiKey === null) return null;
  const mailbox = mailboxOf(emailFrom);
  if (!mailbox) return null;
  const domain = mailbox.address.slice(mailbox.address.lastIndexOf("@") + 1).toLowerCase();
  const listed = await listResendDomains(env, apiKey);
  if ("refusal" in listed) return listed;
  if (listed.restricted) {
    return {
      status: 422,
      refusal: "This Resend API key only has Sending access. Switch it to Full access under API Keys in Resend, or paste a Full access key, so Ember can verify your sending domain.",
    };
  }
  if (!listed.domains.some((item) => item.name === domain && item.status === "verified")) {
    return {
      status: 422,
      refusal: `${domain} isn't verified in Resend. Verify it under Domains in Resend, or choose a verified domain.`,
    };
  }
  return null;
}

/**
 * Changes the workspace, as its settings save it. Someone who isn't an administrator hears so before
 * anything they sent is checked. Ember's address can only be the one the request came to, or a custom
 * domain or where a deploy puts Ember while it reaches Ember (`addressRefusal`), Memberful, or its
 * Members only, can only be turned on once Ember has Memberful's keys, single sign-on, or SSO only,
 * once a provider is set up (`ssoRefusal`), a From address while Resend is active must use a domain
 * verified in Resend (`emailFromRefusal`), and Email domain only with a domain to let in, while Ember
 * can send email. Turning any of them off always works.
 */
async function changeAccount(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const changes = parseAccountChanges(await jsonBodyOf(request));
  let refusal: KeyRefusal | null = null;
  if (typeof changes === "string") {
    refusal = { status: 422, refusal: changes };
  } else {
    const precheck =
      (await addressRefusal(changes.customDomain, request, env, credentials)) ??
      (await memberfulRefusal(changes.settings, env)) ??
      (await ssoRefusal(changes.settings, env));
    refusal = precheck ? { status: 422, refusal: precheck } : await emailFromRefusal(changes.emailFrom, env, credentials);
  }
  // Changes that are refused change nothing, but who's asking is still checked first.
  const account = await workspace(env).changeAccount(credentials, typeof changes === "string" || refusal ? {} : changes, urlOf(request).host);
  if (!account) return problem(401, "Not signed in");
  if (account === "forbidden") return problem(403, "Only administrators can change the workspace");
  if (account === "conflict") return problem(422, OPEN_WITH_MEMBERFUL);
  if (account === "sso conflict") return problem(422, OPEN_WITH_SSO);
  if (account === "no email domains") return problem(422, NO_EMAIL_DOMAINS);
  if (account === "no email") return problem(422, EMAIL_DOMAIN_NEEDS_EMAIL);
  return refusal ? problem(refusal.status, refusal.refusal) : json({ account });
}

/**
 * Checks what a domain Ember moved away from reaches, as Workspace settings' Check asks, after who's
 * asking, as changing the workspace does: this Ember, something else, or nothing yet. One that no longer
 * reaches Ember is forgotten.
 */
async function checkCustomDomain(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const ember = workspace(env);
  const administrator = credentials && (await ember.canAdminister(credentials));
  if (administrator === null) return problem(401, "Not signed in");
  if (!administrator) return problem(403, "Only administrators can change the workspace");
  const check = parseCustomDomainCheck(await jsonBodyOf(request));
  if (typeof check === "string") return problem(422, check);
  const reaches = await reachOf(request, env, check.domain);
  if (reaches !== "ember") await ember.forgetOtherAddress(check.domain);
  return json({ reaches } satisfies CustomDomainCheck, { headers: { "Cache-Control": "no-store" } });
}

/**
 * Looks up where the DNS of a domain an administrator is making Ember's address is, as Workspace
 * settings' Set up asks for its steps, after who's asking, as checking one does.
 */
async function lookUpCustomDomain(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const administrator = credentials && (await workspace(env).canAdminister(credentials));
  if (administrator === null) return problem(401, "Not signed in");
  if (!administrator) return problem(403, "Only administrators can change the workspace");
  const lookup = parseCustomDomainCheck(await jsonBodyOf(request));
  if (typeof lookup === "string") return problem(422, lookup);
  return json((await lookUpDns(lookup.domain)) satisfies CustomDomainLookup, { headers: { "Cache-Control": "no-store" } });
}

/**
 * The release this Ember is, and the newest one GitHub names, for an administrator, as General settings
 * says, telling them when a newer one is out: as GitHub last said, or `afresh`, as opening Admin asks.
 */
async function release(request: Request, env: Env, afresh: boolean): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const administrator = credentials && (await workspace(env).canAdminister(credentials));
  if (administrator === null) return problem(401, "Not signed in");
  if (!administrator) return problem(403, "Only administrators can change the workspace");
  return json((await releaseCheck(env, afresh)) satisfies ReleaseCheck, { headers: { "Cache-Control": "no-store" } });
}

/** The workspace's custom CSS, for the Custom CSS page, which only administrators can open. */
async function customStyles(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const styles = credentials && (await workspace(env).customStyles(credentials));
  if (!styles) return problem(401, "Not signed in");
  if (styles === "forbidden") return problem(403, "Only administrators can change the workspace");
  return json(styles satisfies CustomStyles);
}

/**
 * Saves the workspace's custom CSS, as the Custom CSS page does, answering the workspace as it is then.
 * Someone who isn't an administrator hears so before anything they sent is checked.
 */
async function changeCustomStyles(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const change = parseCustomStyles(await jsonBodyOf(request));
  // A change that doesn't parse changes nothing, but who's asking is still checked first.
  const account = await workspace(env).changeCustomStyles(credentials, typeof change === "string" ? undefined : change.customStyles);
  if (!account) return problem(401, "Not signed in");
  if (account === "forbidden") return problem(403, "Only administrators can change the workspace");
  return typeof change === "string" ? problem(422, change) : json({ account });
}

/**
 * Gives the workspace the logo the form brings, answering the account then. Who's asking is checked
 * before the logo is read, and again as it's given to the workspace.
 */
async function changeLogo(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const administrator = await workspace(env).canAdminister(credentials);
  if (administrator === null) return problem(401, "Not signed in");
  if (!administrator) return problem(403, "Only administrators can change the workspace");
  if (!env.FILES) return problem(503, NO_STORAGE);
  const form = await pictureFormOf(request, LOGO_TOO_LARGE);
  if (!(form instanceof FormData)) return problem(form.status, form.error);
  const logo = await storeLogo(env, env.FILES, form);
  if ("error" in logo) return problem(logo.status, logo.error);
  return logoChanged(await workspace(env).changeLogo(credentials, logo));
}

/** Takes the workspace's logo away, answering the account then. */
async function removeLogo(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  return logoChanged(credentials && (await workspace(env).changeLogo(credentials, null)));
}

/** What a change to the workspace's logo answers: the account as it is then, or why it was refused. */
function logoChanged(account: Account | "forbidden" | null): Response {
  if (!account) return problem(401, "Not signed in");
  if (account === "forbidden") return problem(403, "Only administrators can change the workspace");
  return json({ account });
}

/**
 * Makes someone an administrator or a member, as the crown on workspace settings does, answering them as
 * the people directory then lists them. Someone who isn't an administrator hears so first, then anyone
 * who isn't active isn't found, before what was sent is checked. Unlike there, nobody can change their
 * own role or a bot's.
 */
async function changeRole(request: Request, env: Env, userId: UserId): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const change = parseRoleChange(await jsonBodyOf(request));
  // A change that doesn't parse changes nothing, but who's asking and whom it's for are still checked first.
  const person = await workspace(env).changeRole(credentials, userId, change?.role ?? null);
  if (!person) return problem(401, "Not signed in");
  if (person === "forbidden") return problem(403, "Only administrators can change people's roles");
  if (person === "not found") return problem(404, "Not found");
  if (!change) return problem(400, "Expected a role");
  if (person === "own role") return problem(403, "Administrators can't change their own role");
  if (person === "bot") return problem(403, "Bots' roles can't be changed");
  return json({ user: person } satisfies ChangedPerson);
}

/**
 * Removes someone from the workspace, as Delete on workspace settings does, answering them as the people
 * directory then lists them. Someone who isn't an administrator hears so first, then anyone who isn't
 * active isn't found. Unlike there, nobody can remove themselves.
 */
async function removePerson(request: Request, env: Env, userId: UserId): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const person = credentials && (await workspace(env).removePerson(credentials, userId));
  if (!person) return problem(401, "Not signed in");
  if (person === "forbidden") return problem(403, "Only administrators can remove people");
  if (person === "not found") return problem(404, "Not found");
  if (person === "yourself") return problem(403, "Administrators can't remove themselves");
  return json({ user: person } satisfies ChangedPerson);
}

/**
 * What a ban that can't block an IP address someone signed in from answers, or one that would block the
 * administrator's own.
 */
const BAN_PROBLEMS: Record<BanProblem | "your address", string> = {
  invalid: "They signed in from an IP address that isn't valid, which a ban can't block",
  internal: "They signed in from a private or internal IP address, which a ban can't block",
  "your address": "They signed in from your IP address, which a ban would block for you too",
};

/**
 * Bans someone, as Ban on their page does, answering them as the people directory then lists them.
 * Someone who isn't an administrator hears so first, then an id nobody has isn't found, whatever their
 * status. Unlike there, nobody can ban themselves, or the address they're using.
 */
async function banPerson(request: Request, env: Env, userId: UserId): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const person = credentials && (await workspace(env).banPerson(credentials, userId));
  if (!person) return problem(401, "Not signed in");
  if (person === "forbidden") return problem(403, "Only administrators can ban people");
  if (person === "not found") return problem(404, "Not found");
  if (person === "yourself") return problem(403, "Administrators can't ban themselves");
  if (typeof person === "string") return problem(422, BAN_PROBLEMS[person]);
  return json({ user: person } satisfies ChangedPerson);
}

/** Blocks someone, as Block on their page and in their messages' More actions does, answering whom you've blocked now. */
async function block(request: Request, env: Env, userId: UserId): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const blocked = credentials && (await workspace(env).block(credentials, userId));
  if (!blocked) return problem(401, "Not signed in");
  if (blocked === "not found") return problem(404, "Not found");
  if (blocked === "yourself") return problem(422, "You can't block yourself");
  return json(blocked satisfies ChangedBlocks);
}

/**
 * Reports a message, as Report message in its More actions does, answering 204 once the administrators
 * have the report, or had one of it from you already. Only someone in its room can, of someone else's.
 */
async function reportMessage(request: Request, env: Env, roomId: RoomId, messageId: string): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const report = parseNewReport(await jsonBodyOf(request));
  if ("error" in report) return problem(422, report.error);
  const reported = await workspace(env).reportMessage(credentials, roomId, messageId, report);
  if (!reported) return problem(401, "Not signed in");
  if (reported === "not found") return problem(404, "Not found");
  if (reported === "yours") return problem(422, "You can't report your own message");
  return new Response(null, { status: 204 });
}

/** Reports someone, as Report on their page does, for their name, picture, bio or website, answering as `reportMessage` does. */
async function reportPerson(request: Request, env: Env, userId: UserId): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const report = parseNewReport(await jsonBodyOf(request));
  if ("error" in report) return problem(422, report.error);
  const reported = await workspace(env).reportPerson(credentials, userId, report);
  if (!reported) return problem(401, "Not signed in");
  if (reported === "not found") return problem(404, "Not found");
  if (reported === "yourself") return problem(422, "You can't report yourself");
  return new Response(null, { status: 204 });
}

/** The reports an administrator sees, as Membership's Reports list shows them. */
async function listReports(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const reports = credentials && (await workspace(env).listReports(credentials));
  if (!reports) return problem(401, "Not signed in");
  if (reports === "forbidden") return problem(403, "Only administrators can see reports");
  return json(reports satisfies Reports, { headers: { "Cache-Control": "no-store" } });
}

/**
 * Handles a report, as the Reports list's Delete message, Remove, Ban and Dismiss do, answering the
 * reports it closed. Removing and banning answer as Remove and Ban do when they can't, and a report
 * another administrator has handled answers 409.
 */
async function handleReport(request: Request, env: Env, reportId: string): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const handling = parseReportHandling(await jsonBodyOf(request));
  if (!handling) return problem(422, "Delete the message, remove or ban whoever it reports, or dismiss the report");
  const handled = await workspace(env).handleReport(credentials, reportId, handling.outcome);
  if (!handled) return problem(401, "Not signed in");
  if (handled === "forbidden") return problem(403, "Only administrators can handle reports");
  if (handled === "not found") return problem(404, "Not found");
  if (handled === "handled") return problem(409, "Another administrator has handled that report");
  if (handled === "invalid") return problem(422, "Only a message's report can delete it");
  if (handled === "unremovable") return problem(422, handling.outcome === "removed" ? "They can't be removed" : "They can't be banned");
  if (handled === "yourself") return problem(403, "Administrators can't remove or ban themselves");
  if (typeof handled === "string") return problem(422, BAN_PROBLEMS[handled]);
  return json(handled satisfies HandledReports);
}

/** Unblocks someone, as Unblock on their page and in Blocked people on your profile does, answering as `block` does. */
async function unblock(request: Request, env: Env, userId: UserId): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const unblocked = credentials && (await workspace(env).unblock(credentials, userId));
  return unblocked ? json(unblocked satisfies ChangedBlocks) : problem(401, "Not signed in");
}

/** Lifts someone's ban, as Remove ban on their page does, answering them as `banPerson` does. */
async function unbanPerson(request: Request, env: Env, userId: UserId): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const person = credentials && (await workspace(env).unbanPerson(credentials, userId));
  if (!person) return problem(401, "Not signed in");
  if (person === "forbidden") return problem(403, "Only administrators can lift bans");
  if (person === "not found") return problem(404, "Not found");
  return json({ user: person } satisfies ChangedPerson);
}

/**
 * Your profile as its page shows it, with a new sign-in link for you, as each of Campfire's profile
 * pages has (users/profiles/_transfer.html.erb), and where you stand with Memberful, at `site`, the one
 * Ember has the keys of, if it has any, and with the single sign-on provider, if one is set up. No cache
 * should keep it, since it holds your email address and the link.
 */
async function profileAnswer({ transfer, profile, elsewhere }: YourProfile, env: Env, site: string | null): Promise<Response> {
  const [transferId, provider] = await Promise.all([newTransferId(transfer, env.SESSION_SECRET), elsewhere && workspace(env).ssoProvider()]);
  // The keys an administrator gives always have the API key, and the deployment's may lack it, as for the sign-in page's code.
  const deployedMemberful = deployedMemberfulOf(env);
  const memberful = memberfulStatusOf(elsewhere, site, deployedMemberful === null || deployedMemberful.apiKey !== null);
  const answer = { ...profile, memberful, sso: ssoStatusOf(elsewhere, provider ?? null) };
  return json({ profile: answer, transferId } satisfies ProfileAnswer, { headers: { "Cache-Control": "no-store" } });
}

/** The account you've connected at `issuer`, named as it was described, if you have. */
function connectedAt(elsewhere: NonNullable<YourProfile["elsewhere"]>, issuer: string): MemberfulAccount | null {
  const account = elsewhere.accounts.find((account) => account.issuer === issuer);
  return account ? { name: account.name, emailAddress: account.emailAddress } : null;
}

/**
 * Where you stand with Memberful, for your profile: the account you've connected at `site`, named as
 * Memberful described it, or none yet while Memberful is members only, which your profile offers to
 * connect, with a code Ember emails while it can and has the site's API key, as `apiKey` says. Null
 * when there's nothing to show: without the site, for a guest, or while Memberful isn't members only
 * and you haven't connected one.
 */
function memberfulStatusOf(elsewhere: YourProfile["elsewhere"], site: string | null, apiKey: boolean): MemberfulStatus | null {
  if (!elsewhere || site === null) return null;
  const { membersOnly, memberfulCodes } = elsewhere;
  const connected = connectedAt(elsewhere, site);
  if (!connected && !membersOnly) return null;
  return connected || !memberfulCodes || !apiKey ? { membersOnly, connected } : { membersOnly, connected, codes: true };
}

/**
 * Where you stand with the single sign-on provider, for your profile, as with Memberful
 * (`memberfulStatusOf`): the account you've connected there, or none yet while it's the only way in.
 */
function ssoStatusOf(elsewhere: YourProfile["elsewhere"], provider: SsoProvider | null): SsoStatus | null {
  if (!elsewhere || provider === null) return null;
  const { ssoOnly } = elsewhere;
  const connected = connectedAt(elsewhere, provider.issuer);
  return connected || ssoOnly ? { name: provider.name, ssoOnly, connected } : null;
}

/** Your profile, for its page. */
async function profile(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const [yours, site] = await Promise.all([workspace(env).profile(credentials), memberfulSiteFor(env)]);
  return yours ? profileAnswer(yours, env, site) : problem(401, "Not signed in");
}

/**
 * Saves your profile, as its form does, answering it as it is then. Who's asking is checked before a new
 * password is hashed, and a blank one keeps the password they have, while one shorter than first run
 * takes is refused (422). An email address someone else has is refused. Changing your email address or
 * password, while you have one, takes your current password too, so that holding your session isn't
 * enough to take your account: it's checked as sign-in checks a password, counting against the same
 * limit (429), and refused (422) when it's missing or wrong. Someone without a password whom Memberful
 * signs in, as it does while Ember has the keys to the site they're linked at, or single sign-on does,
 * while they're linked at the provider set up, is refused a first one (422), for the same reason: it
 * would be a way in that holding their session was enough to make. A new password ends your other sessions, keeping this browser's push subscription at
 * `pushSubscriptionEndpoint` and forgetting the rest.
 */
async function changeProfile(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials || !(await workspace(env).authenticate(credentials))) return problem(401, "Not signed in");
  const changes = parseProfileChanges(await jsonBodyOf(request));
  if (typeof changes === "string") return problem(422, changes);
  const { password, currentPassword, pushSubscriptionEndpoint, ...rest } = changes;
  const memberfulSite = await memberfulSiteFor(env);
  const check = await workspace(env).profileCheck(credentials, clientIpOf(request, env) ?? "unknown", rest.emailAddress, Boolean(password), memberfulSite);
  if (!check) return problem(401, "Not signed in");
  if (check === "limited") return problem(429, SIGN_IN_LIMITED);
  if (check === "memberful") return problem(422, PASSWORD_WITH_MEMBERFUL);
  if (check === "sso") return problem(422, PASSWORD_WITH_SSO);
  const checked = check.passwordDigest;
  if (checked !== null) {
    if (!currentPassword) return problem(422, CURRENT_PASSWORD_NEEDED);
    // One longer than the form takes is nobody's, as at sign-in.
    if (isPasswordTooLong(currentPassword) || !(await passwordHasher(env).verify(currentPassword, checked)).matches) return problem(422, CURRENT_PASSWORD_WRONG);
  }
  const passwordDigest = password ? await passwordHasher(env).hash(password) : null;
  const yours = await workspace(env).changeProfile(credentials, rest, passwordDigest, checked, pushSubscriptionEndpoint || null, memberfulSite);
  if (!yours) return problem(401, "Not signed in");
  if (yours === "memberful") return problem(422, PASSWORD_WITH_MEMBERFUL);
  if (yours === "sso") return problem(422, PASSWORD_WITH_SSO);
  if (yours === "email address taken") return problem(422, "That email address has an account already");
  if (yours === "name reserved") return problem(422, NAME_RESERVED);
  if (yours === "agent's name") return problem(422, agentsName(rest.name!));
  if (yours === "blocked words") return problem(422, BLOCKED_WORDS_REFUSED);
  if (yours === "username taken") return problem(422, USERNAME_TAKEN);
  if (yours === "password needed") return problem(422, currentPassword ? CURRENT_PASSWORD_WRONG : CURRENT_PASSWORD_NEEDED);
  return profileAnswer(yours, env, memberfulSite);
}

/**
 * Delete my account, on your profile: once you've said you mean it, with your password while you have
 * one, which checking counts against sign-in's limit, or else by typing your name, deletes your account,
 * as `Workspace.deleteAccount` does, and signs this browser out. 401 without a valid session; 409 for the
 * only administrator; 422 without your password, or your name, or with one that isn't yours; and 429
 * past sign-in's limit.
 */
async function deleteAccount(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const deletion = parseAccountDeletion(await jsonBodyOf(request));
  if (typeof deletion === "string") return problem(422, deletion);
  const { currentPassword, name } = deletion;
  const check = await workspace(env).accountDeletionCheck(credentials, clientIpOf(request, env) ?? "unknown");
  if (!check) return problem(401, "Not signed in");
  if (check === "limited") return problem(429, SIGN_IN_LIMITED);
  if (check === "only administrator") return problem(409, ONLY_ADMINISTRATOR);
  if (check.passwordDigest !== null) {
    if (!currentPassword) return problem(422, DELETION_PASSWORD_NEEDED);
    // One longer than the form takes is nobody's, as at sign-in.
    if (isPasswordTooLong(currentPassword) || !(await passwordHasher(env).verify(currentPassword, check.passwordDigest)).matches) return problem(422, CURRENT_PASSWORD_WRONG);
  }
  const deleted = await workspace(env).deleteAccount(credentials, check.passwordDigest, name);
  if (!deleted) return problem(401, "Not signed in");
  if (deleted === "password needed") return problem(422, currentPassword ? CURRENT_PASSWORD_WRONG : DELETION_PASSWORD_NEEDED);
  if (deleted === "name needed") return problem(422, DELETION_NAME_NEEDED);
  if (deleted === "only administrator") return problem(409, ONLY_ADMINISTRATOR);
  return new Response(null, { status: 204, headers: { "Set-Cookie": expiredSessionCookie(request) } });
}

/**
 * What connecting an account elsewhere from your profile, and disconnecting it, goes by: Memberful, at
 * the site Ember has the keys of, or the single sign-on provider, what each is called, and what's said
 * when it doesn't work.
 */
interface ConnectingElsewhere {
  via: SignInElsewhere;
  name: string;
  /** Where accounts there are linked from, or null while there's nowhere to connect one. */
  issuerOf: (env: Env) => Promise<string | null>;
  connectionFor: typeof memberfulConnectionFor | typeof ssoConnectionFor;
  unavailable: string;
  unneeded: string;
  passwordNeeded: string;
  /** Why it's refused to someone without a password whom the other way signs in. */
  signsInOtherwise: string;
  notConnected: string;
  disconnectPasswordNeeded: string;
  disconnectWithoutPassword: string;
  disconnectWithoutEmail: string;
}

const CONNECTING_MEMBERFUL: ConnectingElsewhere = {
  via: "memberful",
  name: "Memberful",
  issuerOf: memberfulSiteFor,
  connectionFor: memberfulConnectionFor,
  unavailable: MEMBERFUL_SIGN_IN_PROBLEMS.unavailable,
  unneeded: MEMBERFUL_SIGN_IN_PROBLEMS.unneeded,
  passwordNeeded: MEMBERFUL_PASSWORD_NEEDED,
  signsInOtherwise: MEMBERFUL_WITH_SSO,
  notConnected: MEMBERFUL_NOT_CONNECTED,
  disconnectPasswordNeeded: MEMBERFUL_DISCONNECT_PASSWORD_NEEDED,
  disconnectWithoutPassword: MEMBERFUL_DISCONNECT_WITHOUT_PASSWORD,
  disconnectWithoutEmail: MEMBERFUL_DISCONNECT_WITHOUT_EMAIL,
};

const CONNECTING_SSO: ConnectingElsewhere = {
  via: "sso",
  name: "single sign-on",
  issuerOf: async (env) => (await workspace(env).ssoProvider())?.issuer ?? null,
  connectionFor: ssoConnectionFor,
  unavailable: SSO_SIGN_IN_PROBLEMS.unavailable,
  unneeded: SSO_SIGN_IN_PROBLEMS.unneeded,
  passwordNeeded: SSO_PASSWORD_NEEDED,
  signsInOtherwise: SSO_WITH_MEMBERFUL,
  notConnected: SSO_NOT_CONNECTED,
  disconnectPasswordNeeded: SSO_DISCONNECT_PASSWORD_NEEDED,
  disconnectWithoutPassword: SSO_DISCONNECT_WITHOUT_PASSWORD,
  disconnectWithoutEmail: SSO_DISCONNECT_WITHOUT_EMAIL,
};

/**
 * Connect Memberful, or single sign-on, on your profile: once your password checks out, while you have
 * one, so that holding your session isn't enough to add a way into your account, as for changing your
 * email address or password, answers where to sign in there to connect your account there to yours,
 * with the cookie that keeps the state it goes with, to come back to your profile. 401 without a valid
 * session; 403 while it isn't the only way in, or there's nowhere to connect one (Ember lacks
 * Memberful's keys, or no provider is set up), to a guest, or to someone without a password whom the
 * other way signs in, which holding their session would be enough to add a way in to; 409 once you've
 * connected one; 422 without your password, or with one that isn't yours; and 429 past sign-in's limit,
 * which checking the password counts against.
 */
async function connectElsewhere(request: Request, env: Env, elsewhere: ConnectingElsewhere): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const issuer = await elsewhere.issuerOf(env);
  if (!issuer) return problem(403, elsewhere.unavailable);
  const body: unknown = await jsonBodyOf(request);
  const { currentPassword } = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const check = await connectorOf(request, env, elsewhere, credentials, issuer, currentPassword);
  if (check instanceof Response) return check;
  const connecting = await elsewhere.connectionFor(request, env, check.userId, check.passwordDigest, PROFILE_PATH);
  // Something changed meanwhile: their password, the setting, or what they've connected.
  return connecting ? connectionAnswer({ connection: connecting.connection, cookies: connecting.cookie === null ? [] : [connecting.cookie] }) : problem(409, `Connecting ${elsewhere.name} didn't start. Try again.`);
}

/**
 * Who `credentials` signs in, connecting an account at `issuer` from their profile, as connecting one
 * checks first (`Workspace.connectionCheck`), once `currentPassword` checks out against their password,
 * while they have one: whose account it is, and their password's digest, or "" without one. Or the answer
 * that says why not.
 */
async function connectorOf(request: Request, env: Env, elsewhere: ConnectingElsewhere, credentials: Credentials, issuer: string, currentPassword: unknown) {
  const check = await workspace(env).connectionCheck(elsewhere.via, credentials, clientIpOf(request, env) ?? "unknown", issuer, await memberfulSiteFor(env));
  if (!check) return problem(401, "Not signed in");
  if (check === "limited") return problem(429, SIGN_IN_LIMITED);
  if (check === "unneeded") return problem(403, elsewhere.unneeded);
  if (check === "forbidden") return problem(403, `Guests can't connect ${elsewhere.name}`);
  if (check === "otherwise") return problem(403, elsewhere.signsInOtherwise);
  if (check === "connected") return problem(409, `You've connected ${elsewhere.name} already`);
  if (check.passwordDigest !== "") {
    if (typeof currentPassword !== "string" || !currentPassword) return problem(422, elsewhere.passwordNeeded);
    // One longer than the form takes is nobody's, as at sign-in.
    if (isPasswordTooLong(currentPassword) || !(await passwordHasher(env).verify(currentPassword, check.passwordDigest)).matches) return problem(422, CURRENT_PASSWORD_WRONG);
  }
  return check;
}

/**
 * Connect Memberful on your profile with a code, while it offers one (`MemberfulStatus.codes`): once your
 * password checks out, while you have one, as connecting on Memberful's page takes it, emails a code to
 * the address your Memberful account has, once the Memberful site finds a member with it, which connects
 * that account to yours (`connectMemberfulWithCode`), answering 202 before Memberful is asked, whether or
 * not it has one. It answers as Connect Memberful does to anyone who can't connect one, 403 while Ember
 * lacks the custom app's API key, 422 without an address, 503 while Ember can't send email, and 429 once
 * the network has asked for as many codes as it may in an hour.
 */
async function askForMemberfulConnectionCode(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const api = await memberfulApiFor(env);
  if (!api) return problem(403, (await memberfulSiteFor(env)) ? MEMBERFUL_CONNECTION_CODES_OFF : MEMBERFUL_SIGN_IN_PROBLEMS.unavailable);
  const asked = parseMemberfulConnectionCodeRequest(await jsonBodyOf(request));
  if (typeof asked === "string") return problem(422, asked);
  const check = await connectorOf(request, env, CONNECTING_MEMBERFUL, credentials, api.site, asked.currentPassword);
  if (check instanceof Response) return check;
  const connecting = { userId: check.userId, passwordDigest: check.passwordDigest };
  const code = await newMemberfulConnectionCode(env);
  const outcome = await workspace(env).askForMemberfulConnectionCode(
    connecting,
    clientOf(request, env).ip ?? "unknown",
    asked.emailAddress.trim(),
    code,
    api,
    urlOf(request).origin,
  );
  if (outcome === "unsendable") return problem(503, CANT_EMAIL_CODES);
  if (outcome === "unneeded") return problem(403, MEMBERFUL_SIGN_IN_PROBLEMS.unneeded);
  if (outcome === "limited") return problem(429, PASSWORD_RESETS_LIMITED);
  return json({}, { status: 202 });
}

/**
 * Connects your account on your profile to the member of the Memberful site who has the address
 * `emailAddress`, with the code Ember emailed it for you (`askForMemberfulConnectionCode`), spending it,
 * and answers your profile then, keeping you signed in, as connecting on Memberful's page does once
 * Memberful sends the browser back. A code that doesn't work answers 422, as does a right one once
 * Memberful has no member with the address, 503 while Memberful can't be asked, which leaves the code
 * working, 429 past sign-in's limit, which each try counts against, and 403 with why connecting refuses
 * it: the Memberful account is someone else's here, you've connected another, it has no active
 * membership, or Memberful stopped being members only.
 */
async function connectMemberfulWithCode(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const given = parseMemberfulCodeSignIn(await jsonBodyOf(request));
  if ("error" in given) return problem(given.field ? 422 : 400, given.error);
  const api = await memberfulApiFor(env);
  if (!api) return problem(403, (await memberfulSiteFor(env)) ? MEMBERFUL_CONNECTION_CODES_OFF : MEMBERFUL_SIGN_IN_PROBLEMS.unavailable);
  const client = clientOf(request, env);
  const codeDigest = await memberfulConnectionCodeDigest(given.code, env);
  const outcome = await workspace(env).connectMemberfulWithCode(credentials, client.ip ?? "unknown", given.emailAddress.trim(), codeDigest, api, client);
  if (!outcome) return problem(401, "Not signed in");
  if (outcome === "limited") return problem(429, SIGN_IN_LIMITED);
  if (outcome === "wrong") return problem(422, PASSWORD_RESET_CODE_WRONG);
  if (outcome === "nobody") return problem(422, MEMBERFUL_CONNECTION_NO_MEMBER);
  if (outcome === "unchecked") return problem(503, MEMBERFUL_CODE_UNCHECKED);
  if (typeof outcome === "string") return problem(403, MEMBERFUL_SIGN_IN_PROBLEMS[outcome]);
  return profileAnswer(outcome, env, api.site);
}

/**
 * Disconnect Memberful, or single sign-on, on your profile: once your password checks out, so that
 * holding your session isn't enough to change how you sign in, as for connecting one, unlinks your
 * account from the one there, ends your other sessions and forgets their browsers' push subscriptions,
 * as a new password does, keeping this browser's at `pushSubscriptionEndpoint`, and answers your profile
 * as it is then. 401 without a valid session; 403 to a guest, or while there's nowhere to connect one;
 * 404 while you haven't connected one; 422 while you have no password, or no email address, to sign in
 * with once it's disconnected, or without your password, or with one that isn't yours; 429 past
 * sign-in's limit, which checking the password counts against; and 409 when your password, email
 * address or connection changed meanwhile.
 */
async function disconnectElsewhere(request: Request, env: Env, elsewhere: ConnectingElsewhere): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const issuer = await elsewhere.issuerOf(env);
  if (!issuer) return problem(403, elsewhere.unavailable);
  const disconnection = parseMemberfulDisconnection(await jsonBodyOf(request));
  if (typeof disconnection === "string") return problem(422, disconnection);
  const { currentPassword, pushSubscriptionEndpoint } = disconnection;
  const check = await workspace(env).disconnectionCheck(credentials, clientIpOf(request, env) ?? "unknown", issuer);
  if (!check) return problem(401, "Not signed in");
  if (check === "limited") return problem(429, SIGN_IN_LIMITED);
  if (check === "forbidden") return problem(403, `Guests can't disconnect ${elsewhere.name}`);
  if (check === "not connected") return problem(404, elsewhere.notConnected);
  if (check === "no password") return problem(422, elsewhere.disconnectWithoutPassword);
  if (check === "no email address") return problem(422, elsewhere.disconnectWithoutEmail);
  if (!currentPassword) return problem(422, elsewhere.disconnectPasswordNeeded);
  // One longer than the form takes is nobody's, as at sign-in.
  if (isPasswordTooLong(currentPassword) || !(await passwordHasher(env).verify(currentPassword, check.passwordDigest)).matches) return problem(422, CURRENT_PASSWORD_WRONG);
  const yours = await workspace(env).disconnectElsewhere(credentials, issuer, check.passwordDigest, pushSubscriptionEndpoint || null);
  if (!yours) return problem(401, "Not signed in");
  // Something changed meanwhile: their password, or what they've connected.
  if (yours === "refused") return problem(409, `Disconnecting ${elsewhere.name} didn't work. Try again.`);
  return profileAnswer(yours, env, await memberfulSiteFor(env));
}

const connectMemberful = (request: Request, env: Env) => connectElsewhere(request, env, CONNECTING_MEMBERFUL);
const disconnectMemberful = (request: Request, env: Env) => disconnectElsewhere(request, env, CONNECTING_MEMBERFUL);
const connectSso = (request: Request, env: Env) => connectElsewhere(request, env, CONNECTING_SSO);
const disconnectSso = (request: Request, env: Env) => disconnectElsewhere(request, env, CONNECTING_SSO);

/**
 * Sends the browser on to sign in at the Memberful site, or the single sign-on provider, to connect an
 * account there, with the cookie that keeps the state it goes with, or on to Ember's custom domain to
 * connect from there, which no cache should keep.
 */
function connectionAnswer({ connection, cookies }: { connection: ElsewhereConnection; cookies: string[] }): Response {
  const answer = json(connection, { status: 202, headers: { "Cache-Control": "no-store" } });
  for (const cookie of cookies) answer.headers.append("Set-Cookie", cookie);
  return answer;
}

/**
 * Starts connecting the account of `userId`, whose password checked out against `passwordDigest`, by
 * `way`, as signing in with a password does while people sign in only elsewhere: at Memberful, at the
 * provider, or at both while either signs people in, when whichever starts is offered. Null when none does.
 */
async function connectionsFor(request: Request, env: Env, way: OnlyWay, userId: UserId, passwordDigest: string, returnTo: unknown) {
  const [memberful, sso] = await Promise.all([
    way === "sso" ? null : memberfulConnectionFor(request, env, userId, passwordDigest, returnTo),
    way === "memberful" ? null : ssoConnectionFor(request, env, userId, passwordDigest, returnTo),
  ]);
  if (!memberful && !sso) return null;
  const connection = { ...memberful?.connection, ...sso?.connection } as ElsewhereConnection;
  return { connection, cookies: [memberful?.cookie, sso?.cookie].filter((cookie): cookie is string => typeof cookie === "string") };
}

/**
 * Gives you the avatar the form brings, answering your profile then. Who's asking is checked before the
 * picture is read, and again as it's given to them.
 */
async function changeAvatar(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials || !(await workspace(env).authenticate(credentials))) return problem(401, "Not signed in");
  if (!env.FILES) return problem(503, NO_STORAGE);
  const form = await pictureFormOf(request);
  if (!(form instanceof FormData)) return problem(form.status, form.error);
  const avatar = await storeAvatar(env, env.FILES, form);
  if ("error" in avatar) return problem(avatar.status, avatar.error);
  const yours = await workspace(env).changeAvatar(credentials, avatar);
  return yours ? profileAnswer(yours, env, await memberfulSiteFor(env)) : problem(401, "Not signed in");
}

/** Takes your avatar away, answering your profile then. */
async function removeAvatar(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const yours = credentials && (await workspace(env).changeAvatar(credentials, null));
  return yours ? profileAnswer(yours, env, await memberfulSiteFor(env)) : problem(401, "Not signed in");
}

/**
 * Signs this browser out. Its session's sockets close in every room its person is in, so its other tabs
 * go to sign in at once. The rooms close them once this has answered, so a room that can't be reached
 * doesn't keep anyone signed in. The app sends the endpoint of the push subscription it ended first, if
 * there was one, and the person's subscriptions with it go too.
 */
async function endSession(request: Request, env: Env): Promise<Response> {
  await signOut(request, env, signOutEndpointOf(await jsonBodyOf(request)));
  return new Response(null, { status: 204, headers: { "Set-Cookie": expiredSessionCookie(request) } });
}

/**
 * The signed-in person's sidebar: the rooms they're in, and the welcome card's invitation if they're an
 * administrator in its room who hasn't dismissed it. It can hold the join code, which no cache should
 * keep, not even the browser's, where it would outlast signing out. So the app keeps its own copy, and
 * sends its ETag to ask whether it's current.
 */
async function sidebar(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const sidebar = credentials && (await workspace(env).sidebar(credentials));
  return sidebar ? jsonWithETag(request, sidebar satisfies Sidebar, { "Cache-Control": "no-store" }) : problem(401, "Not signed in");
}

/** Dismisses the welcome card for the signed-in person, for good, as its × does, answering 204. The can't be dismissed. */
async function dismissInvitation(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const dismissed = credentials !== null && (await workspace(env).dismissInvitation(credentials));
  return dismissed ? new Response(null, { status: 204 }) : problem(401, "Not signed in");
}

/**
 * Stops an invitation into room `roomId`'s huddle ringing in every tab of the signed-in person's, as
 * joining from it or declining it in one of them does, answering 204. Nothing is kept of an invitation,
 * so it answers the same for a room with none.
 */
async function answerHuddleInvitation(request: Request, env: Env, roomId: RoomId): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const answered = credentials !== null && (await workspace(env).answerHuddleInvitation(credentials, roomId));
  return answered ? new Response(null, { status: 204 }) : problem(401, "Not signed in");
}

/**
 * `PATCH /api/users/me/huddle-sounds`, `{ music?, chimes?, ring? }`: turns a huddle's music, its sounds
 * of someone joining and leaving, or an invitation's ring on or off for the signed-in person, as the
 * switches on their profile do, one it leaves out staying as it is, answering which they hear then:
 * 422 for one that's neither true nor false.
 */
async function changeHuddleSounds(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const changes = parseHuddleSoundChanges(await jsonBodyOf(request));
  if (typeof changes === "string") return problem(422, changes);
  const sounds = await workspace(env).setHuddleSounds(credentials, changes);
  return sounds ? json({ sounds } satisfies HuddleSoundsChanged) : problem(401, "Not signed in");
}

/**
 * `PUT /api/users/me/theme`, `{ theme }`: keeps the theme the signed-in person chose on their profile, or
 * null to see the workspace's, answering it: 422 for a theme Ember hasn't.
 */
async function chooseTheme(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const choice = parseThemeChoice(await jsonBodyOf(request));
  if (typeof choice === "string") return problem(422, choice);
  const theme = await workspace(env).setTheme(credentials, choice.theme);
  return theme === undefined ? problem(401, "Not signed in") : json({ theme } satisfies ThemeChoice);
}

/**
 * `PUT /api/users/me/notifications-pause`, `{ until }`: pauses the signed-in person's notifications until
 * `until`, an ISO time no more than a week on, or resumes them with null, as the rail's Pause
 * notifications does, answering them as the people directory lists them then: 422 for a time that has
 * passed or isn't one.
 */
async function pauseNotifications(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const pause = parseNotificationsPause(await jsonBodyOf(request), Date.now());
  if (typeof pause === "string") return problem(422, pause);
  const user = await workspace(env).pauseNotifications(credentials, pause.until);
  return user ? json({ user } satisfies NotificationsPaused) : problem(401, "Not signed in");
}

/**
 * `GET /api/huddles`: the huddles that are over in the rooms the signed-in person is in and hasn't
 * hidden, the latest to have started first, which the Huddles page lists.
 */
async function pastHuddles(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const huddles = credentials && (await workspace(env).pastHuddles(credentials));
  return huddles ? json({ huddles } satisfies PastHuddles) : problem(401, "Not signed in");
}

/** How many replies a `/threads` card loads initially: at least `THREAD_PREVIEW_REPLIES`, up to `MAX_THREAD_CARD_REPLIES`. */
const threadCardReplyLimit = (unread: number) =>
  unread > 0 ? Math.min(Math.max(unread, THREAD_PREVIEW_REPLIES), MAX_THREAD_CARD_REPLIES) : THREAD_PREVIEW_REPLIES;

/** Whether `threadId` is a valid message id segment. */
const isThreadId = (threadId: string) => threadId.length > 0 && threadId.length <= MAX_ID_LENGTH;

/**
 * `GET /api/threads` (optional `?cursor=...`): one page of the signed-in person's followed threads across
 * non-hidden rooms, unread pinned first then read, newest reply first, expanded with parent + recent/unread
 * replies. Uses one D1 batch when on D1, or 1 RPC per distinct room (`eachAtMost(..., ROOMS_AT_ONCE)`) on DO SQLite.
 */
async function followedThreads(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const rawCursor = present(urlOf(request).searchParams.get("cursor"));
  const cursor = rawCursor === undefined ? null : parseThreadCursor(rawCursor);
  if (rawCursor !== undefined && cursor === null) return problem(400, "Invalid cursor");
  const page = await workspace(env).followedThreads(credentials, cursor);
  if (!page) return problem(401, "Not signed in");
  if (page.threads.length === 0) return json({ threads: [], next: page.next } satisfies FollowedThreads, { headers: { "Cache-Control": "no-store" } });
  const wanted = page.threads.map(({ roomId, threadId, unread }) => ({ roomId, threadId, replyLimit: threadCardReplyLimit(unread) }));
  const db = sharedDb(env);
  let snapshots: Map<string, ThreadSnapshot>;
  if (db) {
    snapshots = await readThreadsAcrossRooms(db, wanted, env.SESSION_SECRET);
  } else {
    snapshots = new Map();
    await eachAtMost([...Map.groupBy(wanted, ({ roomId }) => roomId)], ROOMS_AT_ONCE, async ([roomId, inRoom]) => {
      const loaded = await env.CHAT_ROOM.getByName(roomId).threadsWithReplies(
        roomId,
        inRoom.map(({ threadId, replyLimit }) => ({ threadId, replyLimit })),
      );
      for (const { threadId, ...snapshot } of loaded) snapshots.set(`${roomId}:${threadId}`, snapshot);
    });
  }
  const threads: FollowedThread[] = [];
  for (const follow of page.threads) {
    const snapshot = snapshots.get(`${follow.roomId}:${follow.threadId}`);
    if (!snapshot) continue;
    threads.push({
      roomId: follow.roomId,
      parent: snapshot.parent,
      replies: snapshot.replies,
      hasMore: snapshot.hasMore,
      unread: follow.unread,
      mentions: follow.mentions,
      unreadAt: follow.unreadAt,
      unreadMessageId: follow.unreadMessageId,
      repliedAt: follow.repliedAt,
    });
  }
  return json({ threads, next: page.next } satisfies FollowedThreads, { headers: { "Cache-Control": "no-store" } });
}

/** `POST /api/threads/read`: marks all unread followed threads in non-hidden rooms read. */
async function markAllThreadsRead(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials || !(await workspace(env).markAllThreadsRead(credentials))) return problem(401, "Not signed in");
  return new Response(null, { status: 204 });
}

/** `GET /api/rooms/:id/thread-follows`: all explicitly/auto followed and explicitly unfollowed threads in `roomId`. */
async function roomThreadFollows(request: Request, env: Env, roomId: RoomId): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const follows = credentials && (await workspace(env).roomThreadFollows(credentials, roomId));
  if (!follows) return problem(401, "Not signed in");
  if (follows === "not found") return problem(404, ROOM_NOT_FOUND);
  return json(follows satisfies RoomThreadFollows, { headers: { "Cache-Control": "no-store" } });
}

/** `PUT /api/rooms/:id/threads/:threadId/follow`: manually follow or unfollow a thread's replies. */
async function setThreadFollow(request: Request, env: Env, roomId: RoomId, threadId: string): Promise<Response> {
  if (!isThreadId(threadId)) return problem(404, "Message not found");
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const access = await workspace(env).roomAccess(credentials, roomId);
  if (!access) return problem(401, "Not signed in");
  if (!access.member) return problem(404, ROOM_NOT_FOUND);
  if (access.banned) return tooManyRequests();
  const parsed = parseThreadFollowBody(await jsonBodyOf(request));
  if (typeof parsed === "string") return problem(400, parsed);
  let latestAt: string | null = null;
  if (parsed.following) {
    const target = await env.CHAT_ROOM.getByName(roomId).threadTarget(roomId, threadId);
    if (!target) return problem(404, "Message not found");
    latestAt = target.latestAt;
  }
  const saved = await workspace(env).setThreadFollow(credentials, roomId, threadId, parsed.following, latestAt);
  if (saved === null) return problem(401, "Not signed in");
  if (saved === "not found") return problem(404, ROOM_NOT_FOUND);
  return json({ following: saved });
}

/** `GET /api/rooms/:id/threads/:threadId/follow`: whether you follow a thread's replies, whether or not a follow of yours names it. */
async function threadFollowing(request: Request, env: Env, roomId: RoomId, threadId: string): Promise<Response> {
  if (!isThreadId(threadId)) return problem(404, "Message not found");
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const access = await workspace(env).roomAccess(credentials, roomId);
  if (!access) return problem(401, "Not signed in");
  if (!access.member) return problem(404, ROOM_NOT_FOUND);
  const state = await workspace(env).threadState(access.user.id, roomId, threadId);
  const following = state.following ?? (await env.CHAT_ROOM.getByName(roomId).followsByDefault(roomId, threadId, access.user.id, state.directPair));
  if (following === null) return problem(404, "Message not found");
  return json({ following }, { headers: { "Cache-Control": "no-store" } });
}

/** `POST /api/rooms/:id/threads/:threadId/read`: marks one thread read (optionally bounded by `upTo`). */
async function markThreadRead(request: Request, env: Env, roomId: RoomId, threadId: string): Promise<Response> {
  if (!isThreadId(threadId)) return problem(404, "Message not found");
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const access = await workspace(env).roomAccess(credentials, roomId);
  if (!access) return problem(401, "Not signed in");
  if (!access.member) return problem(404, ROOM_NOT_FOUND);
  if (access.banned) return tooManyRequests();
  const parsed = parseThreadReadBody(await jsonBodyOf(request));
  if (typeof parsed === "string") return problem(400, parsed);
  const marked = await workspace(env).markThreadRead(credentials, roomId, threadId, parsed.upTo);
  if (!marked) return problem(401, "Not signed in");
  if (marked === "not found") return problem(404, ROOM_NOT_FOUND);
  return new Response(null, { status: 204 });
}

/** `POST /api/rooms/:id/threads/:threadId/replies`: posts an inline reply into a thread over HTTP. */
async function postThreadReply(request: Request, env: Env, roomId: RoomId, threadId: string): Promise<Response> {
  if (!isThreadId(threadId)) return problem(404, "Message not found");
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const access = await workspace(env).roomAccess(credentials, roomId);
  if (!access) return problem(401, "Not signed in");
  if (!access.member) return problem(404, ROOM_NOT_FOUND);
  if (access.banned) return tooManyRequests();
  const parsed = parseThreadReplyBody(await jsonBodyOf(request));
  if (typeof parsed === "string") return problem(400, parsed);
  const address = taggedAddress(credentials.client.ip);
  const tags = [access.user.id, sessionTag(access.sessionId), ...(address !== null ? [addressTag(address)] : [])];
  const created = await env.CHAT_ROOM.getByName(roomId).postThreadReply(roomId, { user: access.user, tags, authorizedAt: access.authorizedAt }, threadId, parsed);
  if (created === null) return problem(404, ROOM_NOT_FOUND);
  if (typeof created === "string") return problem(created === MESSAGE_GONE ? 404 : 400, created);
  return json(created satisfies ThreadReplyCreated, { status: 201 });
}

/** `GET /api/rooms/:id/threads/:threadId/replies`: loads a page of replies (optional `?before=&limit=`). */
async function listThreadReplies(request: Request, env: Env, roomId: RoomId, threadId: string): Promise<Response> {
  if (!isThreadId(threadId)) return problem(404, "Message not found");
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const access = await workspace(env).roomAccess(credentials, roomId);
  if (!access) return problem(401, "Not signed in");
  if (!access.member) return problem(404, ROOM_NOT_FOUND);
  const params = urlOf(request).searchParams;
  const before = present(params.get("before"));
  if (before !== undefined && before.length > MAX_ID_LENGTH) return problem(400, "Invalid cursor");
  const rawLimit = present(params.get("limit"));
  const parsedLimit = rawLimit === undefined ? NaN : Number(rawLimit);
  const limit = Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.min(Math.floor(parsedLimit), 100) : HISTORY_PAGE_SIZE;
  const db = sharedDb(env);
  const page: ThreadRepliesPage = db
    ? await new MessageStore(db, roomId, env.SESSION_SECRET).repliesPage(threadId, before, limit)
    : await env.CHAT_ROOM.getByName(roomId).threadReplies(roomId, threadId, before, limit);
  return json(page satisfies ThreadRepliesPage, { headers: { "Cache-Control": "no-store" } });
}

/**
 * Everyone in the workspace, deactivated and banned people too, with their avatars' addresses, for
 * the app to show people by, but the AI agents only administrators' direct messages reach, which only
 * an administrator is listed. No cache keeps it, as none keeps the sidebar, so the app keeps its own copy.
 */
async function directory(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const entries = credentials && (await workspace(env).directory(credentials));
  if (!entries) return problem(401, "Not signed in");
  return jsonWithETag(request, { users: await directoryOf(entries, env.SESSION_SECRET) } satisfies Directory, { "Cache-Control": "no-store" });
}

/** A path segment as text, or "" for malformed percent-encoding, which names nobody. */
function segmentText(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return "";
  }
}

/**
 * Someone's page: anyone, whatever their status, with their email address and a new sign-in link for
 * administrators, and what an agent's page tells everyone of it. An id nobody has is 404, as is an AI
 * agent's only administrators' direct messages reach, to anyone else.
 */
async function showPerson(request: Request, env: Env, userId: UserId): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const found = credentials && (await workspace(env).person(credentials, userId));
  if (!found) return problem(401, "Not signed in");
  if (found === "not found") return problem(404, "Not found");
  const [shown] = await directoryOf([found.person], env.SESSION_SECRET);
  const transferId = found.transfer ? await newTransferId(found.transfer, env.SESSION_SECRET) : undefined;
  return json({ person: shown!, transferId, ...(found.agent && { agent: found.agent }) } satisfies PersonAnswer, { headers: { "Cache-Control": "no-store" } });
}

/**
 * Someone's page, `/users/<id>`: Campfire's 404 page once signed in, for an id nobody has, and otherwise
 * the app's page, which sends anyone signed out to sign in first.
 */
async function personPage(request: Request, env: Env, pathname: string, userId: UserId): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const found = credentials && (await workspace(env).person(credentials, userId));
  return found === "not found" ? notFound(request) : anyOtherPage(request, env, pathname);
}

/**
 * Whom the mentions prompt offers: the first 20 by name of the active people in `room_id`, or anywhere
 * without one, whose names contain `filter` (or `query`), as `<lexxy-prompt-item>`s, with the AI agents'
 * badged, @ember's among them, and with `special_mentions=1`, as a room's own composer asks, the special
 * mentions that notify the room whose names start with it (`promptItems`). A room someone isn't in is 404.
 */
async function mentionable(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const params = urlOf(request).searchParams;
  const roomId = present(params.get("room_id"));
  if (roomId !== undefined && !isRoomId(roomId)) return problem(404, ROOM_NOT_FOUND);
  const query = present(params.get("filter")) ?? present(params.get("query")) ?? "";
  const found = await workspace(env).mentionable(credentials, roomId ?? null, query, params.get("special_mentions") === "1");
  if (!found) return problem(401, "Not signed in");
  if (found === "not found") return problem(404, ROOM_NOT_FOUND);
  const people = (await directoryOf(found.people, env.SESSION_SECRET)).map((person) => mentionPromptItem(person));
  const items = promptItems(people, found.specialMentions, query);
  return new Response(items.join(""), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

/**
 * The mentions prompt's items: the people's, then the special mentions', but for a special mention named
 * all that's been typed, which comes first, so that typing @here and a space picks it, as Slack's prompt
 * does, while @c picks someone called Chris.
 */
function promptItems(people: string[], specialMentions: SpecialMention[], query: string): string[] {
  const typed = (mention: SpecialMention) => mention === query.toLowerCase();
  const items = (mentions: SpecialMention[]) => mentions.map(specialMentionPromptItem);
  return [...items(specialMentions.filter(typed)), ...people, ...items(specialMentions.filter((mention) => !typed(mention)))];
}

/** A parameter's value unless it's blank, as Rails' `presence` reads it. */
const present = (value: string | null) => (value === null || value.trim() === "" ? undefined : value);

/** What someone hears when "Must be admin to create new rooms" is on and they aren't one. */
const ROOM_CREATION_FORBIDDEN = "Only administrators can create rooms";

/**
 * Creates an open room, or a closed one for the people it names, as New room's forms do. Someone who may
 * not create rooms hears so before anything they sent is checked.
 */
async function createRoom(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const room = parseNewRoom(await jsonBodyOf(request));
  if (typeof room === "string") {
    const may = await workspace(env).mayCreateRooms(credentials);
    if (may === null) return problem(401, "Not signed in");
    return may ? problem(422, room) : problem(403, ROOM_CREATION_FORBIDDEN);
  }
  const created = await workspace(env).createRoom(credentials, room);
  if (!created) return problem(401, "Not signed in");
  if (created === "blocked words") return problem(422, BLOCKED_WORDS_REFUSED);
  if (created === "forbidden") return problem(403, ROOM_CREATION_FORBIDDEN);
  return typeof created === "string" ? sectionRefused(created) : json({ room: created }, { status: 201 });
}

/** What someone hears when they can't make, rename or delete sections. */
const SECTIONS_FORBIDDEN = "Only administrators can make, rename and delete sections";
const SECTION_NOT_FOUND = "Section not found";
const SECTION_NAME_TAKEN = "There's a section with that name already";
const TOO_MANY_SECTIONS = `There can be at most ${MAX_SECTIONS} sections`;

/** What New room and a room's settings hear when the section they choose for it is refused. */
function sectionRefused(refusal: SectionRefusal): Response {
  switch (refusal) {
    case "no such section":
      return problem(422, SECTION_NOT_FOUND);
    case "new sections administrators only":
      return problem(403, SECTIONS_FORBIDDEN);
    case "too many sections":
      return problem(422, TOO_MANY_SECTIONS);
    case "blocked words":
      return problem(422, BLOCKED_WORDS_REFUSED);
  }
}

/**
 * The answer to a section's name that doesn't parse: 422, or 403 for anyone but an administrator, who
 * hears so before the name is checked.
 */
async function sectionNameRefused(env: Env, credentials: Credentials, refusal: string): Promise<Response> {
  const administrator = await workspace(env).canAdminister(credentials);
  if (administrator === null) return problem(401, "Not signed in");
  return administrator ? problem(422, refusal) : problem(403, SECTIONS_FORBIDDEN);
}

/** Makes a section, after the others, as New section in Rooms and permissions does, answering 201 with it. */
async function makeSection(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const named = parseSectionName(await jsonBodyOf(request));
  if (typeof named === "string") return sectionNameRefused(env, credentials, named);
  const section = await workspace(env).makeSection(credentials, named.name);
  if (!section) return problem(401, "Not signed in");
  if (section === "forbidden") return problem(403, SECTIONS_FORBIDDEN);
  if (section === "taken") return problem(409, SECTION_NAME_TAKEN);
  if (section === "too many sections") return problem(422, TOO_MANY_SECTIONS);
  if (section === "blocked words") return problem(422, BLOCKED_WORDS_REFUSED);
  return json({ section } satisfies { section: Section }, { status: 201 });
}

/** Renames a section, as its Rename in Rooms and permissions does, answering it. */
async function renameSection(request: Request, env: Env, id: SectionId): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const named = parseSectionName(await jsonBodyOf(request));
  if (typeof named === "string") return sectionNameRefused(env, credentials, named);
  const section = await workspace(env).renameSection(credentials, id, named.name);
  if (!section) return problem(401, "Not signed in");
  if (section === "forbidden") return problem(403, SECTIONS_FORBIDDEN);
  if (section === "not found") return problem(404, SECTION_NOT_FOUND);
  if (section === "taken") return problem(409, SECTION_NAME_TAKEN);
  if (section === "blocked words") return problem(422, BLOCKED_WORDS_REFUSED);
  return json({ section } satisfies { section: Section });
}

/** Deletes a section, as its Delete in Rooms and permissions does, leaving its rooms in none, answering 204. */
async function deleteSection(request: Request, env: Env, id: SectionId): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const deleted = credentials && (await workspace(env).deleteSection(credentials, id));
  if (!deleted) return problem(401, "Not signed in");
  if (deleted === "forbidden") return problem(403, SECTIONS_FORBIDDEN);
  if (deleted === "not found") return problem(404, SECTION_NOT_FOUND);
  return new Response(null, { status: 204 });
}

/**
 * Starts a DM with the people it names, or opens the one they have, as New direct message does: 201 for
 * a new DM and 200 for one they had, or 403 for a new one with someone who has blocked you, which says
 * only that they aren't taking direct messages.
 */
async function startDirect(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const direct = parseNewDirect(await jsonBodyOf(request));
  if (typeof direct === "string") return problem(422, direct);
  const started = await workspace(env).startDirect(credentials, direct.userIds);
  if (!started) return problem(401, "Not signed in");
  if ("refusedBy" in started) return problem(403, notTakingDirects(started.refusedBy));
  return json({ room: started.room } satisfies StartedDirect, { status: started.started ? 201 : 200 });
}

/** Who New room's forms list: everyone active, by name, for anyone who may create rooms. */
async function newRoomForm(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const form = credentials && (await workspace(env).newRoomForm(credentials));
  if (!form) return problem(401, "Not signed in");
  return form === "forbidden" ? problem(403, ROOM_CREATION_FORBIDDEN) : json(form satisfies NewRoomForm);
}

/** How many people a room holds, and how many each special mention the asker may use would notify there, for its members. */
async function notified(request: Request, env: Env, roomId: RoomId): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const counts = credentials && (await workspace(env).notified(credentials, roomId));
  if (!counts) return problem(401, "Not signed in");
  return counts === "not found" ? problem(404, ROOM_NOT_FOUND) : json(counts satisfies NotifiedCounts);
}

/** A room's settings page, for its members, read-only for those who can't change it. */
async function roomSettings(request: Request, env: Env, roomId: RoomId): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const settings = credentials && (await workspace(env).roomSettings(credentials, roomId));
  if (!settings) return problem(401, "Not signed in");
  return settings === "not found" ? problem(404, ROOM_NOT_FOUND) : json(settings satisfies RoomSettings);
}

/**
 * Changes a room, as its settings page saves it. Someone who can't change it hears so before anything
 * they sent is checked, and whoever would turn huddles, or @channel, @here and @everyone, on or off in it,
 * or pick the AI agent in its conversation, hears that only an administrator can, unless they're one.
 */
async function changeRoom(request: Request, env: Env, roomId: RoomId): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const changes = parseRoomChanges(await jsonBodyOf(request));
  // Changes that don't parse change nothing, but the room is still checked first.
  const room = await workspace(env).changeRoom(credentials, roomId, typeof changes === "string" ? {} : changes);
  if (!room) return problem(401, "Not signed in");
  if (room === "not found") return problem(404, ROOM_NOT_FOUND);
  if (room === "forbidden") return problem(403, "Only administrators and the room's creator can change it");
  if (room === "administrators only") return problem(403, "Only administrators can turn huddles on or off in a room");
  if (room === "mentions administrators only") return problem(403, "Only administrators can turn @channel, @here and @everyone on or off in a room");
  if (room === "listener administrators only") return problem(403, "Only administrators can pick the agent in a room's conversation");
  if (room === "not a listener") return problem(422, NOT_A_LISTENER);
  if (room === "blocked words") return problem(422, BLOCKED_WORDS_REFUSED);
  if (typeof room === "string") return sectionRefused(room);
  return typeof changes === "string" ? problem(422, changes) : json({ room });
}

/**
 * Puts people in a private room, or takes them out, as /invite and /remove do, leaving everyone else as
 * they are. As with changing a room, someone who can't change it hears so before anything they sent is
 * checked.
 */
async function changeMembers(request: Request, env: Env, roomId: RoomId): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const change = parseMembersChange(await jsonBodyOf(request));
  // A change that doesn't parse changes nothing, but the room is still checked first.
  const room = await workspace(env).changeMembers(credentials, roomId, typeof change === "string" ? { addedIds: [], removedIds: [] } : change);
  if (!room) return problem(401, "Not signed in");
  if (room === "not found") return problem(404, ROOM_NOT_FOUND);
  if (room === "forbidden") return problem(403, "Only administrators and the room's creator can change it");
  if (room === "open") return problem(409, "Everyone is in an open room, so nobody can be put in it or taken out");
  return typeof change === "string" ? problem(422, change) : json({ room });
}

/**
 * Deletes a room or DM, as Delete on its settings page does, answering 204. As with changing a room,
 * someone who can't change it hears so, and anyone in a DM can delete it.
 */
async function deleteRoom(request: Request, env: Env, roomId: RoomId): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const deleted = credentials && (await workspace(env).deleteRoom(credentials, roomId));
  if (!deleted) return problem(401, "Not signed in");
  if (deleted === "not found") return problem(404, ROOM_NOT_FOUND);
  if (deleted === "forbidden") return problem(403, "Only administrators and the room's creator can delete it");
  return new Response(null, { status: 204 });
}

/**
 * Takes the signed-in person out of a private room, as Leave on its settings page does, answering 204: 404
 * unless they're in it, and 403 for an open room, for whoever can change the room, or when nobody else
 * could open it then.
 */
async function leaveRoom(request: Request, env: Env, roomId: RoomId): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const left = credentials && (await workspace(env).leaveRoom(credentials, roomId));
  if (!left) return problem(401, "Not signed in");
  if (left === "not found") return problem(404, ROOM_NOT_FOUND);
  if (left === "open") return problem(403, "Everyone is in an open room, so nobody can leave it");
  if (left === "can change") return problem(403, "You can change this room, so take yourself out in its settings");
  if (left === "last") return problem(403, "Nobody else could open this room, so you can't leave it");
  return new Response(null, { status: 204 });
}

/**
 * Stars a room for the signed-in person, or unstars it, as its header's star does, answering their
 * stars: 400 for a room id or a `favorite` it can't read, and 403 for a room they can't star.
 */
async function setFavorite(request: Request, env: Env, roomId: string): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  if (!isRoomId(roomId)) return problem(400, "invalid room ID");
  // Any JSON value parses, null and numbers included, so don't assume an object.
  const body: unknown = await jsonBodyOf(request);
  const favorite = typeof body === "object" && body !== null ? (body as Record<string, unknown>).favorite : undefined;
  if (typeof favorite !== "boolean") return problem(400, "favorite must be true or false");
  const favorites = await workspace(env).setFavorite(credentials, roomId, favorite);
  if (!favorites) return problem(401, "Not signed in");
  if (favorites === "forbidden") return problem(403, "You can't star that room");
  return json({ favorites } satisfies { favorites: Favorites });
}

/**
 * Gives the signed-in person another notification level in a room, as its bell does, answering it: 404
 * when they aren't in the room, whatever's sent, then 422 for anything but a level.
 */
async function setInvolvement(request: Request, env: Env, roomId: RoomId): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const involvement = await workspace(env).setInvolvement(credentials, roomId, parseInvolvementChange(await jsonBodyOf(request)));
  if (!involvement) return problem(401, "Not signed in");
  if (involvement === "not found") return problem(404, ROOM_NOT_FOUND);
  if (involvement === "invalid") return problem(422, INVOLVEMENT_REFUSED);
  return json({ involvement } satisfies { involvement: Involvement });
}

/**
 * Puts the signed-in person's starred rooms in the order listed, as dragging one in their sidebar does,
 * answering their stars: 400 for a list it can't read, and 403 for one that isn't exactly the rooms
 * they've starred.
 */
async function setFavoriteOrder(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const roomIds = parseFavoriteOrder(await jsonBodyOf(request));
  if (typeof roomIds === "string") return problem(400, roomIds);
  const favorites = await workspace(env).setFavoriteOrder(credentials, roomIds);
  if (!favorites) return problem(401, "Not signed in");
  if (favorites === "forbidden") return problem(403, "Those aren't the rooms you've starred");
  return json({ favorites } satisfies { favorites: Favorites });
}

/** What someone hears when they can't put rooms in the shared order. */
const SHARED_ORDER_FORBIDDEN = "Only administrators can put rooms in order for everyone, and only the rooms in their sidebar";

/**
 * Puts the rooms in the signed-in administrator's sidebar in the shared order, as saving it on workspace
 * settings does, and the sections in order, with their rooms, when it sends them, answering the rooms
 * they're in that the order ranks and every section: 400 for a layout it can't read, and 403 for anyone
 * but an administrator, or a list naming a room outside their sidebar. An empty list clears the order.
 */
async function setSharedOrder(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Not signed in");
  const layout = parseRoomLayout(await jsonBodyOf(request));
  // Someone who isn't an administrator hears so before the list is checked.
  if (typeof layout === "string") {
    const administrator = await workspace(env).canAdminister(credentials);
    if (administrator === null) return problem(401, "Not signed in");
    return administrator ? problem(400, layout) : problem(403, SHARED_ORDER_FORBIDDEN);
  }
  const saved = await workspace(env).setSharedOrder(credentials, layout);
  if (!saved) return problem(401, "Not signed in");
  return saved === "forbidden" ? problem(403, SHARED_ORDER_FORBIDDEN) : json(saved satisfies SavedRoomLayout);
}

/** A tab's workspace socket, which the Workspace lets in itself, as the session the request's cookie names. */
async function connectToWorkspace(request: Request, env: Env): Promise<Response> {
  // As with a room's, the address is only there for upgrades from the app's own pages.
  if (request.headers.get("Upgrade") !== "websocket" || !isSameOriginUpgrade(request)) return problem(404, "Not found");
  const credentials = await credentialsOf(request, env);
  if (!credentials) return problem(401, "Sign in first");
  const headers = new Headers(request.headers);
  headers.set(CREDENTIALS_HEADER, JSON.stringify(credentials));
  return workspace(env).fetch(new Request(request, { headers }));
}

/**
 * Connects a tab to room `roomId`, or with `huddle` to the room's huddle, which has a socket of its own
 * beside the one a tab shows the room on. Either is for the room's members. An address a ban blocks can
 * read the room, as it can the rest of Ember, but can't join its huddle, where it would be heard.
 */
async function connectToRoom(request: Request, env: Env, roomId: RoomId, huddle = false): Promise<Response> {
  // As with Action Cable, the address is only there for upgrades from the app's own pages.
  if (request.headers.get("Upgrade") !== "websocket" || !isSameOriginUpgrade(request)) return problem(404, "Not found");
  const credentials = await credentialsOf(request, env);
  const access = credentials && (await workspace(env).roomAccess(credentials, roomId));
  if (!access) return problem(401, "Sign in first");
  // Without waking the room's object, so a room nobody may open is never created. The app hears
  // that the room is gone for this person, deleted or theirs no longer, and stops connecting.
  if (!access.member || (huddle && access.banned)) return closedAtOnce(CloseCode.NotFound);

  const headers = new Headers(request.headers);
  headers.set(USER_HEADER, JSON.stringify(access.user));
  headers.set(ROOM_HEADER, roomId);
  headers.set(SESSION_HEADER, access.sessionId);
  headers.set(AUTHORIZED_AT_HEADER, String(access.authorizedAt));
  headers.set(BANNED_HEADER, String(access.banned));
  // Set either way, so that only the address a socket asks at says which it is.
  headers.set(HUDDLE_HEADER, String(huddle));
  const address = taggedAddress(clientOf(request, env).ip);
  if (address !== null) headers.set(ADDRESS_HEADER, address);
  else headers.delete(ADDRESS_HEADER);
  return env.CHAT_ROOM.getByName(roomId).fetch(new Request(request, { headers }));
}

/** What answers an API request, if one of the API's routes takes it. */
function apiAction(request: Request, env: Env, pathname: string): (() => Response | Promise<Response>) | null {
  if (pathname === "/api/bootstrap" && request.method === "GET") return () => bootstrap(request, env);
  if (pathname === "/api/first_run" && request.method === "POST") return () => firstRun(request, env);
  if (pathname === "/api/first_run/check" && request.method === "POST") return () => checkSetup(request, env);
  if (pathname === "/api/session" && request.method === "POST") return () => signIn(request, env);
  if (pathname === "/api/session" && request.method === "DELETE") return () => endSession(request, env);
  if (pathname === "/api/session/transfers" && request.method === "POST") return () => transferSession(request, env);
  if (pathname === "/api/me") return () => me(request, env);
  if (pathname === "/api/account" && request.method === "GET") return () => workspaceSettings(request, env);
  if (pathname === "/api/account" && request.method === "PATCH") return () => changeAccount(request, env);
  if (pathname === "/api/account/join_code" && request.method === "POST") return () => regenerateJoinCode(request, env);
  if (pathname === "/api/account/test_email" && request.method === "POST") return () => sendTestEmail(request, env);
  if (pathname === "/api/account/resend_api_key" && request.method === "PUT") return () => saveResendApiKey(request, env);
  if (pathname === "/api/account/resend_api_key" && request.method === "DELETE") return () => forgetResendApiKey(request, env);
  if (pathname === "/api/account/resend_domains" && request.method === "GET") return () => resendDomains(request, env);
  if (pathname === "/api/account/resend_domains" && request.method === "POST") return () => checkResendDomains(request, env);
  if (pathname === "/api/account/sending_domain_checks" && request.method === "POST") return () => checkSendingDomain(request, env);
  if (pathname === "/api/account/turnstile_keys" && request.method === "PUT") return () => saveTurnstileKeys(request, env);
  if (pathname === "/api/account/turnstile_keys" && request.method === "DELETE") return () => forgetTurnstileKeys(request, env);
  if (pathname === "/api/account/memberful_keys" && request.method === "PUT") return () => saveMemberfulKeys(request, env);
  if (pathname === "/api/account/assistant" && request.method === "PUT") return () => saveAssistant(request, env);
  if (pathname === "/api/account/assistant" && request.method === "DELETE") return () => forgetAssistant(request, env);
  if (pathname === "/api/account/assistant" && request.method === "PATCH") return () => changeAssistantSettings(request, env);
  if (pathname === "/api/account/assistant/offered" && request.method === "POST") return () => listOfferedModels(request, env);
  if (pathname === "/api/account/assistant/models" && request.method === "POST") return () => addAssistantModel(request, env);
  if (pathname === "/api/account/assistant/models" && request.method === "DELETE") return () => removeAssistantModel(request, env);
  if (pathname === "/api/account/assistant/web_search" && request.method === "PUT") return () => changeWebSearch(request, env);
  if (pathname === "/api/account/assistant/avatar" && request.method === "PUT") return () => changeAssistantAvatar(request, env);
  if (pathname === "/api/account/assistant/avatar" && request.method === "DELETE") return () => removeAssistantAvatar(request, env);
  if (pathname === "/api/account/agents" && request.method === "GET") return () => listAgents(request, env);
  if (pathname === "/api/account/agents" && request.method === "POST") return () => createAgent(request, env);
  if (pathname === "/api/account/agents/trials" && request.method === "POST") return () => tryAgent(request, env, null);
  // As with people and bots, agents' ids never need percent-encoding, so an encoded segment names none.
  const agent = pathname.match(/^\/api\/account\/agents\/([^/]+)$/);
  if (agent && request.method === "GET") return () => showAgent(request, env, agent[1]!);
  if (agent && request.method === "PATCH") return () => changeAgent(request, env, agent[1]!);
  if (agent && request.method === "DELETE") return () => deleteAgent(request, env, agent[1]!);
  const agentAvatar = pathname.match(/^\/api\/account\/agents\/([^/]+)\/avatar$/);
  if (agentAvatar && request.method === "DELETE") return () => removeAgentAvatar(request, env, agentAvatar[1]!);
  const agentTrials = pathname.match(/^\/api\/account\/agents\/([^/]+)\/trials$/);
  if (agentTrials && request.method === "POST") return () => tryAgent(request, env, agentTrials[1]!);
  const agentTools = pathname.match(/^\/api\/account\/agents\/([^/]+)\/tools$/);
  if (agentTools && request.method === "GET") return () => showAgentTools(request, env, agentTools[1]!);
  if (agentTools && request.method === "PUT") return () => pickAgentTools(request, env, agentTools[1]!);
  if (pathname === "/api/account/apps" && request.method === "GET") return () => listApps(request, env);
  if (pathname === "/api/account/apps" && request.method === "POST") return () => connectApp(request, env);
  const app = pathname.match(/^\/api\/account\/apps\/([^/]+)$/);
  if (app && request.method === "GET") return () => showApp(request, env, app[1]!);
  if (app && request.method === "PATCH") return () => changeApp(request, env, app[1]!);
  if (app && request.method === "DELETE") return () => disconnectApp(request, env, app[1]!);
  if (pathname === "/api/account/app-sign-ins" && request.method === "POST") return () => beginNewAppSignIn(request, env);
  if (pathname === "/api/account/app-sign-ins/finish" && request.method === "POST") return () => finishAppSignIn(request, env);
  const appSignIn = pathname.match(/^\/api\/account\/apps\/([^/]+)\/sign-in$/);
  if (appSignIn && request.method === "POST") return () => beginAppSignIn(request, env, appSignIn[1]!);
  const appTools = pathname.match(/^\/api\/account\/apps\/([^/]+)\/tools$/);
  if (appTools && request.method === "POST") return () => readAppTools(request, env, appTools[1]!);
  if (pathname === "/api/account/outside_ai" && request.method === "PUT") return () => changeOutsideAi(request, env);
  if (pathname === "/api/account/huddles" && request.method === "PUT") return () => saveHuddles(request, env);
  if (pathname === "/api/account/huddles" && request.method === "DELETE") return () => forgetHuddles(request, env);
  if (pathname === "/api/account/huddles/relay" && request.method === "PUT") return () => saveHuddleRelay(request, env);
  if (pathname === "/api/account/huddles/relay" && request.method === "DELETE") return () => forgetHuddleRelay(request, env);
  if (pathname === SSO_SETTINGS_PATH && request.method === "PUT") return () => saveSso(request, env);
  if (pathname === SSO_SETTINGS_PATH && request.method === "DELETE") return () => forgetSso(request, env);
  if (pathname === "/api/account/custom_domain_checks" && request.method === "POST") return () => checkCustomDomain(request, env);
  if (pathname === "/api/account/custom_domain_lookups" && request.method === "POST") return () => lookUpCustomDomain(request, env);
  if (pathname === LOGO_PATH && request.method === "PUT") return () => changeLogo(request, env);
  if (pathname === LOGO_PATH && request.method === "DELETE") return () => removeLogo(request, env);
  if (pathname === "/api/account/release" && request.method === "GET") return () => release(request, env, false);
  if (pathname === "/api/account/release_checks" && request.method === "POST") return () => release(request, env, true);
  if (pathname === "/api/account/custom_styles" && request.method === "GET") return () => customStyles(request, env);
  if (pathname === "/api/account/custom_styles" && request.method === "PATCH") return () => changeCustomStyles(request, env);
  if (pathname === "/api/account/room_order" && request.method === "PUT") return () => setSharedOrder(request, env);
  if (pathname === "/api/account/sections" && request.method === "POST") return () => makeSection(request, env);
  // A section's id never needs percent-encoding either, so an encoded segment names none.
  const section = pathname.match(/^\/api\/account\/sections\/([^/]+)$/);
  if (section && request.method === "PATCH") return () => (isSectionId(section[1]!) ? renameSection(request, env, section[1]!) : problem(404, SECTION_NOT_FOUND));
  if (section && request.method === "DELETE") return () => (isSectionId(section[1]!) ? deleteSection(request, env, section[1]!) : problem(404, SECTION_NOT_FOUND));
  // The ids of people who can be active never need percent-encoding, so an encoded segment can't name one.
  const person = pathname.match(/^\/api\/account\/users\/([^/]+)$/);
  if (person && request.method === "PATCH") return () => changeRole(request, env, person[1]!);
  if (person && request.method === "DELETE") return () => removePerson(request, env, person[1]!);
  if (pathname === "/api/account/bots" && request.method === "GET") return () => listBots(request, env);
  if (pathname === "/api/account/bots" && request.method === "POST") return () => createBot(request, env);
  // As with people, bots' ids never need percent-encoding, so an encoded segment names none.
  const bot = pathname.match(/^\/api\/account\/bots\/([^/]+)$/);
  if (bot && request.method === "GET") return () => showBot(request, env, bot[1]!);
  if (bot && request.method === "PATCH") return () => changeBot(request, env, bot[1]!);
  if (bot && request.method === "DELETE") return () => deleteBot(request, env, bot[1]!);
  const botKey = pathname.match(/^\/api\/account\/bots\/([^/]+)\/key$/);
  if (botKey && request.method === "PUT") return () => resetBotKey(request, env, botKey[1]!);
  if (pathname === "/api/sidebar" && request.method === "GET") return () => sidebar(request, env);
  if (pathname === "/api/sidebar/invitation" && request.method === "DELETE") return () => dismissInvitation(request, env);
  if (pathname === "/api/users" && request.method === "GET") return () => directory(request, env);
  if (pathname === "/api/agents" && request.method === "GET") return () => listAvailableAgents(request, env);
  if (pathname === "/api/autocompletable/users" && request.method === "GET") return () => mentionable(request, env);
  if (pathname === "/api/sidebar/order" && request.method === "PUT") return () => setFavoriteOrder(request, env);
  if (pathname === "/api/users/me/profile" && request.method === "GET") return () => profile(request, env);
  if (pathname === "/api/users/me/profile" && request.method === "PATCH") return () => changeProfile(request, env);
  if (pathname === "/api/users/me" && request.method === "DELETE") return () => deleteAccount(request, env);
  if (pathname === "/api/users/me/assistant" && request.method === "PATCH") return () => changeYourAssistant(request, env);
  if (pathname === "/api/users/me/huddle-sounds" && request.method === "PATCH") return () => changeHuddleSounds(request, env);
  if (pathname === "/api/users/me/theme" && request.method === "PUT") return () => chooseTheme(request, env);
  if (pathname === "/api/users/me/notifications-pause" && request.method === "PUT") return () => pauseNotifications(request, env);
  if (pathname === "/api/huddles" && request.method === "GET") return () => pastHuddles(request, env);
  if (pathname === "/api/threads" && request.method === "GET") return () => followedThreads(request, env);
  if (pathname === "/api/threads/read" && request.method === "POST") return () => markAllThreadsRead(request, env);
  const ownAppSignIn = pathname.match(/^\/api\/users\/me\/apps\/([^/]+)\/sign-in$/);
  if (ownAppSignIn && request.method === "POST") return () => beginOwnAppSignIn(request, env, ownAppSignIn[1]!);
  if (ownAppSignIn && request.method === "DELETE") return () => signOutOfApp(request, env, ownAppSignIn[1]!);
  const outsideConnection = pathname.match(/^\/api\/users\/me\/outside\/([^/]+)$/);
  if (outsideConnection && request.method === "DELETE") return () => disconnectOutside(request, env, outsideConnection[1]!);
  if (pathname === "/api/outside/asks" && request.method === "POST") return () => describeOutsideAsk(request, env);
  if (pathname === "/api/outside/answers" && request.method === "POST") return () => answerOutsideAsk(request, env);
  if (pathname === MEMBERFUL_CONNECTIONS_PATH && request.method === "POST") return () => connectMemberful(request, env);
  if (pathname === MEMBERFUL_CONNECTIONS_PATH && request.method === "DELETE") return () => disconnectMemberful(request, env);
  if (pathname === MEMBERFUL_CONNECTION_CODES_PATH && request.method === "POST") return () => askForMemberfulConnectionCode(request, env);
  if (pathname === MEMBERFUL_CONNECTION_CODES_PATH && request.method === "PUT") return () => connectMemberfulWithCode(request, env);
  if (pathname === SSO_CONNECTIONS_PATH && request.method === "POST") return () => connectSso(request, env);
  if (pathname === SSO_CONNECTIONS_PATH && request.method === "DELETE") return () => disconnectSso(request, env);
  if (pathname === AVATAR_PATH && request.method === "PUT") return () => changeAvatar(request, env);
  if (pathname === AVATAR_PATH && request.method === "DELETE") return () => removeAvatar(request, env);
  const someone = pathname.match(/^\/api\/users\/([^/]+)$/);
  if (someone && request.method === "GET") return () => showPerson(request, env, segmentText(someone[1]!));
  const ban = pathname.match(/^\/api\/users\/([^/]+)\/ban$/);
  if (ban && request.method === "POST") return () => banPerson(request, env, segmentText(ban[1]!));
  if (ban && request.method === "DELETE") return () => unbanPerson(request, env, segmentText(ban[1]!));
  const blocking = pathname.match(/^\/api\/users\/([^/]+)\/block$/);
  if (blocking && request.method === "POST") return () => block(request, env, segmentText(blocking[1]!));
  if (blocking && request.method === "DELETE") return () => unblock(request, env, segmentText(blocking[1]!));
  const personReport = pathname.match(/^\/api\/users\/([^/]+)\/report$/);
  if (personReport && request.method === "POST") return () => reportPerson(request, env, segmentText(personReport[1]!));
  if (pathname === "/api/reports" && request.method === "GET") return () => listReports(request, env);
  const report = pathname.match(/^\/api\/reports\/([^/]+)$/);
  if (report && request.method === "POST") return () => handleReport(request, env, segmentText(report[1]!));
  if (pathname === "/api/socket") return () => connectToWorkspace(request, env);
  if (pathname === "/api/rooms" && request.method === "POST") return () => createRoom(request, env);
  if (pathname === "/api/rooms/new" && request.method === "GET") return () => newRoomForm(request, env);
  if (pathname === "/api/directs" && request.method === "POST") return () => startDirect(request, env);
  if (pathname === "/api/join" && request.method === "POST") return () => signUp(request, env);
  if (pathname === "/api/join/invitation" && request.method === "POST") return () => joinWithEmailLink(request, env, "invitation");
  if (pathname === "/api/join/email" && request.method === "POST") return () => joinWithEmailLink(request, env, "email_domain");
  if (pathname === "/api/email_links" && request.method === "POST") return () => askForEmailLink(request, env);
  if (pathname === "/api/email_links/lookup" && request.method === "POST") return () => lookUpEmailLink(request, env);
  if (pathname === "/api/password_resets" && request.method === "POST") return () => askForPasswordReset(request, env);
  if (pathname === "/api/password_resets" && request.method === "PUT") return () => resetPasswordWithCode(request, env);
  if (pathname === "/api/memberful_codes" && request.method === "POST") return () => askForMemberfulCode(request, env);
  if (pathname === "/api/memberful_codes" && request.method === "PUT") return () => signInWithMemberfulCode(request, env);
  if (pathname === "/api/invitations" && request.method === "POST") return () => invite(request, env);
  // Invitations' ids are sortable ids, which never need percent-encoding, so an encoded segment names none.
  const invitation = pathname.match(/^\/api\/invitations\/([^/]+)$/);
  if (invitation && request.method === "DELETE") return () => revokeInvitation(request, env, invitation[1]!);
  const resend = pathname.match(/^\/api\/invitations\/([^/]+)\/resend$/);
  if (resend && request.method === "POST") return () => resendInvitation(request, env, resend[1]!);
  const joining = pathname.match(/^\/api\/join\/([^/]+)$/);
  if (joining && request.method === "POST") return () => join(request, env, joining[1]!);
  if (pathname === "/api/unfurl" && request.method === "POST") return () => unfurlLink(request, env);
  if (pathname === "/api/searches" && request.method === "GET") return () => searchMessages(request, env);
  if (pathname === "/api/searches" && request.method === "POST") return () => recordSearch(request, env);
  if (pathname === "/api/searches" && request.method === "DELETE") return () => clearSearches(request, env);
  if (pathname === "/api/push-subscriptions" && request.method === "GET") return () => listPushSubscriptions(request, env);
  if (pathname === "/api/push-subscriptions" && request.method === "POST") return () => savePushSubscription(request, env);
  const pushSubscription = pathname.match(/^\/api\/push-subscriptions\/([^/]+)$/);
  if (pushSubscription && request.method === "DELETE") return () => deletePushSubscription(request, env, pushSubscription[1]!);
  const testNotification = pathname.match(/^\/api\/push-subscriptions\/([^/]+)\/test-notifications$/);
  if (testNotification && request.method === "POST") return () => sendTestNotification(request, env, testNotification[1]!);

  const socket = pathname.match(/^\/api\/rooms\/([^/]+)\/socket$/);
  if (socket) {
    // Room ids never need percent-encoding, so an encoded segment can only be an unknown room.
    const roomId = socket[1]!;
    return () => (isRoomId(roomId) ? connectToRoom(request, env, roomId) : problem(404, ROOM_NOT_FOUND));
  }
  const huddle = pathname.match(/^\/api\/rooms\/([^/]+)\/huddle$/);
  if (huddle) return () => (isRoomId(huddle[1]!) ? connectToRoom(request, env, huddle[1]!, true) : problem(404, ROOM_NOT_FOUND));
  const huddleInvitation = pathname.match(/^\/api\/rooms\/([^/]+)\/huddle\/invitation$/);
  if (huddleInvitation && request.method === "DELETE")
    return () => (isRoomId(huddleInvitation[1]!) ? answerHuddleInvitation(request, env, huddleInvitation[1]!) : problem(404, ROOM_NOT_FOUND));
  const notifiedBy = pathname.match(/^\/api\/rooms\/([^/]+)\/notified$/);
  if (notifiedBy && request.method === "GET") return () => (isRoomId(notifiedBy[1]!) ? notified(request, env, notifiedBy[1]!) : problem(404, ROOM_NOT_FOUND));
  const settings = pathname.match(/^\/api\/rooms\/([^/]+)\/settings$/);
  if (settings && request.method === "GET") return () => (isRoomId(settings[1]!) ? roomSettings(request, env, settings[1]!) : problem(404, ROOM_NOT_FOUND));
  const favorite = pathname.match(/^\/api\/rooms\/([^/]+)\/favorite$/);
  if (favorite && request.method === "PUT") return () => setFavorite(request, env, favorite[1]!);
  const involvement = pathname.match(/^\/api\/rooms\/([^/]+)\/involvement$/);
  if (involvement && request.method === "PUT")
    return () => (isRoomId(involvement[1]!) ? setInvolvement(request, env, involvement[1]!) : problem(404, ROOM_NOT_FOUND));
  const membership = pathname.match(/^\/api\/rooms\/([^/]+)\/membership$/);
  if (membership && request.method === "DELETE") return () => (isRoomId(membership[1]!) ? leaveRoom(request, env, membership[1]!) : problem(404, ROOM_NOT_FOUND));
  const members = pathname.match(/^\/api\/rooms\/([^/]+)\/members$/);
  if (members && request.method === "PATCH") return () => (isRoomId(members[1]!) ? changeMembers(request, env, members[1]!) : problem(404, ROOM_NOT_FOUND));
  const uploads = pathname.match(/^\/api\/rooms\/([^/]+)\/uploads$/);
  if (uploads && request.method === "POST") return () => (isRoomId(uploads[1]!) ? startUpload(request, env, uploads[1]!) : problem(404, ROOM_NOT_FOUND));
  // A file's key never needs percent-encoding either, so an encoded segment names no upload.
  const part = pathname.match(/^\/api\/rooms\/([^/]+)\/uploads\/([^/]+)\/parts\/([1-9][0-9]*)$/);
  if (part && request.method === "PUT")
    return () => (isRoomId(part[1]!) ? uploadPart(request, env, part[1]!, part[2]!, Number(part[3])) : problem(404, ROOM_NOT_FOUND));
  const preview = pathname.match(/^\/api\/rooms\/([^/]+)\/uploads\/([^/]+)\/preview$/);
  if (preview && request.method === "PUT")
    return () => (isRoomId(preview[1]!) ? uploadPreview(request, env, preview[1]!, preview[2]!) : problem(404, ROOM_NOT_FOUND));
  const complete = pathname.match(/^\/api\/rooms\/([^/]+)\/uploads\/([^/]+)\/complete$/);
  if (complete && request.method === "POST")
    return () => (isRoomId(complete[1]!) ? completeUpload(request, env, complete[1]!, complete[2]!) : problem(404, ROOM_NOT_FOUND));
  const messageReport = pathname.match(/^\/api\/rooms\/([^/]+)\/messages\/([^/]+)\/report$/);
  if (messageReport && request.method === "POST")
    return () => (isRoomId(messageReport[1]!) ? reportMessage(request, env, messageReport[1]!, segmentText(messageReport[2]!)) : problem(404, ROOM_NOT_FOUND));
  const roomFollows = pathname.match(/^\/api\/rooms\/([^/]+)\/thread-follows$/);
  if (roomFollows && request.method === "GET")
    return () => (isRoomId(roomFollows[1]!) ? roomThreadFollows(request, env, roomFollows[1]!) : problem(404, ROOM_NOT_FOUND));
  const threadFollow = pathname.match(/^\/api\/rooms\/([^/]+)\/threads\/([^/]+)\/follow$/);
  if (threadFollow && request.method === "PUT")
    return () => (isRoomId(threadFollow[1]!) ? setThreadFollow(request, env, threadFollow[1]!, segmentText(threadFollow[2]!)) : problem(404, ROOM_NOT_FOUND));
  if (threadFollow && request.method === "GET")
    return () => (isRoomId(threadFollow[1]!) ? threadFollowing(request, env, threadFollow[1]!, segmentText(threadFollow[2]!)) : problem(404, ROOM_NOT_FOUND));
  const threadRead = pathname.match(/^\/api\/rooms\/([^/]+)\/threads\/([^/]+)\/read$/);
  if (threadRead && request.method === "POST")
    return () => (isRoomId(threadRead[1]!) ? markThreadRead(request, env, threadRead[1]!, segmentText(threadRead[2]!)) : problem(404, ROOM_NOT_FOUND));
  const threadReplies = pathname.match(/^\/api\/rooms\/([^/]+)\/threads\/([^/]+)\/replies$/);
  if (threadReplies && request.method === "POST")
    return () => (isRoomId(threadReplies[1]!) ? postThreadReply(request, env, threadReplies[1]!, segmentText(threadReplies[2]!)) : problem(404, ROOM_NOT_FOUND));
  if (threadReplies && request.method === "GET")
    return () => (isRoomId(threadReplies[1]!) ? listThreadReplies(request, env, threadReplies[1]!, segmentText(threadReplies[2]!)) : problem(404, ROOM_NOT_FOUND));
  const room = pathname.match(/^\/api\/rooms\/([^/]+)$/);
  if (room && request.method === "PATCH") return () => (isRoomId(room[1]!) ? changeRoom(request, env, room[1]!) : problem(404, ROOM_NOT_FOUND));
  if (room && request.method === "DELETE") return () => (isRoomId(room[1]!) ? deleteRoom(request, env, room[1]!) : problem(404, ROOM_NOT_FOUND));
  return null;
}

/** Whether the request comes from an IP address a ban blocks. */
async function isFromBannedAddress(request: Request, env: Env): Promise<boolean> {
  const { ip } = clientOf(request, env);
  return ip !== null && (await workspace(env).isBanned(ip));
}

/** What a banned IP address's requests to change something answer. */
const tooManyRequests = () => new Response(null, { status: 429, headers: { "Content-Type": "text/html" } });

/** What the app's routes answer, before the headers every answer gets. */
async function route(request: Request, env: Env, pathname: string): Promise<Response> {
  // The deploy check isn't a browser's, any more than /up is.
  if (pathname === "/api/health") return health(request, env);
  // Nor is a custom domain check's probe, which this Worker sends.
  const probe = request.method === "GET" ? probeOf(pathname) : null;
  if (probe !== null) return answerProbe(env, probe);
  // Nor is password recovery's script, whose token another site's page can't send, since its header
  // takes a preflight nothing here answers.
  if (pathname === RECOVERY_PATH) return resetPassword(request, env);
  // A browser's report of what a page's policy blocked comes without the page's cookies or origin,
  // and from any browser the page reached.
  if (pathname === CSP_REPORT_PATH) return cspReport(request);
  // Nor is Memberful's webhook, which its servers sign with the webhook's secret.
  if (pathname === MEMBERFUL_WEBHOOK_PATH) return memberfulWebhook(request, env);
  // Nor is the single sign-on provider's back-channel logout, whose token its keys sign.
  if (pathname === SSO_LOGOUT_PATH) return ssoBackchannelLogout(request, env);
  const write = request.method !== "GET" && request.method !== "HEAD";
  // Nor is an app's authorization server, reading who Ember is.
  if (pathname === CLIENT_DOCUMENT_PATH && !write) return clientDocument(request);
  // Nor are a room's files, to whoever has the address, whatever their browser.
  // Nor are the AI apps that connect to Ember, whose requests carry a token of their own, or nothing.
  const outside = outsideAction(request, env, pathname);
  if (outside) return write && isOutsideRegistration(pathname) && (await isFromBannedAddress(request, env)) ? tooManyRequests() : outside();
  const file = fileAddressOf(pathname);
  if (file) return write ? notFound(request) : serveFile(request, env, file);
  const action = apiAction(request, env, pathname) ?? botAction(request, env, pathname);
  // First: once a route is found, so an unknown address still answers 404, a banned IP address can't
  // change anything, sign in or join.
  if (write && action && (await isFromBannedAddress(request, env))) return tooManyRequests();
  // Then: a browser too old for the app has nothing to sign in to.
  if (isFromUnsupportedBrowser(request)) return unsupportedBrowserPage(request, env);
  if (write && pathname.startsWith("/api/") && isCrossSite(request)) return problem(422, "Requests from other sites are refused");
  // Nor can another site's page read the API, but for a socket's upgrade, which is checked where it's answered.
  const upgrading = request.headers.get("Upgrade") === "websocket";
  if (!write && !upgrading && pathname.startsWith("/api/") && isReadFromAnotherSite(request)) return problem(422, "Requests from other sites are refused");
  if (action) return action();
  if (pathname.startsWith("/api/")) return problem(404, "Not found");
  if (pathname === MEMBERFUL_SIGN_IN_PATH) return startMemberfulSignIn(request, env);
  // Signing in, which a banned IP address can't do, though it's a GET.
  if (pathname === MEMBERFUL_CALLBACK_PATH) return (await isFromBannedAddress(request, env)) ? tooManyRequests() : finishMemberfulSignIn(request, env);
  if (pathname === SSO_SIGN_IN_PATH) return startSsoSignIn(request, env);
  if (pathname === SSO_CALLBACK_PATH) return (await isFromBannedAddress(request, env)) ? tooManyRequests() : finishSsoSignIn(request, env);
  if (isSetupPath(pathname)) return setupPage(request, env);
  if (pathname === SIGN_UP_PATH) return signUpPage(request, env);
  if (pathname === INVITATION_PATH) return invitationPage(request, env);
  if (pathname === EMAIL_SIGN_UP_PATH) return emailSignUpPage(request, env);
  if (pathname === PASSWORD_RESET_PATH) return passwordResetPage(request, env);
  if (pathname === TURNSTILE_CHECK_PATH) return turnstileCheckPage(request);
  const joinCode = joinCodeOf(pathname);
  if (joinCode !== null) return joinPage(request, env, joinCode);
  if (pathname === TRANSFER_PATH) return transferPage(request, env);
  const manifestFormat = manifestFormatOf(pathname);
  if (manifestFormat !== null && !write) return manifest(env, manifestFormat);
  if (pathname.startsWith("/qr_code/")) return showQrCode(request, env);
  const avatarToken = avatarTokenOf(pathname);
  if (avatarToken !== null) return showAvatar(request, env, avatarToken);
  if (isAccountLogoPath(pathname)) return showAccountLogo(request, env);
  const page = write ? null : workspacePageOf(pathname);
  if (page?.page === "person") return personPage(request, env, pathname, page.userId);
  if (page?.page === "bot-settings") return botPage(request, env, pathname, page.userId);
  if (page?.page === "agent-settings") return agentPage(request, env, pathname, page.agentId);
  if (page?.page === "app-settings") return appPage(request, env, pathname, page.appId);
  if (pathname === OUTSIDE_AUTHORIZE_PATH && !write) return outsideConnectPage(request, env, pathname);
  return anyOtherPage(request, env, pathname);
}

/**
 * What an exception answers: JSON from the API and the bot API, and Campfire's 500 page otherwise.
 * Setup's form holds the first administrator's password, and its check the setup password, and recovery
 * its token and a new password, so there the log says only that the request failed, and a bot's key is
 * filtered out of its address, as Campfire's log filters it.
 */
function failure(request: Request, pathname: string, error: unknown): Response {
  // A JSON body over the limit is refused as too large, rather than failed on.
  if (error instanceof BodyTooLarge) return problem(413, error.message);
  const holdsSecrets = pathname === "/api/first_run" || pathname === "/api/first_run/check" || pathname === RECOVERY_PATH;
  console.error(`${request.method} ${withoutBotKeys(pathname)} failed:`, holdsSecrets ? "500 Internal Server Error" : error);
  if (pathname.startsWith("/api/")) return problem(500, "Something went wrong");
  if (isBotPath(pathname)) return exception(500);
  return failed(request);
}

export default {
  // Everything but the built app's static files comes here first (`run_worker_first`), page loads
  // included, so each answer gets the headers in headers.ts.
  async fetch(request, env): Promise<Response> {
    if (!isHttps(request) && requiresHttps(request, env)) return redirectToHttps(request);
    const { pathname } = urlOf(request);
    // /up skips Campfire's before-actions, being Rails' health check, so it's never checked and carries
    // no version, and Active Storage's files, which Campfire's controllers don't serve, carry none either.
    const isUp = isUpPath(pathname) && (request.method === "GET" || request.method === "HEAD");
    const isFile = fileAddressOf(pathname) !== null;
    const response = isUp ? up(request) : await route(request, env, pathname).catch((error: unknown) => failure(request, pathname, error));
    return withHeaders(response, request, env, { version: !isUp && !isFile, policy: !isFile });
  },
} satisfies ExportedHandler<Env>;
