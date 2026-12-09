import { avatarSvg, directRoomName, MAX_ID_LENGTH, PREVIEW_TEXT_LENGTH, type Directory, type Message, type MessagePreview, type RoomId } from "@ember/protocol";
import { beforeEach, describe, expect, it } from "vitest";
import { api, connect, createRoom, direct, freshDeploy, post, roomSql, settle, signIn, type Client, type Session } from "./support";

// A pasted link to a message is quoted for whoever can open its room, read when they look, so an edit or a
// deletion shows the next time and a private room's words never leave it. Missing and hidden answer alike.

beforeEach(freshDeploy);

/** Signs in as each of `names`, in turn. */
async function people<Names extends string[]>(...names: Names): Promise<{ [K in keyof Names]: Session }> {
  const sessions: Session[] = [];
  for (const name of names) sessions.push(await signIn(name));
  return sessions as { [K in keyof Names]: Session };
}

/** Has `session`'s person write `body` in room `roomId`, answering the message. */
async function written(session: Session, roomId: RoomId, body: string): Promise<Message> {
  const client = await connect(roomId, session);
  const message = await post(client, body);
  client.close();
  return message;
}

/** Has `client` reply `body` to `parentId`, answering the reply. */
async function reply(client: Client, parentId: string, body: string): Promise<Message> {
  const clientMessageId = crypto.randomUUID();
  client.send({ type: "message.create", clientMessageId, body, parentId });
  for (;;) {
    const { message } = await client.next("message.created");
    if (message.clientMessageId === clientMessageId) return message;
  }
}

/** Asks for the quote of message `messageId` in room `roomId` as `session`. */
const quote = (session: Session, roomId: RoomId, messageId: string) =>
  api(`/api/rooms/${encodeURIComponent(roomId)}/messages/${encodeURIComponent(messageId)}`, { headers: { Cookie: session.cookie } });

/** The quote, which isn't cached: it belongs to this reader and changes when the message does. */
async function readQuote(session: Session, roomId: RoomId, messageId: string): Promise<MessagePreview> {
  const response = await quote(session, roomId, messageId);
  expect(response.status, await response.clone().text()).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return (await response.json()) as MessagePreview;
}

/** What a refused quote answers, to compare a hidden room with a missing message. */
async function refused(session: Session, roomId: string, messageId: string): Promise<{ status: number; cache: string | null; body: string }> {
  const response = await quote(session, roomId, messageId);
  return { status: response.status, cache: response.headers.get("Cache-Control"), body: await response.text() };
}

/** `userId`'s avatar as the people directory gives it to `session`. */
async function avatarOf(session: Session, userId: string): Promise<string> {
  const response = await api("/api/users", { headers: { Cookie: session.cookie } });
  expect(response.status).toBe(200);
  const { users } = (await response.json()) as Directory;
  const avatarUrl = users.find((user) => user.id === userId)?.avatarUrl;
  expect(avatarUrl).toMatch(/^\/users\/[^/]+\/avatar\?v=\d{14}$/);
  return avatarUrl!;
}

/** Everyone in a DM, by id, as the Workspace reads them for a quote. */
const byId = (...members: Session[]) => members.map((member) => member.user).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

