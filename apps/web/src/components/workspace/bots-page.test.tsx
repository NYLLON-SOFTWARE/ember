import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, Bot, Bots, DirectoryUser, RoomIconName, RoomId, SidebarRoom, UserId } from "@ember/protocol";
import { FlashProvider } from "@/components/flash";
import { Sheet } from "@/components/ui/sheet";
import { AccountContext } from "@/hooks/use-account";
import { PeopleContext, type People } from "@/hooks/use-directory";
import { BotsPage, NO_ROOMS } from "./bots-page";

const account: Account = { name: "Analytical Engines", tagline: "", hideTranslationButtons: true, customStyles: "", restrictRoomCreation: false, restrictChannelMentions: false, restrictEveryoneMention: false, warnBeforeNotifying: true, joinMessages: true, logo: null, customDomain: null, joinLink: true, openSignUp: false, memberfulJoin: false, memberfulSignIn: false, ssoJoin: false, ssoSignIn: false, emailDomainSignUp: false, emailDomains: [], navigationIcons: {}, huddles: false, huddleCameras: true, huddleScreens: true, huddleVideo: "hd", theme: "ember" };

const BUILD_BOT: Bot = {
  id: "0mgk3x2a9b4c5e",
  name: "Build Bot",
  bio: null,
  role: "bot",
  status: "active",
  avatarUrl: "/users/b0t/avatar?v=1",
  key: "0mgk3x2a9b4c5e-Ab3dEf5hiJ7k",
  rooms: [
    { id: "0mgk3x2a9b4c5a", name: "general" },
    { id: "0mgk3x2a9b4c5b", name: "random" },
  ],
};
const DEPLOY_BOT: Bot = { ...BUILD_BOT, id: "0mgk3x2a9b4c5f", name: "Deploy Bot", avatarUrl: "/users/d3p/avatar?v=1", key: "0mgk3x2a9b4c5f-Zy9xWv7uTs5r", rooms: [] };
const UPTIME_BOT: Bot = { ...BUILD_BOT, id: "0mgk3x2a9b4c5g", name: "Uptime", avatarUrl: "/users/up7/avatar?v=1", key: "0mgk3x2a9b4c5g-Qp8oNm6lKj4h", rooms: [BUILD_BOT.rooms[1]!] };

/** A shared room in the sidebar, with `icon`. */
const inSidebar = ({ id, name }: { id: string; name: string }, icon: RoomIconName | null = null): SidebarRoom => ({
  id: id as RoomId,
  kind: "open",
  name,
  icon,
  unread: false,
  involvement: "mentions",
});

/** The administrator's sidebar: general, with the default `#`, and random, with a rocket. */
const SIDEBAR = [inSidebar(BUILD_BOT.rooms[0]!), inSidebar(BUILD_BOT.rooms[1]!, "rocket")];

/** Answers loading the bots as the server does for an administrator, or as `loaded` says. */
function serve(loaded = () => Response.json({ bots: [BUILD_BOT, DEPLOY_BOT] } satisfies Bots)) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = `${init?.method ?? "GET"} ${String(input)}`;
    if (request === "GET /api/account/bots") return loaded();
    throw new Error(`Unexpected request for ${request}`);
  });
}

/** Shows the page, with `rooms` in the sidebar, whose people directory `showPeople` changes. */
function showPage(shown = account, rooms: SidebarRoom[] | null = SIDEBAR) {
  const onFailed = vi.fn();
  history.replaceState(null, "", "/account/bots");
  const page = (people: People) => (
    <AccountContext value={shown}>
      <PeopleContext value={people}>
        <FlashProvider workspace>
          <Sheet>
            <BotsPage rooms={rooms} onFailed={onFailed} />
          </Sheet>
        </FlashProvider>
      </PeopleContext>
    </AccountContext>
  );
  const { rerender } = render(page(new Map()));
  return { onFailed, showPeople: (people: People) => rerender(page(people)) };
}

/** A bot as the people directory lists it. */
const listedAs = ({ id, name, bio, role, status, avatarUrl }: Bot, changes: Partial<DirectoryUser> = {}): [UserId, DirectoryUser] => [id, { id, name, bio, role, status, avatarUrl, ...changes }];

