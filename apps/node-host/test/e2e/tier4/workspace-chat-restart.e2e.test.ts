import { afterEach, describe, expect, it } from "vitest";
import {
  connectRoom,
  createDirect,
  createRoom,
  htmlParagraph,
  joinWorkspace,
  signInWithPassword,
  type E2eMessage,
  type E2eRoom,
  type E2eUser,
} from "../helpers/ember-fixtures.ts";
import { createServerTracker } from "../helpers/server.ts";

describe("Tier 4 Scenario 1: Full Workspace Setup & Multi-User Realtime Chat Across Cold Server Restart", () => {
  const tracker = createServerTracker();

  afterEach(async () => {
    await tracker.cleanupAll();
  });

  it("T4-1: cold boot, password-gated setup, join link, live multi-user WS chat/edits/boosts/threads/pagination, and cold server restart", async () => {
    const server = await tracker.startServer({
      persistent: true,
      fileStore: "disk",
      env: {
        EMBER_SETUP_PASSWORD: "setup-secret-42",
        EMBER_SETUP_TOKEN: undefined,
      },
    });

    // 1. Cold boot & pre-setup health / bootstrap / first_run checks.
    const anon = server.createClient();

    const upHtml = await anon.get("/up");
    expect(upHtml.status).toBe(200);
    expect(upHtml.headers.get("content-type") ?? "").toContain("text/html");
    expect(upHtml.headers.get("x-version")).toBeNull();
    expect(await upHtml.text()).toContain("background-color: green");

    const upJson = await anon.json<{ status: string; timestamp: string }>("/up.json", {
      expectedStatus: 200,
    });
    expect(upJson.data.status).toBe("up");
    expect(upJson.data.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const healthUnauth = await anon.json<{ ok: boolean; storage?: string }>("/api/health", {
      expectedStatus: 200,
    });
    expect(healthUnauth.data).toEqual({ ok: true });

    const bootPending = await anon.json<{
      setup: string;
      setupAccess: string;
      user: E2eUser | null;
    }>("/api/bootstrap", { expectedStatus: 200 });
    expect(bootPending.data.setup).toBe("pending");
    expect(bootPending.data.setupAccess).toBe("password");
    expect(bootPending.data.user).toBeNull();

    const badCheck = await anon.post("/api/first_run/check", {
      headers: { Authorization: "Bearer wrong-secret" },
    });
    expect(badCheck.status).toBe(403);
    await badCheck.body?.cancel();

    const goodCheck = await anon.post("/api/first_run/check", {
      headers: { Authorization: "Bearer setup-secret-42" },
    });
    expect(goodCheck.status).toBe(204);
    await goodCheck.body?.cancel();

    // 2. Admin setup (real PasswordHasher scrypt) & member onboarding.
    const adaClient = server.createClient();
    const firstRun = await adaClient.json<{ user: E2eUser; room: E2eRoom }>("/api/first_run", {
      method: "POST",
      headers: {
        Authorization: "Bearer setup-secret-42",
        "CF-Connecting-IP": "198.51.100.1",
      },
      json: {
        name: "Ada Lovelace",
        emailAddress: "ada@example.com",
        password: "correct horse battery",
      },
      expectedStatus: 201,
    });
    const adaUser = firstRun.data.user;
    const generalRoom = firstRun.data.room;
    expect(adaClient.getCookie("session_token")).toBeTruthy();

    // Repeat first_run must return 409.
    const repeatSetup = await server.createClient().post("/api/first_run", {
      headers: { Authorization: "Bearer setup-secret-42" },
      json: {
        name: "Duplicate Admin",
        emailAddress: "dup@example.com",
        password: "duplicate password",
      },
    });
    expect(repeatSetup.status).toBe(409);
    await repeatSetup.body?.cancel();

    const healthAdmin = await adaClient.json<{
      ok: boolean;
      storage: string;
      files: { on: boolean };
      push: { on: boolean };
    }>("/api/health", { expectedStatus: 200 });
    expect(healthAdmin.data.ok).toBe(true);
    expect(healthAdmin.data.storage).toBe("d1");
    expect(healthAdmin.data.files.on).toBe(true);
    expect(healthAdmin.data.push.on).toBe(false);

    const account = await adaClient.json<{ joinCode: string | null }>("/api/account", {
      expectedStatus: 200,
    });
    expect(account.data.joinCode).toBeTruthy();
    const joinCode = account.data.joinCode!;

    const bobJoined = await joinWorkspace(
      server,
      joinCode,
      {
        name: "Bob Martin",
        emailAddress: "bob@example.com",
        password: "another strong pass",
      },
      { "CF-Connecting-IP": "198.51.100.2" },
    );
    const bobUser = bobJoined.user;

    // Bob signs out and signs back in with email + password.
    const signOutRes = await bobJoined.client.delete("/api/session");
    expect(signOutRes.status).toBe(204);
    await signOutRes.body?.cancel();

    const bobReauthed = await signInWithPassword(
      server,
      { emailAddress: "bob@example.com", password: "another strong pass" },
      { "CF-Connecting-IP": "198.51.100.2" },
    );
    const bobClient = bobReauthed.client;
    expect(bobReauthed.user.id).toBe(bobUser.id);

    // 3. Room creation & multi-user live TCP WebSocket chat.
    const engineering = await createRoom(adaClient, { name: "engineering", kind: "open" });
    const dm = await createDirect(adaClient, [bobUser.id]);

    const adaEng = await connectRoom(server, adaClient, engineering.id);
    expect(adaEng.opening["type"]).toBe("welcome");

    const bobEng = await connectRoom(server, bobClient, engineering.id);
    expect(bobEng.opening["type"]).toBe("welcome");
    const bobPresent = bobEng.opening["present"] as E2eUser[];
    expect(bobPresent.map((u) => u.id)).toEqual(expect.arrayContaining([adaUser.id, bobUser.id]));

    const joinedNotice = await adaEng.ws.nextJson<{ type: "presence.joined"; user: E2eUser }>(
      (m) =>
        m["type"] === "presence.joined" &&
        (m["user"] as Record<string, unknown> | undefined)?.["id"] === bobUser.id,
    );
    expect(joinedNotice.user.id).toBe(bobUser.id);

    // Heartbeat auto-response ping/pong.
    adaEng.ws.sendRaw('{"type":"ping"}');
    expect((await adaEng.ws.nextType("pong"))["type"]).toBe("pong");

    // Typing indicator broadcast.
    adaEng.ws.sendJson({ type: "typing.start" });
    const typingFrame = await bobEng.ws.nextJson<{
      type: "typing";
      user: E2eUser;
      typing: boolean;
    }>((m) => m["type"] === "typing" && m["typing"] === true);
    expect(typingFrame.user.id).toBe(adaUser.id);

    // Ada posts 3 messages -> Bob observes all 3 with monotonically increasing seq.
    const createdMsgs: E2eMessage[] = [];
    const bobSeqs: number[] = [];
    for (const [idx, text] of [
      "Launch note alpha",
      "Launch note beta",
      "Launch note gamma",
    ].entries()) {
      const msg = await adaEng.postMessage(htmlParagraph(text), {
        clientMessageId: `eng-msg-${idx + 1}`,
      });
      createdMsgs.push(msg);
      const bobReceived = await bobEng.ws.nextJson<{
        type: "message.created";
        message: E2eMessage;
        seq: number;
      }>(
        (m) =>
          m["type"] === "message.created" &&
          (m["message"] as Record<string, unknown> | undefined)?.["id"] === msg.id,
      );
      bobSeqs.push(bobReceived.seq);
    }
    expect(bobSeqs[0]!).toBeLessThan(bobSeqs[1]!);
    expect(bobSeqs[1]!).toBeLessThan(bobSeqs[2]!);
    const [msg1, msg2, msg3] = createdMsgs as [E2eMessage, E2eMessage, E2eMessage];

    // Ada edits message #1 -> Bob sees message.updated with editedAt !== null.
    adaEng.ws.sendJson({
      type: "message.update",
      messageId: msg1.id,
      body: htmlParagraph("Edited launch note"),
    });
    const bobEdited = await bobEng.ws.nextJson<{
      type: "message.updated";
      message: E2eMessage;
    }>(
      (m) =>
        m["type"] === "message.updated" &&
        (m["message"] as Record<string, unknown> | undefined)?.["id"] === msg1.id,
    );
    expect(bobEdited.message.body).toContain("Edited launch note");
    expect(bobEdited.message.editedAt).not.toBeNull();

    // Bob boosts message #1 -> Ada receives boost.created.
    bobEng.ws.sendJson({ type: "boost.create", messageId: msg1.id, content: "🎉" });
    const adaBoost = await adaEng.ws.nextJson<{
      type: "boost.created";
      boost: { content: string; messageId: string };
    }>((m) => m["type"] === "boost.created");
    expect(adaBoost.boost.content).toBe("🎉");

    // Bob replies in message #1's thread (with alsoSend: true) -> Ada receives reply & opens thread.
    const threadReply = await bobEng.postMessage(htmlParagraph("Thread reply from Bob"), {
      clientMessageId: "eng-thread-reply-1",
      parentId: msg1.id,
      alsoSend: true,
    });
    const adaReply = await adaEng.ws.nextJson<{
      type: "message.created";
      message: E2eMessage;
      seq: number;
    }>(
      (m) =>
        m["type"] === "message.created" &&
        (m["message"] as Record<string, unknown> | undefined)?.["id"] === threadReply.id,
    );
    expect(adaReply.message.parentId).toBe(msg1.id);
    expect(adaReply.message["alsoSent"]).toBe(true);

    adaEng.ws.sendJson({ type: "thread.open", parentId: msg1.id });
    const threadOpened = await adaEng.ws.nextJson<{
      type: "thread.opened";
      parentId: string;
      messages: E2eMessage[];
    }>((m) => m["type"] === "thread.opened" && m["parentId"] === msg1.id);
    expect(threadOpened.messages).toHaveLength(1);
    expect(threadOpened.messages[0]!.id).toBe(threadReply.id);

    // Pagination: history.before msg3 with limit 1 -> [msg2], hasMore: true.
    adaEng.ws.sendJson({ type: "history.before", before: msg3.id, limit: 1 });
    const historyPage = await adaEng.ws.nextJson<{
      type: "history";
      before: string;
      messages: E2eMessage[];
      hasMore: boolean;
    }>((m) => m["type"] === "history" && m["before"] === msg3.id);
    expect(historyPage.messages).toHaveLength(1);
    expect(historyPage.messages[0]!.id).toBe(msg2.id);
    expect(historyPage.hasMore).toBe(true);

    // 4. Full server shutdown & cold restart against the EXACT same file: DBs & disk FileStore.
    await server.restart();

    // Existing cookies remain valid across cold restart without re-login.
    const adaMeAfter = await adaClient.json<{ user: E2eUser }>("/api/me", { expectedStatus: 200 });
    expect(adaMeAfter.data.user.id).toBe(adaUser.id);
    const bobMeAfter = await bobClient.json<{ user: E2eUser }>("/api/me", { expectedStatus: 200 });
    expect(bobMeAfter.data.user.id).toBe(bobUser.id);

    const bootAfter = await adaClient.json<{ setup: string; user: E2eUser | null }>(
      "/api/bootstrap",
      { expectedStatus: 200 },
    );
    expect(bootAfter.data.setup).toBe("complete");
    expect(bootAfter.data.user?.id).toBe(adaUser.id);

    const sidebarAfter = await adaClient.json<{ rooms: E2eRoom[] }>("/api/sidebar", {
      expectedStatus: 200,
    });
    const sidebarIds = sidebarAfter.data.rooms.map((r) => r.id);
    expect(sidebarIds).toEqual(expect.arrayContaining([generalRoom.id, engineering.id, dm.id]));

    // Reconnect Ada & Bob to engineering via real TCP ws and verify full persisted state.
    const adaEngAfter = await connectRoom(server, adaClient, engineering.id);
    expect(adaEngAfter.opening["type"]).toBe("welcome");
    const restoredMessages = adaEngAfter.opening["messages"] as Array<
      E2eMessage & {
        boosts?: Array<{ content: string }>;
        thread?: { count: number };
      }
    >;
    const restoredIds = restoredMessages.map((m) => m.id);
    expect(restoredIds).toEqual(expect.arrayContaining([msg1.id, msg2.id, msg3.id]));

    const restoredMsg1 = restoredMessages.find((m) => m.id === msg1.id)!;
    expect(restoredMsg1.body).toContain("Edited launch note");
    expect(restoredMsg1.editedAt).not.toBeNull();
    expect(restoredMsg1.boosts?.some((b) => b.content === "🎉")).toBe(true);
    expect(restoredMsg1.thread?.count).toBe(1);

    // Second tab for Ada with `&since=<lastSeq>` receives `resumed`.
    const lastSeq = Number(adaEngAfter.opening["seq"]);
    const adaResumedTab = await connectRoom(server, adaClient, engineering.id, {
      since: lastSeq,
    });
    expect(adaResumedTab.opening["type"]).toBe("resumed");

    // Live chat continues seamlessly after restart.
    const bobEngAfter = await connectRoom(server, bobClient, engineering.id);
    const postRestartMsg = await bobEngAfter.postMessage(
      htmlParagraph("Live message after cold restart"),
      { clientMessageId: "post-restart-1" },
    );
    const adaSawPostRestart = await adaEngAfter.ws.nextJson<{
      type: "message.created";
      message: E2eMessage;
    }>(
      (m) =>
        m["type"] === "message.created" &&
        (m["message"] as Record<string, unknown> | undefined)?.["id"] === postRestartMsg.id,
    );
    expect(adaSawPostRestart.message.body).toContain("Live message after cold restart");
  });
});
