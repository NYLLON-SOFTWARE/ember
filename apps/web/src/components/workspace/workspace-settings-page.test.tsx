import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LOGO_PATH,
  LOGO_TOO_LARGE,
  MAX_LOGO_SIZE,
  MAX_TAGLINE_LENGTH,
  NO_EMAIL_DOMAINS,
  OPEN_WITH_MEMBERFUL,
  TRYING_BETAS,
  UPDATING_EMBER,
  type Account,
  type AccountChanges,
  type AssistantSetup,
  type CopyOnGitHub,
  type DirectoryUser,
  type EmailInvitation,
  type Invited,
  type Me,
  type ReleaseCheck,
  type RoleChange,
  type RoomId,
  type SavedRoomLayout,
  type SidebarRoom,
  type SidebarSection,
  type WorkspaceSettings,
} from "@ember/protocol";
import { formatOf, TOP_LEVELS, modelName, type AssistantChanges, type AssistantSettings, type NewAssistantModel } from "@ember/protocol/assistant";
import { blockedWordUnmatchable } from "@ember/protocol/blocked-words";
import type { Agent, Agents } from "@ember/protocol/agents";
import { RELAY_WITHOUT_HANGS, type HangRelaySetup, type HangsSetup } from "@ember/protocol/hangs";
import type { MemberfulKeysChange, MemberfulSaved } from "@ember/protocol/memberful";
import type { Reports } from "@ember/protocol/reports";
import { OPEN_WITH_SSO, type SsoSettings, type SsoSetup } from "@ember/protocol/sso";
import { FlashProvider } from "@/components/flash";
import { Sheet } from "@/components/ui/sheet";
import { AccountContext } from "@/hooks/use-account";
import { PeopleContext } from "@/hooks/use-directory";
import { navigate, WORKSPACE_SETTINGS_PATH } from "@/hooks/use-route";
import { ApiError } from "@/lib/api";
import { timeLabel } from "@/lib/messages";
// Ember's own Update Ember workflow, which the card offers a copy without one: the copy beside the deploy
// script, which CI keeps the same as .github's, since a copy's .github keeps its own workflow, or none.
import EMBERS_WORKFLOW from "../../../../worker/scripts/update-ember.yml?raw";
// And its beta workflow, which the card offers a copy without one while a beta's out to try.
import EMBERS_BETA_WORKFLOW from "../../../../worker/scripts/update-ember-beta.yml?raw";
import {
  AFTER_THIS_BETA,
  BETAS_ARE_RISKIER,
  HOW_COPIES_TRY_BETAS,
  HOW_COPIES_UPDATE,
  HOW_THIS_COPY_TRIES_BETAS,
  HOW_THIS_COPY_UPDATES,
  HOW_TO_ADD_THE_BETA_WORKFLOW,
  HOW_TO_ADD_THE_WORKFLOW,
  STAY_ON_RELEASES,
} from "./ember-version";
import { AGENTS_ANSWER, ASSISTANT_EXPLAINED } from "./assistant-settings";
import { CONFIRM_STOP_OUTSIDE_AI } from "./outside-ai-settings";
import { CONFIRM_REMOVE } from "./people-list";
import { workspaceSectionPath, type WorkspaceSection } from "./settings-navigation";
import { CHANGES_SAVED } from "./settings-page";
import { CONFIRM_FORGET_SSO } from "./sso-settings";
import { CLOSES_MEMBERFUL, CONFIRM_MEMBERS_ONLY, CONFIRM_OPEN, CONFIRM_SSO_ONLY } from "./ways-to-join";
import { WorkspaceSettingsPage } from "./workspace-settings-page";

vi.mock("@/lib/previews", () => ({
  logoVariantsOf: vi.fn(async () => ({ large: new Blob(["large"], { type: "image/png" }), small: new Blob(["small"], { type: "image/png" }) })),
}));

const JOIN_CODE = "aB3d-Ef5h-iJ7k";
const NEW_JOIN_CODE = "Zy9x-Wv8u-Ts7r";
const asAdministrator: WorkspaceSettings = {
  account: { name: "Analytical Engines", tagline: "", hideTranslationButtons: true, customStyles: "", restrictRoomCreation: false, restrictChannelMentions: false, restrictEveryoneMention: false, warnBeforeNotifying: true, joinMessages: true, logo: null, customDomain: null, joinLink: true, openSignUp: false, memberfulJoin: false, memberfulSignIn: false, ssoJoin: false, ssoSignIn: false, emailDomainSignUp: false, emailDomains: [], navigationIcons: {}, huddles: false, huddleCameras: true, huddleScreens: true, huddleVideo: "hd", theme: "ember" },
  joinCode: JOIN_CODE,
  canAdminister: true,
  memberfulSite: null,
  memberfulWebhooks: false,
  sso: null,
  memberfulKeys: null,
  memberfulSiteKept: null,
  turnstile: null,
  assistant: null,
  huddles: null,
  outsideAi: false,
  cloudflareAccountId: null,
  email: { provider: "cloudflare", resendKey: null, cloudflare: true, from: null },
  invitations: [],
  emailDomains: [],
  blockedWords: [],
  addresses: { deployed: null, others: [] },
};
const asMember: WorkspaceSettings = { ...asAdministrator, canAdminister: false };
/** As someone who signed in with just a name sees the settings: without the join link's code. */
const asGuest: WorkspaceSettings = { ...asMember, joinCode: null };

/** Someone as the people directory lists them. */
const listed = (id: string, name: string, role: DirectoryUser["role"] = "member", status: DirectoryUser["status"] = "active"): DirectoryUser => ({
  id,
  name,
  bio: null,
  role,
  status,
  avatarUrl: `/users/${id}.token/avatar?v=20261014120000`,
});

const ada = listed("u1", "Ada Lovelace", "administrator");
const grace = listed("u2", "Grace Hopper", "administrator");
// Lowercase, which the list folds, as SQLite's LOWER does.
const linus = listed("u3", "linus Torvalds");
const mallory = listed("u4", "Mallory", "member", "banned");
/** The workspace's people, in no order, with a bot and someone removed, whom the list leaves out. */
const everyone = [mallory, listed("u5", "Build Bot", "bot"), linus, listed("u6", "Charles Babbage", "member", "deactivated"), grace, ada];
const asAda: Me = { id: ada.id, name: ada.name, administrator: true };
const asLinus: Me = { id: linus.id, name: linus.name, administrator: false };

/** A room shared by name, as the sidebar lists it. */
const shared = (id: string, name: string): SidebarRoom => ({ id, name, kind: id.startsWith("secret") ? "closed" : "open", icon: null, unread: false, involvement: "mentions" });
/** Ada's rooms, in the order she was put in them, as her sidebar lists them, with a DM, which isn't put in order. */
const adasRooms: SidebarRoom[] = [
  shared("secret", "Design"),
  shared("general", "general"),
  shared("random", "random"),
  { id: "dm", kind: "direct", members: [asAda, { id: grace.id, name: grace.name }], activeAt: "2026-10-16T12:00:00.000Z", unread: false, involvement: "everything" },
];

interface Answers {
  /** What saving the name or the settings answers, rather than the workspace changed as asked. */
  saved?: () => Response | Promise<Response>;
  /** What regenerating the join link answers, rather than `NEW_JOIN_CODE`. */
  regenerated?: () => Response | Promise<Response>;
  /** What changing someone's role answers, rather than them with the role sent. */
  roleChanged?: () => Response | Promise<Response>;
  /** What removing someone answers, rather than them removed. */
  removed?: () => Response | Promise<Response>;
  /** What saving the shared order answers, rather than the rooms sent. */
  ordered?: () => Response | Promise<Response>;
  /** What saving a logo answers, rather than the workspace with `LOGO`. */
  logoSaved?: () => Response | Promise<Response>;
  /** What making, renaming or deleting a section answers, rather than the section as asked. */
  sectioned?: () => Response | Promise<Response>;
}

/** The workspace's logo once one is uploaded. */
const LOGO = "/account/logo?v=20261017120000";

/** @ember's avatar while it's Ember's flame. */
const EMBER_FLAME = "/users/ember.abc/avatar?v=20261101120000";

/** An agent, as the AI assistant tab lists it while Ember AI is on. */
const RECAP: Agent = {
  id: "0mgk3x2a9b4c60",
  name: "Recap",
  bio: null,
  role: "bot",
  status: "active",
  avatarUrl: "/users/0mgk3x2a9b4c60/avatar?v=1",
  description: "Sums up threads into decisions and to-dos.",
  model: "anthropic/claude-sonnet-5.5",
  modelName: "Claude Sonnet 5.5",
  webTools: [],
  access: "everyone",
  rooms: null,
};

/** Answers the page's requests as the server would for `settings`, or as `answers` says. */
function serve(settings: WorkspaceSettings, { saved, regenerated, roleChanged, removed, ordered, logoSaved, sectioned }: Answers = {}) {
  let { account, emailDomains: keptDomains, email, turnstile, assistant, huddles: hangs, outsideAi, sso } = settings;
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = `${init?.method ?? "GET"} ${String(input)}`;
    const person = request.match(/^PATCH \/api\/account\/users\/(.+)$/);
    if (person) {
      const { role } = JSON.parse(String(init?.body)) as RoleChange;
      return roleChanged ? roleChanged() : Response.json({ user: { ...everyone.find((user) => user.id === person[1]), role } });
    }
    const removing = request.match(/^DELETE \/api\/account\/users\/(.+)$/);
    if (removing) return removed ? removed() : Response.json({ user: { ...everyone.find((user) => user.id === removing[1]), status: "deactivated" } });
    const section = request.match(/^(PATCH|DELETE) \/api\/account\/sections\/(.+)$/);
    if (section) {
      if (sectioned) return sectioned();
      return section[1] === "DELETE" ? new Response(null, { status: 204 }) : Response.json({ section: { id: section[2], ...(JSON.parse(String(init?.body)) as { name: string }) } });
    }
    switch (request) {
      case "GET /api/account":
        return Response.json({ ...settings, account, emailDomains: keptDomains, email, turnstile, assistant, huddles: hangs, outsideAi, sso });
      case "PATCH /api/account": {
        if (saved) return saved();
        const {
          name = account.name,
          tagline = account.tagline,
          settings: changed,
          huddleVideo = account.huddleVideo,
          customDomain = account.customDomain,
          emailDomains = keptDomains,
          emailFrom = email.from,
        } = JSON.parse(String(init?.body)) as AccountChanges;
        email = { ...email, from: emailFrom };
        // Members only turns Memberful on with it, and turning Memberful off turns it off, as the Worker does.
        const memberfulJoin = changed?.memberfulJoin ?? (changed?.memberfulSignIn || account.memberfulJoin);
        // And SSO only, single sign-on.
        const ssoJoin = changed?.ssoJoin ?? (changed?.ssoSignIn || account.ssoJoin);
        const emailDomainSignUp = changed?.emailDomainSignUp ?? account.emailDomainSignUp;
        keptDomains = emailDomains;
        account = {
          ...account,
          name,
          tagline,
          hideTranslationButtons: changed?.hideTranslationButtons ?? account.hideTranslationButtons,
          restrictRoomCreation: changed?.restrictRoomCreation ?? account.restrictRoomCreation,
          restrictChannelMentions: changed?.restrictChannelMentions ?? account.restrictChannelMentions,
          restrictEveryoneMention: changed?.restrictEveryoneMention ?? account.restrictEveryoneMention,
          warnBeforeNotifying: changed?.warnBeforeNotifying ?? account.warnBeforeNotifying,
          joinMessages: changed?.joinMessages ?? account.joinMessages,
          huddleCameras: changed?.huddleCameras ?? account.huddleCameras,
          huddleScreens: changed?.huddleScreens ?? account.huddleScreens,
          huddleVideo,
          customDomain,
          joinLink: changed?.joinLink ?? account.joinLink,
          openSignUp: changed?.openSignUp ?? account.openSignUp,
          memberfulJoin,
          memberfulSignIn: memberfulJoin && (changed?.memberfulSignIn ?? account.memberfulSignIn),
          ssoJoin,
          ssoSignIn: ssoJoin && (changed?.ssoSignIn ?? account.ssoSignIn),
          // The workspace shows Email domain's domains only while it's on, as the Worker does.
          emailDomainSignUp,
          emailDomains: emailDomainSignUp ? keptDomains : [],
        };
        return Response.json({ account });
      }
      case `PUT ${LOGO_PATH}`:
        if (logoSaved) return logoSaved();
        account = { ...account, logo: LOGO };
        return Response.json({ account });
      case `DELETE ${LOGO_PATH}`:
        account = { ...account, logo: null };
        return Response.json({ account });
      case "POST /api/account/join_code":
        return regenerated ? regenerated() : Response.json({ joinCode: NEW_JOIN_CODE });
      case "PUT /api/account/resend_api_key":
        email = { ...email, provider: "resend", resendKey: "saved" };
        return Response.json(email);
      case "DELETE /api/account/resend_api_key":
        email = { ...email, provider: email.cloudflare ? "cloudflare" : null, resendKey: null };
        return Response.json(email);
      case "POST /api/account/sending_domain_checks":
        return Response.json({ onboarded: true });
      case "POST /api/account/test_email":
        return Response.json({ to: "ada@example.com" });
      case "PUT /api/account/turnstile_keys":
        turnstile = "saved";
        return Response.json({ turnstile });
      case "PUT /api/account/sso": {
        const { issuer = sso?.issuer ?? "", clientId = sso?.clientId ?? "", ...rest } = JSON.parse(String(init?.body)) as SsoSetup;
        sso = { source: sso?.source ?? "saved", issuer, clientId, name: rest.name, scopes: rest.scopes, groupsClaim: rest.groupsClaim, allowedGroups: rest.allowedGroups, linksVerifiedEmails: rest.linksVerifiedEmails };
        return Response.json({ sso });
      }
      case "DELETE /api/account/sso":
        // Removing the provider turns single sign-on off, as the Worker does.
        sso = null;
        account = { ...account, ssoJoin: false, ssoSignIn: false };
        return Response.json({ sso });
      case "DELETE /api/account/turnstile_keys":
        turnstile = null;
        return Response.json({ turnstile });
      case "PUT /api/account/assistant": {
        const { accountId, model } = JSON.parse(String(init?.body)) as AssistantSetup;
        assistant = {
          accountId,
          model,
          models: [{ id: model, name: modelName(model), format: formatOf(model) }],
          most: assistant?.most ?? TOP_LEVELS,
          webTools: [],
          instructions: assistant?.instructions ?? "",
          promptTemplate: assistant?.promptTemplate ?? null,
          welcomes: assistant?.welcomes ?? true,
          avatarUrl: assistant?.avatarUrl ?? EMBER_FLAME,
          avatar: assistant?.avatar ?? false,
          avatarResized: assistant?.avatarResized ?? false,
        };
        return Response.json({ assistant, greeting: "Hello, team!" });
      }
      case "PATCH /api/account/assistant": {
        const { model, ...levels } = JSON.parse(String(init?.body)) as AssistantChanges;
        assistant = assistant && { ...assistant, model: model ?? assistant.model, most: { ...assistant.most, ...levels } };
        return Response.json({ assistant });
      }
      case "POST /api/account/assistant/models": {
        const { model } = JSON.parse(String(init?.body)) as NewAssistantModel;
        assistant = assistant && { ...assistant, models: [...assistant.models, { id: model, name: modelName(model), format: formatOf(model) }] };
        return Response.json({ assistant, greeting: "Hi there!" });
      }
      case "DELETE /api/account/assistant/models": {
        const { model } = JSON.parse(String(init?.body)) as { model: string };
        assistant = assistant && { ...assistant, models: assistant.models.filter(({ id }) => id !== model) };
        return Response.json({ assistant });
      }
      case "DELETE /api/account/assistant":
        assistant = null;
        return Response.json({ assistant });
      case "GET /api/account/agents":
        return Response.json({ agents: [RECAP] } satisfies Agents);
      case "GET /api/account/apps":
        return Response.json({ apps: [{ id: "0mgk3x2a9b4c70", name: "Linear", url: "https://mcp.linear.example/mcp", toolCount: 23, setAside: 0, signInEnded: false, wantsAccess: false }] });
      case "PUT /api/account/outside_ai":
        ({ on: outsideAi } = JSON.parse(String(init?.body)) as { on: boolean });
        return Response.json({ on: outsideAi });
      case "PUT /api/account/memberful_keys": {
        const { site } = JSON.parse(String(init?.body)) as MemberfulKeysChange;
        return Response.json({ memberfulSite: site, memberfulWebhooks: true, memberfulKeys: "saved", memberfulSiteKept: settings.memberfulSiteKept } satisfies MemberfulSaved);
      }
      case "PUT /api/account/huddles":
        // The relay's TURN key is the account's, so it's kept through a change of app.
        hangs = { appId: (JSON.parse(String(init?.body)) as HangsSetup).appId, relayKeyId: hangs?.relayKeyId ?? null };
        return Response.json({ huddles: hangs });
      case "DELETE /api/account/huddles":
        hangs = null;
        return Response.json({ huddles: hangs });
      case "PUT /api/account/huddles/relay":
        if (hangs === null) return Response.json({ error: RELAY_WITHOUT_HANGS }, { status: 409 });
        hangs = { ...hangs, relayKeyId: (JSON.parse(String(init?.body)) as HangRelaySetup).keyId };
        return Response.json({ huddles: hangs });
      case "DELETE /api/account/huddles/relay":
        if (hangs !== null) hangs = { ...hangs, relayKeyId: null };
        return Response.json({ huddles: hangs });
      case "POST /api/invitations": {
        const { emailAddresses } = JSON.parse(String(init?.body)) as { emailAddresses: string[] };
        const outcomes = emailAddresses.map((emailAddress) => ({ emailAddress, invitation: invitationTo(emailAddress), link: `https://ember.test/join/invitation#token=${emailAddress}` }));
        return Response.json({ outcomes } satisfies Invited);
      }
      case "GET /api/reports":
        return Response.json({ open: [], handled: [] } satisfies Reports);
      case "POST /api/account/sections":
        return sectioned ? sectioned() : Response.json({ section: { id: "s9", ...(JSON.parse(String(init?.body)) as { name: string }) } }, { status: 201 });
      case "PUT /api/account/room_order":
        return ordered ? ordered() : Response.json({ sharedOrder: (JSON.parse(String(init?.body)) as { roomIds: RoomId[] }).roomIds, sections: [] });
      default:
        throw new Error(`Unexpected request for ${request}`);
    }
  });
}

/** An invitation to `emailAddress`, as the server answers one Ember couldn't email. */
function invitationTo(emailAddress: string): EmailInvitation {
  const createdAt = Date.now();
  return { id: `id-${emailAddress}`, emailAddress, invitedBy: "Ada Lovelace", createdAt: new Date(createdAt).toISOString(), expiresAt: new Date(createdAt + 7 * 86_400_000).toISOString(), delivery: null };
}

const spies = () => ({
  onAccountChanged: vi.fn(),
  onJoinCodeChanged: vi.fn(),
  reloadPeople: vi.fn(async () => {}),
  onPersonChanged: vi.fn(),
  onFailed: vi.fn(),
  onSharedOrderSaved: vi.fn(),
  onSectionsChanged: vi.fn(async () => {}),
  onSessionChanged: vi.fn(),
  onCheckForUpdates: vi.fn(async () => {}),
});
type Callbacks = ReturnType<typeof spies>;

/** Changes someone in the people directory the page shows, as the workspace socket does. */
let socketSays: (person: DirectoryUser) => void;
/** Changes the workspace the page shows, as the workspace socket does. */
let workspaceSays: (account: Account) => void;
/** Changes the rooms the page shows, the shared order and the sections, as the sidebar's list does. */
let sidebarSays: (rooms: SidebarRoom[] | null, sharedOrder?: RoomId[], sections?: SidebarSection[]) => void;
/** Changes what the page shows of Ember's releases, as the workspace's release check does once the Worker answers. */
let releaseSays: (check: ReleaseCheck) => void;

/**
 * The page, with the workspace, the people directory and the sidebar's rooms as the app keeps them:
 * changed as the page, the workspace socket or the sidebar says. The workspace starts as the app loaded
 * it, before the page's settings came, and the rooms as the sidebar listed them.
 */
function Page({ me, listed, rooms: listedRooms, callbacks }: { me: Me; listed: DirectoryUser[]; rooms: SidebarRoom[] | null; callbacks: Callbacks }) {
  const [people, setPeople] = useState(() => new Map(listed.map((person) => [person.id, person])));
  const [account, setAccount] = useState<Account>({ ...asAdministrator.account, name: "Ember" });
  const [sidebar, setSidebar] = useState<{ rooms: SidebarRoom[] | null; sharedOrder: RoomId[]; sections: SidebarSection[] }>({ rooms: listedRooms, sharedOrder: [], sections: [] });
  const [releaseCheck, setReleaseCheck] = useState(release);
  socketSays = (person) => setPeople((people) => new Map(people).set(person.id, person));
  releaseSays = setReleaseCheck;
  workspaceSays = setAccount;
  sidebarSays = (rooms, sharedOrder = [], sections = []) => setSidebar({ rooms, sharedOrder, sections });
  const personChanged = (person: DirectoryUser) => {
    callbacks.onPersonChanged(person);
    socketSays(person);
  };
  const sharedOrderSaved = (layout: SavedRoomLayout) => {
    callbacks.onSharedOrderSaved(layout);
    setSidebar((sidebar) => ({ ...sidebar, ...layout }));
  };
  // As the app's, which the page's loading waits on, it stays the same.
  const [askForAccount] = useState(() => () => (account: Account) => {
    callbacks.onAccountChanged(account);
    setAccount(account);
  });
  const { onAccountChanged: _, ...handlers } = callbacks;
  return (
    <AccountContext value={account}>
      <PeopleContext value={people}>
        <FlashProvider workspace>
          <Sheet>
            <WorkspaceSettingsPage
              me={me}
              back="/rooms/general"
              {...handlers}
              askForAccount={askForAccount}
              onPersonChanged={personChanged}
              rooms={sidebar.rooms}
              sharedOrder={sidebar.sharedOrder}
              sections={sidebar.sections}
              onSharedOrderSaved={sharedOrderSaved}
              release={releaseCheck}
            />
          </Sheet>
        </FlashProvider>
      </PeopleContext>
    </AccountContext>
  );
}

/** The section the tests show, as the address's fragment names it: Community, unless their `describe` names another. */
let section: WorkspaceSection = "community-settings";
/** What the Worker said of Ember's releases, as the workspace gives the page it: nothing, unless a test says. */
let release: ReleaseCheck | null = null;
/** Shows `shown` in the tests of the `describe` that calls it. */
const showingSection = (shown: WorkspaceSection) => beforeEach(() => void (section = shown));

function showPage(me = asAda, people = everyone, callbacks = spies(), rooms: SidebarRoom[] | null = adasRooms) {
  history.replaceState(null, "", workspaceSectionPath(section));
  const { rerender } = render(<Page me={me} listed={people} rooms={rooms} callbacks={callbacks} />);
  return { ...callbacks, rerender: (me: Me) => rerender(<Page me={me} listed={people} rooms={rooms} callbacks={callbacks} />), user: userEvent.setup() };
}

const nameField = () => screen.findByRole("textbox", { name: "Community name" });
const joinLink = () => screen.findByRole("textbox", { name: "Share to invite more people" });
/** What the page last asked to save, if anything. */
const saved = () =>
  vi
    .mocked(fetch)
    .mock.calls.filter(([, init]) => init?.method === "PATCH")
    .map(([, init]) => JSON.parse(String(init?.body)) as unknown);

beforeEach(() => {
  serve(asAdministrator);
});

afterEach(() => {
  vi.restoreAllMocks();
  history.replaceState(null, "", "/");
  section = "community-settings";
  release = null;
});

describe("Community settings page", () => {
  const community = () => screen.queryByRole("region", { name: "Basic community settings" });
  const rooms = () => screen.queryByRole("region", { name: "Room order and permissions" });
  const membership = () => screen.queryByRole("region", { name: "Membership" });
  const domain = () => screen.queryByRole("region", { name: "Domain settings" });
  const email = () => screen.queryByRole("region", { name: "Email" });
  const assistant = () => screen.queryByRole("region", { name: "AI assistant" });
  const hangs = () => screen.queryByRole("region", { name: "Hangs" });

  it("reads Basic community settings, titled Community settings, with Go Back to the last room visited", () => {
    showPage();
    expect(document.title).toBe("Community settings");
    expect(screen.getByRole("heading", { level: 1, name: "Basic community settings" })).toBeInTheDocument();
    expect(screen.getByText("Manage your community name, icon, and preferences.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go Back" })).toHaveAttribute("href", "/rooms/general");
  });

  it("shows one section at a time, Community unless the address's fragment names another", async () => {
    showPage();
    await nameField();
    act(() => navigate("/account/edit"));
    expect(community()).toBeInTheDocument();
    expect(rooms()).not.toBeInTheDocument();
    expect(membership()).not.toBeInTheDocument();

    act(() => navigate(workspaceSectionPath("channel-settings")));
    expect(community()).not.toBeInTheDocument();
    expect(rooms()).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "Room order and permissions" })).toBeInTheDocument();

    act(() => navigate(workspaceSectionPath("membership-settings")));
    expect(rooms()).not.toBeInTheDocument();
    expect(membership()).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Membership" })).toBeInTheDocument();
    expect(screen.getByText("Invite people and manage access to your community.")).toBeInTheDocument();

    act(() => navigate(workspaceSectionPath("domain-settings")));
    expect(membership()).not.toBeInTheDocument();
    expect(domain()).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Domain settings" })).toBeInTheDocument();
    expect(screen.getByText("Choose the address people open your community at.")).toBeInTheDocument();

    act(() => navigate(workspaceSectionPath("email-settings")));
    expect(domain()).not.toBeInTheDocument();
    expect(email()).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Email" })).toBeInTheDocument();
    expect(screen.getByText("Choose how Ember sends invitations, join links, and sign-in codes.")).toBeInTheDocument();

    act(() => navigate(workspaceSectionPath("assistant-settings")));
    expect(email()).not.toBeInTheDocument();
    expect(assistant()).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "AI assistant" })).toBeInTheDocument();
    expect(screen.getByText("Add AI agents people can ask in the chat.")).toBeInTheDocument();

    act(() => navigate(workspaceSectionPath("hangs-settings")));
    expect(assistant()).not.toBeInTheDocument();
    expect(hangs()).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Hangs" })).toBeInTheDocument();
    expect(screen.getByText("Audio and video chat in your rooms.")).toBeInTheDocument();

    act(() => navigate("/account/edit#account_name"));
    expect(community()).toBeInTheDocument();
    expect(hangs()).not.toBeInTheDocument();
  });

  it("keeps what's typed in one section while another shows", async () => {
    const { user } = showPage();
    await user.type(await nameField(), " Ltd");
    act(() => navigate(workspaceSectionPath("membership-settings")));
    act(() => navigate(workspaceSectionPath("community-settings")));
    expect(await nameField()).toHaveValue("Analytical Engines Ltd");
    expect(saved()).toEqual([]);
  });

  it("is busy until its settings load", async () => {
    showPage();
    const panel = community()!;
    expect(panel).toHaveAttribute("aria-busy", "true");
    await nameField();
    expect(panel).toHaveAttribute("aria-busy", "false");
  });

  it("says why its settings didn't load", async () => {
    const error = new ApiError(500, "Something went wrong");
    vi.mocked(fetch).mockRejectedValue(error);
    const { onFailed } = showPage();
    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(error));
  });
});

