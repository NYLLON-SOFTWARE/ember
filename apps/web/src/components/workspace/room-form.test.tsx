import { MAX_ROOM_NAME_LENGTH, ROOM_TOPIC_MAX, TRANSLATIONS, type User } from "@ember/protocol";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps, ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { AccountContext } from "@/hooks/use-account";
import { AccessSwitch, CheckMark, HUDDLE_ENDS, HUDDLES_ALLOWED, HUDDLES_NOT_ALLOWED, RoomForm } from "./room-form";

const people = (count: number): User[] => Array.from({ length: count }, (_, i) => ({ id: `u${i}`, name: `Person ${i}` }));
const grace = { id: "grace", name: "Grace Hopper" };

function renderForm(props: Partial<ComponentProps<typeof RoomForm<User>>> = {}, wrapper?: (props: { children: ReactNode }) => ReactNode) {
  const onSave = vi.fn();
  render(
    <RoomForm
      canAdminister
      name="Design"
      onNameChange={vi.fn()}
      icon={null}
      onIconChange={vi.fn()}
      everyone={null}
      groups={[people(3)]}
      mark={() => <CheckMark />}
      saving={false}
      onSave={onSave}
      {...props}
    />,
    { wrapper },
  );
  return { onSave, user: userEvent.setup() };
}

/** The names listed, in order, not counting the avatars' initials. */
const names = () => screen.queryAllByRole("listitem").map((row) => row.querySelector("strong")!.textContent);

describe("Create an open room", () => {
  it("asks for the room's name, focused, and saves with Enter", async () => {
    const onNameChange = vi.fn();
    const { onSave, user } = renderForm({ onNameChange });
    const name = screen.getByRole("textbox", { name: "Room name" });
    expect(name).toHaveValue("Design");
    expect(name).toHaveFocus();
    expect(name).toBeRequired();
    expect(name).toHaveAttribute("placeholder", "Name the room");
    expect(name).toHaveAttribute("maxlength", String(MAX_ROOM_NAME_LENGTH));
    await user.type(name, "s");
    expect(onNameChange).toHaveBeenLastCalledWith("Designs");
    await user.keyboard("{Enter}");
    expect(onSave).toHaveBeenCalledOnce();
  });

  it("lists the people with what follows each name", () => {
    renderForm({ mark: (person) => person.id === "u1" && <span>marked</span> });
    expect(names()).toEqual(["Person 0", "Person 1", "Person 2"]);
    expect(screen.getByText("marked").closest("li")).toHaveTextContent("Person 1");
  });

  it("has a switch on the Everyone row when it can flip, named for what it would do", async () => {
    const onFlip = vi.fn();
    const { user } = renderForm({ everyone: { on: true, onFlip } });
    expect(names()[0]).toBe("Everyone");
    const everyone = screen.getByRole("switch", { name: "Give only some access to this room" });
    expect(everyone).toBeChecked();
    await user.click(everyone);
    expect(onFlip).toHaveBeenCalledOnce();
  });

  it("leaves the switch off the Everyone row when it can't flip", () => {
    renderForm({ everyone: { on: true } });
    expect(names()[0]).toBe("Everyone");
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  });

  it("disables Save and every switch while saving", () => {
    renderForm({ saving: true, everyone: { on: false, onFlip: vi.fn() }, mark: (person) => <AccessSwitch person={person} checked onCheckedChange={vi.fn()} /> });
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.getAllByRole("switch")).toHaveLength(4);
    for (const toggle of screen.getAllByRole("switch")) expect(toggle).toBeDisabled();
  });
});

describe("Create a private room", () => {
  it("names the Everyone switch for opening the room when it's off", () => {
    renderForm({ everyone: { on: false, onFlip: vi.fn() } });
    expect(screen.getByRole("switch", { name: "Give everyone access to this room" })).not.toBeChecked();
  });

  it("lists each group by itself, with a line between", () => {
    renderForm({ groups: [[grace], [], people(2)] });
    expect(names()).toEqual(["Grace Hopper", "Person 0", "Person 1"]);
    // One line between the two groups that have anyone in them.
    expect(screen.getByRole("list").querySelectorAll(":scope > hr")).toHaveLength(1);
  });
});