describe("A pasted message link", () => {
  it("quotes the message for someone in its room: who wrote it, their avatar, the room, when and what it says", async () => {
    const ada = await signIn("Ada");
    const room = await createRoom("Otter Pond", { as: ada });
    const message = await written(ada, room.id, "<p>Still here</p>");
    const grace = await signIn("Grace");

    expect(await readQuote(grace, room.id, message.id)).toEqual({
      author: ada.user,
      avatarUrl: await avatarOf(grace, ada.user.id),
      roomName: "#Otter Pond",
      createdAt: message.createdAt,
      text: "Still here",
    });
  });

  it("quotes the plain text, keeping the first 500 characters", async () => {
    const ada = await signIn("Ada");
    const room = await createRoom("Pond", { as: ada });
    const rich = await written(ada, room.id, "<p>Hello <strong>there</strong></p>");
    expect((await readQuote(ada, room.id, rich.id)).text).toBe("Hello there");

    const exact = "é".repeat(PREVIEW_TEXT_LENGTH);
    const kept = await written(ada, room.id, `<p>${exact}</p>`);
    expect((await readQuote(ada, room.id, kept.id)).text).toBe(exact);
    const cut = await written(ada, room.id, `<p>${exact}!</p>`);
    expect((await readQuote(ada, room.id, cut.id)).text).toBe(exact);
  });

  it("shows an edit the next time it's read, and nothing once the message is deleted", async () => {
    const ada = await signIn("Ada");
    const room = await createRoom("Pond", { as: ada });
    const client = await connect(room.id, ada);
    const message = await post(client, "<p>First draft</p>");
    expect((await readQuote(ada, room.id, message.id)).text).toBe("First draft");

    client.send({ type: "message.update", messageId: message.id, body: "<p>Second draft</p>" });
    expect((await client.next("message.updated")).message.plainText).toBe("Second draft");
    expect((await readQuote(ada, room.id, message.id)).text).toBe("Second draft");

    client.send({ type: "message.delete", messageId: message.id });
    await settle(client);
    const missing = await refused(ada, room.id, message.id);
    expect(missing).toEqual({ status: 404, cache: "no-store", body: JSON.stringify({ error: "Not found" }) });
  });

  it("names the room as it is when the quote is read", async () => {
    const ada = await signIn("Ada");
    const room = await createRoom("Pond", { as: ada });
    const message = await written(ada, room.id, "<p>Hello</p>");
    const renamed = await api(`/api/rooms/${room.id}`, { method: "PATCH", headers: { Cookie: ada.cookie }, body: JSON.stringify({ name: "Renamed" }) });
    expect(renamed.status, await renamed.clone().text()).toBe(200);
    expect((await readQuote(ada, room.id, message.id)).roomName).toBe("#Renamed");
  });

  it("answers 404 the same way for a missing message and for a private room or DM the reader isn't in", async () => {
    const [ada, grace, linus] = await people("Ada", "Grace", "Linus");
    const open = await createRoom("Pond", { as: ada });
    const posted = await written(ada, open.id, "<p>Public</p>");
    const missing = await refused(ada, open.id, "missing-message");

    const closed = await createRoom("Secret", { closedTo: [ada.user.id, grace.user.id], as: ada });
    const secret = await written(ada, closed.id, "<p>secret words</p>");
    expect(await readQuote(grace, closed.id, secret.id)).toMatchObject({ author: ada.user, roomName: "#Secret", text: "secret words" });
    const outsider = await refused(linus, closed.id, secret.id);
    expect(outsider).toEqual(missing);
    expect(outsider.body).not.toContain("secret words");

    const conversation = await direct(ada, grace);
    const whispered = await written(ada, conversation.id, "<p>Just us</p>");
    expect((await readQuote(ada, conversation.id, whispered.id)).roomName).toBe("Grace");
    expect((await readQuote(grace, conversation.id, whispered.id)).roomName).toBe("Ada");
    expect(await refused(linus, conversation.id, whispered.id)).toEqual(missing);

    const group = await direct(ada, grace, linus);
    const note = await written(ada, group.id, "<p>All three</p>");
    expect((await readQuote(ada, group.id, note.id)).roomName).toBe(directRoomName({ members: byId(ada, grace, linus) }, ada.user.id));

    const own = await direct(ada);
    const aside = await written(ada, own.id, "<p>Note to self</p>");
    expect((await readQuote(ada, own.id, aside.id)).roomName).toBe("Ada");
  });

  it("quotes a reply with the message it replies to, and drops a parent deleted while replies remain", async () => {
    const ada = await signIn("Ada");
    const room = await createRoom("Pond", { as: ada });
    const client = await connect(room.id, ada);
    const parent = await post(client, "<p>The question</p>");
    const answered = await reply(client, parent.id, "<p>The answer</p>");
    expect(await readQuote(ada, room.id, answered.id)).toMatchObject({ text: "The answer", threadParentId: parent.id });

    client.send({ type: "message.delete", messageId: parent.id });
    await settle(client);
    expect(await refused(ada, room.id, parent.id)).toEqual({ status: 404, cache: "no-store", body: JSON.stringify({ error: "Not found" }) });
    expect(await readQuote(ada, room.id, answered.id)).toMatchObject({ text: "The answer", threadParentId: parent.id });
    client.close();
  });

  it("asks a signed-out reader to sign in, and hides a bad id the same way as a room they can't see", async () => {
    const ada = await signIn("Ada");
    const room = await createRoom("Pond", { as: ada });
    const message = await written(ada, room.id, "<p>Hello</p>");
    const missing = await refused(ada, room.id, "missing-message");

    const signedOut = await api(`/api/rooms/${room.id}/messages/${message.id}`);
    expect(signedOut.status).toBe(401);
    expect(await signedOut.json()).toEqual({ error: "Not signed in" });
    const garbage = await api("/api/rooms/!!!/messages/m1");
    expect(garbage.status).toBe(401);
    expect(await garbage.json()).toEqual({ error: "Not signed in" });

    expect(await refused(ada, "!!!", message.id)).toEqual(missing);
    expect(await refused(ada, "no-such-room", message.id)).toEqual(missing);
    expect(await refused(ada, room.id, "a".repeat(MAX_ID_LENGTH + 1))).toEqual(missing);
    // A broken escape names no message. It isn't encoded again, which would make it a real character.
    const malformed = await api(`/api/rooms/${room.id}/messages/%E0%A4%A`, { headers: { Cookie: ada.cookie } });
    expect({ status: malformed.status, cache: malformed.headers.get("Cache-Control"), body: await malformed.text() }).toEqual(missing);
  });

  it("quotes nothing for someone who left, or after the room is deleted", async () => {
    const [ada, grace] = await people("Ada", "Grace");
    const room = await createRoom("Secret", { closedTo: [ada.user.id, grace.user.id], as: ada });
    const message = await written(ada, room.id, "<p>Hello</p>");
    const left = await api(`/api/rooms/${room.id}/membership`, { method: "DELETE", headers: { Cookie: grace.cookie } });
    expect(left.status, await left.clone().text()).toBe(204);
    expect((await refused(grace, room.id, message.id)).status).toBe(404);
    expect((await readQuote(ada, room.id, message.id)).text).toBe("Hello");

    const removed = await api(`/api/rooms/${room.id}`, { method: "DELETE", headers: { Cookie: ada.cookie } });
    expect(removed.status, await removed.clone().text()).toBe(204);
    expect(await refused(ada, room.id, message.id)).toEqual({ status: 404, cache: "no-store", body: JSON.stringify({ error: "Not found" }) });
  });

  it("draws initials for an author the directory no longer lists", async () => {
    const ada = await signIn("Ada");
    const room = await createRoom("Pond", { as: ada });
    const message = await written(ada, room.id, "<p>Hello</p>");
    await roomSql(room.id, "UPDATE messages SET creator_id = ?, creator_name = ? WHERE id = ?", "gone-user", "Gone", message.id);
    const preview = await readQuote(ada, room.id, message.id);
    expect(preview.author).toEqual({ id: "gone-user", name: "Gone" });
    expect(preview.avatarUrl).toBe(`data:image/svg+xml,${encodeURIComponent(avatarSvg("gone-user", "Gone"))}`);
  });
});