describe("Version", () => {
  /** Ember 0.2's page on GitHub, with its notes. */
  const NOTES = "https://github.com/NYLLON-SOFTWARE/ember/releases/tag/v0.2.0";
  /** The time the tests run at: noon, so that a minute before it or after it is the same day, whenever they're run. */
  const NOW = new Date("2026-10-12T12:00:00");
  /** When GitHub named the newest release to the Worker, just now, and what the card says of it. */
  const CHECKED_AT = NOW.toISOString();
  const LAST_CHECKED = `Last checked today at ${timeLabel(new Date(CHECKED_AT))}.`;
  /** What the card says on the newest release, in the project owner's words, and on a beta ahead of it. */
  const CURRENT = "You are current with the latest public released build.";
  const AHEAD = "You're on a beta ahead of it, so there's no public release to update to yet.";
  /** The section `heading` names, the card's or the Beta section's, if it's there. */
  const sectionNamedBy = (heading: string) => screen.queryAllByRole("region").find((region) => region.getAttribute("aria-labelledby") === heading) ?? null;
  /** The card, which speaks of Ember's public releases, once the Worker has said. */
  const card = () =>
    waitFor(() => {
      const shown = sectionNamedBy("ember-version-heading");
      if (!shown) throw new Error("The card isn't shown yet");
      return shown;
    });
  /** The red Beta section under it, apart from it, if it's there. */
  const betaSection = () => sectionNamedBy("ember-beta-heading");
  /** What heads General, its title and what it's for, which the card comes right after. */
  const headingOfGeneral = () => screen.getByRole("heading", { level: 1, name: "Basic community settings" }).parentElement!;
  /** What the Worker says of a copy on GitHub, as its deploy told it, while Ember 0.2 is out, if `copy` is given. */
  const newerFor = (copy: CopyOnGitHub | null = null): ReleaseCheck => ({
    release: "0.1",
    beta: false,
    newest: { release: "0.2", version: "0.2.0", notes: NOTES, newer: true },
    checkedAt: CHECKED_AT,
    newestBeta: null,
    copy,
  });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  /** The card's links, by name, which each open in a new tab. */
  function linksIn(shown: HTMLElement): Record<string, string | null> {
    const links = within(shown).getAllByRole("link");
    for (const link of links) {
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noopener");
    }
    return Object.fromEntries(links.map((link) => [link.textContent, link.getAttribute("href")]));
  }

  it.each([null, { repository: "someone/my-ember", branch: "main", workflow: true, betaWorkflow: true }])(
    "says on the newest release that it's current with it, at the top of General, with no Beta section (copy: %j)",
    async (copy) => {
      release = { release: "0.1", beta: false, newest: { release: "0.1", version: "0.1.0", notes: NOTES, newer: false }, checkedAt: CHECKED_AT, newestBeta: null, copy };
      showPage();
      const shown = await card();
      expect(shown.textContent).toBe(`Ember 0.1${CURRENT}Check for updates${LAST_CHECKED}`);
      expect(within(shown).queryByRole("link")).not.toBeInTheDocument();
      expect(headingOfGeneral().nextElementSibling).toBe(shown);
      expect(betaSection()).not.toBeInTheDocument();
    },
  );

  it("says when a newer release is out, with its notes and how to update", async () => {
    release = newerFor();
    showPage();
    const shown = await card();
    expect(within(shown).getByRole("heading", { level: 2 })).toHaveTextContent("Ember 0.2 is available");
    expect(shown).toHaveTextContent("This is Ember 0.1.");
    expect(shown).toHaveTextContent(HOW_COPIES_UPDATE);
    expect(linksIn(shown)).toEqual({ "What's new": NOTES, "How to update": UPDATING_EMBER });
  });

  it("links a copy that has the Update Ember workflow straight to it on GitHub, to run", async () => {
    release = newerFor({ repository: "someone/my-ember", branch: "main", workflow: true, betaWorkflow: false });
    showPage();
    const shown = await card();
    expect(shown).toHaveTextContent(HOW_THIS_COPY_UPDATES);
    expect(linksIn(shown)).toEqual({ "What's new": NOTES, "Open GitHub action to update": "https://github.com/someone/my-ember/actions/workflows/update-ember.yml" });
  });

  it("links a copy without it to GitHub's editor, on the branch that deploys, with Ember's workflow filled in to commit", async () => {
    release = newerFor({ repository: "someone/my-ember", branch: "release/v1#stable", workflow: false, betaWorkflow: true });
    showPage();
    const shown = await card();
    expect(shown).toHaveTextContent(HOW_TO_ADD_THE_WORKFLOW);
    const { "Add GitHub action to update": add, ...others } = linksIn(shown);
    expect(others).toEqual({ "What's new": NOTES });
    const editor = new URL(add!);
    expect(`${editor.origin}${editor.pathname}`).toBe("https://github.com/someone/my-ember/new/release/v1%23stable");
    expect([...editor.searchParams]).toEqual([
      ["filename", ".github/workflows/update-ember.yml"],
      ["value", EMBERS_WORKFLOW],
    ]);
  });

  it("says when GitHub didn't say whether a newer release is out", async () => {
    release = { release: "0.1", beta: false, newest: null, checkedAt: null, newestBeta: null, copy: null };
    showPage();
    expect((await card()).textContent).toBe("Ember 0.1GitHub didn't say whether a newer release is out.Check for updates");
    expect(betaSection()).not.toBeInTheDocument();
  });

  it("names the newest public release to a beta ahead of it, which the Beta section says is a beta, until its release is out", async () => {
    const releaseNotes = "https://github.com/NYLLON-SOFTWARE/ember/releases/tag/v0.1.0";
    release = { release: "0.2 beta 1", beta: true, newest: { release: "0.1", version: "0.1.0", notes: releaseNotes, newer: false }, checkedAt: CHECKED_AT, newestBeta: null, copy: null };
    showPage();
    let shown = await card();
    expect(shown.textContent).toBe(`Ember 0.1 is the latest public release${AHEAD}Check for updates${LAST_CHECKED}`);
    expect(within(shown).queryByRole("link")).not.toBeInTheDocument();
    let beta = betaSection()!;
    expect(shown.nextElementSibling).toBe(beta);
    expect(beta.textContent).toBe(`Ember 0.2 beta 1This is a beta.${BETAS_ARE_RISKIER}${AFTER_THIS_BETA}`);
    expect(within(beta).queryByRole("link")).not.toBeInTheDocument();
    cleanup();

    release = { release: "0.2 beta 1", beta: true, newest: null, checkedAt: null, newestBeta: null, copy: null };
    showPage();
    expect((await card()).textContent).toBe("Ember's latest public releaseGitHub didn't say which release that is.Check for updates");
    beta = betaSection()!;
    expect(beta.textContent).toBe(`Ember 0.2 beta 1This is a beta.${BETAS_ARE_RISKIER}${AFTER_THIS_BETA}`);
    cleanup();

    release = { ...newerFor(), release: "0.2 beta 1", beta: true };
    showPage();
    shown = await card();
    expect(within(shown).getByRole("heading", { level: 2 })).toHaveTextContent("Ember 0.2 is available");
    expect(shown).toHaveTextContent("This is Ember 0.2 beta 1.");
    expect(linksIn(shown)).toEqual({ "What's new": NOTES, "How to update": UPDATING_EMBER });
    expect(betaSection()).not.toBeInTheDocument();
  });

  describe("Betas", () => {
    /** Ember 0.3 beta 1's page on GitHub, with its notes. */
    const BETA_NOTES = "https://github.com/NYLLON-SOFTWARE/ember/releases/tag/v0.3.0-beta.1";
    /** What the Worker says of Ember 0.2, the newest release, while 0.3 beta 1 is out ahead of it, to a copy on GitHub if `copy` is given. */
    const betaOutFor = (copy: CopyOnGitHub | null = null): ReleaseCheck => ({
      release: "0.2",
      beta: false,
      newest: { release: "0.2", version: "0.2.0", notes: NOTES, newer: false },
      checkedAt: CHECKED_AT,
      newestBeta: { release: "0.3 beta 1", version: "0.3.0-beta.1", notes: BETA_NOTES, newer: true },
      copy,
    });
    /** The Beta section, which is there. */
    const shownBetaSection = () => {
      const section = betaSection();
      expect(section).toBeInTheDocument();
      return section!;
    };
    /** Whether `section` is red, saying in its red that betas are the riskier choice, with `warning` the whole of what it warns. */
    const expectRed = (section: HTMLElement, warning: string) => {
      expect(section).toHaveClass("border-beta-border", "bg-beta-background");
      expect(within(section).getByRole("heading", { level: 2 })).toHaveClass("text-beta-ink");
      expect(within(section).getByText(warning)).toHaveClass("text-beta-ink");
      expect(warning).toMatch(/^Betas are the riskier choice: /);
    };

    it("offers the newest release the beta out ahead of it to try, in a red section of its own under the card, linking a copy with the beta workflow to running it", async () => {
      release = betaOutFor({ repository: "someone/my-ember", branch: "main", workflow: true, betaWorkflow: true });
      showPage();
      const shown = await card();
      expect(shown.textContent).toBe(`Ember 0.2${CURRENT}Check for updates${LAST_CHECKED}`);
      expect(within(shown).queryByRole("link")).not.toBeInTheDocument();
      const section = shownBetaSection();
      expect(headingOfGeneral().nextElementSibling).toBe(shown);
      expect(shown.nextElementSibling).toBe(section);
      expectRed(section, `${BETAS_ARE_RISKIER} ${STAY_ON_RELEASES}`);
      expect(within(section).getByRole("heading", { level: 2 })).toHaveTextContent(/^Ember 0\.3 beta 1 is out to try$/);
      expect(section).toHaveTextContent(HOW_THIS_COPY_TRIES_BETAS);
      expect(linksIn(section)).toEqual({ "What's in it": BETA_NOTES, "Open GitHub action to try it": "https://github.com/someone/my-ember/actions/workflows/update-ember-beta.yml" });
    });

    it("links a copy without the beta workflow to GitHub's editor, on the branch that deploys, with Ember's filled in to commit", async () => {
      release = betaOutFor({ repository: "someone/my-ember", branch: "release/v1#stable", workflow: true, betaWorkflow: false });
      showPage();
      await card();
      const section = shownBetaSection();
      expect(section).toHaveTextContent(HOW_TO_ADD_THE_BETA_WORKFLOW);
      const { "Add GitHub action to try betas": add, ...others } = linksIn(section);
      expect(others).toEqual({ "What's in it": BETA_NOTES });
      const editor = new URL(add!);
      expect(`${editor.origin}${editor.pathname}`).toBe("https://github.com/someone/my-ember/new/release/v1%23stable");
      expect([...editor.searchParams]).toEqual([
        ["filename", ".github/workflows/update-ember-beta.yml"],
        ["value", EMBERS_BETA_WORKFLOW],
      ]);
    });

    it("tells a copy the Worker doesn't know how to try a beta, from the docs", async () => {
      release = betaOutFor();
      showPage();
      await card();
      const section = shownBetaSection();
      expect(section).toHaveTextContent(HOW_COPIES_TRY_BETAS);
      expect(linksIn(section)).toEqual({ "What's in it": BETA_NOTES, "How to try a beta": TRYING_BETAS });
    });

    it.each([
      { on: "a release", name: "0.1", beta: false },
      { on: "a beta the release has passed", name: "0.2 beta 1", beta: true },
    ])("offers the beta beside a newer release to update to, to $on, so that it isn't missed", async ({ name, beta }) => {
      const copy = { repository: "someone/my-ember", branch: "main", workflow: true, betaWorkflow: true };
      release = { ...newerFor(copy), release: name, beta, newestBeta: { release: "0.3 beta 1", version: "0.3.0-beta.1", notes: BETA_NOTES, newer: true } };
      showPage();
      const shown = await card();
      expect(within(shown).getByRole("heading", { level: 2 })).toHaveTextContent("Ember 0.2 is available");
      expect(shown).toHaveTextContent(`This is Ember ${name}.`);
      expect(Object.keys(linksIn(shown))).toEqual(["What's new", "Open GitHub action to update"]);
      const section = shownBetaSection();
      expect(shown.nextElementSibling).toBe(section);
      expect(within(section).getByRole("heading", { level: 2 })).toHaveTextContent(/^Ember 0\.3 beta 1 is out to try$/);
      expectRed(section, `${BETAS_ARE_RISKIER} ${STAY_ON_RELEASES}`);
      expect(section).toHaveTextContent(HOW_THIS_COPY_TRIES_BETAS);
      expect(linksIn(section)).toEqual({ "What's in it": BETA_NOTES, "Open GitHub action to try it": "https://github.com/someone/my-ember/actions/workflows/update-ember-beta.yml" });
    });

    it("says on the newest beta, with no newer one out, that it's current with it, in the Beta section, offering nothing", async () => {
      release = { ...betaOutFor(), release: "0.3 beta 1", beta: true, newestBeta: { release: "0.3 beta 1", version: "0.3.0-beta.1", notes: BETA_NOTES, newer: false } };
      showPage();
      const shown = await card();
      expect(shown.textContent).toBe(`Ember 0.2 is the latest public release${AHEAD}Check for updates${LAST_CHECKED}`);
      expect(within(shown).queryByRole("link")).not.toBeInTheDocument();
      const section = shownBetaSection();
      expect(section.textContent).toBe(`Ember 0.3 beta 1You are current with the newest beta.${BETAS_ARE_RISKIER}${AFTER_THIS_BETA}`);
      expectRed(section, BETAS_ARE_RISKIER);
      expect(within(section).queryByRole("link")).not.toBeInTheDocument();
    });

    it("tells a beta of the beta after it in the Beta section, which Update Ember brings, while the card speaks of public releases alone", async () => {
      const nextNotes = "https://github.com/NYLLON-SOFTWARE/ember/releases/tag/v0.3.0-beta.2";
      release = { ...betaOutFor({ repository: "someone/my-ember", branch: "main", workflow: true, betaWorkflow: true }), release: "0.3 beta 1", beta: true, newestBeta: { release: "0.3 beta 2", version: "0.3.0-beta.2", notes: nextNotes, newer: true } };
      showPage();
      const shown = await card();
      expect(shown.textContent).toBe(`Ember 0.2 is the latest public release${AHEAD}Check for updates${LAST_CHECKED}`);
      expect(within(shown).queryByRole("link")).not.toBeInTheDocument();
      const section = shownBetaSection();
      expect(within(section).getByRole("heading", { level: 2 })).toHaveTextContent(/^Ember 0\.3 beta 2 is available$/);
      expect(section).toHaveTextContent("This is Ember 0.3 beta 1.");
      expectRed(section, BETAS_ARE_RISKIER);
      expect(section).not.toHaveTextContent(STAY_ON_RELEASES);
      expect(section).toHaveTextContent(HOW_THIS_COPY_UPDATES);
      expect(linksIn(section)).toEqual({ "What's new": nextNotes, "Open GitHub action to update": "https://github.com/someone/my-ember/actions/workflows/update-ember.yml" });
    });
  });

  describe("Check for updates", () => {
    /** What the Worker says once GitHub names Ember 0.2, a minute after it named 0.1. */
    const heardOfNewer = (): ReleaseCheck => ({ ...newerFor(), checkedAt: new Date(Date.parse(CHECKED_AT) + 60_000).toISOString() });

    it("asks the Worker again, saying it's checking until it has answered, then when GitHub last named the newest release", async () => {
      release = { release: "0.1", beta: false, newest: { release: "0.1", version: "0.1.0", notes: NOTES, newer: false }, checkedAt: CHECKED_AT, newestBeta: null, copy: null };
      const callbacks = spies();
      let answer = () => {};
      callbacks.onCheckForUpdates.mockImplementation(() => new Promise<void>((resolve) => (answer = resolve)));
      const { user } = showPage(asAda, everyone, callbacks);
      const shown = await card();
      const status = within(shown).getByRole("status");
      expect(status).toHaveTextContent(LAST_CHECKED);
      const check = within(shown).getByRole("button", { name: "Check for updates" });
      await user.click(check);
      expect(callbacks.onCheckForUpdates).toHaveBeenCalledOnce();
      expect(check).toBeDisabled();
      expect(status).toHaveTextContent(/^Checking for updates…$/);

      // The workspace hears of Ember 0.2 as the Worker answers, which the card says, and when.
      act(() => releaseSays(heardOfNewer()));
      expect(status).toHaveTextContent(/^Checking for updates…$/);
      await act(async () => answer());
      expect(within(shown).getByRole("heading", { level: 2 })).toHaveTextContent("Ember 0.2 is available");
      expect(Object.keys(linksIn(shown))).toEqual(["What's new", "How to update"]);
      expect(within(shown).getAllByRole("button").at(-1)).toBe(check);
      expect(check).toBeEnabled();
      expect(status).toHaveTextContent(`Last checked today at ${timeLabel(new Date(heardOfNewer().checkedAt!))}.`);
      expect(callbacks.onFailed).not.toHaveBeenCalled();
    });

    it("says why asking failed, as the workspace's alerts do, for it to be pressed again", async () => {
      release = newerFor();
      const callbacks = spies();
      const error = new ApiError(500, "Something went wrong");
      callbacks.onCheckForUpdates.mockRejectedValueOnce(error);
      const { user } = showPage(asAda, everyone, callbacks);
      const shown = await card();
      const check = within(shown).getByRole("button", { name: "Check for updates" });
      await user.click(check);
      await waitFor(() => expect(callbacks.onFailed).toHaveBeenCalledWith(error));
      expect(check).toBeEnabled();
      expect(within(shown).getByRole("status")).toHaveTextContent(LAST_CHECKED);
      await user.click(check);
      expect(callbacks.onCheckForUpdates).toHaveBeenCalledTimes(2);
    });

    it("says nothing of when while GitHub hasn't named a release", async () => {
      release = { release: "0.1", beta: false, newest: null, checkedAt: null, newestBeta: null, copy: null };
      showPage();
      const shown = await card();
      expect(within(shown).getByRole("button", { name: "Check for updates" })).toBeEnabled();
      expect(within(shown).getByRole("status")).toBeEmptyDOMElement();
    });
  });

  it("shows nothing of it before the Worker has said, nor to members", async () => {
    showPage();
    await nameField();
    expect(screen.queryByText(/^Ember \d/)).not.toBeInTheDocument();
    cleanup();
    release = newerFor();
    serve(asMember);
    showPage(asLinus);
    expect(await screen.findByRole("heading", { level: 2, name: "Analytical Engines" })).toBeInTheDocument();
    expect(screen.queryByText(/^Ember \d/)).not.toBeInTheDocument();
  });
});

describe("Rename the workspace", () => {
  it("lets an administrator rename the workspace, saying Changes saved.", async () => {
    const { onAccountChanged, user } = showPage();
    const name = await nameField();
    expect(name).toHaveValue("Analytical Engines");
    expect(onAccountChanged).toHaveBeenCalledWith(asAdministrator.account);
    await user.clear(name);
    await user.type(name, "Difference Engines");
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(CHANGES_SAVED);
    expect(saved()).toEqual([{ name: "Difference Engines", tagline: "" }]);
    expect(onAccountChanged).toHaveBeenLastCalledWith({ ...asAdministrator.account, name: "Difference Engines" });
    expect(name).toHaveValue("Difference Engines");
  });

  it("saves with Enter, and says Changes saved. when the name hasn't changed", async () => {
    const { user } = showPage();
    await user.type(await nameField(), "{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent(CHANGES_SAVED);
    expect(saved()).toEqual([{ name: "Analytical Engines", tagline: "" }]);
  });

  it("leaves the field unfocused, and its text where you click", async () => {
    showPage();
    const name = await nameField();
    expect(name).not.toHaveFocus();
    expect(name).toHaveAttribute("data-ember-preserve-selection");
    expect(name).toHaveAttribute("placeholder", "Name this account");
    expect(name).toHaveAttribute("autocomplete", "off");
    expect(name).toHaveAttribute("maxlength", "100");
  });

  it("can't save again until the last save is answered", async () => {
    let answer = (_: Response) => {};
    serve(asAdministrator, { saved: () => new Promise((resolve) => (answer = resolve)) });
    const { user } = showPage();
    await user.type(await nameField(), "{Enter}");
    const save = screen.getByRole("button", { name: "Save changes" });
    expect(save).toBeDisabled();
    answer(Response.json({ account: asAdministrator.account }));
    await waitFor(() => expect(save).toBeEnabled());
  });

  it("says why a rename was refused, keeping the name typed", async () => {
    serve(asAdministrator, { saved: () => Response.json({ error: "Only administrators can change the workspace" }, { status: 403 }) });
    const { onAccountChanged, onFailed, user } = showPage();
    const name = await nameField();
    await user.type(name, " Ltd{Enter}");
    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(expect.objectContaining({ status: 403 })));
    expect(name).toHaveValue("Analytical Engines Ltd");
    expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled();
    expect(onAccountChanged).toHaveBeenCalledTimes(1);
  });

  it("shows members the workspace's name, which they can't change", async () => {
    serve(asMember);
    showPage();
    expect(await screen.findByRole("heading", { level: 2, name: "Analytical Engines" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Community name" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save changes" })).not.toBeInTheDocument();
  });

  it("shows members a new name as soon as the workspace socket says it", async () => {
    serve(asMember);
    showPage();
    await screen.findByRole("heading", { level: 2, name: "Analytical Engines" });
    act(() => workspaceSays({ ...asMember.account, name: "Difference Engines" }));
    expect(screen.getByRole("heading", { level: 2, name: "Difference Engines" })).toBeInTheDocument();
  });
});

describe("Workspace tagline", () => {
  const TAGLINE = "Engines for every occasion";
  const tagged: WorkspaceSettings = { ...asAdministrator, account: { ...asAdministrator.account, tagline: TAGLINE } };
  const taglineField = () => screen.findByRole("textbox", { name: "Tagline" });

  it("asks administrators for a tagline under the community name, saying where it shows and how long it can be", async () => {
    showPage();
    const tagline = await taglineField();
    expect(tagline).toHaveValue("");
    expect(tagline).toHaveAttribute("placeholder", "Sum it up in a few words");
    expect(tagline).toHaveAttribute("autocomplete", "off");
    expect(tagline).toHaveAttribute("maxlength", String(MAX_TAGLINE_LENGTH));
    expect(tagline).toHaveAccessibleDescription("Shown under the community name in the sidebar, up to 30 characters. Leave it empty for none.");
    // Right under the name, in the form Save changes sends.
    const form = screen.getByRole("textbox", { name: "Community name" }).closest("form")!;
    expect(within(form).getAllByRole("textbox")).toEqual([screen.getByRole("textbox", { name: "Community name" }), tagline]);
    expect(within(form).getByRole("button", { name: "Save changes" })).toBeInTheDocument();
  });

  it("saves the tagline with the name, saying Changes saved., and shows it as it's kept", async () => {
    // The server keeps it with no space at either end.
    serve(asAdministrator, { saved: () => Response.json({ account: tagged.account }) });
    const { onAccountChanged, user } = showPage();
    const tagline = await taglineField();
    await user.type(tagline, ` ${TAGLINE} `);
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(CHANGES_SAVED);
    expect(saved()).toEqual([{ name: "Analytical Engines", tagline: ` ${TAGLINE} ` }]);
    expect(onAccountChanged).toHaveBeenLastCalledWith(tagged.account);
    expect(tagline).toHaveValue(TAGLINE);
  });

  it("keeps what's typed while a save was on its way", async () => {
    let answer = (_: Response) => {};
    serve(asAdministrator, { saved: () => new Promise((resolve) => (answer = resolve)) });
    const { user } = showPage();
    const tagline = await taglineField();
    await user.type(tagline, "Engines {Enter}");
    await user.type(tagline, "galore");
    answer(Response.json({ account: { ...asAdministrator.account, tagline: "Engines" } }));

    expect(await screen.findByRole("alert")).toHaveTextContent(CHANGES_SAVED);
    expect(tagline).toHaveValue("Engines galore");
  });

  it("follows the name and tagline another tab saves until they're typed in, so saving one keeps what was saved in the other", async () => {
    const { user } = showPage();
    const name = await nameField();
    const tagline = await taglineField();
    act(() => workspaceSays({ ...asAdministrator.account, tagline: TAGLINE }));
    expect(tagline).toHaveValue(TAGLINE);
    await user.type(name, " Ltd{Enter}");

    expect(await screen.findByRole("alert")).toHaveTextContent(CHANGES_SAVED);
    expect(saved()).toEqual([{ name: "Analytical Engines Ltd", tagline: TAGLINE }]);
    // What's typed and not yet saved stays, whatever another tab saves.
    await user.type(tagline, "!");
    act(() => workspaceSays({ ...asAdministrator.account, name: "Difference Engines", tagline: "Engines, now with steam" }));
    expect(name).toHaveValue("Difference Engines");
    expect(tagline).toHaveValue(`${TAGLINE}!`);
  });

  it("takes the tagline away once it's emptied and saved", async () => {
    serve(tagged);
    const { onAccountChanged, user } = showPage();
    const tagline = await taglineField();
    await waitFor(() => expect(tagline).toHaveValue(TAGLINE));
    await user.clear(tagline);
    await user.type(tagline, "{Enter}");

    expect(await screen.findByRole("alert")).toHaveTextContent(CHANGES_SAVED);
    expect(saved()).toEqual([{ name: "Analytical Engines", tagline: "" }]);
    expect(onAccountChanged).toHaveBeenLastCalledWith(asAdministrator.account);
  });

  it("shows members the tagline under the workspace name, as the workspace socket last said it, and nothing while there's none", async () => {
    serve({ ...tagged, canAdminister: false });
    showPage(asLinus);
    const name = await screen.findByRole("heading", { level: 2, name: "Analytical Engines" });
    expect(name.closest("hgroup")).toHaveTextContent(`Analytical Engines${TAGLINE}`);
    expect(screen.queryByRole("textbox", { name: "Tagline" })).not.toBeInTheDocument();

    act(() => workspaceSays({ ...asMember.account, tagline: "Engines, now with steam" }));
    expect(name.closest("hgroup")).toHaveTextContent("Analytical EnginesEngines, now with steam");
    act(() => workspaceSays(asMember.account));
    expect(name.closest("hgroup")).toHaveTextContent(/^Analytical Engines$/);
  });
});