/** Each bot the page lists, once they've loaded: the list's own items, and not its bots' rooms. */
async function listed(count: number): Promise<HTMLElement[]> {
  const bots = () => [...(screen.queryByRole("list", { name: "Chat bots" })?.children ?? [])] as HTMLElement[];
  await waitFor(() => expect(bots()).toHaveLength(count));
  return bots();
}

/** Opens the bot named `name`, which `bot` lists, to its rooms, then each room, answering the groups of their commands, in order. */
async function openRooms(bot: HTMLElement, name: string): Promise<HTMLElement[]> {
  await userEvent.click(within(bot).getByRole("button", { name }));
  for (const room of within(within(bot).getByRole("list")).getAllByRole("button")) await userEvent.click(room);
  return within(bot).getAllByRole("group");
}

/** Gives the browser a clipboard until the test ends. */
function stubClipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
}

beforeEach(() => {
  serve();
});

afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "clipboard");
});

describe("Chat bots page", () => {
  it("is the Chat bots page, saying what bots do, with Add a chat bot, and Go Back to workspace settings", () => {
    showPage();
    expect(document.title).toBe("Chat bots");
    expect(screen.getByRole("heading", { level: 1, name: "Chat bots" })).toBeInTheDocument();
    expect(
      screen.getByText(
        "Chat bots let other apps and services post in your rooms, and reply when people talk to them. " +
          "Each room a bot is in has its own addresses: curl commands for posting a message or a file, and a URL that takes a Slack incoming webhook's payload. " +
          "Give a bot a webhook URL, and Ember sends it every message that @mentions it or is sent to it in a DM, then posts whatever it answers within 30 seconds.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Add a chat bot" })).toHaveAttribute("href", "/account/bots/new");
    expect(screen.getByRole("link", { name: "Go Back" })).toHaveAttribute("href", "/account/edit");
  });

  it("lists each bot as the server does, with its avatar linking to its page, its name, how many rooms it's in and which, and a link to its settings", async () => {
    showPage();
    const panel = screen.getByRole("heading", { level: 1 }).closest("section")!;
    expect(panel).toHaveAttribute("aria-busy", "true");
    const [build, deploy] = await listed(2);
    expect(panel).toHaveAttribute("aria-busy", "false");

    expect(within(build!).getByText("Build Bot").tagName).toBe("STRONG");
    expect(within(build!).getByText("In 2 rooms: general, random")).toBeInTheDocument();
    expect(within(deploy!).getByText(NO_ROOMS)).toBeInTheDocument();
    const avatar = within(build!).getByTitle("Build Bot");
    expect(avatar).toHaveAttribute("href", `/users/${BUILD_BOT.id}`);
    // The bot's own avatar, as the people directory may not list a bot just added.
    expect(avatar.querySelector("img")).toHaveAttribute("src", BUILD_BOT.avatarUrl);
    expect(within(build!).getByRole("link", { name: "Edit Build Bot" })).toHaveAttribute("href", `/account/bots/${BUILD_BOT.id}/edit`);
    expect(within(deploy!).getByRole("link", { name: "Edit Deploy Bot" })).toHaveAttribute("href", `/account/bots/${DEPLOY_BOT.id}/edit`);
  });

  it("folds each bot away until it's clicked, opening it to its rooms, and each room to its commands, until they're clicked again", async () => {
    showPage();
    const [build, deploy] = await listed(2);
    expect(screen.queryAllByRole("textbox")).toEqual([]);

    const bot = within(build!).getByRole("button", { name: "Build Bot", description: "In 2 rooms: general, random" });
    expect(bot).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(bot);
    expect(bot).toHaveAttribute("aria-expanded", "true");
    const rooms = within(build!).getByRole("list", { name: "Rooms for Build Bot" });
    expect(bot).toHaveAttribute("aria-controls", rooms.id);
    const [general, random] = within(rooms).getAllByRole("button");
    expect(general).toHaveAccessibleName("general");
    expect(random).toHaveAccessibleName("random");
    expect([general, random].map((room) => room!.getAttribute("aria-expanded"))).toEqual(["false", "false"]);
    // Until a room's opened, it has no commands.
    expect(screen.queryAllByRole("textbox")).toEqual([]);

    await userEvent.click(random!);
    expect(random).toHaveAttribute("aria-expanded", "true");
    expect(random).toHaveAttribute("aria-controls", within(rooms).getByRole("group", { name: "random" }).id);
    expect(within(rooms).getAllByRole("group")).toHaveLength(1);
    await userEvent.click(random!);
    expect(within(rooms).queryAllByRole("group")).toEqual([]);

    await userEvent.click(bot);
    expect(bot).toHaveAttribute("aria-expanded", "false");
    expect(within(build!).queryByRole("list")).not.toBeInTheDocument();
    // A bot in no rooms has nothing to open.
    expect(within(deploy!).queryByRole("button")).not.toBeInTheDocument();
  });

  it("opens a bot's only room with it", async () => {
    serve(() => Response.json({ bots: [UPTIME_BOT] } satisfies Bots));
    showPage();
    const [uptime] = await listed(1);
    await userEvent.click(within(uptime!).getByRole("button", { name: "Uptime" }));
    expect(within(uptime!).getByRole("button", { name: "random" })).toHaveAttribute("aria-expanded", "true");
    expect(within(uptime!).getByRole("group", { name: "random" })).toContainElement(within(uptime!).getByRole("textbox", { name: "Post a message" }));
  });

  it("shows each of a bot's rooms with its icon from the sidebar, or # for one without, or one the sidebar doesn't have", async () => {
    serve(() => Response.json({ bots: [{ ...BUILD_BOT, rooms: [...BUILD_BOT.rooms, { id: "0mgk3x2a9b4c5c", name: "Leadership" }] }] } satisfies Bots));
    showPage();
    const [build] = await listed(1);
    await userEvent.click(within(build!).getByRole("button", { name: "Build Bot" }));
    const icons = within(within(build!).getByRole("list", { name: "Rooms for Build Bot" }))
      .getAllByRole("button")
      .map((room) => {
        const icon = room.querySelector("[aria-hidden]")!;
        return [room.textContent, icon.querySelector("[data-icon]")?.getAttribute("data-icon") ?? icon.textContent];
      });
    expect(icons).toEqual([
      ["#general", "#"],
      ["random", "rocket"],
      ["#Leadership", "#"],
    ]);
  });

  it("names each of a room's addresses, saying what it's for, where it posts and as whom", async () => {
    showPage();
    const [build] = await listed(2);
    const [general] = await openRooms(build!, "Build Bot");
    expect(within(general!).getByRole("textbox", { name: "Post a message" })).toHaveAccessibleDescription(
      "Send text to #general as Build Bot from a script or terminal. Swap Hello! for your words.",
    );
    expect(within(general!).getByRole("textbox", { name: "Post a file" })).toHaveAccessibleDescription(
      "Drop a screenshot, log or report into #general. Swap /path/to/file for yours.",
    );
    expect(within(general!).getByRole("textbox", { name: "Slack-compatible webhook" })).toHaveAccessibleDescription(
      "Paste this wherever a tool asks for a Slack webhook URL, and it posts to #general instead.",
    );
    // What to change before running a command shows as code.
    expect([...general!.querySelectorAll("code")].map((code) => code.textContent)).toEqual(["Hello!", "/path/to/file"]);
  });

  it("gives the commands that post to each of a bot's rooms as it, at the bot's address there on this host", async () => {
    showPage();
    const [build] = await listed(2);
    const rooms = await openRooms(build!, "Build Bot");
    expect(rooms.map((room) => room.getAttribute("aria-label"))).toEqual(["general", "random"]);

    for (const [room, { id }] of [
      [rooms[0]!, BUILD_BOT.rooms[0]!],
      [rooms[1]!, BUILD_BOT.rooms[1]!],
    ] as const) {
      const url = `http://localhost:3000/rooms/${id}/${BUILD_BOT.key}/messages`;
      const message = within(room).getByRole("textbox", { name: "Post a message" });
      expect(message).toHaveValue(`curl -d 'Hello!' ${url}`);
      expect(message).toHaveAttribute("readonly");
      const attachment = within(room).getByRole("textbox", { name: "Post a file" });
      expect(attachment).toHaveValue(`curl -F "attachment=@/path/to/file" ${url}`);
      expect(attachment).toHaveAttribute("readonly");
    }
  });

  it("copies each command with the button beside it", async () => {
    showPage();
    const [build] = await listed(2);
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    const [general] = await openRooms(build!, "Build Bot");
    await userEvent.click(within(general!).getByRole("button", { name: "Copy message command" }));
    await userEvent.click(within(general!).getByRole("button", { name: "Copy attachment command" }));
    const url = `http://localhost:3000/rooms/${BUILD_BOT.rooms[0]!.id}/${BUILD_BOT.key}/messages`;
    expect(writeText.mock.calls).toEqual([[`curl -d 'Hello!' ${url}`], [`curl -F "attachment=@/path/to/file" ${url}`]]);
  });

  it("follows a rename elsewhere, keeping the bots in order, and drops a bot deleted elsewhere, as the people directory hears of them", async () => {
    const { showPeople } = showPage();
    await listed(2);
    const names = () => [...screen.getByRole("list", { name: "Chat bots" }).children].map((bot) => bot.querySelector("strong")?.textContent);

    showPeople(new Map([listedAs(BUILD_BOT, { name: "Zulu Bot" }), listedAs(DEPLOY_BOT)]));
    await waitFor(() => expect(names()).toEqual(["Deploy Bot", "Zulu Bot"]));

    showPeople(new Map([listedAs(BUILD_BOT, { name: "Zulu Bot" }), listedAs(DEPLOY_BOT, { status: "deactivated" })]));
    const [build] = await listed(1);
    expect(within(build!).getByText("Zulu Bot").tagName).toBe("STRONG");
    expect(within(build!).getByRole("link", { name: "Edit Zulu Bot" })).toHaveAttribute("href", `/account/bots/${BUILD_BOT.id}/edit`);
  });

  it("lists nothing while there are no bots", async () => {
    serve(() => Response.json({ bots: [] } satisfies Bots));
    showPage();
    const panel = screen.getByRole("heading", { level: 1 }).closest("section")!;
    await waitFor(() => expect(panel).toHaveAttribute("aria-busy", "false"));
    expect(screen.queryAllByRole("listitem")).toEqual([]);
  });

  it("sends anyone but an administrator to workspace settings, saying why", async () => {
    serve(() => Response.json({ error: "Only administrators can manage bots" }, { status: 403 }));
    const { onFailed } = showPage();
    expect(await screen.findByRole("alert")).toHaveTextContent("Only administrators can manage bots");
    expect(location.pathname).toBe("/account/edit");
    expect(onFailed).not.toHaveBeenCalled();
  });

  it("says why the bots didn't load", async () => {
    serve(() => Response.json({ error: "Something went wrong" }, { status: 500 }));
    const { onFailed } = showPage();
    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(expect.objectContaining({ status: 500 })));
    expect(location.pathname).toBe("/account/bots");
  });
});

