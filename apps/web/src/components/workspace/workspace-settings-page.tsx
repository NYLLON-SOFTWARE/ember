import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  JOIN_LINE_ROOM_SIZE,
  LOGO_TOO_LARGE,
  MAX_ACCOUNT_NAME_LENGTH,
  MAX_LOGO_SIZE,
  MAX_TAGLINE_LENGTH,
  type Account,
  type AccountChanges,
  type AccountSettings,
  type DirectoryUser,
  type EmailInvitation,
  type EmberAddresses,
  type Me,
  type PersonRole,
  type ReleaseCheck,
  type RoomId,
  type SavedRoomLayout,
  type SidebarRoom,
  type SidebarSection,
  type WorkspaceSettings,
} from "@ember/protocol";
import type { HangVideoQuality } from "@ember/protocol/hangs";
import type { MemberfulSaved } from "@ember/protocol/memberful";
import { AccountLogo, STOCK_LOGO } from "@/components/account-logo";
import { FIELD_INPUT, Field, SubmitButton } from "@/components/field";
import { useFlash } from "@/components/flash";
import { Crown, Plus } from "@/components/icons/iconoir";
import { scrollMainContentToTop } from "@/components/main-content";
import { PageLink } from "@/components/page-link";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useAccount } from "@/hooks/use-account";
import { PeopleContext } from "@/hooks/use-directory";
import { useMounted } from "@/hooks/use-mounted";
import { newRoomPath, useHash } from "@/hooks/use-route";
import { useTitle } from "@/hooks/use-title";
import { changeAccount, changeLogo, changeRole, fetchWorkspaceSettings, isSignedOut, regenerateJoinCode, removeLogo, removePerson } from "@/lib/api";
import { HANG_CHAT_TITLE } from "@/lib/hang-chat";
import { logoVariantsOf } from "@/lib/previews";
import { apart } from "@/lib/room-list";
import { cn } from "@/lib/utils";
import { AgentList } from "./agent-list";
import { AppList } from "./app-list";
import { AssistantSettings } from "./assistant-settings";
import { AssistantSetup } from "./assistant-setup";
import { BlockedWordsSettings } from "./blocked-words-settings";
import { CustomDomainSettings } from "./custom-domain-settings";
import { EmberVersion } from "./ember-version";
import { EmailSettings, sendsEmail } from "./email-settings";
import { HangRelay, HangsSettings, HangSwitches, HangVideo } from "./hangs-settings";
import { HangsSetup } from "./hangs-setup";
import { InviteByEmail } from "./invite-by-email";
import { InviteLink } from "./invite-link";
import { MemberfulSetup } from "./memberful-setup";
import { OutsideAiSettings } from "./outside-ai-settings";
import { PeopleList } from "./people-list";
import { ReportsList } from "./reports-list";
import { PicturePicker } from "./picture-picker";
import { RelaySetup } from "./relay-setup";
import { RoomOrder } from "./room-order";
import { SectionNameDialog } from "./section-name-dialog";
import { SettingsLayout, workspaceSectionOf } from "./settings-navigation";
import { CHANGES_SAVED, PageHeading, Panel, SECTION_HEADING, SettingsPage, TITLE, TITLE_LINK } from "./settings-page";
import { SsoSetup } from "./sso-setup";
import { TurnstileSettings } from "./turnstile-settings";
import { TurnstileSetup } from "./turnstile-setup";
import { HowPeopleJoin, WaysToJoin } from "./ways-to-join";

/** The settings Room order and permissions' switches keep to administrators. */
type Restriction = "restrictRoomCreation" | "restrictChannelMentions" | "restrictEveryoneMention";

/** Room order and permissions' switches, in order, each by the setting it saves and what it says. */
const RESTRICTIONS: { setting: Restriction; label: string }[] = [
  { setting: "restrictRoomCreation", label: "Must be admin to create new rooms" },
  { setting: "restrictChannelMentions", label: "Must be admin to use @channel and @here" },
  { setting: "restrictEveryoneMention", label: "Must be admin to use @everyone" },
];

/** What General's switch for the composer's question before a room-wide mention says, as Slack's warning. */
const WARN_BEFORE_NOTIFYING = "Warn before notifying a room of six or more";

/** What General's switch for join lines says, as Slack's Channel Join & Leave Messages does of channels. */
const JOIN_MESSAGES = "Show a message when people join rooms";