describe("Workspace logo", () => {
  const logo = () => screen.getByRole("img", { name: "Community icon" });
  const picker = () => screen.getByLabelText("Upload icon", { exact: false });
  const removeButton = () => screen.queryByRole("button", { name: "Remove icon" });
  /** What each logo saved sent, in order. */
  const uploads = () =>
    vi
      .mocked(fetch)
      .mock.calls.filter(([, init]) => init?.method === "PUT")
      .map(([, init]) => init?.body as FormData);
  const blackHole = () => new File(["black hole"], "black_hole.png", { type: "image/png" });
  const withLogo: WorkspaceSettings = { ...asAdministrator, account: { ...asAdministrator.account, logo: LOGO } };

  beforeEach(() => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:black-hole");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  });

  it("shows administrators Ember's stock icon above the workspace's name, to change with a logo", async () => {
    showPage();
    await nameField();
    expect(logo()).toHaveAttribute("src", "/logos/stock-logo.png");
    expect(picker()).toBeEnabled();
    expect(picker()).toHaveAttribute("type", "file");
    expect(picker()).toHaveAttribute("accept", "image/*");
    expect(picker()).toHaveAccessibleDescription("Choose a community icon");
    expect(picker().compareDocumentPosition(await nameField())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    // Nothing to remove while there's no logo.
    expect(removeButton()).toBeNull();
  });

  it("saves a logo as soon as it's picked, showing it meanwhile, with its variants, saying Changes saved.", async () => {
    let answer = (_: Response) => {};
    serve(asAdministrator, { logoSaved: () => new Promise((resolve) => (answer = resolve)) });
    const { onAccountChanged, onFailed, user } = showPage();
    await nameField();
    await user.upload(picker(), blackHole());

    await waitFor(() => expect(uploads()).toHaveLength(1));
    expect(logo()).toHaveAttribute("src", "blob:black-hole");
    expect(picker()).toBeDisabled();
    const [sent] = uploads();
    expect(sent!.get("logo")).toMatchObject({ name: "black_hole.png", type: "image/png" });
    expect(sent!.get("large")).toMatchObject({ type: "image/png" });
    expect(sent!.get("small")).toMatchObject({ type: "image/png" });

    const account = { ...asAdministrator.account, logo: LOGO };
    await act(async () => answer(Response.json({ account })));
    expect(await screen.findByRole("alert")).toHaveTextContent(CHANGES_SAVED);
    expect(onAccountChanged).toHaveBeenLastCalledWith(account);
    expect(logo()).toHaveAttribute("src", LOGO);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:black-hole");
    expect(picker()).toBeEnabled();
    expect(removeButton()).toBeInTheDocument();
    expect(onFailed).not.toHaveBeenCalled();
  });

  it("removes the logo with Remove icon, saying nothing", async () => {
    serve(withLogo);
    const { onAccountChanged, user } = showPage();
    await nameField();
    expect(logo()).toHaveAttribute("src", LOGO);
    await user.click(removeButton()!);

    await waitFor(() => expect(removeButton()).toBeNull());
    expect(logo()).toHaveAttribute("src", "/logos/stock-logo.png");
    expect(fetch).toHaveBeenCalledWith(LOGO_PATH, expect.objectContaining({ method: "DELETE" }));
    expect(onAccountChanged).toHaveBeenLastCalledWith(asAdministrator.account);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says a logo over 16 MB is too large without sending it", async () => {
    const { user } = showPage();
    await nameField();
    const huge = blackHole();
    Object.defineProperty(huge, "size", { value: MAX_LOGO_SIZE + 1 });
    await user.upload(picker(), huge);

    expect(await screen.findByRole("alert")).toHaveTextContent(LOGO_TOO_LARGE);
    expect(uploads()).toEqual([]);
    expect(logo()).toHaveAttribute("src", "/logos/stock-logo.png");
  });

  it("says why a logo couldn't be saved, showing the logo as it was", async () => {
    serve(withLogo, { logoSaved: () => Response.json({ error: "Ember isn't set up to store files" }, { status: 503 }) });
    const { onFailed, user } = showPage();
    await nameField();
    await user.upload(picker(), blackHole());

    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(expect.objectContaining({ status: 503, message: "Ember isn't set up to store files" })));
    expect(logo()).toHaveAttribute("src", LOGO);
    expect(picker()).toBeEnabled();
  });

  it("shows a logo saved in another tab as soon as the workspace socket says it", async () => {
    showPage();
    await nameField();
    act(() => workspaceSays({ ...asAdministrator.account, logo: LOGO }));
    expect(logo()).toHaveAttribute("src", LOGO);
    expect(removeButton()).toBeInTheDocument();
  });

  it("shows members the workspace's logo over its name, or Ember's stock icon, with no picker", async () => {
    serve({ ...withLogo, canAdminister: false });
    showPage(asLinus);
    const name = await screen.findByRole("heading", { level: 2, name: "Analytical Engines" });
    const shown = screen.getByRole("img", { name: "Account logo" });
    expect(shown).toHaveAttribute("src", LOGO);
    expect(shown.compareDocumentPosition(name)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.queryByLabelText("Upload icon", { exact: false })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove icon" })).toBeNull();

    act(() => workspaceSays(asMember.account));
    expect(screen.getByRole("img", { name: "Account logo" })).toHaveAttribute("src", "/logos/stock-logo.png");
  });
});

describe("Warn before notifying a room of six or more", () => {
  it("lets an administrator turn off the composer's question before @channel, @here or @everyone notifies a big room, and on again, saved with whatever else moved by Save changes", async () => {
    const { onAccountChanged, user } = showPage();
    const warn = await screen.findByRole("switch", { name: "Warn before notifying a room of six or more" });
    expect(warn).toBeChecked();
    expect(warn).toHaveAccessibleDescription("Ask people to confirm before @channel, @here or @everyone notifies a room of six or more.");

    await user.click(warn);
    await user.click(screen.getByRole("switch", { name: "Hide translation buttons" }));
    expect(saved()).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith({ ...asAdministrator.account, hideTranslationButtons: false, warnBeforeNotifying: false }));
    expect(warn).not.toBeChecked();

    await user.click(warn);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith({ ...asAdministrator.account, hideTranslationButtons: false }));
    expect(saved()).toEqual([
      { name: "Analytical Engines", tagline: "", settings: { hideTranslationButtons: false, warnBeforeNotifying: false } },
      { name: "Analytical Engines", tagline: "", settings: { warnBeforeNotifying: true } },
    ]);
    expect(warn).toBeChecked();
  });
});

describe("Show a message when people join rooms", () => {
  it("lets an administrator turn off join lines in open rooms of more than 20 people, as Slack's switch does, and on again, saved by Save changes", async () => {
    const { onAccountChanged, user } = showPage();
    const joins = await screen.findByRole("switch", { name: "Show a message when people join rooms" });
    expect(joins).toBeChecked();
    expect(joins).toHaveAccessibleDescription("Post a line in each room as someone joins it. When it's off, only private rooms and rooms of 20 people or fewer do.");

    await user.click(joins);
    expect(saved()).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith({ ...asAdministrator.account, joinMessages: false }));
    expect(joins).not.toBeChecked();

    await user.click(joins);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith(asAdministrator.account));
    expect(saved()).toEqual([
      { name: "Analytical Engines", tagline: "", settings: { joinMessages: false } },
      { name: "Analytical Engines", tagline: "", settings: { joinMessages: true } },
    ]);
    expect(joins).toBeChecked();
  });
});

describe("Translation buttons", () => {
  const hideSwitch = () => screen.findByRole("switch", { name: "Hide translation buttons" });

  it("lets an administrator show translation buttons, and hide them again, saved with the name by Save changes", async () => {
    const { onAccountChanged, user } = showPage();
    const hide = await hideSwitch();
    expect(hide).toBeChecked();
    expect(hide).toHaveAccessibleDescription("Hide language help throughout the app for everyone.");
    expect(screen.queryByText("Translate")).not.toBeInTheDocument();

    await user.click(hide);
    expect(hide).not.toBeChecked();
    expect(saved()).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(CHANGES_SAVED);
    expect(onAccountChanged).toHaveBeenLastCalledWith({ ...asAdministrator.account, hideTranslationButtons: false });
    // The community name's globe.
    expect(screen.getByText("Translate")).toBeInTheDocument();

    await user.click(hide);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith(asAdministrator.account));
    expect(saved()).toEqual([
      { name: "Analytical Engines", tagline: "", settings: { hideTranslationButtons: false } },
      { name: "Analytical Engines", tagline: "", settings: { hideTranslationButtons: true } },
    ]);
    expect(screen.queryByText("Translate")).not.toBeInTheDocument();
    expect(hide).toBeChecked();
  });

  it("follows the workspace socket, for a switch moved in another tab, until it's moved here", async () => {
    const { user } = showPage();
    const hide = await hideSwitch();
    act(() => workspaceSays({ ...asAdministrator.account, hideTranslationButtons: false }));
    expect(hide).not.toBeChecked();
    await user.click(hide);
    act(() => workspaceSays(asAdministrator.account));
    act(() => workspaceSays({ ...asAdministrator.account, hideTranslationButtons: false }));
    expect(hide).toBeChecked();
  });

  it("stays where it was moved while a save is on its way, and after one is refused, to be saved again", async () => {
    let answer = (_: Response) => {};
    serve(asAdministrator, { saved: () => new Promise((resolve) => (answer = resolve)) });
    const { onFailed, user } = showPage();
    const hide = await hideSwitch();
    await user.click(hide);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(hide).not.toBeChecked();

    answer(Response.json({ error: "Only administrators can change the workspace" }, { status: 403 }));
    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(expect.objectContaining({ status: 403 })));
    expect(hide).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled();
  });

  it("keeps a move made while a save is on its way, for the next", async () => {
    let answer = (_: Response) => {};
    serve(asAdministrator, { saved: () => new Promise((resolve) => (answer = resolve)) });
    const { user } = showPage();
    const hide = await hideSwitch();
    await user.click(hide);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await user.click(hide);
    await act(async () => answer(Response.json({ account: { ...asAdministrator.account, hideTranslationButtons: false } })));
    expect(hide).toBeChecked();
    expect(saved()).toEqual([{ name: "Analytical Engines", tagline: "", settings: { hideTranslationButtons: false } }]);
  });

  it("isn't shown to members", async () => {
    serve(asMember);
    showPage();
    await screen.findByRole("heading", { level: 2, name: "Analytical Engines" });
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  });
});

describe("Custom domain", () => {
  const moved: WorkspaceSettings = {
    ...asAdministrator,
    account: { ...asAdministrator.account, customDomain: "chat.example.com" },
    addresses: { deployed: location.host, others: ["old.example.com"] },
  };
  showingSection("domain-settings");

  it("gives administrators a Custom domain section in Domain settings, saying Changes saved.", async () => {
    serve(moved);
    const { onAccountChanged, user } = showPage();
    const section = await screen.findByRole("region", { name: "Custom domain" });
    expect(screen.getByRole("region", { name: "Domain settings" })).toContainElement(section);
    // Not in Basic community settings, once that's shown.
    act(() => navigate(workspaceSectionPath("community-settings")));
    expect(await nameField()).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Custom domain" })).not.toBeInTheDocument();
    act(() => navigate(workspaceSectionPath("domain-settings")));
    expect(section).toHaveTextContent("Ember's address is chat.example.com.");
    expect(section).toHaveTextContent("old.example.com still forwards to chat.example.com.");

    await user.click(within(section).getByRole("button", { name: `Go back to ${location.host}` }));
    expect(await screen.findByRole("alert")).toHaveTextContent(CHANGES_SAVED);
    expect(saved()).toEqual([{ customDomain: location.host }]);
    expect(onAccountChanged).toHaveBeenLastCalledWith({ ...asAdministrator.account, customDomain: location.host });
    expect(section).toHaveTextContent(`Ember's address is ${location.host}.`);
    // The domain it left keeps reaching it, as the page's settings now say.
    expect(within(within(section).getByRole("list", { name: "Other addresses that reach Ember" })).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      expect.stringMatching(/^chat\.example\.com still forwards here/),
      expect.stringMatching(/^old\.example\.com still forwards here/),
    ]);
  });

  it("isn't shown to members, who hear who manages it", async () => {
    serve({ ...moved, canAdminister: false });
    showPage(asLinus);
    expect(await screen.findByText("Community admins manage the community's domain.")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Custom domain" })).not.toBeInTheDocument();
    expect(screen.queryByText(/chat\.example\.com/)).not.toBeInTheDocument();
  });
});