describe("Slack-compatible webhooks", () => {
  it("gives each of a bot's rooms its Slack-compatible webhook URL, on this host, with a button that copies it", async () => {
    showPage();
    const [build] = await listed(2);
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    const rooms = await openRooms(build!, "Build Bot");
    for (const [room, { id }] of [
      [rooms[0]!, BUILD_BOT.rooms[0]!],
      [rooms[1]!, BUILD_BOT.rooms[1]!],
    ] as const) {
      const webhook = within(room).getByRole("textbox", { name: "Slack-compatible webhook" });
      expect(webhook).toHaveValue(`http://localhost:3000/rooms/${id}/${BUILD_BOT.key}/slack`);
      expect(webhook).toHaveAttribute("readonly");
    }
    await userEvent.click(within(rooms[1]!).getByRole("button", { name: "Copy Slack-compatible webhook URL" }));
    expect(writeText.mock.calls).toEqual([[`http://localhost:3000/rooms/${BUILD_BOT.rooms[1]!.id}/${BUILD_BOT.key}/slack`]]);
  });
});

describe("Translation buttons", () => {
  it("has a translation button for Chat bots once an administrator shows them, giving the page's name and first sentence", () => {
    showPage({ ...account, hideTranslationButtons: false });
    expect(screen.getByText("Translate")).toBeInTheDocument();
    expect(screen.getByText("Chat bots. Chat bots let other apps and services post in your rooms, and reply when people talk to them.")).toBeInTheDocument();
  });

  it("has none while they're hidden", () => {
    showPage();
    expect(screen.queryByText("Translate")).not.toBeInTheDocument();
  });
});
