import { useContext, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import {
  AVATAR_TOO_LARGE,
  MAX_AVATAR_SIZE,
  MAX_BIO_LENGTH,
  MAX_EMAIL_ADDRESS_LENGTH,
  MAX_PASSWORD_LENGTH,
  MAX_USER_NAME_LENGTH,
  MAX_WEBSITE_LENGTH,
  MEMBERFUL_CONNECTED_NOTICE,
  MEMBERFUL_DISCONNECTED_NOTICE,
  MIN_PASSWORD_LENGTH,
  PASSWORD_RESET_PATH,
  withEmailAddress,
  type AccountDeletion,
  type DirectoryUser,
  type Me,
  type MemberfulStatus,
  type Profile,
  type ProfileAnswer,
  type ProfileChanges,
  type SidebarRoom,
  type ThemeName,
} from "@ember/protocol";
import { MEMBERFUL_WITH_SSO, SSO_DISCONNECTED_NOTICE, SSO_WITH_MEMBERFUL, type SsoStatus } from "@ember/protocol/sso";
import type { HangSounds } from "@ember/protocol/hangs";
import { AUTH_FORM } from "@/components/auth-page";
import { FIELD_INPUT, Field, SubmitButton } from "@/components/field";
import { useFlash } from "@/components/flash";
import { LogOut } from "@/components/icons/iconoir";
import { Input } from "@/components/ui/input";
import { UsernameField } from "@/components/username-field";
import { useAccount } from "@/hooks/use-account";
import { PeopleContext } from "@/hooks/use-directory";
import { useMounted } from "@/hooks/use-mounted";
import { usePush } from "@/hooks/use-push";
import { leave, useBackPath } from "@/hooks/use-route";
import { useTitle } from "@/hooks/use-title";
import { changeAvatar, changeProfile, fetchProfile, isSignedOut, removeAvatar } from "@/lib/api";
import { avatarVariantOf } from "@/lib/previews";
import { pushEndpoint } from "@/lib/push";
import type { RoomAnswer } from "@/lib/room-list";
import { cn } from "@/lib/utils";
import { AnswerLevels } from "./answer-levels";
import { BlockedPeople } from "./blocked-people";
import { ConversationNotifications } from "./conversation-notifications";
import { DeleteAccount } from "./delete-account";
import { HangSoundSwitches } from "./hang-sound-switches";
import { PauseNotifications } from "./pause-notifications";
import { MemberfulConnection } from "./memberful-connection";
import { InstallInstructions } from "./notification-help";
import { HEADER_TEXT_BUTTON } from "./page-header";
import { PicturePicker } from "./picture-picker";
import { PageHeading, Panel, SettingsPage } from "./settings-page";
import { SignInLink } from "./sign-in-link";
import { SingleSignOnConnection } from "./sso-connection";
import { YourTheme } from "./theme-picker";
import { TranscriptDownload } from "./transcript-download";
import { avatarUrlOf, avatarVersionOf } from "./user-avatar";
import { YourApps } from "./your-apps";
import { YourOutsideAi } from "./your-outside-ai";

interface Props {
  me: Me;
  /** Your rooms and DMs, as the sidebar's list has them, or null until it has loaded. */
  rooms: SidebarRoom[] | null;
  /** Called as a bell saves your level in a room, with what gives the room the level the server answers. */
  askForRoom: () => (answer: RoomAnswer) => void;
  /** Which of a hang's sounds you hear, as the sidebar's list has them, or null while hangs are off, and until the list has loaded. */
  huddleSounds: HangSounds | null;
  /** Called as a switch saves one of a hang's sounds, with what keeps the sounds the server answers. */
  askForHangSounds: () => (sounds: HangSounds) => void;
  /** Called as Pause notifications pauses them, or resumes them, with what lists you in the people directory as the server answers. */
  askForPause: () => (me: DirectoryUser) => void;
  /** Called as Theme saves the theme you chose, with what has the page show the one the server answers. */
  askForTheme: () => (theme: ThemeName | null) => void;
  /** Signs out, settling with whether it did. */
  onSignOut: () => Promise<boolean>;
  /** Deletes your account and goes to sign in, settling once it's deleted, or failing with why not. */
  onDeleteAccount: (deletion: AccountDeletion) => Promise<void>;
  /** Says why loading or saving failed, as the workspace's alerts do. */
  onFailed: (error: unknown) => void;
}

const FIELDS = ["name", "username", "emailAddress", "bio", "website"] as const;

/** What the profile says once it has saved a new avatar. */
export const AVATAR_CHANGED = "It may take up to 30 minutes to change everywhere.";

/** Your avatar as the page shows it: its address, and whether you've uploaded one, which Remove avatar takes away. */
type Picture = Pick<Profile, "avatarUrl" | "avatar">;

/** The form's fields as typed, but for the passwords, which only their fields hold. */
type Fields = Record<(typeof FIELDS)[number], string>;

/** A profile in the form. */
const fieldsOf = ({ name, username, emailAddress, bio, website }: Profile): Fields => ({
  name,
  username: username ?? "",
  emailAddress: emailAddress ?? "",
  bio: bio ?? "",
  website: website ?? "",
});

/**
 * The fields `typed` differently from `saved`, the profile as the page last loaded or saved it, and
 * `password` and `currentPassword` if they're typed. Only they're sent, so a save doesn't put back what
 * another tab has saved since.
 */
function changesOf(saved: Fields, typed: Fields, password: string, currentPassword: string): ProfileChanges {
  const changes: ProfileChanges = password ? { password } : {};
  if (currentPassword) changes.currentPassword = currentPassword;
  for (const field of FIELDS) if (typed[field] !== saved[field]) changes[field] = typed[field];
  return changes;
}

/**
 * `changes` with this browser's push subscription named, if it has one and they hold a new password,
 * which forgets the rest of your browsers' subscriptions.
 */
async function keepingThisBrowsersPush(changes: ProfileChanges): Promise<ProfileChanges> {
  const endpoint = changes.password ? await pushEndpoint() : null;
  return endpoint ? { ...changes, pushSubscriptionEndpoint: endpoint } : changes;
}

/**
 * The form once `sent` is saved as `saved`: each field still as it was sent shows what's saved, which
 * may hold another tab's change. Whatever was typed meanwhile stays.
 */
function settled(typed: Fields, sent: Fields, saved: Fields): Fields {
  const fields = { ...typed };
  for (const field of FIELDS) if (typed[field] === sent[field]) fields[field] = saved[field];
  return fields;
}

/** Whether `a` and `b` have the same Memberful account connected, as the section names it, or none. */
function sameMemberfulAccount(a: MemberfulStatus | null, b: MemberfulStatus | null): boolean {
  const [connected, other] = [a?.connected, b?.connected];
  return connected && other ? connected.name === other.name && connected.emailAddress === other.emailAddress : !connected === !other;
}

/** What the new password field adds that saving one disconnects: the accounts elsewhere you've connected, or nothing. */
function disconnectsWithNewPassword(memberful: MemberfulStatus | null, sso: SsoStatus | null): string {
  if (memberful?.connected && sso?.connected) return " Changing it disconnects Memberful and single sign-on.";
  if (memberful?.connected) return " Changing it disconnects Memberful.";
  return sso?.connected ? " Changing it disconnects single sign-on." : "";
}

/**
 * Your profile: how to install Ember, for the browsers that get steps, then your avatar, which a photo
 * picked saves at once, showing it meanwhile, with the notice "It may take up to 30 minutes to change
 * everywhere.", and Remove avatar takes away, then your name, username, email address, a new password,
 * unless Memberful or single sign-on signs you in without one, your current password while you have
 * one, which changing your email address or password takes, your bio, and your website, which your
 * card and page link, as the server keeps it, with https:// before one typed without, all of which
 * Save changes saves with the notice "✓", keeping the page, then, while members sign in with
 * Memberful, connecting your Memberful account, with a code Ember emails while it can, which shows the
 * notice "Your Memberful account is connected.", or the one you've connected, which Disconnect Memberful
 * unlinks with the notice "Your Memberful account is disconnected.", then, likewise, while members sign
 * in with single sign-on, connecting your account at the provider, then, while Ember AI is on, how much
 * @ember thinks and how long it answers you, then, while hangs are on, which of a hang's sounds you
 * hear, then your notification level in each of your rooms and DMs, then a sign-in
 * link for you, a new one each time the page loads or saves, then Delete my account, and Log out in
 * the top bar. Go Back returns to the page it was opened from. Your avatar, name, username, bio and
 * website reach everyone's open pages at once, through the workspace socket, as they reach the rail.
 */
export function ProfilePage({ me, rooms, askForRoom, huddleSounds, askForHangSounds, askForPause, askForTheme, onSignOut, onDeleteAccount, onFailed }: Props) {
  const [fields, setFields] = useState<Fields | null>(null);
  /** The profile as the page last loaded or saved it. */
  const saved = useRef<Fields | null>(null);
  const [picture, setPicture] = useState<Picture | null>(null);
  /** The address of the photo picked, shown while it saves. */
  const [picked, setPicked] = useState<string | null>(null);
  const [savingPicture, setSavingPicture] = useState(false);
  const [transferId, setTransferId] = useState<string | null>(null);
  /** Whether you have a password, which the form then asks for to change your email address or password. */
  const [hasPassword, setHasPassword] = useState(false);
  /** Whether Ember can email password reset codes, so Profile can link to resetting a forgotten current password. */
  const [canResetPassword, setCanResetPassword] = useState(false);
  /**
   * Your name as the profile last loaded or saved it, which Delete my account asks someone without a
   * password to type, as the server has it: a name saved while the workspace socket is down reaches
   * `me` only once it's back. A photo's answer, which can arrive after a save, has the name from before.
   */
  const [savedName, setSavedName] = useState(me.name);
  /**
   * Your email address as the profile last loaded or saved it, which signing in with your password takes,
   * so disconnecting Memberful needs it, and which asking for a code to connect Memberful offers: from
   * loading and saving the profile alone, which change it, so a photo's answer arriving late doesn't take it away.
   */
  const [savedEmailAddress, setSavedEmailAddress] = useState<string | null>(null);
  const hasEmailAddress = savedEmailAddress !== null;
  /** The Memberful account you've connected, or none to connect yet, or null while there's nothing to show. */
  const [memberful, setMemberful] = useState<MemberfulStatus | null>(null);
  /** The account at the single sign-on provider you've connected, or none to connect yet, or null while there's nothing to show. */
  const [sso, setSso] = useState<SsoStatus | null>(null);
  /** Whether you need Memberful, or single sign-on, to sign in while it's the only way in, unlike administrators and the people they invite. */
  const [membershipNeeded, setMembershipNeeded] = useState(true);
  /** Which model @ember answers you with, how much it thinks and how long its answers are, or null while Ember AI is off. */
  const [assistant, setAssistant] = useState<Profile["assistant"]>(null);
  /** The connected apps you can sign in to yourself, each with your sign-in to it, if you've made one. */
  const [apps, setApps] = useState<Profile["apps"]>([]);
  const [outsideAi, setOutsideAi] = useState<Profile["outsideAi"]>(null);
  const [saving, setSaving] = useState(false);
  const passwordInput = useRef<HTMLInputElement>(null);
  const currentPasswordInput = useRef<HTMLInputElement>(null);
  /**
   * Where you stand with Memberful as the last change made here answered it, connecting your account with a
   * code, or disconnecting it with Disconnect or a new password, or null before one, which an answer arriving
   * late, from before it, doesn't undo: connecting on Memberful's page reloads the page.
   */
  const changedMemberful = useRef<{ memberful: MemberfulStatus | null } | null>(null);
  /** Likewise for your account at the single sign-on provider. */
  const disconnectedSso = useRef(false);
  const account = useAccount();
  const people = useContext(PeopleContext);
  const back = useBackPath();
  const flash = useFlash();
  const mounted = useMounted();
  const { platform } = usePush();
  useTitle(me.name);

  useEffect(() => {
    let stopped = false;
    fetchProfile().then(
      (answer) => {
        if (stopped) return;
        saved.current = fieldsOf(answer.profile);
        setFields(saved.current);
        setSavedName(answer.profile.name);
        setSavedEmailAddress(answer.profile.emailAddress);
        showAnswer(answer);
        // Only from here and the Ember AI section's own saves, as a save of the profile or a photo can
        // answer after a change there, with your model and levels from before it.
        setAssistant(answer.profile.assistant);
        // The same goes for the Apps section, which signing out there changes.
        setApps(answer.profile.apps);
        setOutsideAi(answer.profile.outsideAi);
      },
      (error: unknown) => {
        // A page left before its profile loads only reports a session that's ended, which goes to sign in.
        if (!stopped || isSignedOut(error)) onFailed(error);
      },
    );
    return () => void (stopped = true);
  }, [onFailed]);

  // The picked photo's address is let go of once the saved one takes its place.
  useEffect(() => () => void (picked && URL.revokeObjectURL(picked)), [picked]);

  /**
   * Shows your avatar, whether you have a password, where you stand with Memberful and single sign-on and whether you need
   * it, and a new sign-in link, as an answer has them. An answer can arrive after a later one, as a
   * profile's save can after a photo's, and the later avatar stays then.
   */
  function showAnswer({ profile, transferId }: ProfileAnswer) {
    const answered = { avatarUrl: profile.avatarUrl, avatar: profile.avatar };
    setPicture((shown) => (shown && avatarVersionOf(shown.avatarUrl) > avatarVersionOf(answered.avatarUrl) ? shown : answered));
    // Nothing takes a password away, so an answer arriving late doesn't hide the field.
    setHasPassword((had) => had || profile.password);
    setCanResetPassword(profile.passwordResetCodes === true);
    // Once your Memberful account is connected or disconnected here, an answer arriving late, as a photo's can,
    // that doesn't have it so, the account that's connected included, shows it as the change left it.
    const { memberful } = profile;
    const changed = changedMemberful.current;
    setMemberful(changed && !sameMemberfulAccount(changed.memberful, memberful) ? changed.memberful : memberful);
    const { sso } = profile;
    setSso(disconnectedSso.current && sso?.connected ? (sso.ssoOnly ? { ...sso, connected: null } : null) : sso);
    setMembershipNeeded(profile.membershipNeeded);
    setTransferId(transferId);
  }

  /** Shows your profile as connecting your Memberful account with a code answered it, with the notice. */
  function connectedMemberful(answer: ProfileAnswer) {
    changedMemberful.current = { memberful: answer.profile.memberful };
    showAnswer(answer);
    flash("notice", MEMBERFUL_CONNECTED_NOTICE);
  }

  /** Shows your profile as disconnecting your Memberful account answered it, with the notice. */
  function disconnected(answer: ProfileAnswer) {
    changedMemberful.current = { memberful: answer.profile.memberful };
    showAnswer(answer);
    flash("notice", MEMBERFUL_DISCONNECTED_NOTICE);
  }

  /** Shows your profile as disconnecting your account at the single sign-on provider answered it, with the notice. */
  function disconnectedFromSso(answer: ProfileAnswer) {
    disconnectedSso.current = true;
    showAnswer(answer);
    flash("notice", SSO_DISCONNECTED_NOTICE);
  }

  /** Saves `file` as your avatar, once a photo is picked. */
  const saveAvatar = (file: File) => {
    if (file.size > MAX_AVATAR_SIZE) return flash("alert", AVATAR_TOO_LARGE);
    setPicked(URL.createObjectURL(file));
    savePicture(avatarVariantOf(file).then((variant) => changeAvatar({ file, variant })), AVATAR_CHANGED);
  };

  /** Shows your avatar as `change` saves it, flashing `notice` once it has. */
  function savePicture(change: Promise<ProfileAnswer>, notice?: string) {
    setSavingPicture(true);
    change.then(
      (answer) => {
        if (!mounted.current) return;
        setSavingPicture(false);
        setPicked(null);
        showAnswer(answer);
        if (notice) flash("notice", notice);
      },
      (error: unknown) => {
        if (!mounted.current && !isSignedOut(error)) return;
        setSavingPicture(false);
        setPicked(null);
        onFailed(error);
      },
    );
  }

  const change = (field: keyof Fields) => (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setFields((fields) => fields && { ...fields, [field]: event.target.value });

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!fields || !saved.current || saving) return;
    setSaving(true);
    const sent = fields;
    const password = passwordInput.current?.value ?? "";
    const currentPassword = currentPasswordInput.current?.value ?? "";
    keepingThisBrowsersPush(changesOf(saved.current, sent, password, currentPassword)).then(changeProfile).then(
      (answer) => {
        if (!mounted.current) return;
        setSaving(false);
        const now = fieldsOf(answer.profile);
        saved.current = now;
        setSavedName(answer.profile.name);
        setFields((fields) => fields && settled(fields, sent, now));
        setSavedEmailAddress(answer.profile.emailAddress);
        // The passwords leave their fields, unless others were typed meanwhile.
        if (passwordInput.current?.value === password) passwordInput.current.value = "";
        if (currentPasswordInput.current?.value === currentPassword) currentPasswordInput.current.value = "";
        // A new password disconnects the accounts elsewhere, as Disconnect does, while your email address
        // lets it sign you in, so an answer arriving late, as a photo's can, doesn't show them connected again.
        if (password !== "") {
          if (!answer.profile.memberful?.connected) changedMemberful.current = { memberful: answer.profile.memberful };
          if (!answer.profile.sso?.connected) disconnectedSso.current = true;
        }
        showAnswer(answer);
        flash("notice", "✓");
      },
      (error: unknown) => {
        if (!mounted.current && !isSignedOut(error)) return;
        setSaving(false);
        onFailed(error);
      },
    );
  };

  // Another tab's change reaches the people directory, whose address is the later one then.
  const listed = avatarUrlOf(people, me);
  const avatarUrl = picture && avatarVersionOf(picture.avatarUrl) >= avatarVersionOf(listed) ? picture.avatarUrl : listed;
  // Someone Memberful or single sign-on signs in who has no password is given none, as the Worker refuses one: it's their way in.
  const signsInElsewhereAlone = !hasPassword && Boolean(memberful?.connected || sso?.connected);
  // A way in signs nobody in while the other is the only way in without it, as the Worker has it (`rulesOf`).
  const ssoName = sso?.name ?? "single sign-on";
  const memberfulClosed = account.ssoSignIn && !account.memberfulSignIn ? `Signing in with Memberful is off while members sign in with ${ssoName}.` : undefined;
  const ssoClosed = account.memberfulSignIn && !account.ssoSignIn ? `Signing in with ${ssoName} is off while members sign in with Memberful.` : undefined;

  const logOut = (
    <button type="button" onClick={() => leave(onSignOut)} className={HEADER_TEXT_BUTTON}>
      <LogOut className="h-5 w-[1.3em]" />
      <span>Log out</span>
    </button>
  );

  return (
    <SettingsPage back={back} links={logOut}>
      <Panel aria-busy={fields === null} className="flex flex-col gap-x-[1ch] gap-y-4">
        <PageHeading title="Your profile">Manage how you appear to the people in your workspace.</PageHeading>
        <InstallInstructions platform={platform} />
        <PicturePicker
          id="user_avatar"
          src={picked ?? avatarUrl}
          alt="Your avatar"
          label="Upload avatar"
          description="Choose a profile photo"
          onChoose={saveAvatar}
          disabled={!picture || savingPicture}
          remove={picture?.avatar ? { label: "Remove avatar", onRemove: () => savePicture(removeAvatar()) } : null}
        />
        <form onSubmit={save} className={AUTH_FORM}>
          {/* Nothing is focused as the page opens. */}
          <Field id="user_name" label="Name" translation="user_name">
            <Input
              id="user_name"
              autoComplete="name"
              placeholder="Enter your name"
              maxLength={MAX_USER_NAME_LENGTH}
              required
              data-1p-ignore
              disabled={!fields}
              value={fields?.name ?? ""}
              onChange={change("name")}
              className={FIELD_INPUT}
            />
          </Field>
          <UsernameField value={fields?.username ?? ""} onChange={(username) => setFields((fields) => fields && { ...fields, username })} disabled={!fields} />
          <Field id="user_email_address" label="Email address" translation="email_address">
            <Input
              id="user_email_address"
              type="email"
              autoComplete="username"
              placeholder="Enter your email address"
              maxLength={MAX_EMAIL_ADDRESS_LENGTH}
              disabled={!fields}
              value={fields?.emailAddress ?? ""}
              onChange={change("emailAddress")}
              className={FIELD_INPUT}
            />
          </Field>
          {!signsInElsewhereAlone && (
            <Field id="user_password" label="New password" translation="update_password">
              {/* Uncontrolled, so what's typed never reaches its `value` attribute, where custom CSS could read it. */}
              <Input
                ref={passwordInput}
                id="user_password"
                type="password"
                autoComplete="new-password"
                placeholder="Change password"
                minLength={MIN_PASSWORD_LENGTH}
                maxLength={MAX_PASSWORD_LENGTH}
                aria-describedby="profile-password-help"
                disabled={!fields}
                className={FIELD_INPUT}
              />
              <p id="profile-password-help" className="text-[0.8em] text-muted-foreground">
                {/* Someone who signed in with just a name has no password, nor has someone who joined with Memberful or single sign-on once it no longer signs them in. */}
                {fields && !hasPassword ? "Leave blank to keep signing in without a password." : "Leave blank to keep your current password."}
                {/* As the one it replaces connected it, while it's saved with an email address to sign in by. */}
                {fields && hasPassword && fields.emailAddress.trim() !== "" && disconnectsWithNewPassword(memberful, sso)}
              </p>
            </Field>
          )}
          {hasPassword && (
            <Field id="user_current_password" label="Current password" translation="password">
              {/* Uncontrolled too, and asked for as sign-in asks for it. */}
              <Input
                ref={currentPasswordInput}
                id="user_current_password"
                type="password"
                autoComplete="current-password"
                placeholder="Enter your password"
                maxLength={MAX_PASSWORD_LENGTH}
                aria-describedby="profile-current-password-help"
                disabled={!fields}
                className={FIELD_INPUT}
              />
              <p id="profile-current-password-help" className="text-[0.8em] text-muted-foreground">
                Needed to change your email address or password.
                {canResetPassword && savedEmailAddress && (
                  <>
                    {" "}
                    <a
                      href={withEmailAddress(PASSWORD_RESET_PATH, savedEmailAddress)}
                      className="text-foreground underline underline-offset-3 hover:text-muted-foreground"
                    >
                      Forgot your password?
                    </a>
                  </>
                )}
              </p>
            </Field>
          )}
          <Field id="user_bio" label="Bio" translation="bio">
            {/* Campfire's `.input` as a textarea: three rows, which you can make taller. */}
            <textarea
              id="user_bio"
              rows={3}
              placeholder="A few words about yourself…"
              maxLength={MAX_BIO_LENGTH}
              disabled={!fields}
              value={fields?.bio ?? ""}
              onChange={change("bio")}
              className={cn("w-full border placeholder:text-muted-foreground disabled:opacity-50", FIELD_INPUT, "resize-y")}
            />
          </Field>
          <Field id="user_website" label="Website">
            {/* Text, not a URL field, which would refuse an address typed without https://, as people type them. */}
            <Input
              id="user_website"
              inputMode="url"
              autoComplete="url"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="Enter your website’s address"
              maxLength={MAX_WEBSITE_LENGTH}
              disabled={!fields}
              value={fields?.website ?? ""}
              onChange={change("website")}
              className={FIELD_INPUT}
            />
          </Field>
          <SubmitButton disabled={!fields || saving}>Save changes</SubmitButton>
        </form>
        {memberful && (
          <MemberfulConnection
            connected={memberful.connected}
            membersOnly={memberful.membersOnly}
            codes={memberful.codes === true}
            emailAddress={savedEmailAddress ?? ""}
            hasPassword={hasPassword}
            hasEmailAddress={hasEmailAddress}
            membershipNeeded={membershipNeeded}
            signsInOtherwise={!hasPassword && sso?.connected ? MEMBERFUL_WITH_SSO : undefined}
            closed={memberfulClosed}
            onConnected={connectedMemberful}
            onDisconnected={disconnected}
            onFailed={onFailed}
          />
        )}
        {sso && (
          <SingleSignOnConnection
            name={sso.name}
            connected={sso.connected}
            ssoOnly={sso.ssoOnly}
            hasPassword={hasPassword}
            hasEmailAddress={hasEmailAddress}
            membershipNeeded={membershipNeeded}
            signsInOtherwise={!hasPassword && memberful?.connected ? SSO_WITH_MEMBERFUL : undefined}
            closed={ssoClosed}
            onDisconnected={disconnectedFromSso}
            onFailed={onFailed}
          />
        )}
        <YourTheme me={me} askForTheme={askForTheme} onFailed={onFailed} />
        {assistant && <AnswerLevels assistant={assistant} onChanged={setAssistant} onFailed={onFailed} />}
        {apps.length > 0 && <YourApps apps={apps} onChanged={setApps} onFailed={onFailed} />}
        {outsideAi && <YourOutsideAi connections={outsideAi} onChanged={setOutsideAi} onFailed={onFailed} />}
        <PauseNotifications meId={me.id} askForPause={askForPause} onFailed={onFailed} />
        {huddleSounds && <HangSoundSwitches sounds={huddleSounds} askForSounds={askForHangSounds} onFailed={onFailed} />}
        {rooms && <ConversationNotifications me={me} rooms={rooms} askForRoom={askForRoom} onFailed={onFailed} />}
        <TranscriptDownload heading="Transcript" description="Download every room and DM you're in, as Markdown or JSON. Replies stay with the message they reply to." />
        <BlockedPeople />
        {transferId && <SignInLink transferId={transferId} mine />}
        {fields && <DeleteAccount name={savedName} hasPassword={hasPassword} onDelete={onDeleteAccount} onFailed={onFailed} />}
      </Panel>
    </SettingsPage>
  );
}