interface Props {
  me: Me;
  /** Where Go Back goes: the last room visited. */
  back: string;
  /**
   * Called as the page asks for the workspace, by loading or saving it. What it returns is called with
   * the workspace the server answers, for the rail and sidebar to show.
   */
  askForAccount: () => (account: Account) => void;
  /** Called with the join link's code as the page loads or regenerates it, for the welcome card to show. */
  onJoinCodeChanged: (joinCode: string) => void;
  /** Loads the people directory again, which the page lists people from, settling once it has or failed. */
  reloadPeople: () => Promise<void>;
  /** Called with someone as the page changes them, for the people directory to show. */
  onPersonChanged: (person: DirectoryUser) => void;
  /** Says why loading or saving failed, as the workspace's alerts do. */
  onFailed: (error: unknown) => void;
  /** The rooms in this person's sidebar, as it lists them now, or null until it has. */
  rooms: SidebarRoom[] | null;
  /** The ones of them the shared order ranks, in its order. */
  sharedOrder: RoomId[];
  /** The sidebar's sections, in order, each with which of `rooms` are in it: for an administrator, every section. */
  sections: SidebarSection[];
  /** Called with the layout as the server answers it, once they save the order. */
  onSharedOrderSaved: (layout: SavedRoomLayout) => void;
  /** Called once a section is made, renamed or deleted, for the sidebar to load again, settling once it has or failed. */
  onSectionsChanged: () => Promise<void>;
  /** Called with null when the session has expired. */
  onSessionChanged: (me: Me | null) => void;
  /** For an administrator, the release this Ember is and the newest one, once the Worker has said, or else null. */
  release: ReleaseCheck | null;
  /** Asks the Worker that afresh, as General's Check for updates does, settling once it's answered, which `release` then says. */
  onCheckForUpdates: () => Promise<void>;
  /** Called whenever email settings are loaded or updated so settings notifications stay in sync. */
  onEmailConfiguredChanged?: (configured: boolean) => void;
}

/**
 * Workspace settings, in seven sections, of which the address's fragment shows one, all of them staying
 * drawn so what's typed in one waits there while another shows:
 *
 * - General, where administrators first see which release of Ember this is, and when a newer one is out,
 *   which Check for updates asks GitHub again, then change the workspace's icon, which one picked saves
 *   at once, showing it meanwhile, and Remove icon takes away, then rename the workspace, give it a
 *   tagline, and show or hide the translation buttons, which Save changes saves together. Members see
 *   its icon, name and tagline.
 *   The rail's icons are in Custom styles (`NavigationIconSettings`), where the project's owner moved
 *   them.
 * - Rooms and permissions: New room, which members don't get while only administrators can create
 *   rooms, and for administrators, New section, then the switch that says so, the switches that keep
 *   @channel and @here, and @everyone, to administrators, as Slack's settings do, and the rooms' order for
 *   everyone, in their sections, each room linking to its settings.
 * - Membership: for administrators, the Reports list first, then who can join, with switches for Open,
 *   the join link, which they can regenerate, Memberful and single sign-on, which Set up single sign-on
 *   sets up, Invite by email, and whether Cloudflare Turnstile checks who joins,
 *   or for members, the links that let people in, then the administrators and members, whom
 *   administrators can make administrators or members and remove.
 * - Domain settings: for administrators, the custom domain Ember answers at.
 * - Email: for administrators, how Ember sends email (Resend or Cloudflare Email Service), its From
 *   address, sending a test email, and stopping email.
 * - AI assistant: for administrators, whether Ember's AI agents run on models through Cloudflare AI
 *   Gateway, which Set up Ember AI connects, and while they do, the agents, @ember first, each linking to
 *   its page, and New agent. Then whether AI apps, such as Claude, may connect to Ember as the people in
 *   it (Outside AI).
 * - Hangs: for administrators, whether hangs are on, through the Realtime SFU app whose keys Set up
 *   hangs takes, and while they are, whether people may turn their cameras on in them and share their
 *   screens, and whether hangs have a relay, by the TURN key Set up the relay takes.
 */
