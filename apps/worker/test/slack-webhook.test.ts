import { MAX_MESSAGE_HTML_LENGTH, MAX_MESSAGE_LENGTH, type BotAnswer, type BotSettings, type NewWorkspace, type RoomId, type SearchResults } from "@ember/protocol";
import { MENTION_CONTENT_TYPE, type SpecialMention } from "@ember/richtext";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withoutBotKeys } from "../src/bots/api";
import { slackMessage } from "../src/bots/slack";
import { keptCards } from "../src/cards";
import type { Env } from "../src/env";
import slackPayloads from "./fixtures/slack_payloads.json";
import { api, apiWith, connect, cookieOf, createRoom, freshDeploy, objectSql, roomSql, roomStub, searchSql, sharedD1, shown, workspaceSql, type Session } from "./support";

// What a Slack incoming webhook is sent, posted to a room at /rooms/<room id>/<bot key>/slack (bots/slack.ts),
// so tools that post to Slack can post to Ember, answered as Slack's webhooks answer.

/** Sets Ember up with a bot, which is in first run's general room. */
async function withBot(): Promise<{ administrator: Session; bot: BotSettings; general: RoomId }> {
  const setUp = await api("/api/first_run", { method: "POST", body: JSON.stringify({ name: "Ada Lovelace", emailAddress: "ada@example.com", password: "analytical engine" }) });
  expect(setUp.status).toBe(201);
  const administrator = { user: shown(((await setUp.json()) as NewWorkspace).user), cookie: cookieOf(setUp) };
  const added = await api("/api/account/bots", { method: "POST", headers: { Cookie: administrator.cookie }, body: JSON.stringify({ name: "Build Bot" }) });
  expect(added.status, await added.clone().text()).toBe(201);
  const [{ id: general }] = (await workspaceSql("SELECT id FROM rooms WHERE name = 'general'")) as [{ id: RoomId }];
  return { administrator, bot: ((await added.json()) as BotAnswer).bot, general };
}

/** A room's Slack-compatible webhook for the bot whose key is `key`. */
const slackPath = (room: RoomId, key: string) => `/rooms/${room}/${key}/slack`;

/** Sends `body` to `room`'s Slack-compatible webhook for the bot whose key is `key`, as JSON unless `headers` say otherwise. */
const sendAs = (key: string, room: RoomId, body: BodyInit | null, headers: Record<string, string> = { "Content-Type": "application/json" }) =>
  api(slackPath(room, key), { method: "POST", body, headers });

/** Sends `payload` as JSON, answering what Slack's webhooks would: status, type and text. */
async function answerTo(key: string, room: RoomId, payload: unknown, headers?: Record<string, string>) {
  const response = await sendAs(key, room, typeof payload === "string" ? payload : JSON.stringify(payload), headers);
  return [response.status, response.headers.get("Content-Type"), await response.text()];
}

const OK = [200, "text/plain; charset=utf-8", "ok"];
const refused = (status: number, error: string) => [status, "text/plain; charset=utf-8", error];

/** The bodies of the messages `room` has, oldest first: on DO SQLite, none until its object has opened its database. */
async function bodiesIn(room: RoomId): Promise<string[]> {
  const opened = (await objectSql(roomStub(room), "SELECT name FROM sqlite_master WHERE name = 'messages'")).length > 0;
  if (!sharedD1() && !opened) return [];
  return ((await roomSql(room, "SELECT body FROM messages WHERE room_id = ? ORDER BY id", room)) as { body: string }[]).map(({ body }) => body);
}

/** Whom each of `room`'s messages notifies, as it keeps them, oldest first. */
const notifiedIn = async (room: RoomId) => ((await roomSql(room, "SELECT notifies FROM messages WHERE room_id = ? ORDER BY id", room)) as Array<{ notifies: string | null }>).map(({ notifies }) => notifies);

/** How the room keeps the special mention `name` in a message's body. */
const stored = (name: SpecialMention) => `<action-text-attachment content-type="${MENTION_CONTENT_TYPE}" sgid="${name}"></action-text-attachment>`;

/** A body its sender holds back until `meanwhile` has run, once the Worker has begun to read it. */
const heldBack = (text: string, meanwhile: () => Promise<unknown>) =>
  new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        await meanwhile();
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );

beforeEach(freshDeploy);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Slack-compatible webhooks", () => {
  it("posts a payload's text as the bot's message, read as mrkdwn, and answers ok, as Slack's webhooks do", async () => {
    const { administrator, bot, general } = await withBot();
    const inRoom = await connect(general, administrator);
    const payload = { text: "Deploy *finished* :tada: <https://ci.example.com/builds/42|Build 42> for <@U024BE7LH> <!here>" };
    expect(await answerTo(bot.key, general, payload)).toEqual(OK);

    const { message } = await inRoom.next("message.created");
    expect(message).toMatchObject({
      roomId: general,
      creator: { id: bot.id, name: "Build Bot" },
      body: `<p>Deploy <strong>finished</strong> 🎉 <a href="https://ci.example.com/builds/42">Build 42</a> for @U024BE7LH ${stored("here")}</p>`,
      plainText: "Deploy finished 🎉 Build 42 for @U024BE7LH @here",
      mentions: [],
      notifies: "here",
    });
  });

  it("makes its text's <!here>, <!channel> and <!everyone>, labelled or not, the room's special mentions, which notify it as a person's do", async () => {
    const { administrator, bot, general } = await withBot();
    const inRoom = await connect(general, administrator);
    for (const [text, body, notifies] of [
      ["<!here|here> Standup in 5", `<p>${stored("here")} Standup in 5</p>`, "here"],
      ["Deploy *failed* <!channel>", `<p>Deploy <strong>failed</strong> ${stored("channel")}</p>`, "channel"],
      ["<!everyone|@everyone> Lunch is here", `<p>${stored("everyone")} Lunch is here</p>`, "everyone"],
      // With nothing else to say, as Slack takes it too.
      ["<!channel>", `<p>${stored("channel")}</p>`, "channel"],
    ] as const) {
      expect(await answerTo(bot.key, general, { text })).toEqual(OK);
      expect((await inRoom.next("message.created")).message).toMatchObject({ body, notifies });
    }
    expect(await notifiedIn(general)).toEqual(["here", "channel", "everyone", "channel"]);
  });

  it("keeps them as the text they show, notifying nobody with them, where the room or the workspace's limits keep them from the bot, as from a member", async () => {
    const { administrator, bot, general } = await withBot();
    const inRoom = await connect(general, administrator);
    const change = async (path: string, changes: unknown) =>
      expect((await api(path, { method: "PATCH", headers: { Cookie: administrator.cookie }, body: JSON.stringify(changes) })).status).toBe(200);
    const sent = async (text: string) => {
      expect(await answerTo(bot.key, general, { text })).toEqual(OK);
      return (await inRoom.next("message.created")).message;
    };

    await change(`/api/rooms/${general}`, { channelMentions: false });
    expect(await sent("<!channel> Deploy failed")).toMatchObject({ body: "<p>@channel Deploy failed</p>", plainText: "@channel Deploy failed" });
    expect(await sent("<!here> <!channel>")).toMatchObject({ body: "<p>@here @channel</p>", plainText: "@here @channel" });
    await change(`/api/rooms/${general}`, { channelMentions: true });
    await change("/api/account", { settings: { restrictChannelMentions: true } });
    expect(await sent("<!here> <!everyone> Deploy failed")).toMatchObject({ body: `<p>@here ${stored("everyone")} Deploy failed</p>`, notifies: "everyone" });
    await change("/api/account", { settings: { restrictEveryoneMention: true } });
    expect((await sent("<!everyone> Deploy failed")).body).toBe("<p>@everyone Deploy failed</p>");
    expect(await notifiedIn(general)).toEqual([null, null, "everyone", null]);
  });

  it("keeps the <!here> and <!channel> of its attachments and blocks as text, notifying nobody, as only the text it shows can notify", async () => {
    const { administrator, bot, general } = await withBot();
    const inRoom = await connect(general, administrator);
    for (const payload of [
      { text: "Deploy failed", attachments: [{ pretext: "<!here>", text: "<!channel> Deploy failed" }] },
      // Blocks show in place of the text, so its <!channel> shows nowhere.
      { text: "<!channel> Deploy failed", blocks: [{ type: "section", text: { type: "mrkdwn", text: "<!here> Deploy failed" } }] },
    ]) {
      expect(await answerTo(bot.key, general, payload)).toEqual(OK);
      const { message } = await inRoom.next("message.created");
      expect(JSON.stringify([message.body, message.cards])).not.toContain(MENTION_CONTENT_TYPE);
      expect(message.notifies).toBeUndefined();
    }
    expect(await notifiedIn(general)).toEqual([null, null]);
  });

  it("posts as the bot, to the room its address names, whatever name, icon, channel or thread the payload asks for", async () => {
    const { administrator, bot, general } = await withBot();
    const inRoom = await connect(general, administrator);
    const payload = { text: "Hello", username: "Impostor", icon_emoji: ":ghost:", icon_url: "https://example.com/ghost.png", channel: "#random", thread_ts: "1503435956.000247" };
    expect(await answerTo(bot.key, general, payload)).toEqual(OK);
    expect((await inRoom.next("message.created")).message).toMatchObject({ roomId: general, creator: { id: bot.id, name: "Build Bot" }, body: "<p>Hello</p>" });
  });

  it("reads JSON whatever type the request says it is, or a form's payload field, urlencoded or multipart", async () => {
    const { bot, general } = await withBot();
    const json = (text: string) => JSON.stringify({ text });
    // As `curl -d` sends it, as text, and with no type at all.
    expect(await answerTo(bot.key, general, json("Form type"), { "Content-Type": "application/x-www-form-urlencoded" })).toEqual(OK);
    expect(await answerTo(bot.key, general, json("Text type"), { "Content-Type": "text/plain" })).toEqual(OK);
    expect((await sendAs(bot.key, general, new TextEncoder().encode(` \n${json("No type")}`), {})).status).toBe(200);

    const urlencoded = new URLSearchParams({ payload: json("A form's payload & more") });
    expect((await sendAs(bot.key, general, urlencoded, {})).status).toBe(200);
    // As the urlencoded form is written, but sent as text.
    expect(await answerTo(bot.key, general, `payload=${encodeURIComponent(json("Written as a form"))}`, { "Content-Type": "text/plain" })).toEqual(OK);
    const multipart = new FormData();
    multipart.set("payload", json("A multipart payload"));
    expect((await sendAs(bot.key, general, multipart, {})).status).toBe(200);

    expect(await bodiesIn(general)).toEqual([
      "<p>Form type</p>",
      "<p>Text type</p>",
      "<p>No type</p>",
      "<p>A form's payload &amp; more</p>",
      "<p>Written as a form</p>",
      "<p>A multipart payload</p>",
    ]);
  });

  it("answers what's wrong in Slack's words, as text, posting nothing", async () => {
    const { bot, general } = await withBot();
    for (const [payload, headers] of [
      ["Hello!", undefined],
      ["[1, 2]", undefined],
      ['{"text": "unfinished"', undefined],
      ["text=Hello", { "Content-Type": "application/x-www-form-urlencoded" }],
      ['payload="a string"', { "Content-Type": "application/x-www-form-urlencoded" }],
    ] as const) {
      expect([payload, ...(await answerTo(bot.key, general, payload, headers))]).toEqual([payload, ...refused(400, "invalid_payload")]);
    }
    const unnamed = new FormData();
    unnamed.set("text", '{"text": "Hello"}');
    expect((await sendAs(bot.key, general, unnamed, {})).status).toBe(400);
    expect(await answerTo(bot.key, general, "--x\r\n", { "Content-Type": "multipart/form-data; boundary=x" })).toEqual(refused(400, "invalid_payload"));

    for (const payload of [{}, { text: " \n\t" }, { text: 42 }, { attachments: [{ color: "good" }] }, { blocks: [{ type: "divider" }] }]) {
      expect([payload, ...(await answerTo(bot.key, general, payload))]).toEqual([payload, ...refused(400, "no_text")]);
    }
    expect(await answerTo(bot.key, general, { attachments: Array.from({ length: 101 }, () => ({ text: "Hi" })) })).toEqual(refused(400, "too_many_attachments"));
    expect(await answerTo(bot.key, general, { text: "x".repeat(MAX_MESSAGE_LENGTH + 1) })).toEqual(refused(400, "msg_too_long"));
    expect(await answerTo(bot.key, general, { text: "x".repeat(MAX_MESSAGE_HTML_LENGTH) })).toEqual(refused(413, "msg_too_long"));
    expect(await bodiesIn(general)).toEqual([]);

    expect(await answerTo(bot.key, general, { text: "x".repeat(MAX_MESSAGE_LENGTH) })).toEqual(OK);
    expect(await answerTo(bot.key, general, { attachments: Array.from({ length: 100 }, () => ({ text: "Hi" })) })).toEqual(OK);
  });

  it("answers 403 invalid_token to a key that isn't an active bot's, and 404 channel_not_found for a room the bot isn't in", async () => {
    const { administrator, bot, general } = await withBot();
    const payload = { text: "Hello!" };
    for (const key of [`${bot.id}-wrongwrongxx`, bot.id, "%E0%A4%A"]) expect([key, ...(await answerTo(key, general, payload))]).toEqual([key, ...refused(403, "invalid_token")]);

    const closed = await createRoom("Launch", { closedTo: [administrator.user.id], as: administrator });
    expect(await answerTo(bot.key, closed.id, payload)).toEqual(refused(404, "channel_not_found"));
    expect(await answerTo(bot.key, "0noroom0000000", payload)).toEqual(refused(404, "channel_not_found"));
    expect(await bodiesIn(general)).toEqual([]);
    // Slack's webhooks only take posts.
    expect((await api(slackPath(general, bot.key))).status).toBe(404);
  });

  it("checks the key again once the payload has arrived, so a bot given a new key while it sends posts nothing", async () => {
    const { administrator, bot, general } = await withBot();
    const reset = await sendAs(bot.key, general, heldBack(JSON.stringify({ text: "Old key" }), async () => {
      expect((await api(`/api/account/bots/${bot.id}/key`, { method: "PUT", headers: { Cookie: administrator.cookie } })).status).toBe(200);
    }));
    expect([reset.status, await reset.text()]).toEqual([403, "invalid_token"]);
    expect(await bodiesIn(general)).toEqual([]);
  });

  it("formats nothing but links, mentions, emoji and escapes beside mrkdwn: false", async () => {
    const { bot, general } = await withBot();
    expect(await answerTo(bot.key, general, { text: "*as is* <https://example.com|link> <@U1> :tada: &lt;3", mrkdwn: false })).toEqual(OK);
    expect(await bodiesIn(general)).toEqual(['<p>*as is* <a href="https://example.com/">link</a> @U1 🎉 &lt;3</p>']);
  });

  it("shows blocks as a card in place of the text, and the text when they show nothing here", async () => {
    const { administrator, bot, general } = await withBot();
    const inRoom = await connect(general, administrator);
    const blocks = [
      { type: "header", text: { type: "plain_text", text: "Deploy finished :rocket:", emoji: true } },
      {
        type: "section",
        text: { type: "mrkdwn", text: "*web* is live at <https://example.com|example.com>" },
        fields: [
          { type: "mrkdwn", text: "*Environment:*\nproduction" },
          { type: "plain_text", text: "Took 42s *as is*" },
        ],
        accessory: { type: "image", image_url: "https://example.com/logo.png", alt_text: "logo" },
      },
      { type: "divider" },
      { type: "context", elements: [{ type: "image", image_url: "https://example.com/a.png", alt_text: "Ada" }, { type: "mrkdwn", text: "By <@U1>" }] },
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_section",
            elements: [
              { type: "text", text: "Read " },
              { type: "text", text: "this", style: { bold: true, italic: true, underline: true } },
              { type: "link", url: "https://example.com/notes", text: " notes" },
              { type: "emoji", name: "wave", skin_tone: 3 },
              { type: "text", text: "\n" },
            ],
          },
          { type: "rich_text_list", style: "ordered", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "one" }] }, { type: "rich_text_section", elements: [{ type: "user", user_id: "U2" }] }] },
          // Slack sends a nested list as a list of its own, a level further in, which the list around it then continues.
          { type: "rich_text_list", style: "bullet", indent: 1, elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "nested" }] }] },
          { type: "rich_text_list", style: "ordered", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "three" }] }] },
          { type: "rich_text_preformatted", elements: [{ type: "text", text: "npm run deploy\n<ok>" }] },
          { type: "rich_text_quote", elements: [{ type: "text", text: "Quoted", style: { code: true } }] },
        ],
      },
      { type: "markdown", text: "**Markdown** as it's written" },
      {
        type: "actions",
        elements: [
          { type: "button", text: { type: "plain_text", text: "View build" }, url: "https://ci.example.com/42", style: "primary" },
          { type: "button", text: { type: "plain_text", text: "Approve" }, action_id: "approve" },
          { type: "static_select", placeholder: { type: "plain_text", text: "Pick an environment" }, action_id: "environment" },
        ],
      },
    ];
    expect(await answerTo(bot.key, general, { text: "Deploy finished (hidden beside blocks)", blocks })).toEqual(OK);
    const { message } = await inRoom.next("message.created");
    expect(message).toMatchObject({
      body: "",
      plainText: [
        "Deploy finished 🚀",
        "web is live at example.com",
        "Environment:\nproduction",
        "Took 42s *as is*",
        "By @U1",
        "Read this notes👋🏼\n\n1. one\n2. @U2\n  • nested\n3. three\n\nnpm run deploy\n<ok>“Quoted”",
        "Markdown as it's written",
        "View build",
      ].join("\n"),
    });
    expect(message.cards).toEqual([
      {
        source: "blocks",
        parts: [
          { kind: "header", text: "Deploy finished 🚀" },
          {
            kind: "section",
            html: '<p><strong>web</strong> is live at <a href="https://example.com/">example.com</a></p>',
            fields: [
              { html: "<p><strong>Environment:</strong><br>production</p>", short: true },
              { html: "<p>Took 42s *as is*</p>", short: true },
            ],
            thumb: { url: "https://example.com/logo.png", alt: "logo" },
          },
          { kind: "divider" },
          { kind: "context", items: [{ image: { url: "https://example.com/a.png", alt: "Ada" } }, { html: "<p>By @U1</p>" }] },
          {
            kind: "text",
            html: [
              '<p>Read <strong><em><u>this</u></em></strong><a href="https://example.com/notes"> notes</a>👋🏼</p>',
              "<ol><li>one</li><li>@U2<ul><li>nested</li></ul></li><li>three</li></ol>",
              "<pre>npm run deploy\n&lt;ok&gt;</pre>",
              "<blockquote><p><code>Quoted</code></p></blockquote>",
            ].join(""),
          },
          { kind: "text", html: "<p><strong>Markdown</strong> as it's written</p>" },
          { kind: "buttons", buttons: [{ text: "View build", href: "https://ci.example.com/42", style: "primary" }] },
        ],
      },
    ]);

    // A rule shows nothing on its own, nor does a button only an app could answer.
    const unanswerable = { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Approve" }, action_id: "approve" }] };
    expect(await answerTo(bot.key, general, { text: "Shown *instead*", blocks: [{ type: "divider" }, unanswerable] })).toEqual(OK);
    const blank = [
      { type: "rich_text_list", style: "bullet", elements: [] },
      { type: "rich_text_list", style: "ordered", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: " " }] }] },
      { type: "rich_text_section", elements: [{ type: "text", text: " \n " }] },
    ];
    expect(await answerTo(bot.key, general, { text: "Shown beside lists with nothing in them", blocks: [{ type: "rich_text", elements: blank }] })).toEqual(OK);
    const shown = await Promise.all([1, 2].map(async () => (await inRoom.next("message.created")).message));
    expect(shown.map(({ body, cards }) => ({ body, cards }))).toEqual([
      { body: "<p>Shown <strong>instead</strong></p>", cards: undefined },
      { body: "<p>Shown beside lists with nothing in them</p>", cards: undefined },
    ]);
  });

  it("skips what it can't read in a block, such as a date or skin tone that isn't a number, rather than failing", async () => {
    const { administrator, bot, general } = await withBot();
    const inRoom = await connect(general, administrator);
    const elements = [
      { type: "date", timestamp: { valueOf: 1, toString: 1 } },
      { type: "text", text: "Deployed" },
      { type: "emoji", name: "wave", skin_tone: 2.5 },
    ];
    expect(await answerTo(bot.key, general, { blocks: [{ type: "rich_text", elements: [{ type: "rich_text_section", elements }] }] })).toEqual(OK);
    expect((await inRoom.next("message.created")).message.cards).toEqual([{ source: "blocks", parts: [{ kind: "text", html: "<p>Deployed👋</p>" }] }]);
    expect(await answerTo(bot.key, general, { text: ">>> Quoted\n```\nwith its code\n```\nto the end" })).toEqual(OK);
    expect(await bodiesIn(general)).toEqual(["", "<blockquote><p>Quoted</p><pre>with its code</pre><p>to the end</p></blockquote>"]);
  });

  it("reads a rich text section of many line breaks in a moment", () => {
    const section = { type: "rich_text_section", elements: [{ type: "text", text: `${"\n".repeat(300_000)}Done` }] };
    const started = Date.now();
    // Its markup is too long for a card to keep, so it shows nothing.
    expect(slackMessage({ blocks: [{ type: "rich_text", elements: [section] }] })).toBe("no_text");
    // A pattern for the breaks at the section's end would try to end each run of them inside it there: half a minute for these.
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("posts each legacy attachment as a card under the text, formatted only where mrkdwn_in says, with its blocks, or as its fallback", async () => {
    const { administrator, bot, general } = await withBot();
    const inRoom = await connect(general, administrator);
    // As Prometheus Alertmanager's Slack notifier sends an alert, by default.
    const alertmanager = {
      channel: "#alerts",
      username: "Alertmanager",
      attachments: [
        {
          color: "danger",
          title: "[FIRING:1] InstanceDown (node-exporter prod)",
          title_link: "https://alertmanager.example.com/#/alerts?receiver=slack",
          pretext: "",
          text: "*Alert:* Instance down - `critical`\n*Description:* node_1:9100 has been down for 5 minutes.",
          fallback: "[FIRING:1] InstanceDown (node-exporter prod) | https://alertmanager.example.com/#/alerts?receiver=slack",
          callback_id: "",
          footer: "",
          mrkdwn_in: ["fallback", "pretext", "text"],
          actions: [{ type: "button", text: "Runbook :notebook:", url: "https://runbooks.example.com/instance-down", style: "danger" }],
        },
      ],
    };
    expect(await answerTo(bot.key, general, alertmanager)).toEqual(OK);
    const formattedHere = {
      text: "Nightly *report*",
      attachments: [
        {
          pretext: "Before the card, *formatted*",
          author_name: "Ada & Grace",
          author_link: "https://example.com/ada",
          author_icon: "https://example.com/ada.png",
          text: "*Not formatted* without mrkdwn_in, but <https://example.com|linked> :tada:",
          fields: [
            { title: "Status", value: "*Passed*", short: true },
            { title: "Took", value: "42s", short: true },
            { title: "", value: "" },
          ],
          thumb_url: "https://example.com/thumb.png",
          footer: "CI &amp; CD <https://ci.example.com|:gear: CI>",
          footer_icon: "https://example.com/ci.png",
          ts: "1392734382.000200",
          mrkdwn_in: ["pretext", "fields"],
        },
        { fallback: "Not shown beside an image", image_url: "https://example.com/chart.png" },
        { fallback: "Only a fallback, *plain*" },
      ],
    };
    expect(await answerTo(bot.key, general, formattedHere)).toEqual(OK);
    // As Slack suggests a colored bar beside blocks.
    const blocksInside = {
      attachments: [
        {
          color: "good",
          fallback: "Deployed",
          blocks: [
            { type: "section", text: { type: "mrkdwn", text: "*Deployed* to production" } },
            { type: "context", elements: [{ type: "mrkdwn", text: "by <@U1>" }] },
          ],
        },
        { fallback: "A chart", blocks: [{ type: "image", image_url: "https://example.com/chart.png", alt_text: "chart" }] },
      ],
    };
    expect(await answerTo(bot.key, general, blocksInside)).toEqual(OK);

    const shown = await Promise.all([1, 2, 3].map(async () => (await inRoom.next("message.created")).message));
    expect(shown.map(({ body, plainText, cards }) => ({ body, plainText, cards }))).toEqual([
      {
        body: "",
        plainText: "[FIRING:1] InstanceDown (node-exporter prod)\nAlert: Instance down - critical\nDescription: node_1:9100 has been down for 5 minutes.\nRunbook 📓",
        cards: [
          {
            source: "attachment",
            color: "danger",
            parts: [
              { kind: "title", text: "[FIRING:1] InstanceDown (node-exporter prod)", href: "https://alertmanager.example.com/#/alerts?receiver=slack" },
              { kind: "text", html: "<p><strong>Alert:</strong> Instance down - <code>critical</code><br><strong>Description:</strong> node_1:9100 has been down for 5 minutes.</p>" },
              { kind: "buttons", buttons: [{ text: "Runbook 📓", href: "https://runbooks.example.com/instance-down", style: "danger" }] },
            ],
          },
        ],
      },
      {
        body: "<p>Nightly <strong>report</strong></p>",
        plainText: "Nightly report\nBefore the card, formatted\nAda & Grace\n*Not formatted* without mrkdwn_in, but linked 🎉\nStatus\nPassed\nTook\n42s\nCI & CD ⚙️ CI\nOnly a fallback, *plain*",
        cards: [
          {
            source: "attachment",
            pretext: "<p>Before the card, <strong>formatted</strong></p>",
            thumb: { url: "https://example.com/thumb.png", alt: "" },
            parts: [
              { kind: "author", name: "Ada & Grace", href: "https://example.com/ada", icon: "https://example.com/ada.png" },
              { kind: "text", html: '<p>*Not formatted* without mrkdwn_in, but <a href="https://example.com/">linked</a> 🎉</p>' },
              {
                kind: "fields",
                fields: [
                  { title: "Status", html: "<p><strong>Passed</strong></p>", short: true },
                  { title: "Took", html: "<p>42s</p>", short: true },
                ],
              },
              { kind: "footer", text: "CI & CD ⚙️ CI", icon: "https://example.com/ci.png", at: 1392734382.0002 },
            ],
          },
          { source: "attachment", parts: [{ kind: "image", image: { url: "https://example.com/chart.png", alt: "" } }] },
          { source: "attachment", parts: [{ kind: "text", html: "<p>Only a fallback, *plain*</p>" }] },
        ],
      },
      {
        body: "",
        plainText: "Deployed to production\nby @U1",
        cards: [
          {
            source: "attachment",
            color: "good",
            parts: [
              { kind: "section", html: "<p><strong>Deployed</strong> to production</p>" },
              { kind: "context", items: [{ html: "<p>by @U1</p>" }] },
            ],
          },
          { source: "attachment", parts: [{ kind: "image", image: { url: "https://example.com/chart.png", alt: "chart" } }] },
        ],
      },
    ]);
    const later = await connect(general, administrator);
    expect(later.welcome.messages.map(({ id, cards }) => ({ id, cards }))).toEqual(shown.map(({ id, cards }) => ({ id, cards })));
  });

  it("filters the key out of its address in logs, as the bot API's, answering a failure with 500 JSON", async () => {
    expect(withoutBotKeys("POST /rooms/0mgk3x2a9b4c5a/0mgk3x2a9b4c5e-Ab3xK9mQz1Rt/slack")).toBe("POST /rooms/0mgk3x2a9b4c5a/[FILTERED]/slack");
    expect(withoutBotKeys("/rooms/1/slack")).toBe("/rooms/1/slack");

    const { bot, general } = await withBot();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = { getByName: () => ({ botInRoom: () => Promise.reject(new Error("Workspace unavailable")) }) } as unknown as Env["WORKSPACE"];
    const response = await apiWith({ WORKSPACE: broken }, slackPath(general, bot.key), { method: "POST", body: '{"text": "Hello!"}' });
    expect([response.status, await response.json()]).toEqual([500, { status: 500, error: "Internal Server Error" }]);
    expect(errors).toHaveBeenCalledWith(`POST /rooms/${general}/[FILTERED]/slack failed:`, expect.any(Error));
    expect(JSON.stringify(errors.mock.calls)).not.toContain(bot.key.split("-")[1]);
  });
});