describe("Sign in with Memberful", () => {
  const SITE = "https://example.memberful.com";
  const withKeys: WorkspaceSettings = { ...asAdministrator, memberfulSite: SITE, memberfulWebhooks: true, memberfulKeys: "saved" };
  /** `settings` with Memberful on, and members only if `membersOnly`. */
  const withMemberful = (settings: WorkspaceSettings, membersOnly = false): WorkspaceSettings => ({
    ...settings,
    account: { ...settings.account, memberfulJoin: true, memberfulSignIn: membersOnly },
  });
  /** A Memberful site's keys, as an administrator copies them from Memberful's dashboard. */
  const KEYS: MemberfulKeysChange = {
    site: SITE,
    clientId: "5vmrRcXKRn7bLuK4uTbGqDV5",
    clientSecret: "Vfa9uQGvqQp4DXsNgcR8Lk2y",
    apiKey: "K3w9mZsQp7vLx2Nc8RfT4yHb",
    webhookSecret: "a91c6e7f0b2d4e58b3f6a1c9d0e7b2f4",
  };
  /** What the card says of Memberful while it has the site's keys, and Ember can't send email. */
  const LETS_MEMBERS_IN = `Members of ${SITE} join and sign in with their Memberful account. Once Ember can send email, they can sign in on its own sign-in page with a code it emails them. Turned off, it lets nobody new join, but those who did keep signing in with it. A member whose membership lapses is signed out until it's renewed.`;
  /** And while it hasn't, and is off. */
  const SETS_UP_FIRST = "Members of a Memberful site join and sign in with their Memberful account. Turning this on sets up Memberful first.";
  const memberfulSwitch = () => screen.findByRole("switch", { name: "Memberful" });
  const membersOnlySwitch = () => screen.queryByRole("switch", { name: "Members only" });
  const memberfulCard = () => screen.getByRole("region", { name: "Memberful" });
  /** What the page gave Ember of Memberful's keys, in order. */
  const keysGiven = () =>
    vi
      .mocked(fetch)
      .mock.calls.filter(([input, init]) => `${init?.method} ${String(input)}` === "PUT /api/account/memberful_keys")
      .map(([, init]) => JSON.parse(String(init?.body)) as unknown);
  /** Gives Set up Memberful `KEYS`, in place of the site it starts from, and saves them, answering what it says then. */
  async function setUp(user: ReturnType<typeof userEvent.setup>) {
    const setup = await screen.findByRole("dialog", { name: "Set up Memberful" });
    const site = within(setup).getByRole("textbox", { name: "Address" });
    await user.clear(site);
    await user.type(site, KEYS.site);
    for (const [name, key] of [
      ["API Key", KEYS.apiKey],
      ["OAuth Identifier", KEYS.clientId],
      ["OAuth Secret", KEYS.clientSecret],
      ["Secret key", KEYS.webhookSecret],
    ] as const)
      await user.type(within(setup).getByRole("textbox", { name }), key);
    await user.click(within(setup).getByRole("button", { name: "Save" }));
    return screen.findByRole("dialog", { name: "Memberful is set up" });
  }
  showingSection("membership-settings");

  it("gives administrators a Memberful card among the ways to join, after the join link, that's only its switch and what it does while it's off", async () => {
    showPage();
    const section = await screen.findByRole("region", { name: "Memberful" });
    const following = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    expect(following(screen.getByRole("heading", { level: 1, name: "Membership" }), section)).toBe(true);
    expect(following(await joinLink(), section)).toBe(true);
    expect(screen.getByRole("region", { name: "Who can join" })).toContainElement(section);
    const on = within(section).getByRole("switch", { name: "Memberful" });
    expect(on).not.toBeChecked();
    expect(on).toBeEnabled();
    expect(on).toHaveAccessibleDescription(SETS_UP_FIRST);
    expect(within(section).queryByRole("list")).not.toBeInTheDocument();
    expect(within(section).queryByRole("button")).not.toBeInTheDocument();
    expect(section).not.toHaveTextContent("MEMBERFUL_URL");
  });

  it("opens Set up Memberful when it's turned on before Ember has the keys, then turns it on once Memberful has taken them", async () => {
    const { onAccountChanged, user } = showPage();
    const on = await memberfulSwitch();
    await user.click(on);
    // Nothing's saved, and the switch stays off, until the keys are kept.
    expect(await screen.findByRole("dialog", { name: "Set up Memberful" })).toBeInTheDocument();
    expect(on).not.toBeChecked();
    expect(saved()).toEqual([]);

    const done = await setUp(user);
    expect(keysGiven()).toEqual([KEYS]);
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith({ ...asAdministrator.account, memberfulJoin: true }));
    expect(saved()).toEqual([{ settings: { memberfulJoin: true } }]);
    await user.click(within(done).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(on).toBeChecked();
    expect(on).toHaveAccessibleDescription(LETS_MEMBERS_IN);
    expect(memberfulCard()).toHaveTextContent(
      `Memberful sends people back to ${location.origin}/auth/memberful/callback, the OAuth Redirect URL of its custom app, and its webhook to ${location.origin}/webhooks/memberful. If Ember's address changes, change both there too.`,
    );
    expect(within(memberfulCard()).getByRole("button", { name: "Change keys" })).toBeInTheDocument();
    expect(membersOnlySwitch()).not.toBeChecked();
    expect(memberfulCard()).not.toHaveTextContent("MEMBERFUL_URL");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("leaves it off when Set up Memberful is cancelled", async () => {
    const { user } = showPage();
    const on = await memberfulSwitch();
    await user.click(on);
    await user.click(within(await screen.findByRole("dialog", { name: "Set up Memberful" })).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(on).not.toBeChecked();
    expect(saved()).toEqual([]);
    expect(keysGiven()).toEqual([]);
  });

  it("can't be turned on, or set up, while Open sets it aside", async () => {
    serve({ ...asAdministrator, account: { ...asAdministrator.account, openSignUp: true } });
    showPage();
    const on = await memberfulSwitch();
    expect(on).toBeDisabled();
    expect(on).toHaveAccessibleDescription("Set aside while Open lets anyone join.");
    expect(within(memberfulCard()).queryByRole("button")).not.toBeInTheDocument();
  });

  it("lets an administrator turn it on once Ember has the keys, without asking, saved at once with no notice, keeping the other ways", async () => {
    serve(withKeys);
    const confirm = vi.spyOn(window, "confirm");
    const { onAccountChanged, user } = showPage();
    const on = await memberfulSwitch();
    expect(on).not.toBeChecked();
    expect(on).toHaveAccessibleDescription(LETS_MEMBERS_IN);
    // What it takes waits until it's on.
    const section = memberfulCard();
    expect(section).not.toHaveTextContent("Memberful sends people back to");
    expect(within(section).queryByRole("button")).not.toBeInTheDocument();
    expect(membersOnlySwitch()).not.toBeInTheDocument();

    await user.click(on);
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(on).toBeChecked();
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith({ ...asAdministrator.account, memberfulJoin: true }));
    expect(saved()).toEqual([{ settings: { memberfulJoin: true } }]);
    expect(section).toHaveTextContent(`Memberful sends people back to ${location.origin}/auth/memberful/callback`);
    // Everyone else keeps joining as they did.
    expect(await joinLink()).toBeInTheDocument();
    expect(await screen.findByRole("switch", { name: "Open" })).toBeEnabled();
    expect(membersOnlySwitch()).not.toBeChecked();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("changes the keys with Change keys, which starts Set up Memberful from the site, leaving it on", async () => {
    serve(withMemberful(withKeys));
    const { user } = showPage();
    const on = await memberfulSwitch();
    await user.click(within(memberfulCard()).getByRole("button", { name: "Change keys" }));
    const setup = await screen.findByRole("dialog", { name: "Set up Memberful" });
    expect(within(setup).getByRole("textbox", { name: "Address" })).toHaveValue(SITE);
    expect(within(setup).getByRole("textbox", { name: "OAuth Identifier" })).toHaveValue("");

    await user.click(within(await setUp(user)).getByRole("button", { name: "Done" }));
    expect(keysGiven()).toEqual([KEYS]);
    expect(saved()).toEqual([]);
    expect(on).toBeChecked();
  });

  it("makes it members only once they confirm, saved at once with no notice, which turns the join link off and greys out Open", async () => {
    serve(withMemberful(withKeys));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { onAccountChanged, user } = showPage();
    expect(await memberfulSwitch()).toBeChecked();
    const membersOnly = membersOnlySwitch()!;
    expect(membersOnly).not.toBeChecked();
    expect(membersOnly).toHaveAccessibleDescription(
      "Nobody else can join but the people you invite, and only they and administrators sign in with a password. Members who have one connect their Memberful account as they next sign in.",
    );

    await user.click(membersOnly);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(CONFIRM_MEMBERS_ONLY);
    expect(membersOnly).toBeChecked();
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith({ ...asAdministrator.account, memberfulJoin: true, memberfulSignIn: true }));
    expect(saved()).toEqual([{ settings: { memberfulSignIn: true } }]);
    expect(screen.queryByRole("textbox", { name: "Share to invite more people" })).not.toBeInTheDocument();
    for (const name of ["Open", "Join link"]) {
      const way = await screen.findByRole("switch", { name });
      expect(way).toBeDisabled();
      expect(way).toHaveAccessibleDescription("Off while Memberful is members only.");
    }
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("leaves it open to everyone else unless they confirm", async () => {
    serve(withMemberful(withKeys));
    vi.spyOn(window, "confirm").mockReturnValue(false);
    const { user } = showPage();
    await memberfulSwitch();
    const membersOnly = membersOnlySwitch()!;
    await user.click(membersOnly);
    expect(membersOnly).not.toBeChecked();
    expect(saved()).toEqual([]);
  });

  it("turns Members only off with it, without asking, giving the other ways back", async () => {
    serve(withMemberful(withKeys, true));
    const confirm = vi.spyOn(window, "confirm");
    const { onAccountChanged, user } = showPage();
    const on = await memberfulSwitch();
    expect(membersOnlySwitch()).toBeChecked();

    await user.click(on);
    expect(confirm).not.toHaveBeenCalled();
    expect(membersOnlySwitch()).not.toBeInTheDocument();
    expect(saved()).toEqual([{ settings: { memberfulJoin: false } }]);
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith(asAdministrator.account));
    expect(await joinLink()).toBeInTheDocument();
    expect(await screen.findByRole("switch", { name: "Open" })).toBeEnabled();
  });

  it("can't be moved again until the last move is answered, and moves back saying why it was refused", async () => {
    let answer = (_: Response) => {};
    serve(withKeys, { saved: () => new Promise((resolve) => (answer = resolve)) });
    const { onFailed, user } = showPage();
    const on = await memberfulSwitch();
    await user.click(on);
    await user.click(on);
    expect(on).toBeChecked();
    expect(saved()).toEqual([{ settings: { memberfulJoin: true } }]);

    answer(Response.json({ error: "Set up Memberful first, which gives Ember your Memberful site's keys." }, { status: 422 }));
    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(expect.objectContaining({ status: 422 })));
    expect(on).not.toBeChecked();
  });

  it("greys out each of its two switches while the other's move is saved, since saving either changes the other", async () => {
    let answer = (_: Response) => {};
    serve(withKeys, { saved: () => new Promise((resolve) => (answer = resolve)) });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { user } = showPage();
    const on = await memberfulSwitch();
    await user.click(on);
    const membersOnly = membersOnlySwitch()!;
    expect(membersOnly).toBeDisabled();
    await act(async () => answer(Response.json({ account: { ...withKeys.account, memberfulJoin: true } })));
    expect(membersOnly).toBeEnabled();

    // Were turning Memberful off saved before turning Members only on, Members only would turn it back on.
    await user.click(membersOnly);
    expect(membersOnly).toBeChecked();
    expect(on).toBeDisabled();
    await act(async () => answer(Response.json({ account: { ...withKeys.account, memberfulJoin: true, memberfulSignIn: true } })));
    expect(on).toBeEnabled();
    await user.click(on);
    expect(on).not.toBeChecked();
    expect(saved()).toEqual([{ settings: { memberfulJoin: true } }, { settings: { memberfulSignIn: true } }, { settings: { memberfulJoin: false } }]);
  });

  it("says nobody can sign in with Memberful while it's on without the keys, which Set up Memberful gives it again", async () => {
    serve(withMemberful(asAdministrator, true));
    const { user } = showPage();
    const on = await memberfulSwitch();
    expect(on).toBeChecked();
    expect(on).toHaveAccessibleDescription("It's on, but Ember no longer has your Memberful site's keys, so nobody can sign in with Memberful until it's set up again.");
    expect(membersOnlySwitch()).not.toBeInTheDocument();

    await user.click(within(memberfulCard()).getByRole("button", { name: "Set up Memberful" }));
    await user.click(within(await setUp(user)).getByRole("button", { name: "Done" }));
    expect(keysGiven()).toEqual([KEYS]);
    // It was on already.
    expect(saved()).toEqual([]);
    expect(on).toHaveAccessibleDescription(LETS_MEMBERS_IN);
    expect(membersOnlySwitch()).toBeChecked();
  });

  it("keeps the switch to turn it off while it's on without the keys", async () => {
    serve(withMemberful(asAdministrator, true));
    const { user } = showPage();
    const on = await memberfulSwitch();
    await user.click(on);
    expect(saved()).toEqual([{ settings: { memberfulJoin: false } }]);
    await waitFor(() => expect(on).toHaveAccessibleDescription(SETS_UP_FIRST));
    expect(on).not.toBeChecked();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(within(memberfulCard()).queryByRole("button")).not.toBeInTheDocument();
    expect(await joinLink()).toBeInTheDocument();
  });

  it("says members sign in on Ember's own sign-in page with a code it emails them while it can send email", async () => {
    serve(withMemberful({ ...withKeys, email: { provider: "cloudflare", resendKey: null, cloudflare: true, from: "Ember <ember@example.com>" } }));
    showPage();
    expect(await memberfulSwitch()).toHaveAccessibleDescription(
      `Members of ${SITE} join and sign in with their Memberful account. They sign in on Ember's own sign-in page with a code it emails them, or on Memberful's. Turned off, it lets nobody new join, but those who did keep signing in with it. A member whose membership lapses is signed out until it's renewed.`,
    );
    expect(within(memberfulCard()).queryByRole("link", { name: "Set up email" })).not.toBeInTheDocument();
  });

  it("offers Set up email beside Change keys until Ember can send email, after which members sign in with a code it emails them", async () => {
    serve(withMemberful(withKeys));
    const { user } = showPage();
    const on = await memberfulSwitch();
    expect(on).toHaveAccessibleDescription(LETS_MEMBERS_IN);
    expect(within(memberfulCard()).getAllByRole("button").map((button) => button.textContent)).toEqual(["Change keys"]);
    const setUpEmail = within(memberfulCard()).getByRole("link", { name: "Set up email" });
    expect(setUpEmail).toHaveAttribute("href", workspaceSectionPath("email-settings"));

    await user.click(setUpEmail);
    expect(location.hash).toBe("#email-settings");
    const emailPanel = screen.getByRole("region", { name: "Email" });
    await user.click(within(emailPanel).getByRole("radio", { name: "Cloudflare Email Service" }));
    await user.type(within(emailPanel).getByRole("textbox", { name: "From" }), "Ember <ember@example.com>");
    await user.click(within(emailPanel).getByRole("button", { name: "Save changes" }));
    await screen.findByText(CHANGES_SAVED);
    expect(saved()).toEqual([{ emailFrom: "Ember <ember@example.com>" }]);

    act(() => navigate(workspaceSectionPath("membership-settings")));
    expect(on).toHaveAccessibleDescription(
      `Members of ${SITE} join and sign in with their Memberful account. They sign in on Ember's own sign-in page with a code it emails them, or on Memberful's. Turned off, it lets nobody new join, but those who did keep signing in with it. A member whose membership lapses is signed out until it's renewed.`,
    );
    expect(within(memberfulCard()).getAllByRole("button").map((button) => button.textContent)).toEqual(["Change keys"]);
    expect(within(memberfulCard()).queryByRole("link", { name: "Set up email" })).not.toBeInTheDocument();
  });

  it("offers Set up email alone while the deployment's secrets give the keys and take webhooks, and Ember can't send email", async () => {
    serve(withMemberful({ ...withKeys, memberfulKeys: "secret" }));
    showPage();
    expect(await memberfulSwitch()).toHaveAccessibleDescription(LETS_MEMBERS_IN);
    expect(within(memberfulCard()).queryByRole("button")).not.toBeInTheDocument();
    expect(within(memberfulCard()).getByRole("link", { name: "Set up email" })).toHaveAttribute("href", workspaceSectionPath("email-settings"));
  });

  it("says the deployment's secrets give the keys, with nothing to set up, and how to hear Memberful's webhooks while they lack what that takes", async () => {
    serve(withMemberful({ ...withKeys, memberfulKeys: "secret", memberfulWebhooks: false }));
    showPage();
    expect(await memberfulSwitch()).toBeChecked();
    // Nor whether members sign in with a code Ember emails them, since the secrets may lack the API key that takes.
    expect(await memberfulSwitch()).toHaveAccessibleDescription(expect.not.stringContaining("code"));
    const card = memberfulCard();
    expect(card).toHaveTextContent("The site and its keys are this Worker's secrets, MEMBERFUL_URL and the rest.");
    const steps = within(card).getByRole("list", { name: "Steps to sign out members whose membership lapses" });
    expect(steps).toHaveTextContent(
      `In Memberful, go to Settings → Webhooks → Create webhook. Name it Ember, paste ${location.origin}/webhooks/memberful as the Endpoint URL, and select every event under Member, Order, Subscription, and Plan. Download isn't needed.`,
    );
    // Straight to Memberful's form for a new webhook, at the deployment's site.
    const form = within(steps).getByRole("link", { name: "Settings → Webhooks → Create webhook" });
    expect(form).toHaveAttribute("href", `${SITE}/admin/settings/webhooks/new`);
    expect(form).toHaveAttribute("target", "_blank");
    expect(steps).toHaveTextContent("MEMBERFUL_WEBHOOK_SECRET");
    expect(within(steps).getByRole("link", { name: "Open the Cloudflare dashboard" })).toHaveAttribute("target", "_blank");
    expect(within(card).queryByRole("button")).not.toBeInTheDocument();
  });

  it("names the webhook's form without linking to it while the deployment's site is at a domain of its own, where Memberful may not serve its admin", async () => {
    serve(withMemberful({ ...withKeys, memberfulSite: "https://members.example.com", memberfulKeys: "secret", memberfulWebhooks: false }));
    showPage();
    expect(await memberfulSwitch()).toBeChecked();
    const steps = within(memberfulCard()).getByRole("list", { name: "Steps to sign out members whose membership lapses" });
    expect(steps).toHaveTextContent("In Memberful, go to Settings → Webhooks → Create webhook.");
    expect(within(steps).getAllByRole("link")).toEqual([within(steps).getByRole("link", { name: "Open the Cloudflare dashboard" })]);
  });

  it("follows the workspace socket, for a switch moved in another tab", async () => {
    serve(withKeys);
    showPage();
    const on = await memberfulSwitch();
    act(() => workspaceSays({ ...asAdministrator.account, memberfulJoin: true, memberfulSignIn: true }));
    expect(on).toBeChecked();
    expect(membersOnlySwitch()).toBeChecked();
    expect(screen.queryByRole("textbox", { name: "Share to invite more people" })).not.toBeInTheDocument();
  });

  it("hears of the keys given in another tab as Memberful's turned on there, rather than saying Ember has none", async () => {
    showPage();
    const on = await memberfulSwitch();
    expect(on).toHaveAccessibleDescription(SETS_UP_FIRST);
    const loads = () => vi.mocked(fetch).mock.calls.filter(([input, init]) => `${init?.method ?? "GET"} ${String(input)}` === "GET /api/account").length;
    expect(loads()).toBe(1);

    serve(withMemberful(withKeys));
    act(() => workspaceSays({ ...asAdministrator.account, memberfulJoin: true }));
    expect(on).toBeChecked();
    await waitFor(() => expect(on).toHaveAccessibleDescription(LETS_MEMBERS_IN));
    expect(within(memberfulCard()).getByRole("button", { name: "Change keys" })).toBeInTheDocument();
    expect(loads()).toBe(2);
    expect(saved()).toEqual([]);

    // Turned off and on again there, it's known already.
    act(() => workspaceSays(asAdministrator.account));
    act(() => workspaceSays({ ...asAdministrator.account, memberfulJoin: true }));
    expect(on).toHaveAccessibleDescription(LETS_MEMBERS_IN);
    expect(loads()).toBe(2);
  });

  it("isn't shown to members, who see the join link is off while Memberful is members only", async () => {
    serve({ ...withMemberful(withKeys, true), canAdminister: false });
    showPage(asLinus);
    expect(await screen.findByText(/so the join link is off/)).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Memberful" })).not.toBeInTheDocument();
    expect(screen.queryByText(SITE)).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Share to invite more people" })).not.toBeInTheDocument();
  });

  it("tells members that the site's members join with Memberful while no other way lets anyone in", async () => {
    const memberful = withMemberful(withKeys);
    serve({ ...memberful, canAdminister: false, account: { ...memberful.account, joinLink: false } });
    showPage(asLinus);
    expect(await screen.findByText(/join by signing in with Memberful/)).toHaveTextContent(`Members of ${SITE} join by signing in with Memberful.`);
    expect(screen.queryByText("Only the people administrators invite can join.")).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Memberful" })).not.toBeInTheDocument();
  });

  it("tells members that the provider's people join too while single sign-on lets them in beside Memberful", async () => {
    const memberful = withMemberful(withKeys);
    serve({ ...memberful, canAdminister: false, account: { ...memberful.account, joinLink: false, ssoJoin: true } });
    showPage(asLinus);
    expect(await screen.findByText(/join by signing in with Memberful/)).toHaveTextContent(`Members of ${SITE} join by signing in with Memberful, and others with single sign-on.`);
  });
});

describe("Ways to join", () => {
  showingSection("membership-settings");
  const SITE = "https://example.memberful.com";
  const withKeys: WorkspaceSettings = { ...asAdministrator, memberfulSite: SITE, memberfulWebhooks: true, memberfulKeys: "saved" };
  const withAccount = (settings: WorkspaceSettings, changes: Partial<Account>): WorkspaceSettings => ({ ...settings, account: { ...settings.account, ...changes } });
  const way = (name: string) => screen.findByRole("switch", { name });
  const signUpLink = () => screen.queryByRole("textbox", { name: "Share so anyone can sign up" });
  const OPEN_OVERRIDES = "Set aside while Open lets anyone join.";
  const MEMBERS_ONLY_OVERRIDES = "Off while Memberful is members only.";

  it("gives administrators Who can join: Open, Join link, Email domain, Memberful and Single sign-on, each with a switch and whom it lets in", async () => {
    serve(withKeys);
    showPage();
    const ways = await screen.findByRole("region", { name: "Who can join" });
    expect(within(ways).getByRole("heading", { level: 2, name: "Who can join" })).toBeInTheDocument();
    expect(within(ways).getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual(["Open", "Join link", "Email domain", "Memberful", "Single sign-on"]);
    const open = await way("Open");
    expect(open).not.toBeChecked();
    expect(open).toHaveAccessibleDescription("Anyone can create an account at Ember's sign-up page.");
    const link = await way("Join link");
    expect(link).toBeChecked();
    expect(link).toHaveAccessibleDescription("Anyone with the link can create an account.");
    // Ember emails its links, so until it can send email, its switch stays off and links to Email in Admin.
    const emailDomain = await way("Email domain");
    expect(emailDomain).not.toBeChecked();
    expect(emailDomain).toBeDisabled();
    expect(emailDomain).toHaveAccessibleDescription(
      "People with an email address at your domains join with a link Ember emails them. Set up email first to turn this on.",
    );
    expect(await way("Memberful")).not.toBeChecked();
    const sso = await way("Single sign-on");
    expect(sso).not.toBeChecked();
    expect(sso).toHaveAccessibleDescription(
      "Let people join and sign in with Okta, Entra ID, Google Workspace, or another identity provider.",
    );
    // Each shows its settings while it's on.
    expect(within(screen.getByRole("region", { name: "Join link" })).getByRole("textbox", { name: "Share to invite more people" })).toBeInTheDocument();
    expect(signUpLink()).not.toBeInTheDocument();
  });

  it("turns Open on once you confirm, saved at once with no notice, showing its address and setting the others aside", async () => {
    serve(withKeys);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { onAccountChanged, user } = showPage();
    const open = await way("Open");
    await user.click(open);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(CONFIRM_OPEN);
    expect(open).toBeChecked();
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith({ ...asAdministrator.account, openSignUp: true }));
    expect(saved()).toEqual([{ settings: { openSignUp: true } }]);
    expect(signUpLink()).toHaveValue(`${location.origin}/join`);
    expect(screen.getByRole("button", { name: "Copy sign-up link" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Show sign-up link QR code" })).toBeInTheDocument();

    // The join link and Memberful keep their settings, greyed out.
    for (const name of ["Join link", "Memberful"]) {
      expect(await way(name)).toBeDisabled();
      expect(await way(name)).toHaveAccessibleDescription(OPEN_OVERRIDES);
    }
    expect(await way("Join link")).toBeChecked();
    expect(screen.queryByRole("textbox", { name: "Share to invite more people" })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("leaves Open off unless you confirm", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(false);
    const { user } = showPage();
    const open = await way("Open");
    await user.click(open);
    expect(open).not.toBeChecked();
    expect(saved()).toEqual([]);
  });

  it("turns Open off without asking, giving the others back", async () => {
    serve(withAccount(asAdministrator, { openSignUp: true }));
    const confirm = vi.spyOn(window, "confirm");
    const { user } = showPage();
    await user.click(await way("Open"));
    expect(confirm).not.toHaveBeenCalled();
    expect(saved()).toEqual([{ settings: { openSignUp: false } }]);
    await waitFor(async () => expect(await way("Join link")).toBeEnabled());
    expect(await joinLink()).toBeInTheDocument();
    expect(signUpLink()).not.toBeInTheDocument();
  });

  it.each([
    { way: "Open", on: { openSignUp: true }, off: { openSignUp: false }, others: ["Join link", "Memberful"] },
    { way: "Members only", on: { memberfulJoin: true, memberfulSignIn: true }, off: { memberfulJoin: true, memberfulSignIn: false }, others: ["Open", "Join link"] },
  ])("keeps what $way sets aside greyed out until turning it off is saved, since the server refuses those till then", async ({ way: overriding, on, off, others }) => {
    let answer = (_: Response) => {};
    serve(withAccount(withKeys, on), { saved: () => new Promise((resolve) => (answer = resolve)) });
    const { user } = showPage();
    const overrides = await way(overriding);
    await user.click(overrides);
    expect(overrides).not.toBeChecked();
    for (const name of others) expect(await way(name)).toBeDisabled();

    answer(Response.json({ account: { ...withKeys.account, ...off } }));
    for (const name of others) await waitFor(async () => expect(await way(name)).toBeEnabled());
  });

  it("can't be moved again until the last move is answered, and moves back saying why it was refused", async () => {
    let answer = (_: Response) => {};
    serve(asAdministrator, { saved: () => new Promise((resolve) => (answer = resolve)) });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { onFailed, user } = showPage();
    const open = await way("Open");
    await user.click(open);
    await user.click(open);
    expect(open).toBeChecked();
    expect(saved()).toEqual([{ settings: { openSignUp: true } }]);

    answer(Response.json({ error: OPEN_WITH_MEMBERFUL }, { status: 422 }));
    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(expect.objectContaining({ status: 422, message: OPEN_WITH_MEMBERFUL })));
    expect(open).not.toBeChecked();
  });

  it("nudges administrators to keep creating rooms to themselves while Open is on, linking to the switch", async () => {
    serve(withAccount(asAdministrator, { openSignUp: true }));
    const { user } = showPage();
    expect(await screen.findByText(/Anyone who signs up can create rooms\./)).toHaveTextContent(
      "Anyone who signs up can create rooms. To keep that to administrators, turn on Must be admin to create new rooms.",
    );
    const restrict = screen.getByRole("link", { name: "Must be admin to create new rooms" });
    expect(restrict).toHaveAttribute("href", workspaceSectionPath("channel-settings"));
    await user.click(restrict);
    expect(await screen.findByRole("switch", { name: "Must be admin to create new rooms" })).toBeVisible();

    act(() => workspaceSays({ ...asAdministrator.account, openSignUp: true, restrictRoomCreation: true }));
    expect(screen.queryByText(/Anyone who signs up can create rooms/)).not.toBeInTheDocument();
  });

  it("says what limits signing up until Ember has Turnstile's keys, and opens Set up Turnstile to lift them", async () => {
    serve(withAccount(asAdministrator, { openSignUp: true }));
    const { user } = showPage();
    const open = await screen.findByRole("region", { name: "Open" });
    expect(open).toHaveTextContent(
      "Until Cloudflare Turnstile checks that whoever signs up is a person, 5 people can sign up from a network in an hour, and signing up waits once 50 people have joined in an hour. Setting up Turnstile lifts these limits.",
    );
    await user.click(within(open).getByRole("button", { name: "Set up Turnstile" }));
    expect(await screen.findByRole("dialog", { name: "Set up Turnstile" })).toBeInTheDocument();
  });

  it("says Turnstile checks whoever signs up once Ember has a widget's keys, with no limits", async () => {
    serve({ ...withAccount(asAdministrator, { openSignUp: true }), turnstile: "saved" });
    showPage();
    const open = await screen.findByRole("region", { name: "Open" });
    expect(open).toHaveTextContent("Cloudflare Turnstile checks that whoever signs up is a person.");
    expect(open).not.toHaveTextContent("in an hour");
    expect(within(open).queryByRole("button", { name: "Set up Turnstile" })).not.toBeInTheDocument();
  });

  it("turns the join link off at once without asking, taking the link away, and back on with the same link", async () => {
    const confirm = vi.spyOn(window, "confirm");
    const { onAccountChanged, user } = showPage();
    const link = await way("Join link");
    await user.click(link);
    expect(confirm).not.toHaveBeenCalled();
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith({ ...asAdministrator.account, joinLink: false }));
    expect(screen.queryByRole("textbox", { name: "Share to invite more people" })).not.toBeInTheDocument();
    // Every way is off now, which Who can join leaves unsaid, as the project's owner asked.
    expect(screen.queryByText(/^With all of these off/)).not.toBeInTheDocument();

    await user.click(link);
    expect(await joinLink()).toHaveValue(`http://localhost:3000/join/${JOIN_CODE}`);
    expect(saved()).toEqual([{ settings: { joinLink: false } }, { settings: { joinLink: true } }]);
  });

  it("greys out Open and Join link while Memberful is members only", async () => {
    serve(withAccount(withKeys, { memberfulJoin: true, memberfulSignIn: true }));
    showPage();
    for (const name of ["Open", "Join link"]) {
      expect(await way(name)).toBeDisabled();
      expect(await way(name)).toHaveAccessibleDescription(MEMBERS_ONLY_OVERRIDES);
    }
    expect(await way("Memberful")).toBeEnabled();
    expect(await way("Members only")).toBeEnabled();
    expect(screen.queryByRole("textbox", { name: "Share to invite more people" })).not.toBeInTheDocument();
  });

  it("lets each be turned off should Open and Members only both be on", async () => {
    serve(withAccount(withKeys, { memberfulJoin: true, memberfulSignIn: true, openSignUp: true }));
    showPage();
    expect(await way("Open")).toBeEnabled();
    expect(await way("Memberful")).toBeEnabled();
    expect(await way("Members only")).toBeEnabled();
    expect(await way("Join link")).toBeDisabled();
  });

  it("keeps Memberful beside the join link and Open, set aside while Open is on", async () => {
    serve(withAccount(withKeys, { memberfulJoin: true, joinLink: false }));
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { user } = showPage();
    const link = await way("Join link");
    expect(link).toBeEnabled();
    await user.click(link);
    expect(await joinLink()).toBeInTheDocument();

    const open = await way("Open");
    await user.click(open);
    await waitFor(async () => expect(await way("Memberful")).toBeDisabled());
    expect(saved()).toEqual([{ settings: { joinLink: true } }, { settings: { openSignUp: true } }]);
    const memberful = await way("Memberful");
    expect(memberful).toBeChecked();
    expect(memberful).toHaveAccessibleDescription(OPEN_OVERRIDES);
    expect(screen.queryByRole("switch", { name: "Members only" })).not.toBeInTheDocument();
  });

  it("follows the workspace socket, for a switch moved in another tab", async () => {
    showPage();
    const open = await way("Open");
    act(() => workspaceSays({ ...asAdministrator.account, openSignUp: true }));
    expect(open).toBeChecked();
    expect(signUpLink()).toBeInTheDocument();
    expect(await way("Join link")).toBeDisabled();
  });

  it("shows members open sign-up's link while it's on, and the join link while it lets people in, with no switches", async () => {
    serve(withAccount(asMember, { openSignUp: true }));
    showPage(asLinus);
    expect(await joinLink()).toBeInTheDocument();
    expect(signUpLink()).toHaveValue(`${location.origin}/join`);
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Who can join" })).not.toBeInTheDocument();
  });

  it("tells members when only the people administrators invite can join", async () => {
    serve(withAccount(asMember, { joinLink: false }));
    showPage(asLinus);
    expect(await screen.findByText("Only the people administrators invite can join.")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Share to invite more people" })).not.toBeInTheDocument();
    expect(signUpLink()).not.toBeInTheDocument();
  });

  it("shows guests open sign-up's link while it's on, but not the join link, whose code they aren't given", async () => {
    serve(withAccount(asGuest, { openSignUp: true }));
    showPage(asLinus);
    expect(await screen.findByRole("textbox", { name: "Share so anyone can sign up" })).toHaveValue(`${location.origin}/join`);
    expect(screen.queryByRole("textbox", { name: "Share to invite more people" })).not.toBeInTheDocument();
    expect(screen.queryByText("Only the people administrators invite can join.")).not.toBeInTheDocument();
  });
});

describe("Join with an email domain", () => {
  showingSection("membership-settings");
  const sending: WorkspaceSettings = { ...asAdministrator, email: { provider: "cloudflare", resendKey: null, cloudflare: true, from: "Ember <ember@example.com>" } };
  /** `settings` with Email domain on, letting in `domains`. */
  const letsIn = (domains: string[], settings = sending): WorkspaceSettings => ({
    ...settings,
    account: { ...settings.account, emailDomainSignUp: true, emailDomains: domains },
    emailDomains: domains,
  });
  const emailDomain = () => screen.findByRole("switch", { name: "Email domain" });
  const card = () => screen.getByRole("region", { name: "Email domain" });
  const domainField = () => within(card()).getByRole("textbox", { name: "Add a domain" });
  const domainsListed = () =>
    within(within(card()).getByRole("list", { name: "Domains that can join" }))
      .getAllByRole("button")
      .map((chip) => chip.textContent);
  const saveButton = () => within(card()).queryByRole("button", { name: /^Save/ });

  it("opens its list as it's turned on without a domain, which saving turns it on with, saying Changes saved.", async () => {
    serve(sending);
    const { onAccountChanged, user } = showPage();
    const toggle = await emailDomain();
    expect(toggle).toBeEnabled();
    expect(toggle).toHaveAccessibleDescription("People with an email address at your domains join with a link Ember emails them.");
    await user.click(toggle);
    expect(toggle).toBeChecked();
    expect(saved()).toEqual([]);
    expect(domainField()).toHaveFocus();
    expect(card()).toHaveTextContent(NO_EMAIL_DOMAINS);
    expect(saveButton()).toHaveAccessibleName("Save and turn on");
    expect(saveButton()).toBeDisabled();
    // Until it's on, it has no link to share.
    expect(within(card()).queryByRole("textbox", { name: "Share with people at your domains" })).not.toBeInTheDocument();

    await user.type(domainField(), " @Example.ORG, analytical.example{Enter}");
    expect(domainsListed()).toEqual(["example.org", "analytical.example"]);
    expect(domainField()).toHaveValue("");
    await user.click(saveButton()!);
    expect(await screen.findByRole("alert")).toHaveTextContent(CHANGES_SAVED);
    expect(saved()).toEqual([{ emailDomains: ["example.org", "analytical.example"], settings: { emailDomainSignUp: true } }]);
    expect(onAccountChanged).toHaveBeenLastCalledWith({ ...sending.account, emailDomainSignUp: true, emailDomains: ["example.org", "analytical.example"] });
    expect(toggle).toBeChecked();
    expect(saveButton()).not.toBeInTheDocument();
    expect(within(card()).getByRole("textbox", { name: "Share with people at your domains" })).toHaveValue(`${location.origin}/join/email`);
    expect(within(card()).getByRole("button", { name: "Copy email sign-up link" })).toBeInTheDocument();
  });

  it("turns off again without saving anything while its first domains aren't saved", async () => {
    serve(sending);
    const { user } = showPage();
    const toggle = await emailDomain();
    await user.click(toggle);
    await user.type(domainField(), "example.org{Enter}");
    await user.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(within(card()).queryByRole("textbox", { name: "Add a domain" })).not.toBeInTheDocument();
    expect(saved()).toEqual([]);
  });

  it("keeps in the field what isn't a domain, saying so, and warns of domains anyone can have an address at", async () => {
    serve(letsIn(["example.org"]));
    const { user } = showPage();
    await emailDomain();
    expect(domainsListed()).toEqual(["example.org"]);
    expect(saveButton()).not.toBeInTheDocument();

    await user.type(domainField(), "gmail.com not_a_domain example.org{Enter}");
    const refusal = "not_a_domain isn't a domain, such as example.com.";
    expect(within(card()).getByRole("alert")).toHaveTextContent(refusal);
    expect(domainField()).toHaveValue("not_a_domain");
    expect(domainField()).toHaveAccessibleDescription(refusal);
    expect(domainsListed()).toEqual(["example.org", "gmail.com"]);
    expect(card()).toHaveTextContent("Anyone can get an address at gmail.com, so listing it lets almost anyone join.");

    await user.click(within(card()).getByRole("button", { name: "Save domains" }));
    expect(await screen.findByText(CHANGES_SAVED)).toBeInTheDocument();
    expect(saved()).toEqual([{ emailDomains: ["example.org", "gmail.com"] }]);
    expect(saveButton()).not.toBeInTheDocument();
  });

  it("takes a domain off with its button, keeping one while it's on, and has nothing to save once it's as kept", async () => {
    serve(letsIn(["example.org", "example.com"]));
    const { user } = showPage();
    await emailDomain();
    await user.click(within(card()).getByRole("button", { name: "Remove example.com" }));
    expect(domainsListed()).toEqual(["example.org"]);
    expect(saveButton()).toHaveAccessibleName("Save domains");
    await user.type(domainField(), "example.com{Enter}");
    expect(domainsListed()).toEqual(["example.org", "example.com"]);
    expect(saveButton()).not.toBeInTheDocument();

    for (const domain of ["example.org", "example.com"]) await user.click(within(card()).getByRole("button", { name: `Remove ${domain}` }));
    expect(card()).toHaveTextContent(NO_EMAIL_DOMAINS);
    expect(saveButton()).toBeDisabled();
    await user.type(domainField(), "example.org{Enter}");
    await user.click(saveButton()!);
    await waitFor(() => expect(saved()).toEqual([{ emailDomains: ["example.org"] }]));
  });

  it("turns on with the domains it kept, saved at once with no notice, and off again", async () => {
    serve({ ...sending, emailDomains: ["example.org"] });
    const { onAccountChanged, user } = showPage();
    const toggle = await emailDomain();
    await user.click(toggle);
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith({ ...sending.account, emailDomainSignUp: true, emailDomains: ["example.org"] }));
    expect(domainsListed()).toEqual(["example.org"]);
    await user.click(toggle);
    await waitFor(() => expect(saved()).toEqual([{ settings: { emailDomainSignUp: true } }, { settings: { emailDomainSignUp: false } }]));
    expect(toggle).not.toBeChecked();
    expect(screen.queryByText(CHANGES_SAVED)).not.toBeInTheDocument();
  });

  it("says when it's on but Ember can email nobody a link until email is set up, with a link to Email, and can still be turned off", async () => {
    serve(letsIn(["example.org"], asAdministrator));
    const { user } = showPage();
    const toggle = await emailDomain();
    expect(toggle).toBeChecked();
    expect(toggle).toBeEnabled();
    expect(toggle).toHaveAccessibleDescription("It's on, but Ember can't send email, so nobody gets a link to join with until email is set up.");
    expect(within(card()).getByRole("link", { name: "Set up email" })).toHaveAttribute("href", workspaceSectionPath("email-settings"));

    await user.click(toggle);
    await waitFor(() => expect(saved()).toEqual([{ settings: { emailDomainSignUp: false } }]));
    expect(toggle).not.toBeChecked();
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAccessibleDescription("People with an email address at your domains join with a link Ember emails them. Set up email first to turn this on.");
    expect(within(card()).getByRole("link", { name: "Set up email" })).toHaveAttribute("href", workspaceSectionPath("email-settings"));
  });

  it("disables its switch and links to the Email tab until Ember can send email, then lets the administrator turn it on", async () => {
    const { user } = showPage();
    const toggle = await emailDomain();
    expect(toggle).not.toBeChecked();
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAccessibleDescription("People with an email address at your domains join with a link Ember emails them. Set up email first to turn this on.");

    await user.click(within(card()).getByRole("link", { name: "Set up email" }));
    expect(location.hash).toBe("#email-settings");
    const emailPanel = screen.getByRole("region", { name: "Email" });
    await user.click(within(emailPanel).getByRole("radio", { name: "Resend" }));
    await user.type(within(emailPanel).getByRole("textbox", { name: "API key" }), "re_123");
    await user.type(within(emailPanel).getByRole("textbox", { name: "From" }), "Ember <ember@example.com>");
    await user.click(within(emailPanel).getByRole("button", { name: "Save changes" }));
    await screen.findByText(CHANGES_SAVED);
    expect(emailPanel).toHaveTextContent("Ember sends email from Ember <ember@example.com> with Resend.");

    act(() => navigate(workspaceSectionPath("membership-settings")));
    expect(toggle).toBeEnabled();
    expect(toggle).toHaveAccessibleDescription("People with an email address at your domains join with a link Ember emails them.");
    expect(within(card()).queryByRole("link", { name: "Set up email" })).not.toBeInTheDocument();

    await user.click(toggle);
    expect(toggle).toBeChecked();
    expect(domainField()).toBeInTheDocument();
    expect(saveButton()).toHaveAccessibleName("Save and turn on");
    expect(saved()).toEqual([{ emailFrom: "Ember <ember@example.com>" }]);

    // Stopping email while adding the first domain closes the editor instead of leaving the switch checked and disabled.
    vi.spyOn(window, "confirm").mockReturnValue(true);
    act(() => navigate(workspaceSectionPath("email-settings")));
    await user.click(within(emailPanel).getByRole("button", { name: "Stop sending email" }));
    await waitFor(() => expect(within(emailPanel).queryByRole("button", { name: "Stop sending email" })).not.toBeInTheDocument());

    act(() => navigate(workspaceSectionPath("membership-settings")));
    expect(toggle).not.toBeChecked();
    expect(toggle).toBeDisabled();
    expect(within(card()).queryByRole("textbox", { name: "Add a domain" })).not.toBeInTheDocument();
  });

  it.each([
    { way: "Open", changes: { openSignUp: true }, says: "Set aside while Open lets anyone join." },
    { way: "Members only", changes: { memberfulJoin: true, memberfulSignIn: true }, says: "Off while Memberful is members only." },
  ])("greys it out while $way is on, keeping its domains for later", async ({ changes, says }) => {
    const settings = letsIn(["example.org"]);
    serve({ ...settings, memberfulSite: "https://example.memberful.com", account: { ...settings.account, ...changes } });
    showPage();
    const toggle = await emailDomain();
    expect(toggle).toBeChecked();
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAccessibleDescription(says);
    expect(within(card()).queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("says how often Ember emails an address a link, and what limits asking until Ember has Turnstile's keys, opening Set up Turnstile to lift it", async () => {
    serve(letsIn(["example.org"]));
    const { user } = showPage();
    await emailDomain();
    expect(card()).toHaveTextContent("Ember emails an address at most 3 links an hour, whoever asks, so nobody can use it to fill someone's inbox.");
    expect(card()).toHaveTextContent(
      "Until Cloudflare Turnstile checks that whoever asks is a person, 10 links can be asked for from a network in an hour. Setting up Turnstile lifts that limit.",
    );
    await user.click(within(card()).getByRole("button", { name: "Set up Turnstile" }));
    expect(await screen.findByRole("dialog", { name: "Set up Turnstile" })).toBeInTheDocument();
  });

  it("says Turnstile checks whoever asks once Ember has a widget's keys, with no limit on a network", async () => {
    serve({ ...letsIn(["example.org"]), turnstile: "saved" });
    showPage();
    await emailDomain();
    expect(card()).toHaveTextContent("Cloudflare Turnstile checks that whoever asks for a link is a person.");
    expect(card()).not.toHaveTextContent("from a network");
    expect(within(card()).queryByRole("button", { name: "Set up Turnstile" })).not.toBeInTheDocument();
  });

  it("follows the workspace socket, for domains saved in another tab", async () => {
    serve(letsIn(["example.org"]));
    showPage();
    await emailDomain();
    act(() => workspaceSays({ ...sending.account, emailDomainSignUp: true, emailDomains: ["example.org", "example.com"] }));
    expect(domainsListed()).toEqual(["example.org", "example.com"]);
  });

  it("keeps the domains another tab turned it on with once it's turned off here, turning on with them again", async () => {
    serve(sending);
    const { onAccountChanged, user } = showPage();
    const toggle = await emailDomain();
    // Another tab saves the first domain, turning it on, and the workspace socket says so.
    const changes = { emailDomains: ["example.org"], settings: { emailDomainSignUp: true } };
    const { account } = (await (await fetch("/api/account", { method: "PATCH", body: JSON.stringify(changes) })).json()) as { account: Account };
    act(() => workspaceSays(account));
    expect(domainsListed()).toEqual(["example.org"]);

    await user.click(toggle);
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith({ ...sending.account, emailDomainSignUp: false, emailDomains: [] }));
    await user.click(toggle);
    await waitFor(() => expect(saved()).toEqual([changes, { settings: { emailDomainSignUp: false } }, { settings: { emailDomainSignUp: true } }]));
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith({ ...sending.account, emailDomainSignUp: true, emailDomains: ["example.org"] }));
    expect(domainsListed()).toEqual(["example.org"]);
    expect(saveButton()).not.toBeInTheDocument();
  });

  it("shows members its link while it lets people in, naming the domains, with no switch", async () => {
    serve({ ...letsIn(["example.org", "example.com"], asMember), emailDomains: [] });
    showPage(asLinus);
    expect(await screen.findByRole("textbox", { name: "Share with people at example.org or example.com" })).toHaveValue(`${location.origin}/join/email`);
    expect(await joinLink()).toBeInTheDocument();
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  });

  it("shows members only open sign-up's link while Open lets anyone in", async () => {
    const settings = letsIn(["example.org"], asMember);
    serve({ ...settings, account: { ...settings.account, openSignUp: true }, emailDomains: [] });
    showPage(asLinus);
    expect(await screen.findByRole("textbox", { name: "Share so anyone can sign up" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /^Share with people at/ })).not.toBeInTheDocument();
  });
});

describe("Blocked words", () => {
  showingSection("membership-settings");
  const card = () => screen.findByRole("region", { name: "Blocked words" });
  const wordsField = async () => within(await card()).getByRole("textbox", { name: "Words and phrases, one a line or apart by commas" });
  const saveButton = async () => within(await card()).queryByRole("button", { name: "Save blocked words" });

  it("lists the words and phrases kept, one a line, for an administrator to change and save, saying Changes saved.", async () => {
    serve({ ...asAdministrator, blockedWords: ["fudge", "darn it"] });
    const { user } = showPage();
    const words = await wordsField();
    expect(words).toHaveValue("fudge\ndarn it");
    expect(await saveButton()).toBeNull();

    await user.type(words, ", Heck,  FUDGE");
    await user.click((await saveButton())!);
    expect(await screen.findByRole("alert")).toHaveTextContent(CHANGES_SAVED);
    expect(saved()).toEqual([{ blockedWords: ["fudge", "darn it", "Heck"] }]);
    expect(words).toHaveValue("fudge\ndarn it\nHeck");
    expect(await saveButton()).toBeNull();
  });

  it("says which word or phrase it can't block, saving nothing, until it's changed", async () => {
    const { user } = showPage();
    const words = await wordsField();
    await user.type(words, "fudge, ...");
    await user.click((await saveButton())!);
    const refusal = blockedWordUnmatchable("...");
    expect(within(await card()).getByRole("alert")).toHaveTextContent(refusal);
    expect(words).toHaveAccessibleDescription(refusal);
    expect(saved()).toEqual([]);

    await user.type(words, "{Backspace}");
    expect(within(await card()).queryByRole("alert")).toBeNull();
  });

  it("isn't shown to members", async () => {
    serve(asMember);
    showPage(asLinus);
    expect(await joinLink()).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Blocked words" })).not.toBeInTheDocument();
  });
});

describe("Sending email", () => {
  showingSection("email-settings");

  it("gives administrators email settings directly on the Email tab, without an Email card in Membership", async () => {
    const { user } = showPage();
    const email = await screen.findByRole("region", { name: "Email" });
    expect(email).toHaveTextContent("Ember can't send email yet, so it can't email invitations, the links people at your email domains join with, or codes to reset a forgotten password or sign in.");

    await user.click(within(email).getByRole("radio", { name: "Resend" }));
    await user.type(within(email).getByRole("textbox", { name: "API key" }), "re_123");
    await user.type(within(email).getByRole("textbox", { name: "From" }), "Ember <ember@example.com>");
    await user.click(within(email).getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText(CHANGES_SAVED)).toBeInTheDocument();
    expect(saved()).toEqual([{ emailFrom: "Ember <ember@example.com>" }]);
    expect(email).toHaveTextContent("Ember sends email from Ember <ember@example.com> with Resend.");
    expect(within(email).getByRole("button", { name: "Send me a test email" })).toBeEnabled();

    // Changing From directly works without re-entering the saved Resend API key.
    const from = within(email).getByRole("textbox", { name: "From" });
    await user.clear(from);
    await user.type(from, "Ember <chat@example.com>");
    await user.click(within(email).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saved()).toEqual([{ emailFrom: "Ember <ember@example.com>" }, { emailFrom: "Ember <chat@example.com>" }]));
    expect(email).toHaveTextContent("Ember sends email from Ember <chat@example.com> with Resend.");

    // Membership has no Email card, and Who can join stays as it was.
    act(() => navigate(workspaceSectionPath("membership-settings")));
    expect(screen.queryByRole("region", { name: "Sending email" })).not.toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Email domain" })).not.toBeChecked();
  });

  it("stops sending email once the administrator confirms Stop sending email, as Invite by email and Email domain then say", async () => {
    serve({
      ...asAdministrator,
      account: { ...asAdministrator.account, emailDomainSignUp: true, emailDomains: ["example.org"] },
      emailDomains: ["example.org"],
      email: { provider: "cloudflare", resendKey: null, cloudflare: true, from: "Ember <ember@example.com>" },
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { user } = showPage();
    const email = await screen.findByRole("region", { name: "Email" });
    await user.click(within(email).getByRole("button", { name: "Stop sending email" }));
    await waitFor(() => expect(within(email).queryByRole("button", { name: "Stop sending email" })).not.toBeInTheDocument());
    expect(saved()).toEqual([{ emailFrom: null }]);
    expect(email).toHaveTextContent("Ember can't send email yet, so it can't email invitations, the links people at your email domains join with, or codes to reset a forgotten password or sign in.");

    act(() => navigate(workspaceSectionPath("membership-settings")));
    expect(within(screen.getByRole("region", { name: "Invite by email" })).getByRole("button", { name: "Create invite links" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Email domain" })).toHaveAccessibleDescription(
      "It's on, but Ember can't send email, so nobody gets a link to join with until email is set up.",
    );
  });

  it("tells members community admins manage email", async () => {
    serve({ ...asMember, email: { provider: "cloudflare", resendKey: null, cloudflare: true, from: "Ember <ember@example.com>" } });
    showPage(asLinus);
    expect(await screen.findByText("Community admins manage email.")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Sending email" })).not.toBeInTheDocument();
  });
});

describe("Check that people are people with Cloudflare Turnstile", () => {
  showingSection("membership-settings");

  const following = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  /** Workspace settings for administrators while Open lets anyone sign up, with Turnstile's keys from `turnstile`. */
  const open = (turnstile: WorkspaceSettings["turnstile"]): WorkspaceSettings => ({ ...asAdministrator, account: { ...asAdministrator.account, openSignUp: true }, turnstile });

  it("gives administrators the Turnstile card after Invite by email, whose switch sets up Turnstile, lifting the limits Who can join says", async () => {
    serve(open(null));
    const { user } = showPage();
    const turnstile = await screen.findByRole("region", { name: "Turnstile" });
    expect(following(screen.getByRole("region", { name: "Invite by email" }), turnstile)).toBe(true);
    const openCard = screen.getByRole("region", { name: "Open" });
    expect(openCard).toHaveTextContent("Setting up Turnstile lifts these limits.");

    const turnstileSwitch = within(turnstile).getByRole("switch", { name: "Turnstile" });
    expect(turnstileSwitch).not.toBeChecked();
    await user.click(turnstileSwitch);
    await user.type(await screen.findByRole("textbox", { name: "Site key" }), "0x4AAAAAAA-a-widgets-site-key");
    await user.type(screen.getByRole("textbox", { name: "Secret key" }), "0x4AAAAAAA-a-widgets-secret-key");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const check = await screen.findByTitle<HTMLIFrameElement>("Turnstile's check");
    act(() => void window.dispatchEvent(new MessageEvent("message", { data: { turnstileCheck: { token: "XXXX.DUMMY.TOKEN.XXXX" } }, origin: location.origin, source: check.contentWindow })));
    await user.click(await screen.findByRole("button", { name: "Done" }));
    expect(turnstile).toHaveTextContent("Cloudflare Turnstile checks that whoever signs up, or asks Ember to email them a link to join or a code to reset a password or sign in, is a person.");
    expect(turnstileSwitch).toBeChecked();
    expect(openCard).toHaveTextContent("Cloudflare Turnstile checks that whoever signs up is a person.");
    expect(openCard).not.toHaveTextContent("in an hour");

    await user.click(within(turnstile).getByRole("button", { name: "Change keys" }));
    expect(await screen.findByText("Ember has a widget's keys already. Give another widget's to check people with it instead.")).toBeInTheDocument();
  });

  it("turns Turnstile off once the administrator confirms, as Who can join then says", async () => {
    serve(open("saved"));
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { user } = showPage();
    const turnstile = await screen.findByRole("region", { name: "Turnstile" });
    await user.click(within(turnstile).getByRole("switch", { name: "Turnstile" }));
    await waitFor(() => expect(within(turnstile).queryByRole("button", { name: "Change keys" })).not.toBeInTheDocument());
    expect(within(turnstile).getByRole("switch", { name: "Turnstile" })).not.toBeChecked();
    expect(within(turnstile).getByRole("switch", { name: "Turnstile" })).toBeEnabled();
    expect(within(screen.getByRole("region", { name: "Open" })).getByRole("button", { name: "Set up Turnstile" })).toBeInTheDocument();
  });

  it("shows members no Turnstile card", async () => {
    serve({ ...asMember, turnstile: "saved" });
    showPage(asLinus);
    expect(await joinLink()).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Turnstile" })).not.toBeInTheDocument();
  });
});

describe("Ember AI", () => {
  showingSection("assistant-settings");
  /** Ember AI on Claude Haiku 5.5, the only model people can pick. */
  const ON: AssistantSettings = {
    accountId: "0123456789abcdef0123456789abcdef",
    model: "anthropic/claude-haiku-5.5",
    models: [{ id: "anthropic/claude-haiku-5.5", name: "Claude Haiku 5.5", format: "anthropic" }],
    most: TOP_LEVELS,
    webTools: [],
    instructions: "",
    promptTemplate: null,
    welcomes: true,
    avatarUrl: EMBER_FLAME,
    avatar: false,
    avatarResized: false,
  };

  const agentsCard = () => screen.queryByRole("region", { name: "Agents" });

  it("gives administrators the Ember AI card, whose switch sets up Ember AI, then lists the agents under it", async () => {
    const { user } = showPage();
    const card = await screen.findByRole("region", { name: "Ember AI" });
    const assistantSwitch = within(card).getByRole("switch", { name: "Ember AI" });
    expect(assistantSwitch).not.toBeChecked();
    expect(card).toHaveTextContent(ASSISTANT_EXPLAINED);
    expect(agentsCard()).not.toBeInTheDocument();
    await user.click(assistantSwitch);
    await user.type(await screen.findByRole("textbox", { name: "Account ID" }), "0123456789abcdef0123456789abcdef");
    await user.type(screen.getByRole("textbox", { name: "API token" }), "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-Ab");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.selectOptions(await screen.findByRole("combobox", { name: "Model" }), "anthropic/claude-haiku-5.5");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Hello, team!")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(card).toHaveTextContent(AGENTS_ANSWER);
    expect(assistantSwitch).toBeChecked();

    // @ember, on the model it saved, then the agents.
    await waitFor(() => expect(within(agentsCard()!).getAllByRole("listitem")).toHaveLength(2));
    const [ember, recap] = within(agentsCard()!).getAllByRole("listitem");
    expect(ember).toHaveTextContent("Claude Haiku 5.5 · Every room");
    expect(within(ember!).getByRole("link", { name: "Edit Ember" })).toHaveAttribute("href", "/account/agents/ember/edit");
    expect(within(recap!).getByRole("link", { name: "Edit Recap" })).toHaveAttribute("href", `/account/agents/${RECAP.id}/edit`);
    expect(within(agentsCard()!).getByRole("link", { name: "New agent" })).toHaveAttribute("href", "/account/agents/new");

    // Then the apps connected, under the agents.
    const appsCard = await screen.findByRole("region", { name: "Apps" });
    expect(agentsCard()!.compareDocumentPosition(appsCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(await within(appsCard).findByRole("link", { name: "Edit Linear" })).toHaveAttribute("href", "/account/apps/0mgk3x2a9b4c70/edit");
    expect(within(appsCard).getByRole("link", { name: "Connect an app" })).toHaveAttribute("href", "/account/apps/new");

    await user.click(within(card).getByRole("button", { name: "Change" }));
    expect(await screen.findByRole("textbox", { name: "Account ID" })).toHaveValue("0123456789abcdef0123456789abcdef");
  });

  it("fills in the Cloudflare account Ember is deployed to when the switch sets up Ember AI", async () => {
    serve({ ...asAdministrator, cloudflareAccountId: "0123456789abcdef0123456789abcdef" });
    const { user } = showPage();
    const card = await screen.findByRole("region", { name: "Ember AI" });
    await user.click(within(card).getByRole("switch", { name: "Ember AI" }));
    const accountId = await screen.findByRole("textbox", { name: "Account ID" });
    expect(accountId).toHaveValue("0123456789abcdef0123456789abcdef");
    expect(accountId).toHaveAccessibleDescription("Ember is deployed to this account. To ask through another, paste that account's ID.");
  });

  it("turns Ember AI off once the administrator confirms, taking the agents away", async () => {
    serve({ ...asAdministrator, assistant: ON });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { user } = showPage();
    const card = await screen.findByRole("region", { name: "Ember AI" });
    expect(card).toHaveTextContent(AGENTS_ANSWER);
    expect(agentsCard()).toBeInTheDocument();
    await user.click(within(card).getByRole("switch", { name: "Ember AI" }));
    await waitFor(() => expect(within(card).queryByRole("button", { name: "Change" })).not.toBeInTheDocument());
    expect(within(card).getByRole("switch", { name: "Ember AI" })).not.toBeChecked();
    expect(card).toHaveTextContent(ASSISTANT_EXPLAINED);
    expect(agentsCard()).not.toBeInTheDocument();
  });

  it("tells members that administrators manage it, with no card", async () => {
    serve(asMember);
    showPage(asLinus);
    expect(await screen.findByText("Community admins manage the AI assistant.")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Ember AI" })).not.toBeInTheDocument();
    expect(agentsCard()).not.toBeInTheDocument();
  });
});

describe("Outside AI", () => {
  showingSection("assistant-settings");
  const card = () => screen.findByRole("region", { name: "Outside AI" });

  it("gives administrators the Outside AI card, whether or not Ember AI is on, whose switch lets AI apps connect", async () => {
    const { user } = showPage();
    const outsideSwitch = within(await card()).getByRole("switch", { name: "Let AI apps connect to Ember" });
    expect(outsideSwitch).not.toBeChecked();

    await user.click(outsideSwitch);

    await waitFor(() => expect(outsideSwitch).toBeChecked());
    expect(fetch).toHaveBeenCalledWith("/api/account/outside_ai", expect.objectContaining({ method: "PUT", body: JSON.stringify({ on: true }) }));
    expect(await card()).toHaveTextContent(`${location.origin}/mcp`);
  });

  it("shows it on once it's on, and off again once an administrator agrees to disconnect every app", async () => {
    serve({ ...asAdministrator, outsideAi: true });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { user } = showPage();
    const outsideSwitch = within(await card()).getByRole("switch", { name: "Let AI apps connect to Ember" });
    expect(outsideSwitch).toBeChecked();

    await user.click(outsideSwitch);

    await waitFor(() => expect(outsideSwitch).not.toBeChecked());
    expect(confirm).toHaveBeenCalledExactlyOnceWith(CONFIRM_STOP_OUTSIDE_AI);
    expect(await card()).not.toHaveTextContent("/mcp");
  });

  it("isn't shown to members", async () => {
    serve(asMember);
    showPage(asLinus);
    expect(await screen.findByText("Community admins manage the AI assistant.")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Outside AI" })).not.toBeInTheDocument();
  });
});

describe("Set up hangs", () => {
  showingSection("hangs-settings");
  /** A Realtime SFU app's keys, as an administrator copies them from Cloudflare's dashboard. */
  const APP = { appId: "2a95132c15732412d22c1476fa83f27a", appSecret: "66bcf64aa8907b9f9d90ac17746a77ce394c393b92b3916633dc02846e608ad4" };
  /** The Hangs tab's card, by its title. */
  const hangsCard = () => within(screen.getByRole("region", { name: "Hangs" })).findByRole("region", { name: "Audio and video chat" });
  /** The card under it, which says whether cameras may go on in a hang, and after that, whether screens may be shared. */
  const camerasCard = () => within(screen.getByRole("region", { name: "Hangs" })).queryByRole("region", { name: "Cameras" });
  const screensRow = () => within(screen.getByRole("region", { name: "Hangs" })).queryByRole("region", { name: "Screen sharing" });
  /** The card after that, which says how sharp hangs' video is. */
  const videoCard = () => within(screen.getByRole("region", { name: "Hangs" })).queryByRole("region", { name: "Video quality" });
  /** And the last, which says whether hangs have a relay. */
  const relayCard = () => within(screen.getByRole("region", { name: "Hangs" })).queryByRole("region", { name: "Relay for strict networks" });
  /** A TURN key's ID and its API token, as an administrator copies them from Cloudflare's dashboard. */
  const KEY = { keyId: "5b1e9a0c7d3f4e2a8b6c1d0e9f7a3b5c", apiToken: "9f3c5a7e1b2d4f6a8c0e2b4d6f8a1c3e5b7d9f0a2c4e6b8d0f1a3c5e7b9d2f4a" };

  it("gives administrators the Hangs tab's card, whose switch sets up hangs with an SFU app's keys", async () => {
    const { user } = showPage();
    const card = await hangsCard();
    expect(card).toHaveTextContent("Hangs let people in a room talk to each other live.");
    const hangsSwitch = within(card).getByRole("switch", { name: "Audio and video chat" });
    expect(hangsSwitch).not.toBeChecked();
    // What people may do in a hang waits for hangs, as their video quality and relay do.
    expect(camerasCard()).not.toBeInTheDocument();
    expect(videoCard()).not.toBeInTheDocument();
    expect(relayCard()).not.toBeInTheDocument();

    await user.click(hangsSwitch);
    const setup = await screen.findByRole("dialog", { name: "Set up hangs" });
    expect(within(setup).getByRole("link", { name: "Open Cloudflare's dashboard" })).toHaveAttribute("href", "https://dash.cloudflare.com/?to=/:account/realtime/sfu");
    await user.type(within(setup).getByRole("textbox", { name: "App ID" }), APP.appId);
    await user.type(within(setup).getByRole("textbox", { name: "App Secret" }), APP.appSecret);
    await user.click(within(setup).getByRole("button", { name: "Save" }));
    await user.click(await screen.findByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(card).toHaveTextContent(`Hangs run through the Realtime SFU app ${APP.appId} in your Cloudflare account.`);
    expect(hangsSwitch).toBeChecked();
    expect(fetch).toHaveBeenCalledWith("/api/account/huddles", expect.objectContaining({ method: "PUT", body: JSON.stringify(APP) }));
    expect(camerasCard()).toBeInTheDocument();
    expect(videoCard()).toBeInTheDocument();
    expect(relayCard()).toBeInTheDocument();

    await user.click(within(card).getByRole("button", { name: "Change keys" }));
    expect(await screen.findByRole("textbox", { name: "App ID" })).toHaveValue(APP.appId);
    expect(screen.getByText("Ember has an app's keys already. Give another app's to run hangs through it instead.")).toBeInTheDocument();
  });

  it("opens Cloudflare's dashboard at the account Ember is deployed to when the switch sets up hangs", async () => {
    serve({ ...asAdministrator, cloudflareAccountId: "0123456789abcdef0123456789abcdef" });
    const { user } = showPage();
    await user.click(within(await hangsCard()).getByRole("switch", { name: "Audio and video chat" }));
    expect(await screen.findByRole("link", { name: "Open Cloudflare's dashboard" })).toHaveAttribute(
      "href",
      "https://dash.cloudflare.com/0123456789abcdef0123456789abcdef/realtime/sfu",
    );
  });

  it("turns hangs off once the administrator confirms", async () => {
    serve({ ...asAdministrator, huddles: { appId: APP.appId, relayKeyId: null } });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { user } = showPage();
    const card = await hangsCard();
    expect(card).toHaveTextContent(`Hangs run through the Realtime SFU app ${APP.appId} in your Cloudflare account.`);
    await user.click(within(card).getByRole("switch", { name: "Audio and video chat" }));
    await waitFor(() => expect(within(card).queryByRole("button", { name: "Change keys" })).not.toBeInTheDocument());
    expect(within(card).getByRole("switch", { name: "Audio and video chat" })).not.toBeChecked();
    expect(within(card).getByRole("switch", { name: "Audio and video chat" })).toBeEnabled();
    expect(card).toHaveTextContent("Hangs let people in a room talk to each other live.");
    expect(fetch).toHaveBeenCalledWith("/api/account/huddles", expect.objectContaining({ method: "DELETE" }));
    expect(camerasCard()).not.toBeInTheDocument();
    expect(videoCard()).not.toBeInTheDocument();
    expect(relayCard()).not.toBeInTheDocument();
  });

  it("gives administrators a relay card while hangs are on, whose switch sets up the relay with a TURN key", async () => {
    serve({ ...asAdministrator, huddles: { appId: APP.appId, relayKeyId: null } });
    const { user } = showPage();
    await hangsCard();
    const relay = relayCard()!;
    expect(relay).toHaveTextContent("Some networks, like an office's or a hotel's, block the way hangs connect.");
    const relaySwitch = within(relay).getByRole("switch", { name: "Relay for strict networks" });
    expect(relaySwitch).not.toBeChecked();
    // Last on the tab, under what people may do in a hang.
    expect(screensRow()!.compareDocumentPosition(relay) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await user.click(relaySwitch);
    const setup = await screen.findByRole("dialog", { name: "Set up the relay" });
    expect(within(setup).getByRole("link", { name: "Open Cloudflare's dashboard" })).toHaveAttribute("href", "https://dash.cloudflare.com/?to=/:account/calls");
    await user.type(within(setup).getByRole("textbox", { name: "TURN Token ID" }), KEY.keyId);
    await user.type(within(setup).getByRole("textbox", { name: "API Token" }), KEY.apiToken);
    await user.click(within(setup).getByRole("button", { name: "Save" }));
    await user.click(await screen.findByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(relay).toHaveTextContent(`People whose network blocks hangs connect through Cloudflare's TURN service, by the TURN key ${KEY.keyId} in your Cloudflare account.`);
    expect(relaySwitch).toBeChecked();
    expect(fetch).toHaveBeenCalledWith("/api/account/huddles/relay", expect.objectContaining({ method: "PUT", body: JSON.stringify(KEY) }));
    // The app hangs run through is as it was.
    expect(await hangsCard()).toHaveTextContent(`Hangs run through the Realtime SFU app ${APP.appId} in your Cloudflare account.`);

    await user.click(within(relay).getByRole("button", { name: "Change key" }));
    expect(await screen.findByRole("textbox", { name: "TURN Token ID" })).toHaveValue(KEY.keyId);
    expect(screen.getByText("Ember has a TURN key already. Give another's to relay through it instead.")).toBeInTheDocument();
  });

  it("opens Cloudflare's dashboard at the account Ember is deployed to when the switch sets up the relay", async () => {
    serve({ ...asAdministrator, huddles: { appId: APP.appId, relayKeyId: null }, cloudflareAccountId: "0123456789abcdef0123456789abcdef" });
    const { user } = showPage();
    await hangsCard();
    await user.click(within(relayCard()!).getByRole("switch", { name: "Relay for strict networks" }));
    expect(await screen.findByRole("link", { name: "Open Cloudflare's dashboard" })).toHaveAttribute("href", "https://dash.cloudflare.com/0123456789abcdef0123456789abcdef/calls");
  });

  it("takes the relay away once the administrator confirms, and leaves hangs on", async () => {
    serve({ ...asAdministrator, huddles: { appId: APP.appId, relayKeyId: KEY.keyId } });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { user } = showPage();
    const card = await hangsCard();
    const relay = relayCard()!;
    expect(relay).toHaveTextContent(`by the TURN key ${KEY.keyId} in your Cloudflare account.`);
    await user.click(within(relay).getByRole("switch", { name: "Relay for strict networks" }));
    await waitFor(() => expect(within(relay).queryByRole("button", { name: "Change key" })).not.toBeInTheDocument());
    expect(within(relay).getByRole("switch", { name: "Relay for strict networks" })).not.toBeChecked();
    expect(within(relay).getByRole("switch", { name: "Relay for strict networks" })).toBeEnabled();
    expect(relay).toHaveTextContent("Some networks, like an office's or a hotel's, block the way hangs connect.");
    expect(fetch).toHaveBeenCalledWith("/api/account/huddles/relay", expect.objectContaining({ method: "DELETE" }));
    expect(within(card).getByRole("switch", { name: "Audio and video chat" })).toBeChecked();
    expect(camerasCard()).toBeInTheDocument();
  });

  it("keeps the relay's TURN key through a change of the app hangs run through", async () => {
    serve({ ...asAdministrator, huddles: { appId: APP.appId, relayKeyId: KEY.keyId } });
    const another = { appId: "f".repeat(32), appSecret: "0".repeat(64) };
    const { user } = showPage();
    const card = await hangsCard();
    await user.click(within(card).getByRole("button", { name: "Change keys" }));
    const setup = await screen.findByRole("dialog", { name: "Set up hangs" });
    await user.clear(within(setup).getByRole("textbox", { name: "App ID" }));
    await user.type(within(setup).getByRole("textbox", { name: "App ID" }), another.appId);
    await user.type(within(setup).getByRole("textbox", { name: "App Secret" }), another.appSecret);
    await user.click(within(setup).getByRole("button", { name: "Save" }));
    await user.click(await screen.findByRole("button", { name: "Done" }));
    expect(card).toHaveTextContent(`Hangs run through the Realtime SFU app ${another.appId} in your Cloudflare account.`);
    expect(relayCard()).toHaveTextContent(`by the TURN key ${KEY.keyId} in your Cloudflare account.`);
  });

  it("gives administrators a Cameras card under it while hangs are on, whose switch keeps hangs to voices, saved at once with no notice", async () => {
    serve({ ...asAdministrator, huddles: { appId: APP.appId, relayKeyId: null } });
    const { onAccountChanged, user } = showPage();
    await hangsCard();
    const cameras = camerasCard()!;
    expect(cameras).toHaveTextContent("People can turn their camera on in a hang.");
    const camerasSwitch = within(cameras).getByRole("switch", { name: "Cameras" });
    expect(camerasSwitch).toBeChecked();

    await user.click(camerasSwitch);
    expect(camerasSwitch).not.toBeChecked();
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith({ ...asAdministrator.account, huddleCameras: false }));
    await user.click(camerasSwitch);
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith(asAdministrator.account));
    expect(camerasSwitch).toBeChecked();
    expect(saved()).toEqual([{ settings: { huddleCameras: false } }, { settings: { huddleCameras: true } }]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("follows the workspace socket, for a Cameras switch moved in another tab", async () => {
    serve({ ...asAdministrator, huddles: { appId: APP.appId, relayKeyId: null } });
    showPage();
    await hangsCard();
    const camerasSwitch = within(camerasCard()!).getByRole("switch", { name: "Cameras" });
    act(() => workspaceSays({ ...asAdministrator.account, huddleCameras: false }));
    expect(camerasSwitch).not.toBeChecked();
  });

  it("has Screen sharing under Cameras in that card, whose switch keeps people from sharing their screens, saved at once with no notice, and follows the workspace socket", async () => {
    serve({ ...asAdministrator, huddles: { appId: APP.appId, relayKeyId: null } });
    const { onAccountChanged, user } = showPage();
    await hangsCard();
    const screens = screensRow()!;
    expect(camerasCard()!.compareDocumentPosition(screens) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screens.parentElement).toBe(camerasCard()!.parentElement);
    expect(screens).toHaveTextContent("People can share their screen in a hang, from a computer.");
    const screensSwitch = within(screens).getByRole("switch", { name: "Screen sharing" });
    expect(screensSwitch).toBeChecked();

    await user.click(screensSwitch);
    expect(screensSwitch).not.toBeChecked();
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith({ ...asAdministrator.account, huddleScreens: false }));
    expect(within(camerasCard()!).getByRole("switch", { name: "Cameras" })).toBeChecked();
    await user.click(screensSwitch);
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith(asAdministrator.account));
    expect(screensSwitch).toBeChecked();
    expect(saved()).toEqual([{ settings: { huddleScreens: false } }, { settings: { huddleScreens: true } }]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Moved in another tab.
    act(() => workspaceSays({ ...asAdministrator.account, huddleScreens: false }));
    expect(screensSwitch).not.toBeChecked();
  });

  it("has a Video quality card between that card and the relay's, whose choice is saved at once with no notice, and follows the workspace socket", async () => {
    serve({ ...asAdministrator, huddles: { appId: APP.appId, relayKeyId: null } });
    const { onAccountChanged, user } = showPage();
    await hangsCard();
    const video = videoCard()!;
    const quality = (name: string) => within(video).getByRole("radio", { name });
    expect(camerasCard()!.parentElement!.compareDocumentPosition(video) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(video.compareDocumentPosition(relayCard()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(video).toHaveTextContent("How sharp cameras and shared screens look in hangs.");
    expect(quality("HD")).toBeChecked();

    await user.click(quality("Full HD"));
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith({ ...asAdministrator.account, huddleVideo: "full-hd" }));
    await waitFor(() => expect(quality("Full HD")).toBeEnabled());
    expect(quality("Full HD")).toBeChecked();
    await user.click(quality("Standard"));
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith({ ...asAdministrator.account, huddleVideo: "standard" }));
    expect(saved()).toEqual([{ huddleVideo: "full-hd" }, { huddleVideo: "standard" }]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Chosen in another tab.
    act(() => workspaceSays({ ...asAdministrator.account, huddleVideo: "hd" }));
    expect(quality("HD")).toBeChecked();
  });

  it("keeps the card out of Rooms and permissions, where it was", async () => {
    showPage();
    await hangsCard();
    act(() => navigate(workspaceSectionPath("channel-settings")));
    const rooms = screen.getByRole("region", { name: "Room order and permissions" });
    expect(within(rooms).getByRole("list", { name: "Room order" })).toBeInTheDocument();
    expect(within(rooms).queryByRole("region", { name: "Audio and video chat" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Audio and video chat" })).not.toBeInTheDocument();
  });

  it("tells members that administrators manage hangs, with no card", async () => {
    serve(asMember);
    showPage(asLinus);
    expect(await screen.findByText("Community admins manage hangs.")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Audio and video chat" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Cameras" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Screen sharing" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Video quality" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Relay for strict networks" })).not.toBeInTheDocument();
  });
});

describe("Invite people by email", () => {
  showingSection("membership-settings");

  const following = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

  it("gives administrators Invite by email between Who can join and Turnstile, with the invitations waiting, which it adds to", async () => {
    serve({ ...asAdministrator, invitations: [invitationTo("ann@example.com")] });
    const { user } = showPage();
    const invite = await screen.findByRole("region", { name: "Invite by email" });
    expect(following(screen.getByRole("region", { name: "Who can join" }), invite)).toBe(true);
    expect(following(invite, screen.getByRole("region", { name: "Turnstile" }))).toBe(true);
    expect(within(invite).getByRole("region", { name: "Pending invitations" })).toHaveTextContent("ann@example.com");

    // Without a From address, Ember can't email them.
    await user.type(within(invite).getByRole("textbox", { name: "Email addresses" }), "bob@example.com");
    await user.click(within(invite).getByRole("button", { name: "Create invite links" }));
    expect(await within(invite).findByRole("button", { name: "Copy the invite link for bob@example.com" })).toBeInTheDocument();
    expect(within(invite).getAllByRole("listitem")).toHaveLength(2);
  });

  it("emails invitations once Ember can send email and has a From address", async () => {
    serve({ ...asAdministrator, email: { provider: "resend", resendKey: "secret", cloudflare: true, from: "Ember <ember@example.com>" } });
    showPage();
    const invite = await screen.findByRole("region", { name: "Invite by email" });
    expect(within(invite).getByRole("button", { name: "Send invitations" })).toBeInTheDocument();
    expect(within(invite).queryByRole("link", { name: "Set up email" })).not.toBeInTheDocument();
  });

  it("links to the Email tab from Invite by email, after which it emails invitations", async () => {
    serve({ ...asAdministrator, email: { provider: "resend", resendKey: "secret", cloudflare: true, from: null } });
    const { user } = showPage();
    const invite = await screen.findByRole("region", { name: "Invite by email" });
    await user.click(within(invite).getByRole("link", { name: "Set up email" }));
    expect(location.hash).toBe("#email-settings");
    const emailPanel = screen.getByRole("region", { name: "Email" });
    await user.type(within(emailPanel).getByRole("textbox", { name: "From" }), "Ember <ember@example.com>");
    await user.click(within(emailPanel).getByRole("button", { name: "Save changes" }));
    await screen.findByText(CHANGES_SAVED);

    act(() => navigate(workspaceSectionPath("membership-settings")));
    expect(within(invite).getByRole("button", { name: "Send invitations" })).toBeInTheDocument();
  });

  it("shows members no Invite by email card", async () => {
    serve(asMember);
    showPage(asLinus);
    expect(await joinLink()).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Invite by email" })).not.toBeInTheDocument();
  });
});

describe("Join link", () => {
  showingSection("membership-settings");

  it("shows members the join link, and tells the welcome card its code", async () => {
    serve(asMember);
    const { onJoinCodeChanged } = showPage();
    expect(await joinLink()).toHaveValue(`http://localhost:3000/join/${JOIN_CODE}`);
    expect(onJoinCodeChanged).toHaveBeenCalledExactlyOnceWith(JOIN_CODE);
    expect(screen.getByRole("button", { name: "Copy join link" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Regenerate join link" })).not.toBeInTheDocument();
  });

  it("shows guests, who aren't given its code, that only the people administrators invite can join, and tells the welcome card nothing", async () => {
    serve(asGuest);
    const { onJoinCodeChanged } = showPage(asLinus);
    expect(await screen.findByText("Only the people administrators invite can join.")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Share to invite more people" })).not.toBeInTheDocument();
    expect(onJoinCodeChanged).not.toHaveBeenCalled();
  });
});

describe("Regenerate the join link", () => {
  showingSection("membership-settings");

  it("lets an administrator regenerate the link at once, with no notice", async () => {
    const { onJoinCodeChanged, user } = showPage();
    await user.click(await screen.findByRole("button", { name: "Regenerate join link" }));
    await waitFor(async () => expect(await joinLink()).toHaveValue(`http://localhost:3000/join/${NEW_JOIN_CODE}`));
    expect(fetch).toHaveBeenCalledWith("/api/account/join_code", expect.objectContaining({ method: "POST" }));
    expect(onJoinCodeChanged).toHaveBeenLastCalledWith(NEW_JOIN_CODE);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("can't regenerate it again until the last is answered", async () => {
    let answer = (_: Response) => {};
    serve(asAdministrator, { regenerated: () => new Promise((resolve) => (answer = resolve)) });
    const { user } = showPage();
    const regenerate = await screen.findByRole("button", { name: "Regenerate join link" });
    await user.click(regenerate);
    expect(regenerate).toBeDisabled();
    answer(Response.json({ joinCode: NEW_JOIN_CODE }));
    await waitFor(() => expect(regenerate).toBeEnabled());
  });

  it("says why it wasn't regenerated, keeping the link it had", async () => {
    serve(asAdministrator, { regenerated: () => Response.json({ error: "Only administrators can change the workspace" }, { status: 403 }) });
    const { onFailed, onJoinCodeChanged, user } = showPage();
    await user.click(await screen.findByRole("button", { name: "Regenerate join link" }));
    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(expect.objectContaining({ status: 403 })));
    expect(await joinLink()).toHaveValue(`http://localhost:3000/join/${JOIN_CODE}`);
    expect(screen.getByRole("button", { name: "Regenerate join link" })).toBeEnabled();
    expect(onJoinCodeChanged).toHaveBeenCalledOnce();
  });
});

describe("Create an open room", () => {
  showingSection("channel-settings");

  it("has New room in Rooms and permissions, which opens the form in place", async () => {
    const { user } = showPage();
    const rooms = screen.getByRole("region", { name: "Room order and permissions" });
    const newRoom = within(rooms).getByRole("link", { name: "New room" });
    expect(newRoom).toHaveAttribute("href", "/rooms/opens/new");
    await user.click(newRoom);
    expect(location.pathname).toBe("/rooms/opens/new");
  });
});

describe("Only administrators use @channel, @here and @everyone (settings)", () => {
  const roomsSection = () => screen.getByRole("region", { name: "Room order and permissions" });
  showingSection("channel-settings");

  it("gives administrators a crowned switch for each under Must be admin to create new rooms, each saved at once on its own", async () => {
    const { onAccountChanged, user } = showPage();
    const channel = await screen.findByRole("switch", { name: "Must be admin to use @channel and @here" });
    const everyone = screen.getByRole("switch", { name: "Must be admin to use @everyone" });
    expect(within(roomsSection()).getAllByRole("switch").map((control) => control.getAttribute("aria-label"))).toEqual([
      "Must be admin to create new rooms",
      "Must be admin to use @channel and @here",
      "Must be admin to use @everyone",
    ]);
    for (const control of [channel, everyone]) {
      expect(control.parentElement!.querySelector("svg")).toHaveClass("iconoir-crown");
      expect(control).not.toBeChecked();
    }

    await user.click(channel);
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith({ ...asAdministrator.account, restrictChannelMentions: true }));
    await user.click(everyone);
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith({ ...asAdministrator.account, restrictChannelMentions: true, restrictEveryoneMention: true }));
    expect(saved()).toEqual([{ settings: { restrictChannelMentions: true } }, { settings: { restrictEveryoneMention: true } }]);
    expect([channel, everyone].map((control) => control.getAttribute("aria-checked"))).toEqual(["true", "true"]);
  });

  it("follows the workspace socket, for a switch moved in another tab", async () => {
    showPage();
    const everyone = await screen.findByRole("switch", { name: "Must be admin to use @everyone" });
    act(() => workspaceSays({ ...asAdministrator.account, restrictEveryoneMention: true }));
    expect(everyone).toBeChecked();
    expect(screen.getByRole("switch", { name: "Must be admin to use @channel and @here" })).not.toBeChecked();
  });
});

describe("Only administrators create rooms (setting)", () => {
  const restrictSwitch = () => screen.findByRole("switch", { name: "Must be admin to create new rooms" });
  const roomsSection = () => screen.getByRole("region", { name: "Room order and permissions" });
  const ADMINS_MANAGE = "Community admins manage room order and permissions.";
  showingSection("channel-settings");

  it("gives administrators a crowned switch under New room that limits creating rooms to them, saved at once with no notice", async () => {
    const { onAccountChanged, user } = showPage();
    const restrict = await restrictSwitch();
    expect(roomsSection()).toContainElement(restrict);
    expect(restrict.parentElement).toHaveTextContent("Must be admin to create new rooms");
    expect(restrict.parentElement!.querySelector("svg")).toHaveClass("iconoir-crown");
    expect(restrict).not.toBeChecked();

    await user.click(restrict);
    expect(restrict).toBeChecked();
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith({ ...asAdministrator.account, restrictRoomCreation: true }));
    // Administrators can still create rooms.
    expect(within(roomsSection()).getByRole("link", { name: "New room" })).toBeInTheDocument();

    await user.click(restrict);
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith(asAdministrator.account));
    expect(saved()).toEqual([{ settings: { restrictRoomCreation: true } }, { settings: { restrictRoomCreation: false } }]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("follows the workspace socket, for a switch moved in another tab", async () => {
    showPage();
    const restrict = await restrictSwitch();
    act(() => workspaceSays({ ...asAdministrator.account, restrictRoomCreation: true }));
    expect(restrict).toBeChecked();
  });

  it("can't be moved again until the last move is answered, and moves back saying why it was refused", async () => {
    let answer = (_: Response) => {};
    serve(asAdministrator, { saved: () => new Promise((resolve) => (answer = resolve)) });
    const { onFailed, user } = showPage();
    const restrict = await restrictSwitch();
    await user.click(restrict);
    await user.click(restrict);
    expect(restrict).toBeChecked();
    expect(saved()).toEqual([{ settings: { restrictRoomCreation: true } }]);

    answer(Response.json({ error: "Only administrators can change the workspace" }, { status: 403 }));
    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(expect.objectContaining({ status: 403 })));
    expect(restrict).not.toBeChecked();
  });

  it("takes New room away from members while it's on, and gives it back once it's off", async () => {
    serve({ ...asMember, account: { ...asMember.account, restrictRoomCreation: true } });
    showPage(asLinus);
    expect(await screen.findByText(ADMINS_MANAGE)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "New room" })).not.toBeInTheDocument();

    act(() => workspaceSays({ ...asMember.account, restrictRoomCreation: false }));
    expect(within(roomsSection()).getByRole("link", { name: "New room" })).toBeInTheDocument();
  });

  it("gives members New room while anyone can create rooms, saying admins manage the rest", async () => {
    serve(asMember);
    showPage(asLinus);
    const rooms = roomsSection();
    expect(await within(rooms).findByText(ADMINS_MANAGE)).toBeInTheDocument();
    expect(within(rooms).getByRole("link", { name: "New room" })).toBeInTheDocument();
    expect(within(rooms).queryByRole("switch")).not.toBeInTheDocument();
    expect(within(rooms).queryByRole("list", { name: "Room order" })).not.toBeInTheDocument();
  });
});

describe("Shared room order", () => {
  const HELP = "Drag a room to reorder your community sidebar. Click a room to set its permissions.";
  const orderList = () => screen.getByRole("list", { name: "Room order" });
  const orderRows = () => within(orderList()).getAllByRole("listitem");
  /** The room a row is for, by the name its link to the room's settings has. */
  const roomOf = (row: HTMLElement) => within(row).getByRole("link").getAttribute("aria-label")!.replace("Settings for ", "");
  /** The rooms the list shows, top to bottom. */
  const ordered = () => orderRows().map(roomOf);
  const orderRow = (name: string) => orderRows().find((row) => roomOf(row) === name)!;
  const status = () => within(screen.getByRole("region", { name: "Room order and permissions" })).getByRole("status");
  showingSection("channel-settings");
  const button = (name: string) => screen.getByRole("button", { name });
  /** The orders the page has saved, as sent. */
  const sentOrders = () =>
    vi
      .mocked(fetch)
      .mock.calls.filter(([input]) => String(input) === "/api/account/room_order")
      .map(([, init]) => [init?.method, JSON.parse(String(init?.body))]);
  /** Moves `name`'s row with Alt and an arrow. */
  const altArrow = (name: string, key: "ArrowUp" | "ArrowDown") => fireEvent.keyDown(orderRow(name), { key, altKey: true });

  it("lists an administrator's rooms but their DMs, the ones the shared order ranks first, in its order, then the rest in the order they were put in them", async () => {
    showPage();
    await screen.findByRole("list", { name: "Room order" });
    expect(ordered()).toEqual(["Design", "general", "random"]);
    act(() => sidebarSays(adasRooms, ["random", "general"]));
    expect(ordered()).toEqual(["random", "general", "Design"]);
    // Whatever their names, as a room she's just been put in comes last.
    act(() => sidebarSays([...adasRooms, shared("annex", "Annex")], ["random"]));
    expect(ordered()).toEqual(["random", "Design", "general", "Annex"]);

    expect(screen.getByText(HELP)).toBeInTheDocument();
    for (const row of orderRows()) {
      expect(row).toHaveAccessibleDescription(HELP);
      expect(row).toHaveAttribute("tabindex", "0");
      expect(row).toHaveAttribute("aria-keyshortcuts", "Alt+ArrowUp Alt+ArrowDown");
    }
    const grip = within(orderRow("random")).getByRole("button", { name: "Move random" });
    expect(grip).toHaveAttribute("title", "Drag to reorder, or press Alt + Up / Down");
    expect(grip).toHaveClass("cursor-grab", "touch-none");
    expect(button("Cancel")).toBeDisabled();
    expect(button("Save order")).toBeDisabled();
    expect(status()).toBeEmptyDOMElement();
    expect(status()).toHaveClass("sr-only");
  });

  it("moves a row past the one above or below it with Alt and an arrow, keeping it focused, and saves only with Save order", async () => {
    const { onSharedOrderSaved, user } = showPage();
    await screen.findByRole("list", { name: "Room order" });
    orderRow("random").focus();
    altArrow("random", "ArrowUp");
    expect(ordered()).toEqual(["Design", "random", "general"]);
    expect(orderRow("random")).toHaveFocus();
    expect(status()).toHaveTextContent("Unsaved room order. Save to apply it to everyone.");
    expect(status()).not.toHaveClass("sr-only");
    expect(status()).toHaveClass("text-muted-foreground");
    // Not past either end, nor with the arrow alone.
    altArrow("Design", "ArrowUp");
    fireEvent.keyDown(orderRow("general"), { key: "ArrowUp" });
    altArrow("general", "ArrowDown");
    expect(ordered()).toEqual(["Design", "random", "general"]);
    expect(sentOrders()).toEqual([]);

    await user.click(button("Save order"));
    await waitFor(() => expect(status()).toHaveTextContent("Room order saved for everyone."));
    expect(sentOrders()).toEqual([["PUT", { roomIds: ["secret", "random", "general"] }]]);
    expect(onSharedOrderSaved).toHaveBeenCalledExactlyOnceWith({ sharedOrder: ["secret", "random", "general"], sections: [] });
    expect(ordered()).toEqual(["Design", "random", "general"]);
    expect(button("Save order")).toBeDisabled();
    expect(button("Cancel")).toBeDisabled();
  });

  it("puts the rows back as saved with Cancel, saying nothing", async () => {
    const { user } = showPage();
    await screen.findByRole("list", { name: "Room order" });
    altArrow("general", "ArrowUp");
    await user.click(button("Cancel"));
    expect(ordered()).toEqual(["Design", "general", "random"]);
    expect(status()).toBeEmptyDOMElement();
    expect(button("Save order")).toBeDisabled();
    expect(sentOrders()).toEqual([]);
  });

  it("keeps still until a save is answered, then saves nothing more until something moves", async () => {
    let answer = (_: Response) => {};
    serve(asAdministrator, { ordered: () => new Promise((resolve) => (answer = resolve)) });
    const { user } = showPage();
    await screen.findByRole("list", { name: "Room order" });
    altArrow("general", "ArrowUp");
    await user.click(button("Save order"));
    expect(status()).toHaveTextContent("Saving room order…");
    expect(button("Save order")).toBeDisabled();
    expect(button("Cancel")).toBeDisabled();
    altArrow("random", "ArrowUp");
    expect(ordered()).toEqual(["general", "Design", "random"]);

    await act(async () => answer(Response.json({ sharedOrder: ["general", "secret", "random"], sections: [] })));
    expect(status()).toHaveTextContent("Room order saved for everyone.");
    expect(sentOrders()).toHaveLength(1);
  });

  it("says on screen why an order wasn't saved, keeping it to try again", async () => {
    serve(asAdministrator, { ordered: () => Response.json({ error: "Only administrators can put rooms in order for everyone" }, { status: 403 }) });
    const { onSharedOrderSaved, onFailed, user } = showPage();
    await screen.findByRole("list", { name: "Room order" });
    altArrow("general", "ArrowUp");
    await user.click(button("Save order"));
    await waitFor(() => expect(status()).toHaveTextContent("Couldn’t save room order. Please try again."));
    expect(status()).toHaveClass("text-negative");
    expect(ordered()).toEqual(["general", "Design", "random"]);
    expect(button("Save order")).toBeEnabled();
    expect(onSharedOrderSaved).not.toHaveBeenCalled();
    expect(onFailed).not.toHaveBeenCalled();
  });

  it("goes to sign in when the session has expired", async () => {
    serve(asAdministrator, { ordered: () => Response.json({ error: "Sign in to continue" }, { status: 401 }) });
    const { onSessionChanged, user } = showPage();
    await screen.findByRole("list", { name: "Room order" });
    altArrow("general", "ArrowUp");
    await user.click(button("Save order"));
    await waitFor(() => expect(onSessionChanged).toHaveBeenCalledExactlyOnceWith(null));
  });

  it("keeps what's moved as rooms come and go, a new one last, and follows an order saved elsewhere otherwise", async () => {
    showPage();
    await screen.findByRole("list", { name: "Room order" });
    altArrow("random", "ArrowUp");
    expect(ordered()).toEqual(["Design", "random", "general"]);
    act(() => sidebarSays([...adasRooms.filter((room) => room.id !== "secret"), shared("ops", "Ops")], ["general"]));
    expect(ordered()).toEqual(["random", "general", "Ops"]);
    expect(button("Save order")).toBeEnabled();

    fireEvent.click(button("Cancel"));
    expect(ordered()).toEqual(["general", "random", "Ops"]);
    act(() => sidebarSays(adasRooms, ["random", "secret"]));
    expect(ordered()).toEqual(["random", "Design", "general"]);
  });

  it("links each room to its settings, saying who it's open to", async () => {
    const { user } = showPage();
    await screen.findByRole("list", { name: "Room order" });
    const design = within(orderRow("Design")).getByRole("link", { name: "Settings for Design" });
    expect(design).toHaveAttribute("href", "/rooms/closeds/secret/edit");
    expect(design).toHaveTextContent("Selected people");
    const general = within(orderRow("general")).getByRole("link", { name: "Settings for general" });
    expect(general).toHaveAttribute("href", "/rooms/opens/general/edit");
    expect(general).toHaveTextContent("Everyone");
    await user.click(general);
    expect(location.pathname).toBe("/rooms/opens/general/edit");
  });

  describe("left unsaved", () => {
    const asking = () => screen.queryByRole("dialog", { name: "Unsaved Changes" });
    /** Whether the browser would ask before reloading or closing the tab. */
    const unloadAsks = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    const settingsLink = (name: string) => within(orderRow(name)).getByRole("link", { name: `Settings for ${name}` });

    it("asks before leaving with an order staged, by a room's own link too, as a room's form asks, but not between the page's sections", async () => {
      const { user } = showPage();
      await screen.findByRole("list", { name: "Room order" });
      expect(unloadAsks()).toBe(false);
      altArrow("general", "ArrowUp");
      expect(unloadAsks()).toBe(true);

      await user.click(settingsLink("random"));
      const dialog = await screen.findByRole("dialog", { name: "Unsaved Changes" });
      expect(dialog).toHaveAccessibleDescription("You’ve changed the room order. Save it before you leave, or discard it to keep things as they were.");
      expect(button("Save")).toHaveFocus();
      expect(location.pathname).toBe(WORKSPACE_SETTINGS_PATH);
      await user.click(button("Keep editing"));
      await waitFor(() => expect(asking()).not.toBeInTheDocument());
      expect(ordered()).toEqual(["general", "Design", "random"]);

      // Another of the page's sections keeps it staged, as does going Back from there.
      act(() => navigate(workspaceSectionPath("membership-settings")));
      act(() => history.back());
      await waitFor(() => expect(location.hash).toBe("#channel-settings"));
      expect(asking()).not.toBeInTheDocument();

      await user.click(settingsLink("random"));
      await user.click(await screen.findByRole("button", { name: "Discard" }));
      expect(location.pathname).toBe("/rooms/opens/random/edit");
      expect(sentOrders()).toEqual([]);
      expect(unloadAsks()).toBe(false);
    });

    it("saves the order staged before going on, staying, saying so, while it can't be saved", async () => {
      let answers = 0;
      serve(asAdministrator, {
        ordered: () => (answers++ === 0 ? Response.json({ error: "Something went wrong" }, { status: 500 }) : Response.json({ sharedOrder: ["general", "secret", "random"], sections: [] })),
      });
      const { onSharedOrderSaved, user } = showPage();
      await screen.findByRole("list", { name: "Room order" });
      altArrow("general", "ArrowUp");
      await user.click(settingsLink("random"));
      await user.click(await screen.findByRole("button", { name: "Save" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Your changes couldn’t be saved. Please try again, or keep editing.");
      expect(location.pathname).toBe(WORKSPACE_SETTINGS_PATH);
      expect(onSharedOrderSaved).not.toHaveBeenCalled();

      await user.click(button("Save"));
      await waitFor(() => expect(location.pathname).toBe("/rooms/opens/random/edit"));
      expect(sentOrders()).toEqual([
        ["PUT", { roomIds: ["general", "secret", "random"] }],
        ["PUT", { roomIds: ["general", "secret", "random"] }],
      ]);
      expect(onSharedOrderSaved).toHaveBeenCalledExactlyOnceWith({ sharedOrder: ["general", "secret", "random"], sections: [] });
      await waitFor(() => expect(asking()).not.toBeInTheDocument());
    });

    it("waits for a save under way, rather than saving again", async () => {
      let answer = (_: Response) => {};
      serve(asAdministrator, { ordered: () => new Promise((resolve) => (answer = resolve)) });
      const { user } = showPage();
      await screen.findByRole("list", { name: "Room order" });
      altArrow("general", "ArrowUp");
      await user.click(button("Save order"));
      await user.click(settingsLink("random"));
      await user.click(await screen.findByRole("button", { name: "Save" }));
      expect(button("Saving…")).toBeDisabled();
      expect(location.pathname).toBe(WORKSPACE_SETTINGS_PATH);

      await act(async () => answer(Response.json({ sharedOrder: ["general", "secret", "random"], sections: [] })));
      await waitFor(() => expect(location.pathname).toBe("/rooms/opens/random/edit"));
      expect(sentOrders()).toHaveLength(1);
    });

    it("closes the page's other dialogs first, which would stay above it, as another section's image viewer does", async () => {
      const { user } = showPage();
      await screen.findByRole("list", { name: "Room order" });
      altArrow("general", "ArrowUp");
      act(() => navigate(workspaceSectionPath("membership-settings")));
      await user.click(await screen.findByRole("link", { name: "Show join link QR code" }));
      const viewer = screen.getByRole("dialog", { name: "Image Viewer (Press escape to close)" });
      expect(viewer).toHaveAttribute("open");

      act(() => navigate("/rooms/opens/random/edit"));
      expect(await screen.findByRole("dialog", { name: "Unsaved Changes" })).toBeInTheDocument();
      expect(viewer).not.toHaveAttribute("open");
    });
  });

  it("waits for the sidebar's rooms, and says when there are none to arrange", async () => {
    showPage(asAda, everyone, spies(), null);
    await screen.findByRole("switch", { name: "Must be admin to create new rooms" });
    expect(screen.queryByRole("list", { name: "Room order" })).not.toBeInTheDocument();
    act(() => sidebarSays(adasRooms.filter((room) => room.kind === "direct")));
    expect(orderList()).toBeEmptyDOMElement();
    expect(screen.getByText("No rooms to arrange yet.")).toBeInTheDocument();
    act(() => sidebarSays(adasRooms));
    expect(ordered()).toEqual(["Design", "general", "random"]);
    expect(screen.queryByText("No rooms to arrange yet.")).not.toBeInTheDocument();
  });

  describe("dragged", () => {
    // jsdom lays nothing out, so each row is 52px tall, in the order the list draws them, and the list
    // is too tall for a drag to scroll it.
    function layOutRows() {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (!this.dataset.roomId) return DOMRect.fromRect({ x: 0, y: -1000, width: 600, height: 3000 });
        return DOMRect.fromRect({ x: 0, y: Array.prototype.indexOf.call(this.parentElement!.children, this) * 52, width: 600, height: 52 });
      });
    }

    /** Shows the page with its rooms in order, and the clock and layout as the drags need them. */
    async function showList() {
      const shown = showPage();
      await screen.findByRole("list", { name: "Room order" });
      vi.useFakeTimers();
      layOutRows();
      return shown;
    }

    afterEach(() => vi.useRealTimers());

    const grip = (name: string) => within(orderRow(name)).getByRole("button", { name: `Move ${name}` });
    const pressGrip = (name: string) =>
      fireEvent.pointerDown(grip(name), { pointerType: "mouse", button: 0, clientX: 20, clientY: orderRows().indexOf(orderRow(name)) * 52 + 26 });
    const dragTo = (clientY: number) => fireEvent.pointerMove(window, { pointerType: "mouse", clientX: 20, clientY });

    it("picks a row up by its grip at once, moves it past the rows whose middle it passes, and places it where it's let go", async () => {
      await showList();
      pressGrip("random");
      expect(status()).toHaveTextContent("Moving random. Release to place, or press Escape to cancel.");
      expect(orderRow("random")).toHaveClass("bg-hover", "shadow-[inset_3px_0_var(--color-foreground)]");
      expect(orderList()).toHaveClass("select-none");

      dragTo(10);
      expect(ordered()).toEqual(["random", "Design", "general"]);
      fireEvent.pointerUp(window);
      expect(orderRow("random")).not.toHaveClass("bg-hover");
      expect(orderRow("random")).toHaveFocus();
      expect(status()).toHaveTextContent("Unsaved room order. Save to apply it to everyone.");
      expect(button("Save order")).toBeEnabled();
      expect(sentOrders()).toEqual([]);
    });

    it("picks a row up only by its grip", async () => {
      await showList();
      fireEvent.pointerDown(orderRow("random").lastElementChild!, { pointerType: "mouse", button: 0, clientX: 200, clientY: 2 * 52 + 26 });
      dragTo(10);
      fireEvent.pointerUp(window);
      expect(ordered()).toEqual(["Design", "general", "random"]);
      expect(status()).toBeEmptyDOMElement();
    });

    it("puts a dragged row back on Escape, leaving nothing to save", async () => {
      await showList();
      pressGrip("random");
      dragTo(10);
      expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(false);
      expect(ordered()).toEqual(["Design", "general", "random"]);
      expect(status()).toHaveTextContent("Room move canceled.");
      fireEvent.pointerUp(window);
      expect(button("Save order")).toBeDisabled();
    });

    it("puts a row being dragged back when Cancel or Save order is pressed, so what's put back, or saved, is what shows", async () => {
      await showList();
      altArrow("random", "ArrowUp");
      pressGrip("Design");
      dragTo(2 * 52 + 40);
      expect(ordered()).toEqual(["random", "general", "Design"]);
      fireEvent.click(button("Cancel"));
      fireEvent.pointerUp(window);
      expect(ordered()).toEqual(["Design", "general", "random"]);
      expect(button("Save order")).toBeDisabled();

      altArrow("random", "ArrowUp");
      pressGrip("Design");
      dragTo(2 * 52 + 40);
      fireEvent.click(button("Save order"));
      fireEvent.pointerUp(window);
      expect(ordered()).toEqual(["Design", "random", "general"]);
      expect(sentOrders()).toEqual([["PUT", { roomIds: ["secret", "random", "general"] }]]);
      await act(() => vi.runAllTimersAsync());
      expect(status()).toHaveTextContent("Room order saved for everyone.");
    });

    it("drags with a finger on its grip at once, the page not scrolling", async () => {
      await showList();
      fireEvent.touchStart(grip("Design"), { touches: [{ clientX: 20, clientY: 26 }] });
      expect(status()).toHaveTextContent("Moving Design.");
      expect(fireEvent.touchMove(window, { touches: [{ clientX: 20, clientY: 2 * 52 + 40 }] })).toBe(false);
      expect(ordered()).toEqual(["general", "random", "Design"]);
      fireEvent.touchEnd(window);
      expect(status()).toHaveTextContent("Unsaved room order.");
    });
  });
});

describe("Sidebar sections in Rooms and permissions", () => {
  showingSection("channel-settings");
  const engineering = { id: "s1", name: "Engineering" };
  const sales = { id: "s2", name: "Sales" };
  /** Ada's sections: Engineering with random and general, then Sales, with none of her rooms. */
  const sections = [
    { ...engineering, roomIds: ["random", "general"] },
    { ...sales, roomIds: [] },
  ];
  const orderList = () => screen.getByRole("list", { name: "Room order" });
  const orderRows = () => within(orderList()).getAllByRole("listitem");
  /** What a row is for: a room, by the name of its link to the room's settings, or a section, as § and its name. */
  const rowOf = (row: HTMLElement) => {
    const link = within(row).queryByRole("link");
    return link ? link.getAttribute("aria-label")!.replace("Settings for ", "") : `§ ${row.textContent!.replace(/(No rooms|\d+ rooms?)$/, "")}`;
  };
  const rows = () => orderRows().map(rowOf);
  const orderRow = (name: string) => orderRows().find((row) => rowOf(row) === name)!;
  const button = (name: string) => screen.getByRole("button", { name });
  const status = () => within(screen.getByRole("region", { name: "Room order and permissions" })).getByRole("status");
  const altArrow = (name: string, key: "ArrowUp" | "ArrowDown") => fireEvent.keyDown(orderRow(name), { key, altKey: true });
  const sent = (method: string, path: RegExp) =>
    vi
      .mocked(fetch)
      .mock.calls.filter(([input, init]) => init?.method === method && path.test(String(input)))
      .map(([input, init]) => [String(input), init?.body === undefined ? undefined : JSON.parse(String(init.body))]);

  async function showSections(me = asAda) {
    const shown = showPage(me);
    await screen.findByRole("list", { name: "Room order" });
    act(() => sidebarSays(adasRooms, [], sections));
    return shown;
  }

  it("lists each section's heading after the rooms in none, saying how many rooms it has, with its rooms set in under it", async () => {
    await showSections();
    expect(rows()).toEqual(["Design", "§ Engineering", "general", "random", "§ Sales"]);
    const heading = orderRow("§ Engineering");
    expect(heading).toHaveAccessibleName("Engineering");
    expect(heading).toHaveTextContent("2 rooms");
    expect(orderRow("§ Sales")).toHaveTextContent("No rooms");
    expect(heading).toHaveAttribute("aria-keyshortcuts", "Alt+ArrowUp Alt+ArrowDown");
    for (const name of ["Move Engineering", "Rename Engineering", "Delete Engineering"]) expect(within(heading).getByRole("button", { name })).toBeInTheDocument();
    const help = "Drag a room to reorder your community sidebar, or into a section. Click a room to set its permissions.";
    expect(screen.getByText(help)).toBeInTheDocument();
    expect(orderRow("general")).toHaveClass("pl-8");
    expect(orderRow("general")).toHaveAccessibleDescription(`Engineering ${help}`);
    expect(orderRow("Design")).toHaveClass("pl-1");
    expect(orderRow("Design")).toHaveAccessibleDescription(help);
  });

  it("moves a room into a section and out with Alt and an arrow, and a section past another with its rooms, saving them all with Save order", async () => {
    const { onSharedOrderSaved, user } = await showSections();
    altArrow("Design", "ArrowDown");
    expect(rows()).toEqual(["§ Engineering", "Design", "general", "random", "§ Sales"]);
    expect(orderRow("Design")).toHaveFocus();
    expect(orderRow("§ Engineering")).toHaveTextContent("3 rooms");
    altArrow("random", "ArrowDown");
    expect(rows()).toEqual(["§ Engineering", "Design", "general", "§ Sales", "random"]);

    orderRow("§ Engineering").focus();
    altArrow("§ Engineering", "ArrowDown");
    expect(rows()).toEqual(["§ Sales", "random", "§ Engineering", "Design", "general"]);
    expect(orderRow("§ Engineering")).toHaveFocus();
    expect(status()).toHaveTextContent("Unsaved room order. Save to apply it to everyone.");
    // Not past the last section, nor above the rooms in none.
    altArrow("§ Engineering", "ArrowDown");
    altArrow("§ Sales", "ArrowUp");
    expect(rows()).toEqual(["§ Sales", "random", "§ Engineering", "Design", "general"]);

    const saved = {
      sharedOrder: ["random", "secret", "general"],
      sections: [
        { ...sales, roomIds: ["random"] },
        { ...engineering, roomIds: ["secret", "general"] },
      ],
    };
    serve(asAdministrator, { ordered: () => Response.json(saved) });
    await user.click(button("Save order"));
    await waitFor(() => expect(status()).toHaveTextContent("Room order saved for everyone."));
    expect(sent("PUT", /room_order$/)).toEqual([
      [
        "/api/account/room_order",
        {
          roomIds: ["random", "secret", "general"],
          sections: [
            { id: "s2", roomIds: ["random"] },
            { id: "s1", roomIds: ["secret", "general"] },
          ],
        },
      ],
    ]);
    expect(onSharedOrderSaved).toHaveBeenCalledExactlyOnceWith(saved);
    expect(rows()).toEqual(["§ Sales", "random", "§ Engineering", "Design", "general"]);
    expect(button("Save order")).toBeDisabled();
  });

  it("keeps a room moved into a section deleted meanwhile where it's saved, and the sections made meanwhile, last", async () => {
    await showSections();
    altArrow("Design", "ArrowDown");
    act(() => sidebarSays(adasRooms, [], [{ ...sales, roomIds: [] }, { id: "s3", name: "Design work", roomIds: ["secret"] }]));
    expect(rows()).toEqual(["general", "random", "§ Sales", "§ Design work", "Design"]);
  });

  describe("dragged", () => {
    // jsdom lays nothing out, so each row is 52px tall, in the order the list draws them.
    function layOutRows() {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (!this.dataset.roomId) return DOMRect.fromRect({ x: 0, y: -1000, width: 600, height: 3000 });
        return DOMRect.fromRect({ x: 0, y: Array.prototype.indexOf.call(this.parentElement!.children, this) * 52, width: 600, height: 52 });
      });
    }
    const grip = (name: string) => within(orderRow(name)).getByRole("button", { name: `Move ${name.replace("§ ", "")}` });
    const pressGrip = (name: string) =>
      fireEvent.pointerDown(grip(name), { pointerType: "mouse", button: 0, clientX: 20, clientY: orderRows().indexOf(orderRow(name)) * 52 + 26 });
    const dragTo = (clientY: number) => fireEvent.pointerMove(window, { pointerType: "mouse", clientX: 20, clientY });

    it("moves a section by its grip, its rooms folded under it as it goes, past another once it's past that one's middle", async () => {
      await showSections();
      layOutRows();
      pressGrip("§ Engineering");
      expect(status()).toHaveTextContent("Moving Engineering. Release to place, or press Escape to cancel.");
      expect(rows()).toEqual(["Design", "§ Engineering", "§ Sales"]);
      expect(orderRow("§ Engineering")).toHaveClass("bg-hover");
      // Sales is drawn from 104px to 156px.
      dragTo(125);
      expect(rows()).toEqual(["Design", "§ Engineering", "§ Sales"]);
      dragTo(135);
      expect(rows()).toEqual(["Design", "§ Sales", "§ Engineering"]);
      fireEvent.pointerUp(window);
      expect(rows()).toEqual(["Design", "§ Sales", "§ Engineering", "general", "random"]);
      expect(orderRow("§ Engineering")).toHaveFocus();
    });

    it("lets go of a section deleted while its heading is dragged, its rooms left in none", async () => {
      await showSections();
      layOutRows();
      pressGrip("§ Engineering");
      expect(rows()).toEqual(["Design", "§ Engineering", "§ Sales"]);
      // Deleted in another tab, as the sidebar hears.
      act(() => sidebarSays(adasRooms, [], [{ ...sales, roomIds: [] }]));
      expect(rows()).toEqual(["Design", "general", "random", "§ Sales"]);
      dragTo(170);
      fireEvent.pointerUp(window);
      expect(status()).toHaveTextContent("Section move canceled. It was deleted.");
      expect(rows()).toEqual(["Design", "general", "random", "§ Sales"]);
      expect(button("Save order")).toBeDisabled();
    });

    it("drags a room into a section, under its heading, or out of every section, above the first", async () => {
      await showSections();
      layOutRows();
      pressGrip("Design");
      // Past Engineering's heading and general.
      dragTo(2 * 52 + 30);
      fireEvent.pointerUp(window);
      expect(rows()).toEqual(["§ Engineering", "general", "Design", "random", "§ Sales"]);
      pressGrip("random");
      dragTo(10);
      fireEvent.pointerUp(window);
      expect(rows()).toEqual(["random", "§ Engineering", "general", "Design", "§ Sales"]);
    });

    it("drops a room where it's dragged without undoing what others changed meanwhile", async () => {
      await showSections();
      layOutRows();
      pressGrip("Design");
      dragTo(2 * 52 + 30);
      // Someone puts random in Sales from its settings as Design is dragged.
      act(() => sidebarSays(adasRooms, [], [{ ...engineering, roomIds: ["general"] }, { ...sales, roomIds: ["random"] }]));
      fireEvent.pointerUp(window);
      expect(rows()).toEqual(["§ Engineering", "general", "Design", "§ Sales", "random"]);
    });
  });

  it("renames a section in its dialog, saying why a name is refused", async () => {
    const { onSectionsChanged, user } = await showSections();
    serve(asAdministrator, { sectioned: () => Response.json({ error: "There's a section with that name already" }, { status: 409 }) });
    await user.click(within(orderRow("§ Engineering")).getByRole("button", { name: "Rename Engineering" }));
    const dialog = screen.getByRole("dialog", { name: "Rename section" });
    const name = within(dialog).getByRole("textbox", { name: "Section name" });
    expect(name).toHaveValue("Engineering");
    expect(name).toHaveAttribute("maxlength", "100");
    // Nothing to rename until the name changes.
    expect(within(dialog).getByRole("button", { name: "Rename" })).toBeDisabled();
    await user.clear(name);
    await user.type(name, "Sales");
    await user.click(within(dialog).getByRole("button", { name: "Rename" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("There's a section with that name already");
    expect(name).toHaveAttribute("aria-invalid", "true");
    expect(onSectionsChanged).not.toHaveBeenCalled();

    serve(asAdministrator);
    await user.clear(name);
    await user.type(name, "Software engineering");
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Rename" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(sent("PATCH", /sections/)).toEqual([
      ["/api/account/sections/s1", { name: "Sales" }],
      ["/api/account/sections/s1", { name: "Software engineering" }],
    ]);
    expect(onSectionsChanged).toHaveBeenCalledOnce();
  });

  it("deletes a section once that's confirmed, its rooms staying, in none", async () => {
    const { onSectionsChanged, user } = await showSections();
    const confirmed = vi.spyOn(window, "confirm").mockReturnValue(false);
    const remove = () => within(orderRow("§ Engineering")).getByRole("button", { name: "Delete Engineering" });
    await user.click(remove());
    expect(confirmed).toHaveBeenCalledExactlyOnceWith("Are you sure you want to delete this section? Its rooms stay, in no section.");
    expect(sent("DELETE", /sections/)).toEqual([]);

    confirmed.mockReturnValue(true);
    let loaded = () => {};
    onSectionsChanged.mockImplementation(() => new Promise<void>((resolve) => (loaded = resolve)));
    await user.click(remove());
    await waitFor(() => expect(onSectionsChanged).toHaveBeenCalledOnce());
    expect(sent("DELETE", /sections/)).toEqual([["/api/account/sections/s1", undefined]]);
    // Until the sidebar has loaded without it.
    expect(remove()).toBeDisabled();
    act(() => sidebarSays(adasRooms, [], [{ ...sales, roomIds: [] }]));
    await act(async () => loaded());
    expect(rows()).toEqual(["Design", "general", "random", "§ Sales"]);
  });

  it("takes a section deleted elsewhere as deleted", async () => {
    const { onSectionsChanged, onFailed, user } = await showSections();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    serve(asAdministrator, { sectioned: () => Response.json({ error: "Section not found" }, { status: 404 }) });
    await user.click(within(orderRow("§ Sales")).getByRole("button", { name: "Delete Sales" }));
    await waitFor(() => expect(onSectionsChanged).toHaveBeenCalledOnce());
    expect(onFailed).not.toHaveBeenCalled();
  });

  it("makes a section from New section, beside New room, which only administrators have", async () => {
    const { onSectionsChanged, user } = await showSections();
    await user.click(button("New section"));
    const dialog = screen.getByRole("dialog", { name: "New section" });
    const name = within(dialog).getByRole("textbox", { name: "Section name" });
    expect(name).toHaveAttribute("placeholder", "Such as Software engineering");
    expect(within(dialog).getByRole("button", { name: "Create section" })).toBeDisabled();
    await user.type(name, "Design work");
    await user.click(within(dialog).getByRole("button", { name: "Create section" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(sent("POST", /sections$/)).toEqual([["/api/account/sections", { name: "Design work" }]]);
    expect(onSectionsChanged).toHaveBeenCalledOnce();
    cleanup();

    serve(asMember);
    showPage(asLinus);
    expect(await screen.findByText("Community admins manage room order and permissions.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New section" })).not.toBeInTheDocument();
  });
});

/** The names listed under `title`, Admins or Members, or null while the group is left out. */
const namesUnder = (title: "Admins" | "Members") => {
  const group = screen.queryByRole("list", { name: title });
  return group && [...group.children].map((item) => item.querySelector("strong")!.textContent);
};
/** The lists as they read, once the people show: the administrators' names, then the members'. */
const readList = async () => {
  await screen.findByRole("list", { name: "Admins" });
  return [namesUnder("Admins"), namesUnder("Members")];
};
const peopleLists = async () => {
  await screen.findByRole("list", { name: "Admins" });
  return screen.getAllByRole("list", { name: /^(Admins|Members)$/ });
};
const rowOf = async (name: string) => within(await screen.findByRole("region", { name: "Membership" })).getByText(name).closest("li")!;
const crownOf = async (name: string) => within(await rowOf(name)).getByRole("checkbox");
/** The roles the page has asked for, by whom. */
const roleChanges = () =>
  vi
    .mocked(fetch)
    .mock.calls.filter(([input, init]) => init?.method === "PATCH" && String(input).startsWith("/api/account/users/"))
    .map(([input, init]) => [String(input).split("/").at(-1), (JSON.parse(String(init?.body)) as RoleChange).role]);

describe("People list", () => {
  showingSection("membership-settings");

  it("lists everyone but bots by name, administrators under Admins, then the members under Members, after the join link", async () => {
    showPage();
    expect(await readList()).toEqual([
      ["Ada Lovelace", "Grace Hopper"],
      ["linus Torvalds", "Mallory"],
    ]);
    expect(screen.getByRole("heading", { level: 2, name: "Admins" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "Members" })).toBeInTheDocument();
    expect((await joinLink()).compareDocumentPosition(screen.getByRole("list", { name: "Admins" }))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("leaves out a group while nobody's in it", async () => {
    showPage(asAda, [grace, ada]);
    expect(await readList()).toEqual([["Ada Lovelace", "Grace Hopper"], null]);
    expect(screen.queryByRole("heading", { level: 2, name: "Members" })).not.toBeInTheDocument();
  });

  it("shows members the people who are active, with no controls", async () => {
    serve(asMember);
    showPage(asLinus);
    expect(await readList()).toEqual([["Ada Lovelace", "Grace Hopper"], ["linus Torvalds"]]);
    for (const list of await peopleLists()) expect(within(list).queryAllByRole("checkbox")).toEqual([]);
  });

  it("shows administrators who's banned, dimmed under a cancel mark, with no crown", async () => {
    showPage();
    const row = await rowOf("Mallory");
    expect(row.querySelector("img")!.closest("a")).toHaveClass("[&>img]:opacity-50");
    expect(row.querySelector("svg.iconoir-prohibition")).toHaveClass("pointer-events-none");
    expect(within(row).queryByRole("checkbox")).not.toBeInTheDocument();
    expect((await rowOf("linus Torvalds")).querySelector("a")).not.toHaveClass("[&>img]:opacity-50");
  });

  it("gives your own row My settings, which opens your profile, and nobody else's", async () => {
    const { user } = showPage(asLinus);
    const mine = within(await rowOf("linus Torvalds")).getByRole("link", { name: "My settings" });
    expect(within(await rowOf("Grace Hopper")).queryByRole("link", { name: "My settings" })).not.toBeInTheDocument();
    await user.click(mine);
    expect(location.pathname).toBe("/users/me/profile");
  });

  it("shows each person's avatar from the people directory, loaded as it's scrolled to", async () => {
    showPage();
    const avatar = (await rowOf("Grace Hopper")).querySelector("img");
    expect(avatar).toHaveAttribute("src", grace.avatarUrl);
    expect(avatar).toHaveAttribute("loading", "lazy");
  });

  it("loads the people directory again as it shows", async () => {
    const { reloadPeople } = showPage();
    await peopleLists();
    expect(reloadPeople).toHaveBeenCalledOnce();
  });

  it("says why the people didn't load", async () => {
    const callbacks = spies();
    const error = new TypeError("Failed to fetch");
    callbacks.reloadPeople.mockRejectedValueOnce(error);
    showPage(asAda, everyone, callbacks);
    await waitFor(() => expect(callbacks.onFailed).toHaveBeenCalledWith(error));
  });
});

describe("Make or revoke administrators", () => {
  showingSection("membership-settings");

  it("gives administrators a crown on each person's row, pressed for administrators, and their own can't be pressed", async () => {
    showPage();
    expect(await crownOf("Ada Lovelace")).toBeDisabled();
    expect(await crownOf("Ada Lovelace")).toBeChecked();
    expect(await crownOf("Grace Hopper")).toBeEnabled();
    expect(await crownOf("Grace Hopper")).toBeChecked();
    expect(await crownOf("Grace Hopper")).toHaveAccessibleName("Role: Administrator");
    expect(await crownOf("linus Torvalds")).not.toBeChecked();
    expect(await crownOf("linus Torvalds")).toHaveAccessibleName("Role: Member");
  });

  it("makes someone an administrator with their crown, at once, with no notice", async () => {
    const { onPersonChanged, user } = showPage();
    await user.click(await crownOf("linus Torvalds"));
    expect(await crownOf("linus Torvalds")).toBeChecked();
    await waitFor(() => expect(onPersonChanged).toHaveBeenCalledWith({ ...linus, role: "administrator" }));
    expect(roleChanges()).toEqual([["u3", "administrator"]]);
    // Their row joins the administrators.
    expect(await readList()).toEqual([["Ada Lovelace", "Grace Hopper", "linus Torvalds"], ["Mallory"]]);
    expect(await crownOf("linus Torvalds")).toHaveAccessibleName("Role: Administrator");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("makes an administrator a member again", async () => {
    const { onPersonChanged, user } = showPage();
    await user.click(await crownOf("Grace Hopper"));
    await waitFor(() => expect(onPersonChanged).toHaveBeenCalledWith({ ...grace, role: "member" }));
    expect(roleChanges()).toEqual([["u2", "member"]]);
    expect(await readList()).toEqual([["Ada Lovelace"], ["Grace Hopper", "linus Torvalds", "Mallory"]]);
  });

  it("can be pressed from the keyboard, keeping the focus as its row changes group", async () => {
    const { onPersonChanged, user } = showPage();
    (await crownOf("Grace Hopper")).focus();
    // Past Grace's Delete, and linus's avatar, which links to his page.
    await user.tab();
    expect(screen.getByRole("button", { name: "Delete Grace Hopper" })).toHaveFocus();
    await user.tab();
    expect(within(await rowOf("linus Torvalds")).getByRole("link")).toHaveFocus();
    await user.tab();
    expect(await crownOf("linus Torvalds")).toHaveFocus();
    await user.keyboard(" ");
    await waitFor(() => expect(onPersonChanged).toHaveBeenCalledWith({ ...linus, role: "administrator" }));
    expect(namesUnder("Admins")).toContain("linus Torvalds");
    expect(await crownOf("linus Torvalds")).toHaveFocus();

    await user.keyboard(" ");
    await waitFor(() => expect(namesUnder("Members")).toContain("linus Torvalds"));
    expect(await crownOf("linus Torvalds")).toHaveFocus();
  });

  it("can't be pressed again until the change is answered", async () => {
    let answer = (_: Response) => {};
    serve(asAdministrator, { roleChanged: () => new Promise((resolve) => (answer = resolve)) });
    const { user } = showPage();
    const crown = await crownOf("linus Torvalds");
    await user.click(crown);
    await user.click(crown);
    expect(crown).toBeChecked();
    expect(roleChanges()).toEqual([["u3", "administrator"]]);
    answer(Response.json({ user: { ...linus, role: "administrator" } }));
    await waitFor(async () => expect(await readList()).toEqual([["Ada Lovelace", "Grace Hopper", "linus Torvalds"], ["Mallory"]]));
  });

  it("leaves out an answer the workspace socket has overtaken, loading the people again to see who's right", async () => {
    let answer = (_: Response) => {};
    serve(asAdministrator, { roleChanged: () => new Promise((resolve) => (answer = resolve)) });
    const { onPersonChanged, reloadPeople, user } = showPage();
    await user.click(await crownOf("linus Torvalds"));
    // Ada's change comes by the socket before its answer does, and then Grace's, making Linus a member again.
    act(() => socketSays({ ...linus, role: "administrator" }));
    act(() => socketSays({ ...linus, role: "member" }));
    answer(Response.json({ user: { ...linus, role: "administrator" } }));
    await waitFor(async () => expect(await crownOf("linus Torvalds")).not.toBeChecked());
    expect(await readList()).toEqual([
      ["Ada Lovelace", "Grace Hopper"],
      ["linus Torvalds", "Mallory"],
    ]);
    expect(onPersonChanged).not.toHaveBeenCalled();
    expect(reloadPeople).toHaveBeenCalledTimes(2);
  });

  it("doesn't load the people again for an answer the workspace socket has already brought", async () => {
    let answer = (_: Response) => {};
    serve(asAdministrator, { roleChanged: () => new Promise((resolve) => (answer = resolve)) });
    const { onPersonChanged, reloadPeople, user } = showPage();
    await user.click(await crownOf("linus Torvalds"));
    act(() => socketSays({ ...linus, role: "administrator" }));
    answer(Response.json({ user: { ...linus, role: "administrator" } }));
    // Answered after Linus's, a change to Grace shows his answer has been heard.
    serve(asAdministrator);
    await user.click(await crownOf("Grace Hopper"));
    await waitFor(() => expect(onPersonChanged).toHaveBeenCalledWith({ ...grace, role: "member" }));
    expect(onPersonChanged).toHaveBeenCalledOnce();
    expect(reloadPeople).toHaveBeenCalledOnce();
    expect(await crownOf("linus Torvalds")).toBeChecked();
  });

  it("says why a change was refused, and puts the crown back", async () => {
    serve(asAdministrator, { roleChanged: () => Response.json({ error: "Only administrators can change people's roles" }, { status: 403 }) });
    const { onFailed, onPersonChanged, user } = showPage();
    await user.click(await crownOf("linus Torvalds"));
    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(expect.objectContaining({ status: 403 })));
    expect(await crownOf("linus Torvalds")).not.toBeChecked();
    expect(onPersonChanged).not.toHaveBeenCalled();
  });

  it("loads the settings again once the person looking is made an administrator, or a member again", async () => {
    serve(asMember);
    const { rerender } = showPage(asLinus);
    expect(await readList()).toEqual([["Ada Lovelace", "Grace Hopper"], ["linus Torvalds"]]);

    serve(asAdministrator);
    rerender({ ...asLinus, administrator: true });
    expect(await screen.findByRole("button", { name: "Regenerate join link" })).toBeInTheDocument();
    expect(await crownOf("linus Torvalds")).toBeDisabled();
    expect((await readList()).flat()).toContain("Mallory");
  });
});

const deleteOf = async (name: string) => within(await rowOf(name)).queryByRole("button", { name: `Delete ${name}` });
/** Whom the page has asked to remove. */
const removals = () =>
  vi
    .mocked(fetch)
    .mock.calls.filter(([, init]) => init?.method === "DELETE")
    .map(([input]) => String(input).split("/").at(-1));
const confirmed = (answer: boolean) => vi.spyOn(window, "confirm").mockReturnValue(answer);

describe("Remove someone from the workspace", () => {
  showingSection("membership-settings");

  it("gives administrators Delete on each active person's row but their own, white on red, named for them", async () => {
    showPage();
    const remove = await deleteOf("Grace Hopper");
    expect(remove).toBeEnabled();
    expect(remove!.querySelector("svg")).toHaveClass("iconoir-minus");
    expect(remove).toHaveClass("bg-negative-button", "text-white");
    expect(await deleteOf("linus Torvalds")).toBeInTheDocument();
    expect(await deleteOf("Ada Lovelace")).toBeNull();
    expect(await deleteOf("Mallory")).toBeNull();
    // After the crown.
    expect((await crownOf("linus Torvalds")).closest("label")!.nextElementSibling).toBe(await deleteOf("linus Torvalds"));
  });

  it("gives members none", async () => {
    serve(asMember);
    showPage(asLinus);
    for (const list of await peopleLists()) expect(within(list).queryAllByRole("button")).toEqual([]);
  });

  it("removes someone once you confirm, with no notice, and they leave the list", async () => {
    const confirm = confirmed(true);
    const { onPersonChanged, user } = showPage();
    await user.click((await deleteOf("linus Torvalds"))!);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(CONFIRM_REMOVE);
    await waitFor(() => expect(onPersonChanged).toHaveBeenCalledWith({ ...linus, status: "deactivated" }));
    expect(removals()).toEqual(["u3"]);
    expect(await readList()).toEqual([["Ada Lovelace", "Grace Hopper"], ["Mallory"]]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("removes nobody unless you confirm", async () => {
    confirmed(false);
    const { user } = showPage();
    await user.click((await deleteOf("linus Torvalds"))!);
    expect(removals()).toEqual([]);
    expect((await readList()).flat()).toContain("linus Torvalds");
  });

  it("can't be pressed again until the removal is answered", async () => {
    confirmed(true);
    let answer = (_: Response) => {};
    serve(asAdministrator, { removed: () => new Promise((resolve) => (answer = resolve)) });
    const { user } = showPage();
    const remove = (await deleteOf("linus Torvalds"))!;
    await user.click(remove);
    expect(remove).toBeDisabled();
    await user.click(remove);
    expect(removals()).toEqual(["u3"]);
    answer(Response.json({ user: { ...linus, status: "deactivated" } }));
    await waitFor(async () => expect((await readList()).flat()).not.toContain("linus Torvalds"));
  });

  it("needs no answer the workspace socket has already brought", async () => {
    confirmed(true);
    let answer = (_: Response) => {};
    serve(asAdministrator, { removed: () => new Promise((resolve) => (answer = resolve)) });
    const { onPersonChanged, reloadPeople, user } = showPage();
    await user.click((await deleteOf("linus Torvalds"))!);
    act(() => socketSays({ ...linus, status: "deactivated" }));
    expect((await readList()).flat()).not.toContain("linus Torvalds");
    answer(Response.json({ user: { ...linus, status: "deactivated" } }));
    // Answered after Linus's, Grace's removal shows his answer has been heard.
    serve(asAdministrator);
    await user.click((await deleteOf("Grace Hopper"))!);
    await waitFor(() => expect(onPersonChanged).toHaveBeenCalledWith({ ...grace, status: "deactivated" }));
    expect(onPersonChanged).toHaveBeenCalledOnce();
    expect(reloadPeople).toHaveBeenCalledOnce();
  });

  it("says why a removal was refused, keeping them listed, to be tried again", async () => {
    confirmed(true);
    serve(asAdministrator, { removed: () => Response.json({ error: "Only administrators can remove people" }, { status: 403 }) });
    const { onFailed, onPersonChanged, user } = showPage();
    await user.click((await deleteOf("linus Torvalds"))!);
    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(expect.objectContaining({ status: 403 })));
    expect(await deleteOf("linus Torvalds")).toBeEnabled();
    expect((await readList()).flat()).toContain("linus Torvalds");
    expect(onPersonChanged).not.toHaveBeenCalled();
  });
});

describe("Single sign-on", () => {
  showingSection("membership-settings");
  const PROVIDER: SsoSettings = {
    source: "saved",
    issuer: "https://example.zitadel.cloud",
    clientId: "290871046598765432",
    name: "Acme",
    scopes: [],
    groupsClaim: "groups",
    allowedGroups: [],
    linksVerifiedEmails: false,
  };
  const withSso: WorkspaceSettings = { ...asAdministrator, sso: PROVIDER };
  const withAccount = (settings: WorkspaceSettings, changes: Partial<Account>): WorkspaceSettings => ({ ...settings, account: { ...settings.account, ...changes } });
  const way = (name: string) => screen.findByRole("switch", { name });
  const SSO_ONLY_OVERRIDES = "Off while SSO only is on.";

  it("opens Set up single sign-on as it's turned on before a provider is set up, then turns it on once that's saved", async () => {
    serve(asAdministrator);
    const { onAccountChanged, user } = showPage();
    await user.click(await way("Single sign-on"));
    const setup = await screen.findByRole("dialog", { name: "Set up single sign-on" });
    expect(saved()).toEqual([]);
    await user.type(within(setup).getByLabelText("Issuer URL"), PROVIDER.issuer);
    await user.type(within(setup).getByLabelText("Client ID"), PROVIDER.clientId);
    await user.type(within(setup).getByLabelText("Client Secret"), "s3cr3t");
    await user.click(within(setup).getByRole("button", { name: "Save" }));
    await user.click(await screen.findByRole("button", { name: "Done" }));
    await waitFor(() => expect(onAccountChanged).toHaveBeenLastCalledWith({ ...asAdministrator.account, ssoJoin: true }));
    expect(saved()).toEqual([{ settings: { ssoJoin: true } }]);
    expect(await way("Single sign-on")).toHaveAccessibleDescription(/^People sign in at https:\/\/example\.zitadel\.cloud using the Sign in with SSO button/);
    expect(await way("SSO only")).not.toBeChecked();
  });

  it("turns nothing on when Set up single sign-on is closed without saving", async () => {
    serve(asAdministrator);
    const { user } = showPage();
    await user.click(await way("Single sign-on"));
    await user.click(within(await screen.findByRole("dialog", { name: "Set up single sign-on" })).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(await way("Single sign-on")).not.toBeChecked();
    expect(saved()).toEqual([]);
  });

  it("turns SSO only on once you confirm, greying out the ways it turns off", async () => {
    serve(withAccount(withSso, { ssoJoin: true }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { user } = showPage();
    await user.click(await way("SSO only"));
    expect(confirm).toHaveBeenCalledWith(CONFIRM_SSO_ONLY);
    await waitFor(() => expect(saved()).toEqual([{ settings: { ssoSignIn: true } }]));
    for (const name of ["Open", "Join link", "Email domain"]) {
      expect(await way(name)).toBeDisabled();
      expect(await way(name)).toHaveAccessibleDescription(SSO_ONLY_OVERRIDES);
    }
    // Memberful can be the other only way in, so it stays, but off: alone, it would let nobody in.
    expect(await way("Memberful")).toBeEnabled();
    expect(await way("Memberful")).not.toBeChecked();
  });

  it("shows Memberful off while SSO only is on, though it's on, since it lets nobody in unless it's members only too", async () => {
    serve(withAccount({ ...withSso, memberfulSite: "https://example.memberful.com" }, { ssoJoin: true, ssoSignIn: true, memberfulJoin: true }));
    showPage();
    expect(await way("Memberful")).not.toBeChecked();
    expect(screen.queryByRole("switch", { name: "Members only" })).not.toBeInTheDocument();
  });

  it("turns Members only on, without asking, as Memberful is turned on while SSO only is on, so that either lets people in", async () => {
    serve(withAccount({ ...withSso, memberfulSite: "https://example.memberful.com" }, { ssoJoin: true, ssoSignIn: true }));
    const confirm = vi.spyOn(window, "confirm");
    const { user } = showPage();
    await user.click(await way("Memberful"));
    await waitFor(() => expect(saved()).toEqual([{ settings: { memberfulSignIn: true } }]));
    expect(confirm).not.toHaveBeenCalled();
    expect(await way("Memberful")).toBeChecked();
    expect(screen.queryByRole("switch", { name: "Members only" })).not.toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "SSO only" })).not.toBeInTheDocument();
    expect(await way("Join link")).toHaveAccessibleDescription("Off while Memberful and single sign-on are the only ways in.");
  });

  it("says single sign-on is off for everyone while Memberful is members only and SSO only isn't on", async () => {
    serve(withAccount({ ...withSso, memberfulSite: "https://example.memberful.com" }, { ssoJoin: true, memberfulJoin: true, memberfulSignIn: true }));
    showPage();
    expect(await way("Single sign-on")).not.toBeChecked();
    expect(await way("Single sign-on")).toHaveAccessibleDescription(/^Off while Memberful is members only, even for people who joined with it\./);
  });

  it("warns, as SSO only is turned on, that it turns Memberful off too while Memberful isn't members only", async () => {
    serve(withAccount({ ...withSso, memberfulSite: "https://example.memberful.com" }, { ssoJoin: true, memberfulJoin: true }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { user } = showPage();
    await user.click(await way("SSO only"));
    expect(confirm).toHaveBeenCalledWith(`${CONFIRM_SSO_ONLY}${CLOSES_MEMBERFUL}`);
    expect(saved()).toEqual([]);
  });

  it("turns Memberful off with Members only while both are the only ways in, leaving single sign-on the only one", async () => {
    serve(withAccount({ ...withSso, memberfulSite: "https://example.memberful.com" }, { ssoJoin: true, ssoSignIn: true, memberfulJoin: true, memberfulSignIn: true }));
    const { user } = showPage();
    await user.click(await way("Memberful"));
    await waitFor(() => expect(saved()).toEqual([{ settings: { memberfulJoin: false } }]));
    expect(await way("SSO only")).toBeChecked();
  });

  it("waits for Memberful's move to be saved before it can be moved back while SSO only is on, since on and off save different settings", async () => {
    let answer = (_: Response) => {};
    const both = { ssoJoin: true, ssoSignIn: true, memberfulJoin: true, memberfulSignIn: true };
    serve(withAccount({ ...withSso, memberfulSite: "https://example.memberful.com" }, both), { saved: () => new Promise((resolve) => (answer = resolve)) });
    const { user } = showPage();
    const memberful = await way("Memberful");
    await user.click(memberful);
    expect(memberful).not.toBeChecked();
    expect(memberful).toBeDisabled();
    // Were it moved back now, turning Members only on could be saved before turning Memberful off.
    await user.click(memberful);
    expect(saved()).toEqual([{ settings: { memberfulJoin: false } }]);

    await act(async () => answer(Response.json({ account: { ...withSso.account, ...both, memberfulJoin: false, memberfulSignIn: false } })));
    expect(memberful).toBeEnabled();
    await user.click(memberful);
    expect(memberful).toBeChecked();
    expect(saved()).toEqual([{ settings: { memberfulJoin: false } }, { settings: { memberfulSignIn: true } }]);
  });

  it("waits for SSO only's move to be saved before Memberful's switch turns Members only on beside it, which asks nothing only because SSO only is on", async () => {
    let answer = (_: Response) => {};
    const ways = { ssoJoin: true, memberfulJoin: true };
    serve(withAccount({ ...withSso, memberfulSite: "https://example.memberful.com" }, ways), { saved: () => new Promise((resolve) => (answer = resolve)) });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { user } = showPage();
    await user.click(await way("SSO only"));
    const memberful = await way("Memberful");
    expect(memberful).not.toBeChecked();
    expect(memberful).toBeDisabled();
    // Were SSO only refused, Members only alone would close single sign-on without asking.
    await user.click(memberful);
    expect(saved()).toEqual([{ settings: { ssoSignIn: true } }]);

    await act(async () => answer(Response.json({ account: { ...withSso.account, ...ways, ssoSignIn: true } })));
    expect(memberful).toBeEnabled();
    await user.click(memberful);
    expect(saved()).toEqual([{ settings: { ssoSignIn: true } }, { settings: { memberfulSignIn: true } }]);
    expect(confirm).toHaveBeenCalledOnce();
  });

  it("warns, as SSO only is turned on, that it closes Memberful to the members who joined with it, though Memberful lets nobody new join", async () => {
    serve(withAccount({ ...withSso, memberfulSite: "https://example.memberful.com" }, { ssoJoin: true }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { user } = showPage();
    await user.click(await way("SSO only"));
    expect(confirm).toHaveBeenCalledWith(`${CONFIRM_SSO_ONLY}${CLOSES_MEMBERFUL}`);
    expect(saved()).toEqual([]);
  });

  it("says that turning either off while both are the only ways in lets nobody in with it, not even those who joined with it", async () => {
    serve(withAccount({ ...withSso, memberfulSite: "https://example.memberful.com" }, { ssoJoin: true, ssoSignIn: true, memberfulJoin: true, memberfulSignIn: true }));
    showPage();
    expect(await way("Memberful")).toHaveAccessibleDescription(
      "Members of https://example.memberful.com join and sign in with their Memberful account. Turned off, it lets nobody in while SSO only is on, not even those who joined with it.",
    );
    expect(await way("Single sign-on")).toHaveAccessibleDescription(
      "People sign in at https://example.zitadel.cloud using the Sign in with Acme button. When this is off, nobody signs in with it while Memberful is members only, not even those who joined with it.",
    );
    expect(screen.getByRole("region", { name: "Memberful" })).toHaveTextContent("Nobody else can join but the people you invite, and only they and administrators sign in with a password.");
  });

  it("hears of the provider set up in another tab as single sign-on is turned on there, rather than saying none is set up", async () => {
    showPage();
    const on = await way("Single sign-on");
    const loads = () => vi.mocked(fetch).mock.calls.filter(([input, init]) => `${init?.method ?? "GET"} ${String(input)}` === "GET /api/account").length;
    expect(loads()).toBe(1);

    serve(withSso);
    act(() => workspaceSays({ ...asAdministrator.account, ssoJoin: true }));
    expect(on).toBeChecked();
    await waitFor(() => expect(on).toHaveAccessibleDescription(/^People sign in at https:\/\/example\.zitadel\.cloud using the Sign in with Acme button\./));
    expect(screen.getByRole("button", { name: "Change settings" })).toBeInTheDocument();
    expect(loads()).toBe(2);
    expect(saved()).toEqual([]);
  });

  it("is set aside while Open lets anyone join, as Memberful is", async () => {
    serve(withAccount(withSso, { openSignUp: true }));
    showPage();
    expect(await way("Single sign-on")).toBeDisabled();
    expect(await way("Single sign-on")).toHaveAccessibleDescription("Set aside while Open lets anyone join.");
  });

  it("moves SSO only back, saying why, when the server refuses it", async () => {
    serve(withAccount(withSso, { ssoJoin: true }), { saved: () => Response.json({ error: OPEN_WITH_SSO }, { status: 422 }) });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { onFailed, user } = showPage();
    const ssoOnly = await way("SSO only");
    await user.click(ssoOnly);
    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(expect.objectContaining({ status: 422, message: OPEN_WITH_SSO })));
    expect(ssoOnly).not.toBeChecked();
  });

  it("removes the provider once you confirm, which turns single sign-on off", async () => {
    serve(withAccount(withSso, { ssoJoin: true }));
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { user } = showPage();
    await user.click(await screen.findByRole("button", { name: "Remove" }));
    expect(window.confirm).toHaveBeenCalledWith(CONFIRM_FORGET_SSO);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Change settings" })).not.toBeInTheDocument());
  });
});

describe("Memberful memberships", () => {
  showingSection("membership-settings");
  const SITE = "https://example.memberful.com";
  // The deployment's secrets, which can lack what hearing Memberful's webhooks takes, as Set up Memberful's keys can't.
  const withKeys: WorkspaceSettings = { ...asAdministrator, memberfulSite: SITE, memberfulKeys: "secret" };
  const webhookSteps = () => screen.queryByRole("list", { name: "Steps to sign out members whose membership lapses" });
  const lapsed = listed("u7", "Sam Lapsed", "member", "suspended");

  it("has Set up Memberful ask for the webhook that says when a membership lapses, with Ember's address for it", async () => {
    const { user } = showPage();
    await user.click(await screen.findByRole("switch", { name: "Memberful" }));
    const [, , webhook] = within(await screen.findByRole("list", { name: "Steps to set up Memberful" })).getAllByRole("listitem");
    expect(webhook).toHaveTextContent(`paste this as the Endpoint URL:${location.origin}/webhooks/memberful`);
    expect(webhook).toHaveTextContent("Select every event under Member, Order, Subscription, and Plan.");
    expect(within(webhook!).getByRole("textbox", { name: "Secret key" })).toBeInTheDocument();
    expect(within(webhook!).getByRole("button", { name: "Copy the Endpoint URL" })).toBeInTheDocument();
    expect(webhookSteps()).not.toBeInTheDocument();
  });

  it("gives administrators the steps to hear Memberful's webhooks once it's on, until the deployment has their secrets", async () => {
    serve(withKeys);
    const { user } = showPage();
    const on = await screen.findByRole("switch", { name: "Memberful" });
    expect(on).toHaveAccessibleDescription(expect.not.stringContaining("signed out"));
    expect(webhookSteps()).not.toBeInTheDocument();
    await user.click(on);
    const steps = webhookSteps()!;
    expect(within(steps).getAllByRole("listitem")).toHaveLength(2);
    expect(steps).toHaveTextContent(`paste ${location.origin}/webhooks/memberful as the Endpoint URL`);
    expect(steps).toHaveTextContent("Give this Worker two more secrets: the webhook's secret key as MEMBERFUL_WEBHOOK_SECRET, and the custom app's API Key as MEMBERFUL_API_KEY.");
    expect(within(steps).getByRole("link", { name: "Open the Cloudflare dashboard" })).toHaveAttribute("target", "_blank");
    expect(screen.getByText(/stays signed in where they are/)).toBeInTheDocument();
  });

  it("says a member whose membership lapses is signed out once the deployment hears Memberful's webhooks, and where they come", async () => {
    serve({ ...withKeys, memberfulWebhooks: true, account: { ...withKeys.account, memberfulJoin: true } });
    showPage();
    const on = await screen.findByRole("switch", { name: "Memberful" });
    expect(on).toHaveAccessibleDescription(expect.stringMatching(/ A member whose membership lapses is signed out until it's renewed\.$/));
    expect(webhookSteps()).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Memberful" })).toHaveTextContent(
      `and its webhook to ${location.origin}/webhooks/memberful. If Ember's address changes, change both there too.`,
    );
  });

  it("shows administrators who's suspended for their membership's lapsing, dimmed and said to be so, with Delete but no crown", async () => {
    showPage(asAda, [...everyone, lapsed]);
    expect(await readList()).toEqual([
      ["Ada Lovelace", "Grace Hopper"],
      ["linus Torvalds", "Mallory", "Sam Lapsed"],
    ]);
    const row = await rowOf("Sam Lapsed");
    expect(row).toHaveTextContent("Membership lapsed");
    expect(row.querySelector("a")).toHaveClass("[&>img]:opacity-50");
    expect(row.querySelector("svg.iconoir-prohibition")).toBeNull();
    expect(within(row).queryByRole("checkbox")).not.toBeInTheDocument();
    expect(await deleteOf("Sam Lapsed")).toBeEnabled();
  });

  it("doesn't show members who's suspended", async () => {
    serve(asMember);
    showPage(asLinus, [...everyone, lapsed]);
    expect(await readList()).toEqual([["Ada Lovelace", "Grace Hopper"], ["linus Torvalds"]]);
  });
});

describe("Avatars open people's pages", () => {
  showingSection("membership-settings");

  it("links each person's avatar to their page, titled with their name and bio, a banned person's too, and goes there in place", async () => {
    const { user } = showPage(asAda, [ada, { ...grace, bio: "Wrote the first compiler" }, mallory]);
    const link = within(await rowOf("Grace Hopper")).getByRole("link");
    expect(link).toHaveAttribute("href", "/users/u2");
    expect(link).toHaveAttribute("title", "Grace Hopper – Wrote the first compiler");
    expect(within(await rowOf("Mallory")).getByRole("link", { name: "Mallory" })).toHaveAttribute("href", "/users/u4");
    await user.click(link);
    expect(location.pathname).toBe("/users/u2");
  });
});