export function WorkspaceSettingsPage({
  me,
  back,
  askForAccount,
  onJoinCodeChanged,
  reloadPeople,
  onPersonChanged,
  onFailed,
  rooms,
  sharedOrder,
  sections,
  onSharedOrderSaved,
  onSectionsChanged,
  onSessionChanged,
  release,
  onCheckForUpdates,
  onEmailConfiguredChanged,
}: Props) {
  const [settings, setSettings] = useState<WorkspaceSettings | null>(null);
  // Latest email settings, kept in a ref so even mid-save unmounts compute sendsEmail accurately.
  const emailNow = useRef<WorkspaceSettings["email"] | null>(null);
  // How many reports are open, as the sidebar last heard, and how many times it has heard, which the Reports list loads again on.
  const openReports = useContext(SettingsLayout)?.openReports ?? 0;
  const reportsHeard = useContext(SettingsLayout)?.reportsHeard ?? 0;
  // What's typed in Workspace name and Tagline, or null for either while it's as the workspace has it,
  // when the field follows the workspace socket, so that saving one never puts back what another tab
  // changed in the other.
  const [typedName, setTypedName] = useState<string | null>(null);
  const [typedTagline, setTypedTagline] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /** The address of the logo picked, shown while it saves. */
  const [pickedLogo, setPickedLogo] = useState<string | null>(null);
  const [savingLogo, setSavingLogo] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  // Where the Hide translation buttons, Warn before notifying and join messages switches were moved to,
  // until Save changes saves them with the name.
  const [hidingTranslations, setHidingTranslations] = useState<boolean | null>(null);
  const [warning, setWarning] = useState<boolean | null>(null);
  const [showingJoins, setShowingJoins] = useState<boolean | null>(null);
  // Where each of Room order and permissions' switches was moved to, while that's saved.
  const [restricting, setRestricting] = useState<Partial<Record<Restriction, boolean>>>({});
  const [settingUpTurnstile, setSettingUpTurnstile] = useState(false);
  // Set up Memberful, while it's open, with what to go on to once it has kept the keys.
  const [memberfulSetup, setMemberfulSetup] = useState<{ then?: () => void } | null>(null);
  const [settingUpAssistant, setSettingUpAssistant] = useState(false);
  const [settingUpHangs, setSettingUpHangs] = useState(false);
  // Set up single sign-on, while it's open, with what to go on to once it closes with the provider saved.
  const [ssoSetup, setSsoSetup] = useState<{ then?: () => void } | null>(null);
  const [settingUpRelay, setSettingUpRelay] = useState(false);
  const [makingSection, setMakingSection] = useState(false);
  const account = useAccount();
  const name = typedName ?? account.name;
  const tagline = typedTagline ?? account.tagline;
  const people = useContext(PeopleContext);
  // The people as they are now, for answers that come later.
  const peopleNow = useRef(people);
  useLayoutEffect(() => {
    peopleNow.current = people;
  }, [people]);
  const flash = useFlash();
  const mounted = useMounted();
  const section = workspaceSectionOf(useHash());
  useTitle("Community settings");

  // Another section starts at its top: the page scrolls up as the fragment changes.
  useLayoutEffect(scrollMainContentToTop, [section]);

  // A page that has gone only reports a session that's ended, which goes to sign in.
  const listPeople = useCallback(
    () => void reloadPeople().catch((error: unknown) => (mounted.current || isSignedOut(error)) && onFailed(error)),
    [reloadPeople, onFailed, mounted],
  );

  // Everyone's listed as the page loads, rather than as the directory last loaded.
  useEffect(() => listPeople(), [listPeople]);

  // Loaded again when someone makes them an administrator or a member, which changes what they can do here.
  const administrator = me.administrator;
  useEffect(() => {
    let stopped = false;
    const answered = askForAccount();
    fetchWorkspaceSettings().then(
      (settings) => {
        if (stopped) return;
        emailNow.current = settings.email;
        setSettings(settings);
        setTypedName(null);
        setTypedTagline(null);
        answered(settings.account);
        if (settings.canAdminister) onEmailConfiguredChanged?.(sendsEmail(settings.email));
        // Only administrators have the welcome card, and they're always given the code.
        if (settings.joinCode !== null) onJoinCodeChanged(settings.joinCode);
      },
      (error: unknown) => {
        // A page left before its settings load only reports a session that's ended, which goes to sign in.
        if (!stopped || isSignedOut(error)) onFailed(error);
      },
    );
    return () => void (stopped = true);
  }, [administrator, askForAccount, onEmailConfiguredChanged, onJoinCodeChanged, onFailed]);

  // Memberful turned on elsewhere, by an administrator who gave Set up Memberful the keys there, which
  // this page hasn't heard of: Memberful's settings are loaded again, rather than the card saying Ember
  // has no keys.
  const memberfulOn = account.memberfulJoin;
  const memberfulWasOn = useRef(memberfulOn);
  const memberfulUnknown = settings?.memberfulSite === null;
  useEffect(() => {
    const turnedOn = memberfulOn && !memberfulWasOn.current;
    memberfulWasOn.current = memberfulOn;
    if (!turnedOn || !memberfulUnknown) return;
    fetchWorkspaceSettings().then(
      ({ memberfulSite, memberfulWebhooks, memberfulKeys, memberfulSiteKept }) =>
        mounted.current && setSettings((settings) => settings && { ...settings, memberfulSite, memberfulWebhooks, memberfulKeys, memberfulSiteKept }),
      (error: unknown) => (mounted.current || isSignedOut(error)) && onFailed(error),
    );
  }, [memberfulOn, memberfulUnknown, mounted, onFailed]);

  // Single sign-on turned on elsewhere, by an administrator who set its provider up there, likewise: the
  // provider is loaded again, for administrators, whom alone the settings tell of it, rather than the card
  // saying none is set up.
  const ssoOn = account.ssoJoin;
  const ssoWasOn = useRef(ssoOn);
  const ssoUnknown = settings?.canAdminister === true && settings.sso === null;
  useEffect(() => {
    const turnedOn = ssoOn && !ssoWasOn.current;
    ssoWasOn.current = ssoOn;
    if (!turnedOn || !ssoUnknown) return;
    fetchWorkspaceSettings().then(
      ({ sso }) => mounted.current && setSettings((settings) => settings && { ...settings, sso }),
      (error: unknown) => (mounted.current || isSignedOut(error)) && onFailed(error),
    );
  }, [ssoOn, ssoUnknown, mounted, onFailed]);

  // The name, the tagline and whichever of the switches below them were moved, sent together.
  const save = (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    const answered = askForAccount();
    const sent = { name, tagline };
    const hideTranslationButtons = hidingTranslations;
    const warnBeforeNotifying = warning;
    const joinMessages = showingJoins;
    const moved = {
      ...(hideTranslationButtons !== null && { hideTranslationButtons }),
      ...(warnBeforeNotifying !== null && { warnBeforeNotifying }),
      ...(joinMessages !== null && { joinMessages }),
    };
    changeAccount({ ...sent, ...(Object.keys(moved).length > 0 && { settings: moved }) }).then(
      (account) => {
        answered(account);
        if (!mounted.current) return;
        setSaving(false);
        // Unless they've been moved again since.
        setHidingTranslations((hiding) => (hiding === hideTranslationButtons ? null : hiding));
        setWarning((warn) => (warn === warnBeforeNotifying ? null : warn));
        setShowingJoins((showing) => (showing === joinMessages ? null : showing));
        setSettings((settings) => settings && { ...settings, account });
        // Each shows as it's kept, the tagline with no space at its ends, unless it's been typed over since.
        setTypedName((typed) => (typed === sent.name ? null : typed));
        setTypedTagline((typed) => (typed === sent.tagline ? null : typed));
        flash("notice", CHANGES_SAVED);
      },
      (error: unknown) => {
        if (!mounted.current && !isSignedOut(error)) return;
        setSaving(false);
        onFailed(error);
      },
    );
  };

  // The picked logo's address is let go of once the saved one takes its place.
  useEffect(() => () => void (pickedLogo && URL.revokeObjectURL(pickedLogo)), [pickedLogo]);

  /** Saves `file` as the workspace's logo, once it's picked. */
  const saveLogo = (file: File) => {
    if (file.size > MAX_LOGO_SIZE) return flash("alert", LOGO_TOO_LARGE);
    setPickedLogo(URL.createObjectURL(file));
    showLogo(logoVariantsOf(file).then((variants) => changeLogo({ file, variants })), CHANGES_SAVED);
  };

  /** Shows the workspace's logo as `change` saves it, flashing `notice` once it has. */
  function showLogo(change: Promise<Account>, notice?: string) {
    setSavingLogo(true);
    const answered = askForAccount();
    change.then(
      (account) => {
        answered(account);
        if (!mounted.current) return;
        setSavingLogo(false);
        setPickedLogo(null);
        setSettings((settings) => settings && { ...settings, account });
        if (notice) flash("notice", notice);
      },
      (error: unknown) => {
        if (!mounted.current && !isSignedOut(error)) return;
        setSavingLogo(false);
        setPickedLogo(null);
        onFailed(error);
      },
    );
  }

  // A switch saves at once, with no notice after, then `settled` is called, as does hangs' video quality.
  const saveSwitch = (settings: AccountSettings, settled: () => void) => saveAtOnce({ settings }, settled);
  const saveHangVideo = (huddleVideo: HangVideoQuality, settled: () => void) => saveAtOnce({ huddleVideo }, settled);
  const saveAtOnce = (changes: AccountChanges, settled: () => void) => {
    const answered = askForAccount();
    changeAccount(changes).then(
      (account) => {
        answered(account);
        if (mounted.current) settled();
      },
      (error: unknown) => {
        if (!mounted.current && !isSignedOut(error)) return;
        settled();
        onFailed(error);
      },
    );
  };
  /** Saves Email domain's domains, turning it on with them if `turnOn`, flashing a notice once they're saved. */
  const saveEmailDomains = (emailDomains: string[], turnOn: boolean, settled: (saved: boolean) => void) => {
    const answered = askForAccount();
    changeAccount({ emailDomains, ...(turnOn && { settings: { emailDomainSignUp: true } }) }).then(
      (account) => {
        answered(account);
        if (!mounted.current) return;
        setSettings((settings) => settings && { ...settings, account, emailDomains });
        settled(true);
        flash("notice", CHANGES_SAVED);
      },
      (error: unknown) => {
        if (!mounted.current && !isSignedOut(error)) return;
        settled(false);
        onFailed(error);
      },
    );
  };
  /** Saves the words and phrases Blocked words keeps out, flashing a notice once they're saved. */
  const saveBlockedWords = (blockedWords: string[], settled: (saved: boolean) => void) => {
    changeAccount({ blockedWords }).then(
      () => {
        if (!mounted.current) return;
        setSettings((settings) => settings && { ...settings, blockedWords });
        settled(true);
        flash("notice", CHANGES_SAVED);
      },
      (error: unknown) => {
        if (!mounted.current && !isSignedOut(error)) return;
        settled(false);
        onFailed(error);
      },
    );
  };
  const switchRestriction = (setting: Restriction, restrict: boolean) => {
    if (restricting[setting] !== undefined) return;
    setRestricting((moved) => ({ ...moved, [setting]: restrict }));
    saveSwitch({ [setting]: restrict }, () => setRestricting(({ [setting]: _, ...moved }) => moved));
  };
  const sharedRooms = useMemo(() => rooms && apart(rooms).shared, [rooms]);

  /** Changes the invitations shown as `change` says, which only workspace settings shows. */
  const changeInvitations = useCallback(
    (change: (invitations: EmailInvitation[]) => EmailInvitation[]) => setSettings((settings) => settings && { ...settings, invitations: change(settings.invitations) }),
    [],
  );

  /** Shows how Ember sends email as the Email tab changes it, and keeps settings notifications in sync. */
  const showEmail = (change: (email: WorkspaceSettings["email"]) => WorkspaceSettings["email"]) => {
    const current = emailNow.current;
    if (current !== null) {
      const next = change(current);
      emailNow.current = next;
      onEmailConfiguredChanged?.(sendsEmail(next));
    }
    setSettings((settings) => settings && { ...settings, email: change(settings.email) });
  };
  /** Shows the addresses Ember knows reach it as the Custom domain section changes them, which only workspace settings shows. */
  const showAddresses = (change: (addresses: EmberAddresses) => EmberAddresses) => setSettings((settings) => settings && { ...settings, addresses: change(settings.addresses) });
  /** Shows where Ember's Turnstile keys come from as Set up Turnstile, or turning Turnstile off, changes it, which only workspace settings shows. */
  const showTurnstile = (turnstile: WorkspaceSettings["turnstile"]) => setSettings((settings) => settings && { ...settings, turnstile });
  /** Shows Memberful as Set up Memberful keeps its keys, which only workspace settings shows. */
  const showMemberful = (memberful: MemberfulSaved) => setSettings((settings) => settings && { ...settings, ...memberful });
  /** Shows Ember AI as Set up Ember AI, or turning it off, changes it, which only workspace settings shows. */
  const showAssistant = (assistant: WorkspaceSettings["assistant"]) => setSettings((settings) => settings && { ...settings, assistant });
  /** Shows whether AI apps may connect, as the Outside AI card's switch changes it. */
  const showOutsideAi = (outsideAi: boolean) => setSettings((settings) => settings && { ...settings, outsideAi });
  /** Shows hangs as Set up hangs, or turning them off, changes them, which only workspace settings shows. */
  const showHangs = (hangs: WorkspaceSettings["huddles"]) => setSettings((settings) => settings && { ...settings, huddles: hangs });
  /** Shows the single sign-on provider as Set up single sign-on, or removing it, changes it, which only workspace settings shows. */
  const showSso = (sso: WorkspaceSettings["sso"]) => setSettings((settings) => settings && { ...settings, sso });

  // Regenerate join link: no confirmation first, and no notice after.
  const regenerate = () => {
    setRegenerating(true);
    regenerateJoinCode().then(
      (joinCode) => {
        onJoinCodeChanged(joinCode);
        if (!mounted.current) return;
        setRegenerating(false);
        setSettings((settings) => settings && { ...settings, joinCode });
      },
      (error: unknown) => {
        if (!mounted.current && !isSignedOut(error)) return;
        setRegenerating(false);
        onFailed(error);
      },
    );
  };

  // A crown: no notice after. Once the workspace socket or a load has said the person changed while the
  // answer was on its way, the answer may be older than that, so it's left out, and the directory loads
  // again unless they already have the role it gives them.
  const changeRoleOf = useCallback(
    (person: DirectoryUser, role: PersonRole) =>
      changeRole(person.id, role).then(
        (changed) => {
          const listed = peopleNow.current.get(person.id);
          if (listed === person) onPersonChanged(changed);
          else if (listed?.role !== changed.role) listPeople();
        },
        (error: unknown) => {
          if (mounted.current || isSignedOut(error)) onFailed(error);
        },
      ),
    [onPersonChanged, onFailed, mounted, listPeople],
  );

  // Delete: no notice after, once it's confirmed. The person leaves the list as the directory hears
  // they're removed, from this answer or the workspace socket, as a role's answer is kept.
  const removeOf = useCallback(
    (person: DirectoryUser) =>
      removePerson(person.id).then(
        (removed) => {
          const listed = peopleNow.current.get(person.id);
          if (listed === person) onPersonChanged(removed);
          else if (listed?.status !== removed.status) listPeople();
        },
        (error: unknown) => {
          if (mounted.current || isSignedOut(error)) onFailed(error);
        },
      ),
    [onPersonChanged, onFailed, mounted, listPeople],
  );

  return (
    <SettingsPage back={back}>
      <Panel
        id="community-settings"
        hidden={section !== "community-settings"}
        aria-labelledby="community-settings-heading"
        aria-busy={settings === null}
        className="flex flex-col gap-6"
      >
        <PageHeading id="community-settings-heading" title="Basic community settings" className={SECTION_HEADING}>
          Manage your community name, icon, and preferences.
        </PageHeading>
        {settings &&
          (settings.canAdminister ? (
            <>
              {/* First, so that administrators don't miss a newer release, as the project's owner asked (2026-11-17). */}
              <EmberVersion check={release} onCheckForUpdates={onCheckForUpdates} onFailed={onFailed} />
              <PicturePicker
                id="account_logo"
                src={pickedLogo ?? account.logo ?? STOCK_LOGO}
                alt="Community icon"
                label="Upload icon"
                description="Choose a community icon"
                logo
                onChoose={saveLogo}
                disabled={savingLogo}
                // Remove icon: no confirmation first, and no notice after.
                remove={account.logo ? { label: "Remove icon", onRemove: () => showLogo(removeLogo()) } : null}
              />
              <form onSubmit={save} className="flex flex-col gap-6">
                <Field id="account_name" label="Community name" translation="account_name">
                  {/* Not focused as the page opens, and the cursor goes where it's put. */}
                  <Input
                    id="account_name"
                    autoComplete="off"
                    maxLength={MAX_ACCOUNT_NAME_LENGTH}
                    placeholder="Name this account"
                    data-ember-preserve-selection
                    value={name}
                    onChange={(event) => setTypedName(event.target.value)}
                    // This field alone has no focus ring.
                    className={cn(FIELD_INPUT, "focus-visible:outline-none")}
                  />
                </Field>
                <Field id="account_tagline" label="Tagline">
                  <Input
                    id="account_tagline"
                    autoComplete="off"
                    maxLength={MAX_TAGLINE_LENGTH}
                    placeholder="Sum it up in a few words"
                    aria-describedby="account-tagline-description"
                    value={tagline}
                    onChange={(event) => setTypedTagline(event.target.value)}
                    className={FIELD_INPUT}
                  />
                  <p id="account-tagline-description" className="text-[0.8em] text-muted-foreground">
                    Shown under the community name in the sidebar, up to {MAX_TAGLINE_LENGTH} characters. Leave it empty for none.
                  </p>
                </Field>
                <div className="mt-1 flex flex-col gap-3">
                  <div id="localization-settings" className="flex items-center gap-x-[1ch] gap-y-4 rounded-[10px] border bg-surface p-5">
                    <div className="min-w-0 flex-1 text-start">
                      <div>Hide translation buttons</div>
                      <p id="localization-description" className="text-[0.8em] text-muted-foreground max-md:text-[12px]">
                        Hide language help throughout the app for everyone.
                      </p>
                    </div>
                    <Switch
                      checked={hidingTranslations ?? account.hideTranslationButtons}
                      onCheckedChange={setHidingTranslations}
                      aria-label="Hide translation buttons"
                      aria-describedby="localization-description"
                    />
                  </div>
                  <div id="mention-warning-settings" className="flex items-center gap-x-[1ch] gap-y-4 rounded-[10px] border bg-surface p-5">
                    <div className="min-w-0 flex-1 text-start">
                      <div>{WARN_BEFORE_NOTIFYING}</div>
                      <p id="mention-warning-description" className="text-[0.8em] text-muted-foreground max-md:text-[12px]">
                        Ask people to confirm before @channel, @here or @everyone notifies a room of six or more.
                      </p>
                    </div>
                    <Switch
                      checked={warning ?? account.warnBeforeNotifying}
                      onCheckedChange={setWarning}
                      aria-label={WARN_BEFORE_NOTIFYING}
                      aria-describedby="mention-warning-description"
                    />
                  </div>
                  <div id="join-message-settings" className="flex items-center gap-x-[1ch] gap-y-4 rounded-[10px] border bg-surface p-5">
                    <div className="min-w-0 flex-1 text-start">
                      <div>{JOIN_MESSAGES}</div>
                      <p id="join-message-description" className="text-[0.8em] text-muted-foreground max-md:text-[12px]">
                        Post a line in each room as someone joins it. When it's off, only private rooms and rooms of {JOIN_LINE_ROOM_SIZE} people or fewer do.
                      </p>
                    </div>
                    <Switch
                      checked={showingJoins ?? account.joinMessages}
                      onCheckedChange={setShowingJoins}
                      aria-label={JOIN_MESSAGES}
                      aria-describedby="join-message-description"
                    />
                  </div>
                </div>
                {/* On a page of community settings, as wide as it needs, but at least 126px, at the form's end. */}
                <SubmitButton disabled={saving} className="w-auto min-w-[126px] self-end">
                  Save changes
                </SubmitButton>
              </form>
            </>
          ) : (
            <>
              {/* `account_logo_tag(style: "txt-xx-large center")`: 5ch wide at 2.4rem. */}
              <AccountLogo src={account.logo ?? STOCK_LOGO} className="mx-auto w-[5ch] text-[2.4rem]" />
              <hgroup>
                <h2 className="text-[24px] font-bold wrap-anywhere max-md:text-[22px]">{account.name}</h2>
                {account.tagline && <p className="text-muted-foreground wrap-anywhere">{account.tagline}</p>}
              </hgroup>
            </>
          ))}
      </Panel>
      <Panel id="channel-settings" hidden={section !== "channel-settings"} aria-labelledby="channel-settings-heading" className="flex flex-col gap-6">
        <div className="flex flex-wrap items-center justify-between gap-3 upto-500px:items-start">
          <h2 id="channel-settings-heading" className={TITLE}>
            Room order and permissions
          </h2>
          <div className="flex flex-wrap gap-2">
            {settings?.canAdminister && (
              <button type="button" onClick={() => setMakingSection(true)} className={cn(TITLE_LINK, "cursor-pointer")}>
                <Plus className="size-[18px]" />
                <span>New section</span>
              </button>
            )}
            {(me.administrator || !account.restrictRoomCreation) && (
              <PageLink href={newRoomPath("open")} className={TITLE_LINK}>
                <Plus className="size-[18px]" />
                <span>New room</span>
              </PageLink>
            )}
          </div>
        </div>
        {settings?.canAdminister ? (
          <>
            <div className="flex flex-col gap-4 border-t pt-5">
              {RESTRICTIONS.map(({ setting, label }) => (
                <div key={setting} className="flex items-center gap-x-[1ch] gap-y-4">
                  <div className="flex min-w-0 grow items-center gap-x-[1ch] text-start">
                    <Crown className="size-[18px] shrink-0" />
                    {label}
                  </div>
                  <Switch checked={restricting[setting] ?? account[setting]} onCheckedChange={(restrict) => switchRestriction(setting, restrict)} aria-label={label} />
                </div>
              ))}
            </div>
            {sharedRooms && (
              <RoomOrder
                rooms={sharedRooms}
                sharedOrder={sharedOrder}
                sections={sections}
                onSaved={onSharedOrderSaved}
                onSectionsChanged={onSectionsChanged}
                onFailed={onFailed}
                onSessionChanged={onSessionChanged}
              />
            )}
            {makingSection && <SectionNameDialog section={null} onSaved={() => void onSectionsChanged()} onClose={() => setMakingSection(false)} onFailed={onFailed} />}
          </>
        ) : (
          settings && <p className="text-muted-foreground">Community admins manage room order and permissions.</p>
        )}
      </Panel>
      <Panel id="membership-settings" hidden={section !== "membership-settings"} aria-labelledby="membership-settings-heading" className="flex flex-col gap-6">
        <PageHeading id="membership-settings-heading" title="Membership" className={SECTION_HEADING}>
          Invite people and manage access to your community.
        </PageHeading>
        {settings && (
          <div className="min-w-0">
            {settings.canAdminister ? (
              <div className="flex flex-col gap-6">
                <ReportsList meId={me.id} shown={section === "membership-settings"} open={openReports} heard={reportsHeard} onFailed={onFailed} />
                <BlockedWordsSettings words={settings.blockedWords} saveWords={saveBlockedWords} />
                <WaysToJoin
                  settings={settings}
                  saveSwitch={saveSwitch}
                  saveEmailDomains={saveEmailDomains}
                  onSetUpTurnstile={() => setSettingUpTurnstile(true)}
                  onSetUpMemberful={(then) => setMemberfulSetup({ then })}
                  onSetUpSso={(then) => setSsoSetup({ then })}
                  onSsoForgotten={showSso}
                  onFailed={onFailed}
                  joinLink={settings.joinCode !== null && <InviteLink joinCode={settings.joinCode} onRegenerate={regenerate} regenerating={regenerating} />}
                />
                {memberfulSetup && (
                  <MemberfulSetup
                    memberful={settings}
                    onSaved={(memberful) => {
                      showMemberful(memberful);
                      memberfulSetup.then?.();
                    }}
                    onClose={() => setMemberfulSetup(null)}
                    onFailed={onFailed}
                  />
                )}
                {ssoSetup && (
                  <SsoSetup
                    sso={settings.sso}
                    onSaved={showSso}
                    onClose={(saved) => {
                      setSsoSetup(null);
                      if (saved) ssoSetup.then?.();
                    }}
                    onFailed={onFailed}
                  />
                )}
                <InviteByEmail
                  invitations={settings.invitations}
                  emails={sendsEmail(settings.email)}
                  onInvitationsChanged={changeInvitations}
                  onFailed={onFailed}
                />
                <TurnstileSettings
                  turnstile={settings.turnstile}
                  onSetUp={() => setSettingUpTurnstile(true)}
                  onStopped={showTurnstile}
                  onFailed={onFailed}
                />
                {settingUpTurnstile && (
                  <TurnstileSetup turnstile={settings.turnstile} onSaved={showTurnstile} onClose={() => setSettingUpTurnstile(false)} onFailed={onFailed} />
                )}
              </div>
            ) : (
              <HowPeopleJoin joinCode={settings.joinCode} memberfulSite={settings.memberfulSite} />
            )}
            <hr className="my-4 w-full" />
            <PeopleList
              people={people}
              myId={me.id}
              onChangeRole={settings.canAdminister ? changeRoleOf : undefined}
              onRemove={settings.canAdminister ? removeOf : undefined}
            />
          </div>
        )}
      </Panel>
      <Panel id="domain-settings" hidden={section !== "domain-settings"} aria-labelledby="domain-settings-heading" className="flex flex-col gap-6">
        <PageHeading id="domain-settings-heading" title="Domain settings" className={SECTION_HEADING}>
          Choose the address people open your community at.
        </PageHeading>
        {settings &&
          (settings.canAdminister ? (
            <CustomDomainSettings
              addresses={settings.addresses}
              showAddresses={showAddresses}
              askForAccount={askForAccount}
              onSaved={() => flash("notice", CHANGES_SAVED)}
              onFailed={onFailed}
            />
          ) : (
            <p className="text-muted-foreground">Community admins manage the community's domain.</p>
          ))}
      </Panel>
      <Panel id="email-settings" hidden={section !== "email-settings"} aria-labelledby="email-settings-heading" className="flex flex-col gap-6">
        <PageHeading id="email-settings-heading" title="Email" className={SECTION_HEADING}>
          Choose how Ember sends invitations, join links, and sign-in codes.
        </PageHeading>
        {settings &&
          (settings.canAdminister ? (
            <EmailSettings
              email={settings.email}
              shown={section === "email-settings"}
              askForAccount={askForAccount}
              onEmailChanged={(email) => showEmail(() => email)}
              onFromSaved={(from) => showEmail((email) => ({ ...email, from }))}
              onSaved={() => flash("notice", CHANGES_SAVED)}
              onFailed={onFailed}
            />
          ) : (
            <p className="text-muted-foreground">Community admins manage email.</p>
          ))}
      </Panel>
      <Panel id="assistant-settings" hidden={section !== "assistant-settings"} aria-labelledby="assistant-settings-heading" className="flex flex-col gap-6">
        <PageHeading id="assistant-settings-heading" title="AI assistant" className={SECTION_HEADING}>
          Add AI agents people can ask in the chat.
        </PageHeading>
        {settings &&
          (settings.canAdminister ? (
            <>
              <AssistantSettings
                assistant={settings.assistant}
                onSetUp={() => setSettingUpAssistant(true)}
                onStopped={() => showAssistant(null)}
                onFailed={onFailed}
              />
              {settings.assistant && <AgentList assistant={settings.assistant} onFailed={onFailed} />}
              {settings.assistant && <AppList onFailed={onFailed} />}
              <OutsideAiSettings on={settings.outsideAi} onChanged={showOutsideAi} onFailed={onFailed} />
              {settingUpAssistant && (
                <AssistantSetup
                  assistant={settings.assistant}
                  deployedAccountId={settings.cloudflareAccountId}
                  onSaved={showAssistant}
                  onClose={() => setSettingUpAssistant(false)}
                  onFailed={onFailed}
                />
              )}
            </>
          ) : (
            <p className="text-muted-foreground">Community admins manage the AI assistant.</p>
          ))}
      </Panel>
      <Panel id="hangs-settings" hidden={section !== "hangs-settings"} aria-labelledby="hangs-settings-heading" className="flex flex-col gap-6">
        <PageHeading id="hangs-settings-heading" title="Hangs" className={SECTION_HEADING}>
          {HANG_CHAT_TITLE} in your rooms.
        </PageHeading>
        {settings &&
          (settings.canAdminister ? (
            <>
              <HangsSettings hangs={settings.huddles} onSetUp={() => setSettingUpHangs(true)} onStopped={() => showHangs(null)} onFailed={onFailed} />
              {settings.huddles !== null && <HangSwitches saveSwitch={saveSwitch} />}
              {settings.huddles !== null && <HangVideo save={saveHangVideo} />}
              {settings.huddles !== null && <HangRelay relayKeyId={settings.huddles.relayKeyId} onSetUp={() => setSettingUpRelay(true)} onStopped={showHangs} onFailed={onFailed} />}
              {settingUpRelay && settings.huddles !== null && (
                <RelaySetup
                  relayKeyId={settings.huddles.relayKeyId}
                  deployedAccountId={settings.cloudflareAccountId}
                  onSaved={showHangs}
                  onClose={() => setSettingUpRelay(false)}
                  onFailed={onFailed}
                />
              )}
              {settingUpHangs && (
                <HangsSetup
                  hangs={settings.huddles}
                  deployedAccountId={settings.cloudflareAccountId}
                  onSaved={showHangs}
                  onClose={() => setSettingUpHangs(false)}
                  onFailed={onFailed}
                />
              )}
            </>
          ) : (
            <p className="text-muted-foreground">Community admins manage hangs.</p>
          ))}
      </Panel>
    </SettingsPage>
  );
}