describe("Room icon picker", () => {
  it("shows the room's icon after its name, to choose another", () => {
    renderForm({ icon: "coffee" });
    const name = screen.getByRole("textbox", { name: "Room name" });
    const picker = screen.getByRole("button", { name: "Choose room icon" });
    expect(name.compareDocumentPosition(picker) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(picker).toHaveTextContent("Break Room");
    expect(picker).toBeEnabled();
  });

  it("holds the icon while saving", () => {
    renderForm({ icon: "coffee", saving: true });
    expect(screen.getByRole("button", { name: "Choose room icon" })).toBeDisabled();
  });

  it("shows no icon to people who can't change the room", () => {
    renderForm({ icon: "coffee", canAdminister: false });
    expect(screen.queryByRole("button", { name: "Choose room icon" })).not.toBeInTheDocument();
    expect(screen.queryByText("Room icon")).not.toBeInTheDocument();
  });
});

describe("Room settings page", () => {
  it("shows people who can't change the room its name as a heading, with no Save", () => {
    renderForm({ canAdminister: false, mark: () => null });
    expect(screen.getByRole("heading", { level: 2, name: "Design" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
  });

  it("filters a list of more than 20 people, by any part of their names whatever its case, once typing stops", async () => {
    const { user } = renderForm({ groups: [[grace], people(20)] });
    const filter = screen.getByRole("searchbox");
    expect(filter).toHaveAttribute("placeholder", "Filter…");
    await user.type(filter, "HOP");
    // Not yet: the filter waits for typing to stop.
    expect(names()).toHaveLength(21);
    await waitFor(() => expect(names()).toEqual(["Grace Hopper"]));
    await user.clear(filter);
    await waitFor(() => expect(names()).toHaveLength(21));
  });

  it("has no filter for 20 people or fewer", () => {
    renderForm({ groups: [people(20)] });
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  });

  it("doesn't save the form from the filter", async () => {
    const { onSave, user } = renderForm({ groups: [people(21)] });
    await user.type(screen.getByRole("searchbox"), "Person{Enter}");
    expect(onSave).not.toHaveBeenCalled();
    expect(within(screen.getByRole("list")).getByRole("searchbox")).toBeInTheDocument();
  });
});

describe("Allow huddles in a room", () => {
  const huddlesSwitch = () => screen.getByRole("switch", { name: "Allow huddles in this room" });

  it("has no Huddles row unless it's given one", () => {
    renderForm({ huddles: null });
    expect(names()).toEqual(["Person 0", "Person 1", "Person 2"]);
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(screen.queryByText(HUDDLES_ALLOWED)).not.toBeInTheDocument();
  });

  it("has a Huddles row under the people, whose switch is on while the room allows them, described by what its members can do", async () => {
    const onChange = vi.fn();
    const { user } = renderForm({ huddles: { allowed: true, onChange } });
    expect(names()).toEqual(["Person 0", "Person 1", "Person 2", "Huddles"]);
    expect(huddlesSwitch()).toBeChecked();
    expect(huddlesSwitch()).toHaveAccessibleDescription(HUDDLES_ALLOWED);
    await user.click(huddlesSwitch());
    expect(onChange).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("says nobody can huddle there once the switch is off, which turns back on", async () => {
    const onChange = vi.fn();
    const { user } = renderForm({ huddles: { allowed: false, onChange } });
    expect(huddlesSwitch()).not.toBeChecked();
    expect(huddlesSwitch()).toHaveAccessibleDescription(HUDDLES_NOT_ALLOWED);
    await user.click(huddlesSwitch());
    expect(onChange).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("says that saving ends the huddle going on in the room, once the switch is off and not before", () => {
    renderForm({ huddles: { allowed: true, onChange: vi.fn(), live: true } });
    expect(huddlesSwitch()).toHaveAccessibleDescription(HUDDLES_ALLOWED);
    cleanup();
    renderForm({ huddles: { allowed: false, onChange: vi.fn(), live: true } });
    expect(huddlesSwitch()).toHaveAccessibleDescription(`${HUDDLES_NOT_ALLOWED} ${HUDDLE_ENDS}`);
  });

  it("only says that the room has no huddles, with no switch, when it's given none to change it with", () => {
    renderForm({ canAdminister: false, mark: () => null, huddles: { allowed: false } });
    expect(names()).toEqual(["Person 0", "Person 1", "Person 2", "Huddles"]);
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(screen.getByText(HUDDLES_NOT_ALLOWED)).toBeInTheDocument();
  });

  it("disables the Huddles switch while saving", () => {
    renderForm({ saving: true, huddles: { allowed: true, onChange: vi.fn() } });
    expect(huddlesSwitch()).toBeDisabled();
  });
});

describe("Room topic", () => {
  it("asks for a topic whoever can change the room can edit", async () => {
    const onChange = vi.fn();
    const { user } = renderForm({ topic: { value: "Ship it", onChange } });
    const topic = screen.getByRole("textbox", { name: "Topic" });
    expect(topic).toHaveValue("Ship it");
    expect(topic).toHaveAttribute("placeholder", "What this room is about");
    expect(topic).toHaveAttribute("maxlength", String(ROOM_TOPIC_MAX));
    await user.type(topic, "!");
    expect(onChange).toHaveBeenLastCalledWith("Ship it!");
  });

  it("shows the topic as text, with nothing to change it, when there's no way to change it", () => {
    renderForm({ canAdminister: false, mark: () => null, topic: { value: "Ship the redesign" } });
    expect(screen.getByText("Topic")).toBeInTheDocument();
    expect(screen.getByText("Ship the redesign")).toHaveClass("text-muted-foreground");
    expect(screen.queryByRole("textbox", { name: "Topic" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
  });

  it("shows nothing of a topic when there is none and no way to change it", () => {
    renderForm({ canAdminister: false, mark: () => null, topic: { value: "" } });
    expect(screen.queryByText("Topic")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("has none on a new room, which starts without one", () => {
    renderForm();
    expect(screen.queryByRole("textbox", { name: "Topic" })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Room name" })).toBeInTheDocument();
  });
});

describe("Translation buttons", () => {
  it("has a translation button by the room's name once an administrator shows them", () => {
    renderForm({}, ({ children }) => <AccountContext value={{ name: "Ember", tagline: "", hideTranslationButtons: false, customStyles: "", restrictRoomCreation: false, restrictChannelMentions: false, restrictEveryoneMention: false, warnBeforeNotifying: true, joinMessages: true, logo: null, customDomain: null, joinLink: true, openSignUp: false, memberfulJoin: false, memberfulSignIn: false, ssoJoin: false, ssoSignIn: false, emailDomainSignUp: false, emailDomains: [], navigationIcons: {}, huddles: false, huddleCameras: true, huddleScreens: true, huddleVideo: "hd", theme: "ember" }}>{children}</AccountContext>);
    expect(screen.getByText("Translate")).toBeInTheDocument();
    expect(screen.getByText(TRANSLATIONS.room_name[0][1])).toBeInTheDocument();
  });
});

describe("Avatars open people's pages", () => {
  it("links each person's avatar to their page, titled with their name, loading as it's scrolled to", () => {
    renderForm();
    const links = screen.getAllByRole("link");
    expect(links.map((link) => [link.getAttribute("href"), link.getAttribute("title")])).toEqual([
      ["/users/u0", "Person 0"],
      ["/users/u1", "Person 1"],
      ["/users/u2", "Person 2"],
    ]);
    expect(links[0]!.querySelector("img")).toHaveAttribute("loading", "lazy");
  });
});