describe("Bot cards", () => {
  /** Posts `payload` to general's webhook as its bot, answering the message it made, as the room sent it to `session`. */
  async function postedCards(payload: unknown) {
    const { administrator, bot, general } = await withBot();
    const inRoom = await connect(general, administrator);
    expect(await answerTo(bot.key, general, payload)).toEqual(OK);
    const { message } = await inRoom.next("message.created");
    return { administrator, bot, general, inRoom, message };
  }

  /** Message `id`'s address in `room` for the bot whose key is `key`. */
  const messagePath = (room: RoomId, key: string, id: string) => `/rooms/${room}/${key}/messages/${id}`;

  it("finds a message by its cards' text, which its plain text holds, carrying its cards to the search", async () => {
    const { administrator, general, message } = await postedCards({ attachments: [{ title: "Nightly deploy", fields: [{ title: "Region", value: "aardvark-east" }] }] });
    expect(message).toMatchObject({ body: "", plainText: "Nightly deploy\nRegion\naardvark-east" });

    await vi.waitFor(async () => expect(await roomSql(general, "SELECT seq FROM unindexed_messages WHERE room_id = ?", general)).toEqual([]));
    const found = (await (await api("/api/searches?q=aardvark", { headers: { Cookie: administrator.cookie } })).json()) as SearchResults;
    expect(found.matches.map(({ message: { id, cards } }) => ({ id, cards }))).toEqual([{ id: message.id, cards: message.cards }]);
  });

  it("tells the search index whether cards have a link in time proportional to their size", { timeout: 60_000 }, async () => {
    const { bot, general } = await withBot();
    // Nearly all that a message's cards can hold, in alt text, which a card keeps as it's written: `<a ` over and over, none of them a tag.
    const images = Array.from({ length: 32 }, (_, index) => ({ type: "image", image_url: `https://example.com/${index}.png`, alt_text: "<a ".repeat(1000) }));
    const started = performance.now();
    for (let sent = 0; sent < 5; sent++) expect(await answerTo(bot.key, general, { blocks: [{ type: "context", elements: images }] })).toEqual(OK);
    await vi.waitFor(async () => expect(await roomSql(general, "SELECT seq FROM unindexed_messages WHERE room_id = ?", general)).toEqual([]), { timeout: 50_000 });
    // Under a second here; reading on from each `<a ` to the end of the cards took seconds a message.
    expect(performance.now() - started).toBeLessThan(5_000);
    // The links they have are their images' addresses.
    expect(await searchSql("SELECT has_link FROM search_messages WHERE room_id = ?", general)).toEqual(Array.from({ length: 5 }, () => ({ has_link: 1 })));
  });

  it("leaves out links, images and icons that aren't web addresses on a named host, keeping the rest of the card, and email links in its text", async () => {
    const { message } = await postedCards({
      attachments: [
        {
          author_name: "Ada",
          author_link: "javascript:alert(1)",
          author_icon: "http://127.0.0.1/ada.png",
          title: "Deploy",
          title_link: "//example.com/deploy",
          text: "Ask <mailto:ada@example.com|Ada>",
          image_url: "data:image/png;base64,AAAA",
          thumb_url: "ftp://example.com/thumb.png",
          actions: [
            { type: "button", text: "Mail", url: "mailto:ada@example.com" },
            { type: "button", text: "Open", url: "https://example.com/open" },
          ],
          footer: "CI",
          footer_icon: "file:///etc/passwd",
        },
      ],
    });
    expect(message.cards).toEqual([
      {
        source: "attachment",
        parts: [
          { kind: "author", name: "Ada" },
          { kind: "title", text: "Deploy" },
          { kind: "text", html: '<p>Ask <a href="mailto:ada@example.com">Ada</a></p>' },
          { kind: "buttons", buttons: [{ text: "Open", href: "https://example.com/open" }] },
          { kind: "footer", text: "CI" },
        ],
      },
    ]);
  });

  it("shows an attachment's fallback in place of parts the room doesn't keep, such as an image whose address is too long", async () => {
    const { message } = await postedCards({
      attachments: [
        { fallback: "A chart", image_url: `https://example.com/${"x".repeat(3000)}.png` },
        { fallback: "A long title", title: "x".repeat(3001) },
      ],
    });
    expect(message.cards).toEqual([
      { source: "attachment", parts: [{ kind: "text", html: "<p>A chart</p>" }] },
      { source: "attachment", parts: [{ kind: "text", html: "<p>A long title</p>" }] },
    ]);
  });

  it("shows a table block's cells, raw text as it's written, lined up and wrapped as its columns say, a line of plain text to a row", async () => {
    const link = { type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "link", url: "https://example.com/api", text: "api" }] }] };
    const { message } = await postedCards({
      blocks: [
        {
          type: "table",
          column_settings: [{ is_wrapped: true }, { align: "right" }],
          rows: [
            [
              { type: "raw_text", text: "Service" },
              { type: "raw_text", text: "Errors :x:" },
            ],
            [link, { type: "raw_number", value: 42 }],
            [
              { type: "raw_text", text: "web\nworker" },
              { type: "raw_number", text: "1,024", value: 1024 },
            ],
          ],
        },
      ],
    });
    expect(message.plainText).toBe("Service | Errors :x:\napi | 42\nweb worker | 1,024");
    expect(message.cards).toEqual([
      {
        source: "blocks",
        parts: [
          {
            kind: "table",
            rows: [
              ["<p>Service</p>", "<p>Errors :x:</p>"],
              ['<p><a href="https://example.com/api">api</a></p>', "<p>42</p>"],
              ["<p>web<br>worker</p>", "<p>1,024</p>"],
            ],
            columns: [
              { align: "left", wrap: true },
              { align: "right", wrap: false },
            ],
          },
        ],
      },
    ]);
  });

  it("keeps a table's cells in a moment, however long a run of spaces they hold", () => {
    const cell = `a${" ".repeat(99_990)}b`;
    const started = Date.now();
    const kept = keptCards([{ source: "blocks", parts: [{ kind: "table", rows: [[cell, cell, cell]], columns: [] }] }]);
    expect(kept.plainText).toBe([cell, cell, cell].join(" | "));
    // A pattern for the whitespace around a line break would try every run of it for one: some 10 seconds for these.
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("shows card blocks as small cards, a carousel's in a row, a video as a link to it, an image under its title, and a section's link button", async () => {
    const { message } = await postedCards({
      blocks: [
        {
          type: "card",
          hero_image: { type: "image", image_url: "https://example.com/hero.png", alt_text: "The room" },
          icon: { type: "image", image_url: "https://example.com/icon.png", alt_text: "" },
          title: { type: "mrkdwn", text: "*Room* 1" },
          subtitle: { type: "plain_text", text: "Second floor" },
          body: { type: "mrkdwn", text: "Seats *8*" },
          subtext: { type: "mrkdwn", text: "Free until 3" },
          actions: [
            { type: "button", text: { type: "plain_text", text: "Book" }, url: "https://example.com/book", style: "primary" },
            { type: "button", text: { type: "plain_text", text: "Skip" }, action_id: "skip" },
          ],
        },
        {
          type: "carousel",
          elements: [
            { type: "card", title: { type: "plain_text", text: "A" }, body: { type: "plain_text", text: "First" } },
            { type: "card", title: { type: "plain_text", text: "B" }, actions: { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Go" }, url: "https://example.com/b" }] } },
            { type: "section", text: { type: "plain_text", text: "Not a card" } },
          ],
        },
        {
          type: "video",
          title: { type: "plain_text", text: "Demo <video>" },
          title_url: "https://example.com/watch",
          video_url: "https://example.com/embed",
          description: { type: "plain_text", text: "Two minutes" },
          alt_text: "Demo",
          thumbnail_url: "https://example.com/thumb.png",
        },
        { type: "image", image_url: "https://example.com/chart.png", alt_text: "Error rate", title: { type: "plain_text", text: "Last hour :chart_with_upwards_trend:" } },
        { type: "section", text: { type: "mrkdwn", text: "Approve?" }, accessory: { type: "button", text: { type: "plain_text", text: "Open" }, url: "https://example.com/open", style: "danger" } },
        // What only an app could answer goes, and a block Ember doesn't know keeps its text.
        { type: "input", label: { type: "plain_text", text: "Reason" }, element: { type: "plain_text_input", action_id: "reason" } },
        { type: "future_block", text: { type: "mrkdwn", text: "Unknown with *text*" } },
      ],
    });
    expect(message.plainText).toBe("Room 1\nSecond floor\nSeats 8\nFree until 3\nBook\nA\nFirst\nB\nGo\nDemo <video>\n\nTwo minutes\nLast hour 📈\nApprove?\nOpen\nUnknown with text");
    expect(message.cards).toEqual([
      {
        source: "blocks",
        parts: [
          {
            kind: "tiles",
            tiles: [
              {
                hero: { url: "https://example.com/hero.png", alt: "The room" },
                icon: { url: "https://example.com/icon.png", alt: "" },
                title: "Room 1",
                subtitle: "Second floor",
                body: "<p>Seats <strong>8</strong></p>",
                subtext: "<p>Free until 3</p>",
                buttons: [{ text: "Book", href: "https://example.com/book", style: "primary" }],
              },
            ],
          },
          {
            kind: "tiles",
            tiles: [
              { title: "A", body: "<p>First</p>" },
              { title: "B", buttons: [{ text: "Go", href: "https://example.com/b" }] },
            ],
          },
          { kind: "text", html: '<p><a href="https://example.com/watch">Demo &lt;video&gt;</a></p><p>Two minutes</p>' },
          { kind: "image", image: { url: "https://example.com/chart.png", alt: "Error rate" }, title: "Last hour 📈" },
          { kind: "section", html: "<p>Approve?</p>", button: { text: "Open", href: "https://example.com/open", style: "danger" } },
          { kind: "text", html: "<p>Unknown with <strong>text</strong></p>" },
        ],
      },
    ]);
  });

  it("reads a markdown block as GitHub's Markdown, its headings at one size, a task's box as a character, HTML as its text, and images as links, keeping its headings, code and table cells apart in its plain text", async () => {
    const markdown = [
      "# Release 2.0",
      "## What changed",
      "**Bold**, _italic_, ~~struck~~ and `code`, [a link](https://example.com/notes) and <https://example.com/auto>",
      "next line",
      "",
      "1. first",
      "2. second",
      "   - nested",
      "",
      "- [x] done",
      "- [ ] not yet",
      "",
      "> Quoted",
      "",
      "```ts",
      "const ok = 1 < 2;",
      "```",
      "",
      "| Service | Errors |",
      "|:--|--:|",
      "| api | 3 |",
      "",
      "---",
      "",
      "<b>raw</b> <code>a<b &amp; c</code> ![chart](https://example.com/chart.png) [unsafe](javascript:alert(1))",
    ].join("\n");
    const { message } = await postedCards({ blocks: [{ type: "markdown", text: markdown }] });
    expect(message.cards).toEqual([
      {
        source: "blocks",
        parts: [
          {
            kind: "text",
            html: [
              "<div><h4>Release 2.0</h4></div><div><h4>What changed</h4></div>",
              '<p><strong>Bold</strong>, <em>italic</em>, <del>struck</del> and <code>code</code>, <a href="https://example.com/notes">a link</a> and <a href="https://example.com/auto">https://example.com/auto</a><br>next line</p>',
              "<ol><li>first</li><li>second<ul><li>nested</li></ul></li></ol>",
              "<ul><li>☑ done</li><li>☐ not yet</li></ul>",
              "<blockquote><p>Quoted</p></blockquote>",
              '<div><pre data-language="ts">const ok = 1 &lt; 2;</pre></div>',
              "<div><table><thead><tr><th>Service </th><th>Errors </th></tr></thead><tbody><tr><td>api </td><td>3 </td></tr></tbody></table></div>",
              "<hr>",
              '<p>&lt;b&gt;raw&lt;/b&gt; &lt;code&gt;a&lt;b &amp; c&lt;/code&gt; <a href="https://example.com/chart.png">chart</a> unsafe</p>',
            ].join(""),
          },
        ],
      },
    ]);
    expect(message.plainText).toBe(
      [
        "Release 2.0",
        "What changed",
        "Bold, italic, struck and code, a link and https://example.com/auto",
        "next line",
        "",
        "1. first",
        "2. second",
        "  • nested",
        "",
        "• ☑ done",
        "• ☐ not yet",
        "",
        "“Quoted”",
        "",
        "const ok = 1 < 2;",
        "Service Errors api 3 ",
        "<b>raw</b> <code>a<b & c</code> chart unsafe",
      ].join("\n"),
    );
  });

  it("reads a markdown block's link addresses as CommonMark does, a character reference standing for its character except in an autolink, and an image's description as its text", async () => {
    const markdown = [
      "[escaped](https://example.com/?a=1&amp;b=2), [named](https://example.com/f&ouml;&ouml;) and [numeric](https://example.com/?q=a&#38;b)",
      "",
      "<https://example.com/?a=1&amp;b=2> and https://example.com/?c=3&amp;d=4",
      "",
      "![**Build** & _chart_ &amp; graph](https://example.com/chart.png?a=1&amp;b=2), ![Line",
      "wrapped](https://example.com/2.png), ![](https://example.com/3.png?x=1&amp;y=2), ![**Use `&amp;`** to join](https://example.com/4.png) and ![not linked &lt;3](javascript:alert(1))",
    ].join("\n");
    const { message } = await postedCards({ blocks: [{ type: "markdown", text: markdown }] });
    expect(message.cards).toEqual([
      {
        source: "blocks",
        parts: [
          {
            kind: "text",
            html: [
              '<p><a href="https://example.com/?a=1&amp;b=2">escaped</a>, <a href="https://example.com/f%C3%B6%C3%B6">named</a> and <a href="https://example.com/?q=a&amp;b">numeric</a></p>',
              '<p><a href="https://example.com/?a=1&amp;amp;b=2">https://example.com/?a=1&amp;amp;b=2</a> and <a href="https://example.com/?c=3&amp;amp;d=4">https://example.com/?c=3&amp;amp;d=4</a></p>',
              '<p><a href="https://example.com/chart.png?a=1&amp;b=2">Build &amp; chart &amp; graph</a>, <a href="https://example.com/2.png">Line wrapped</a>, <a href="https://example.com/3.png?x=1&amp;y=2">https://example.com/3.png?x=1&amp;y=2</a>, <a href="https://example.com/4.png">Use &amp;amp; to join</a> and not linked &lt;3</p>',
            ].join(""),
          },
        ],
      },
    ]);
    expect(message.plainText).toBe(
      [
        "escaped, named and numeric",
        "",
        "https://example.com/?a=1&amp;b=2 and https://example.com/?c=3&amp;d=4",
        "",
        "Build & chart & graph, Line wrapped, https://example.com/3.png?x=1&y=2, Use &amp; to join and not linked <3",
      ].join("\n"),
    );
  });

  it("reads a markdown block's quotes a hundred deep, and what would quote it deeper as text, rather than running out of stack", async () => {
    const { message } = await postedCards({ blocks: [{ type: "markdown", text: `${">".repeat(5_000)} deep` }] });
    const html = `${"<blockquote>".repeat(100)}<p>${"&gt;".repeat(4_900)} deep</p>${"</blockquote>".repeat(100)}`;
    expect(message.cards).toEqual([{ source: "blocks", parts: [{ kind: "text", html }] }]);
  });

  it("shows what tools send Slack as Slack shows it: Alertmanager's, Grafana's, GitLab's, Gitea's and Uptime Kuma's alerts, and Block Kit's examples", async () => {
    // Written from each tool's code (fixtures/README.md), with the message the room makes of each.
    const { administrator, bot, general } = await withBot();
    const inRoom = await connect(general, administrator);
    for (const { name, payload, message: expected } of slackPayloads) {
      expect([name, ...(await answerTo(bot.key, general, payload))]).toEqual([name, ...OK]);
      const { message } = await inRoom.next("message.created");
      expect({ name, body: message.body, plainText: message.plainText, cards: message.cards }).toEqual({ name, ...expected });
    }
  });

  it("shows a Statuspage incident as a card in its impact's color, which turns green once it's resolved", async () => {
    // As Atlassian's docs show a webhook's incident, its updates latest first.
    const { administrator, bot, general } = await withBot();
    const inRoom = await connect(general, administrator);
    const incident = {
      name: "Elevated API errors <EU>",
      status: "identified",
      impact: "major",
      shortlink: "https://stspg.io/abc123",
      updated_at: "2026-11-13T10:05:00Z",
      components: [{ name: "API", status: "partial_outage" }],
      incident_updates: [
        {
          status: "identified",
          body: "We've found the cause.\nA fix is rolling out.",
          display_at: "2026-11-13T10:05:00Z",
          affected_components: [
            { code: "a1", name: "API", old_status: "operational", new_status: "partial_outage" },
            { code: "w1", name: "Webhooks", old_status: "operational", new_status: "degraded_performance" },
          ],
        },
        { status: "investigating", body: "We're looking into it.", display_at: "2026-11-13T10:00:00Z" },
      ],
    };
    const meta = { unsubscribe: "https://status.example.com/?unsubscribe=x", documentation: "https://help.statuspage.io/" };
    const page = { id: "p1", status_indicator: "major", status_description: "Partial System Outage" };
    expect(await answerTo(bot.key, general, { meta, page, incident })).toEqual(OK);

    const { message } = await inRoom.next("message.created");
    expect(message.body).toBe("");
    expect(message.cards).toEqual([
      {
        source: "attachment",
        color: "#e67e22",
        parts: [
          { kind: "author", name: "status.example.com", href: "https://status.example.com/" },
          { kind: "title", text: "Elevated API errors <EU>", href: "https://stspg.io/abc123" },
          { kind: "text", html: "<p>We've found the cause.<br>A fix is rolling out.</p>" },
          {
            kind: "fields",
            fields: [
              { title: "Status", html: "<p>Identified</p>", short: true },
              { title: "Impact", html: "<p>Major</p>", short: true },
              { title: "Components", html: "<p>API (Partial outage), Webhooks (Degraded performance)</p>", short: false },
            ],
          },
          { kind: "footer", at: Date.parse("2026-11-13T10:05:00Z") / 1000 },
        ],
      },
    ]);

    // Cloudflare's status page sends no page, and an update without its components.
    const resolved = { ...incident, status: "resolved", incident_updates: [{ status: "resolved", body: "Fixed.", created_at: "2026-11-13T11:00:00Z" }] };
    expect(await answerTo(bot.key, general, { meta, incident: resolved })).toEqual(OK);
    const { message: later } = await inRoom.next("message.created");
    expect(later.cards?.[0]).toMatchObject({ color: "#2fcc66" });
    expect(later.cards?.[0]?.parts).toContainEqual({
      kind: "fields",
      fields: [
        { title: "Status", html: "<p>Resolved</p>", short: true },
        { title: "Impact", html: "<p>Major</p>", short: true },
        { title: "Components", html: "<p>API (Partial outage)</p>", short: false },
      ],
    });
  });

  it("shows Cloudflare's status page's incidents and maintenances, with their latest update, a maintenance in blue with its window", async () => {
    // As https://www.cloudflarestatus.com/docs/notifications shows its generic webhook's body.
    const { administrator, bot, general } = await withBot();
    const inRoom = await connect(general, administrator);
    const meta = { rule_id: "pol_1", rule_name: "All", destination_id: "ch_1", destination_name: "Ember", unsubscribe: "https://www.cloudflarestatus.com/notifications/unsubscribe?token=t" };
    const incident = {
      name: "Elevated API Errors",
      status: "investigating",
      impact: "major",
      incident_type: "incident",
      notification_type: "new",
      shortlink: "https://www.cloudflarestatus.com/incidents/abc123",
      scheduled_for: null,
      scheduled_until: null,
      updated_at: "2026-05-15T10:00:00Z",
      components: [{ id: "c1", name: "API" }, { id: "c2", name: "Workers KV" }],
      latest_update: { id: "u1", status: "investigating", body: "We are investigating elevated error rates in our EU region.", created_at: "2026-05-15T10:00:00Z" },
    };
    expect(await answerTo(bot.key, general, { meta, incident })).toEqual(OK);
    const { message } = await inRoom.next("message.created");
    expect(message.cards).toEqual([
      {
        source: "attachment",
        color: "#e67e22",
        parts: [
          { kind: "author", name: "www.cloudflarestatus.com", href: "https://www.cloudflarestatus.com/" },
          { kind: "title", text: "Elevated API Errors", href: "https://www.cloudflarestatus.com/incidents/abc123" },
          { kind: "text", html: "<p>We are investigating elevated error rates in our EU region.</p>" },
          {
            kind: "fields",
            fields: [
              { title: "Status", html: "<p>Investigating</p>", short: true },
              { title: "Impact", html: "<p>Major</p>", short: true },
              { title: "Components", html: "<p>API, Workers KV</p>", short: false },
            ],
          },
          { kind: "footer", at: Date.parse("2026-05-15T10:00:00Z") / 1000 },
        ],
      },
    ]);

    const maintenance = {
      ...incident,
      name: "Scheduled maintenance in AMS",
      incident_type: "maintenance",
      impact: "none",
      status: "scheduled",
      scheduled_for: "2026-05-20T02:00:00Z",
      scheduled_until: "2026-05-20T06:00:00Z",
      latest_update: { status: "scheduled", body: "Traffic might be re-routed.", created_at: "2026-05-15T12:00:00Z" },
    };
    expect(await answerTo(bot.key, general, { meta, incident: maintenance })).toEqual(OK);
    const { message: scheduled } = await inRoom.next("message.created");
    expect(scheduled.cards?.[0]).toMatchObject({ color: "#3498db" });
    expect(scheduled.cards?.[0]?.parts).toContainEqual({
      kind: "fields",
      fields: [
        { title: "Status", html: "<p>Scheduled</p>", short: true },
        { title: "Window", html: "<p>2026-05-20 02:00 UTC – 2026-05-20 06:00 UTC</p>", short: false },
        { title: "Components", html: "<p>API, Workers KV</p>", short: false },
      ],
    });

    expect(await answerTo(bot.key, general, { meta, incident: { ...maintenance, status: "completed", latest_update: { status: "completed", body: "Done." } } })).toEqual(OK);
    const { message: completed } = await inRoom.next("message.created");
    expect(completed.cards?.[0]).toMatchObject({ color: "#2fcc66" });
  });

  it("keeps a Statuspage incident's latest update in the room, and every update in its thread", async () => {
    const { administrator, bot, general } = await withBot();
    const inRoom = await connect(general, administrator);
    const meta = { unsubscribe: "https://status.example.com/?unsubscribe=x" };
    const page = { id: "p1" };
    const update = (id: string, status: string, body: string, at = "2026-11-23T10:00:00Z") => ({
      meta,
      page,
      incident: { id, name: `Incident ${id}`, status, impact: "major", incident_updates: [{ status, body, created_at: at }] },
    });
    /** The text on the cards of the room's messages that `where` picks, oldest first. */
    const textsIn = async (where: string, ...values: string[]) =>
      ((await roomSql(general, `SELECT cards FROM messages WHERE room_id = ? AND ${where} ORDER BY id`, general, ...values)) as { cards: string }[]).map(
        ({ cards }) => (JSON.parse(cards) as { parts: { kind: string; html?: string }[] }[])[0]!.parts.find((part) => part.kind === "text")?.html,
      );

    expect(await answerTo(bot.key, general, update("i1", "investigating", "Looking."))).toEqual(OK);
    const { message: first } = await inRoom.next("message.created");
    expect(first.parentId).toBeUndefined();
    // While it's the only update, it's in the room alone.
    expect(await textsIn("parent_id = ?", first.id)).toEqual([]);

    // The second brings the first into the thread with it, then the message shows it.
    expect(await answerTo(bot.key, general, update("i1", "resolved", "Fixed.", "2026-11-23T10:30:00Z"))).toEqual(OK);
    expect((await inRoom.next("message.created")).message).toMatchObject({ parentId: first.id, alsoSent: false });
    expect((await inRoom.next("message.updated")).message).toMatchObject({ id: first.id, thread: { count: 1 } });
    expect((await inRoom.next("message.created")).message).toMatchObject({ parentId: first.id, alsoSent: false });
    expect((await inRoom.next("message.updated")).message).toMatchObject({ id: first.id, thread: { count: 2 } });
    const { message: latest } = await inRoom.next("message.updated");
    expect(latest).toMatchObject({ id: first.id, cards: [{ color: "#2fcc66" }] });
    expect(await textsIn("in_room = 1")).toEqual(["<p>Fixed.</p>"]);
    expect(await textsIn("parent_id = ?", first.id)).toEqual(["<p>Looking.</p>", "<p>Fixed.</p>"]);

    // A third goes in after them, and nothing is copied again.
    expect(await answerTo(bot.key, general, update("i1", "postmortem", "What happened.", "2026-11-23T11:00:00Z"))).toEqual(OK);
    expect(await textsIn("parent_id = ?", first.id)).toEqual(["<p>Looking.</p>", "<p>Fixed.</p>", "<p>What happened.</p>"]);

    // One older than the message shows, arriving late, goes in the thread without taking its place, and one it shows
    // already, sent again, goes nowhere.
    expect(await answerTo(bot.key, general, update("i1", "monitoring", "Watching.", "2026-11-23T10:15:00Z"))).toEqual(OK);
    expect(await answerTo(bot.key, general, update("i1", "postmortem", "What happened.", "2026-11-23T11:00:00Z"))).toEqual(OK);
    expect(await textsIn("parent_id = ?", first.id)).toEqual(["<p>Looking.</p>", "<p>Fixed.</p>", "<p>What happened.</p>", "<p>Watching.</p>"]);
    expect(await textsIn("in_room = 1")).toEqual(["<p>What happened.</p>"]);

    // Another incident, and the same incident's id on another page, start threads of their own.
    expect(await answerTo(bot.key, general, update("i2", "investigating", "Looking."))).toEqual(OK);
    expect(await answerTo(bot.key, general, { ...update("i1", "investigating", "Looking."), page: { id: "p2" } })).toEqual(OK);
    expect(await textsIn("in_room = 1")).toEqual(["<p>What happened.</p>", "<p>Looking.</p>", "<p>Looking.</p>"]);

    // Once its message is deleted, an incident's next update starts a new one.
    expect((await api(`/rooms/${general}/${bot.key}/messages/${first.id}`, { method: "DELETE" })).status).toBe(204);
    expect(await answerTo(bot.key, general, update("i1", "postmortem", "Updated."))).toEqual(OK);
    expect(await textsIn("in_room = 1 AND deleted = 0")).toEqual(["<p>Looking.</p>", "<p>Looking.</p>", "<p>Updated.</p>"]);
  });

  it("puts a Statuspage component's change of status in the thread of its page's incident while it isn't resolved", async () => {
    const { bot, general } = await withBot();
    const meta = { unsubscribe: "https://status.example.com/?unsubscribe=x" };
    const page = { id: "p1" };
    const incident = (status: string, body: string) => ({
      meta,
      page,
      incident: { id: "i1", name: "Errors", status, impact: "major", incident_updates: [{ status, body, created_at: "2026-11-23T10:00:00Z" }] },
    });
    const change = (name: string, before: string, after: string, onPage = page) => ({
      meta,
      page: onPage,
      component_update: { created_at: "2026-11-23T10:00:00Z", old_status: before, new_status: after, component_id: name },
      component: { id: name, name, status: after },
    });
    /** The first line of the plain text of the messages `where` picks, oldest first, after the one naming their page. */
    const textsIn = async (where: string, ...values: string[]) =>
      ((await roomSql(general, `SELECT plain_text FROM messages WHERE room_id = ? AND ${where} ORDER BY id`, general, ...values)) as { plain_text: string }[]).map(
        ({ plain_text }) => plain_text.split("\n")[1],
      );

    // With no incident going on, a change shows in the room.
    expect(await answerTo(bot.key, general, change("API", "operational", "degraded_performance"))).toEqual(OK);
    expect(await textsIn("in_room = 1")).toEqual(["API: Operational → Degraded performance"]);

    // While one is, its page's changes go in its thread, after its first update; another page's don't.
    expect(await answerTo(bot.key, general, incident("investigating", "Looking."))).toEqual(OK);
    expect(await answerTo(bot.key, general, change("API", "degraded_performance", "partial_outage"))).toEqual(OK);
    expect(await answerTo(bot.key, general, change("Web", "operational", "partial_outage"))).toEqual(OK);
    expect(await answerTo(bot.key, general, change("Mail", "operational", "partial_outage", { id: "p2" }))).toEqual(OK);
    expect(await answerTo(bot.key, general, incident("resolved", "Fixed."))).toEqual(OK);
    const [{ id: parent }] = (await roomSql(general, "SELECT id FROM messages WHERE room_id = ? AND thread_key IS NOT NULL AND parent_id IS NULL", general)) as [{ id: string }];
    expect(await textsIn("parent_id = ?", parent)).toEqual(["Errors", "API: Degraded performance → Partial outage", "Web: Operational → Partial outage", "Errors"]);
    expect(await textsIn("in_room = 1")).toEqual(["API: Operational → Degraded performance", "Errors", "Mail: Operational → Partial outage"]);

    // Those that come with its resolution go there too, as a status page sends them beside it.
    expect(await answerTo(bot.key, general, change("API", "partial_outage", "operational"))).toEqual(OK);
    expect((await textsIn("parent_id = ?", parent)).at(-1)).toBe("API: Partial outage → Operational");

    // Once it's been resolved a while, they show in the room again.
    await roomSql(general, "UPDATE messages SET thread_open_until = ? WHERE room_id = ? AND id = ?", new Date(Date.now() - 60_000).toISOString(), general, parent);
    expect(await answerTo(bot.key, general, change("Web", "partial_outage", "operational"))).toEqual(OK);
    expect((await textsIn("in_room = 1")).at(-1)).toBe("Web: Partial outage → Operational");
    expect(await textsIn("parent_id = ?", parent)).toHaveLength(5);

    // A postmortem days later doesn't take them in again.
    expect(await answerTo(bot.key, general, incident("postmortem", "What happened."))).toEqual(OK);
    expect(await answerTo(bot.key, general, change("Web", "operational", "degraded_performance"))).toEqual(OK);
    expect((await textsIn("in_room = 1")).at(-1)).toBe("Web: Operational → Degraded performance");
  });

  it("keeps a Statuspage component's change of status out of a maintenance's thread until it begins", async () => {
    const { bot, general } = await withBot();
    const meta = { unsubscribe: "https://status.example.com/?unsubscribe=x" };
    const page = { id: "p1" };
    const maintenance = (status: string, at: string) => ({
      meta,
      page,
      incident: { id: "m1", name: "Database upgrade", status, impact: "maintenance", incident_updates: [{ status, body: status, created_at: at }] },
    });
    const change = (after: string) => ({
      meta,
      page,
      component_update: { created_at: "2026-11-23T10:00:00Z", old_status: "operational", new_status: after, component_id: "API" },
      component: { id: "API", name: "API", status: after },
    });
    const inRoom = async () =>
      ((await roomSql(general, "SELECT plain_text FROM messages WHERE room_id = ? AND in_room = 1 ORDER BY id", general)) as { plain_text: string }[]).map(
        ({ plain_text }) => plain_text.split("\n")[1],
      );

    // While it's only scheduled, a change on its page has nothing to do with it.
    expect(await answerTo(bot.key, general, maintenance("scheduled", "2026-11-23T09:00:00Z"))).toEqual(OK);
    expect(await answerTo(bot.key, general, change("major_outage"))).toEqual(OK);
    expect(await inRoom()).toEqual(["Database upgrade", "API: Operational → Major outage"]);

    // Once it's begun, one goes in its thread.
    expect(await answerTo(bot.key, general, maintenance("in_progress", "2026-11-23T10:00:00Z"))).toEqual(OK);
    expect(await answerTo(bot.key, general, change("under_maintenance"))).toEqual(OK);
    expect(await inRoom()).toEqual(["Database upgrade", "API: Operational → Major outage"]);
  });

  it("shows a Statuspage component's change of status as a line in its new status's color", async () => {
    const { administrator, bot, general } = await withBot();
    const inRoom = await connect(general, administrator);
    const payload = {
      meta: { unsubscribe: "https://status.example.com/?unsubscribe=x" },
      page: { id: "p1", status_indicator: "none", status_description: "All Systems Operational" },
      component_update: { created_at: "2026-11-13T11:00:00Z", new_status: "operational", old_status: "major_outage", id: "u1", component_id: "c1" },
      component: { created_at: "2026-01-01T00:00:00Z", id: "c1", name: "API & Webhooks", status: "operational" },
    };
    expect(await answerTo(bot.key, general, payload)).toEqual(OK);

    const { message } = await inRoom.next("message.created");
    expect(message.cards).toEqual([
      {
        source: "attachment",
        color: "#2fcc66",
        parts: [
          { kind: "author", name: "status.example.com", href: "https://status.example.com/" },
          { kind: "text", html: "<p><strong>API &amp; Webhooks</strong>: Major outage → Operational</p>" },
        ],
      },
    ]);
    expect(message.plainText).toBe("status.example.com\nAPI & Webhooks: Major outage → Operational");
    expect(await answerTo(bot.key, general, { meta: {}, incident: {} })).toEqual(refused(400, "no_text"));
  });

  it("shows a Statuspage update's line breaks, those githubstatus.com writes in HTML too, any other tag as its text, and a postmortem's Markdown", async () => {
    const { administrator, bot, general } = await withBot();
    const inRoom = await connect(general, administrator);
    const meta = { unsubscribe: "https://status.example.com/?unsubscribe=x" };
    // As githubstatus.com writes an update, whose `<br />` Statuspage shows as a line break.
    const resolved = { status: "resolved", body: 'Copilot is available again.<br /><br />Calls using `<Gather input="speech">` failed.<BR>Fixed.', display_at: "2026-11-18T09:34:07Z" };
    const incident = { name: "Disruption with some GitHub services", status: "resolved", impact: "minor", incident_updates: [resolved] };
    expect(await answerTo(bot.key, general, { meta, incident })).toEqual(OK);
    const { message } = await inRoom.next("message.created");
    expect(message.cards?.[0]?.parts).toContainEqual({ kind: "text", html: '<p>Copilot is available again.<br><br>Calls using `&lt;Gather input="speech"&gt;` failed.<br>Fixed.</p>' });

    // A postmortem's update, which Statuspage shows as Markdown, and which says no time it's shown at.
    const postmortem = { status: "postmortem", body: "### Summary\n\nJobs were **delayed**.\n\n- Retried\n- Fixed", display_at: null, created_at: "2026-11-19T18:24:30Z" };
    expect(await answerTo(bot.key, general, { meta, incident: { ...incident, status: "postmortem", incident_updates: [postmortem, resolved] } })).toEqual(OK);
    const { message: published } = await inRoom.next("message.created");
    expect(published.cards).toEqual([
      {
        source: "attachment",
        color: "#2fcc66",
        parts: [
          { kind: "author", name: "status.example.com", href: "https://status.example.com/" },
          { kind: "title", text: "Disruption with some GitHub services" },
          { kind: "text", html: "<div><h4>Summary</h4></div><p>Jobs were <strong>delayed</strong>.</p><ul><li>Retried</li><li>Fixed</li></ul>" },
          {
            kind: "fields",
            fields: [
              { title: "Status", html: "<p>Postmortem</p>", short: true },
              { title: "Impact", html: "<p>Minor</p>", short: true },
            ],
          },
          { kind: "footer", at: Date.parse("2026-11-19T18:24:30Z") / 1000 },
        ],
      },
    ]);

    // An impact or status that names one of every object's properties, such as `constructor`, has no color.
    const source = { kind: "author", name: "status.example.com", href: "https://status.example.com/" };
    expect(slackMessage({ meta, incident: { name: "Odd", impact: "constructor" } })).toEqual({
      markup: "",
      cards: [{ source: "attachment", parts: [source, { kind: "title", text: "Odd" }, { kind: "fields", fields: [{ title: "Impact", html: "<p>Constructor</p>", short: true }] }] }],
    });
    expect(slackMessage({ meta, component_update: { new_status: "__proto__" }, component: { name: "API" } })).toEqual({
      markup: "",
      cards: [{ source: "attachment", parts: [source, { kind: "text", html: "<p><strong>API</strong>: Proto</p>" }] }],
      // A page with no id is known by where it's unsubscribed at.
      threading: { joins: "statuspage:status.example.com" },
    });
  });

  it("answers no_text when neither text nor cards show anything, and msg_too_long for cards longer than a message's markup can be, text and cards longer than a message, or more Markdown than Slack takes", async () => {
    const { bot, general } = await withBot();
    expect(await answerTo(bot.key, general, { attachments: [{ color: "good" }, { fallback: " ", footer: " " }] })).toEqual(refused(400, "no_text"));
    // Each escaped ampersand takes five characters.
    const attachments = Array.from({ length: 25 }, () => ({ text: "&".repeat(900) }));
    expect(await answerTo(bot.key, general, { attachments })).toEqual(refused(400, "msg_too_long"));
    const long = [{ text: "x".repeat(24_000) }, { text: "y".repeat(24_000) }];
    expect(await answerTo(bot.key, general, { attachments: long })).toEqual(refused(400, "msg_too_long"));
    expect(await answerTo(bot.key, general, { text: "Hi", attachments: long })).toEqual(refused(400, "msg_too_long"));
    // Slack takes 12,000 characters of Markdown across a payload's markdown blocks, its attachments' too.
    const markdown = (length: number) => ({ type: "markdown", text: "x".repeat(length) });
    expect(await answerTo(bot.key, general, { blocks: [markdown(6000)], attachments: [{ blocks: [markdown(6001)] }] })).toEqual(refused(400, "msg_too_long"));
    // Within that, a table whose rows each write a cell of the header's 1,500 reads as more markup than a card's part
    // holds, so the card shows nothing, and the payload nothing else.
    const table = [`|${"h|".repeat(1_500)}`, `|${"-|".repeat(1_500)}`, ...Array<string>(2_990).fill("a")].join("\n");
    expect(await answerTo(bot.key, general, { blocks: [{ type: "markdown", text: table }] })).toEqual(refused(400, "no_text"));
    expect(await bodiesIn(general)).toEqual([]);

    expect(await answerTo(bot.key, general, { blocks: [markdown(6000)], attachments: [{ blocks: [markdown(3000)] }] })).toEqual(OK);
  });

  it("refuses to change a message with cards from the room, which its editor offers only to delete", async () => {
    const { general, inRoom, message } = await postedCards({ text: "Deploying", attachments: [{ title: "web" }] });
    inRoom.send({ type: "message.update", messageId: message.id, body: "<p>Changed</p>" });
    expect(await inRoom.next("error")).toEqual({ type: "error", message: "Messages with cards can't be edited.", failed: "message.update" });
    expect(await bodiesIn(general)).toEqual(["<p>Deploying</p>"]);
  });

  it("takes a message's cards away when its bot replaces its text through the bot API", async () => {
    const { bot, general, inRoom, message } = await postedCards({ text: "Deploying", attachments: [{ title: "web" }] });
    const response = await api(messagePath(general, bot.key, message.id), { method: "PUT", body: "Deployed", headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    expect(response.status, await response.clone().text()).toBe(200);
    const { message: updated } = await inRoom.next("message.updated");
    expect(updated).toMatchObject({ id: message.id, body: "Deployed", plainText: "Deployed" });
    expect(updated.cards).toBeUndefined();
    expect(await roomSql(general, "SELECT cards FROM messages WHERE id = ?", message.id)).toEqual([{ cards: null }]);
  });

  it("keeps a message's cards and its plain text when its bot gives it a file", async () => {
    const { bot, general, inRoom, message } = await postedCards({ attachments: [{ title: "Build 42", text: "Passed" }] });
    const form = new FormData();
    form.set("attachment", new File(["Build passed"], "build.log", { type: "text/plain" }));
    const response = await api(messagePath(general, bot.key, message.id), { method: "PUT", body: form });
    expect(response.status, await response.clone().text()).toBe(200);
    const { message: updated } = await inRoom.next("message.updated");
    expect(updated).toMatchObject({ id: message.id, plainText: "Build 42\nPassed", cards: message.cards, attachment: { name: "build.log" } });
  });
});
