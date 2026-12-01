import type { CardAction, UserId } from "@ember/protocol";
import { CALL_ACTIONS, type AppId, type CallDecision } from "@ember/protocol/apps";
import { AI_SETTINGS } from "@ember/protocol/prompts";
import { ToolError, type EmberTool } from "../assistant/tool-calls";
import type { SlackPayload } from "../bots/slack";
import type { Env } from "../env";
import { workspace, type AppCallAccess, type AskedBy } from "../workspace";
import { toolCard, type Clicked } from "./cards";
import { appConnector } from "./connector";
import type { ReadApp, UnreadApp } from "./mcp";

// Connected apps' tools as @ember and the agents use them: an administrator picks them for each
// (Workspace.pickAgentTools), the room gives them to the model beside Ember's own (tool-calls.ts), and
// every call asks first, on a card only whoever asked sees (waiting-calls.ts), which they allow or not,
// unless the administrator has that agent's calls of the tool always allowed: those are made at once,
// with nothing posted, as the room's typing line says which tool the agent is using, in a room open to
// everyone, but never in a DM or a private room, where nothing said goes to an app unless someone there
// allows it. A tool that answers with a card of its own, in Slack's Block Kit, has the room shown it,
// and a click on a button of that card calls the tool it names, for whoever clicked (cards.ts). In
// someone's direct conversation with an agent, a call of a tool of an app they've signed in to
// themselves goes as them, with their sign-in, and always asks them first. The model never has an
// app's address or its token: it names a tool, and Ember calls it.

/**
 * A connected app's tool picked for an agent: its app, by its id and name, and the tool as its server
 * described it when it was picked, with the JSON Schema of what it takes as JSON, as the Workspace
 * hands it to a room, and whether the agent's calls of it are made without asking first. One that's
 * whoever asked's `own` is called as them, with the sign-in they made to its app themselves, in their
 * direct conversation with the agent, and never without asking first.
 */
export interface PickedTool {
  appId: AppId;
  appName: string;
  name: string;
  title: string | null;
  description: string;
  takes: string;
  fingerprint: string;
  alwaysAllowed: boolean;
  own?: true;
}

/** An app's tool as a model was given it: the name the model calls it by, `as`, and which tool that is, as it was picked, and whether as whoever asked's `own`. */
export type GivenTool = Pick<PickedTool, "appId" | "appName" | "name" | "fingerprint" | "own"> & { as: string };

/** `tool` as its model was given it, without what the model read of it. */
export const givenAs = ({ as, appId, appName, name, fingerprint, own }: GivenTool): GivenTool => ({ as, appId, appName, name, fingerprint, ...(own && { own }) });

/** The longest name a provider takes for a tool, of letters, digits, `_` and `-`. */
const MAX_NAME_LENGTH = 64;

const plain = (text: string) => text.replace(/[^A-Za-z0-9_-]+/g, "_");

/**
 * A connected app's tool picked for an agent that it isn't given: one its app has changed since it was
 * picked, which stays set aside until an administrator picks it again, or one its app no longer has,
 * `gone`. The agent is told of it all the same (`setAsideTool`).
 */
export interface SetAsidePick extends Pick<PickedTool, "appId" | "appName" | "name"> {
  gone: boolean;
}

/** What an agent is told of a tool set aside for it, which names it, and whether its app still has it. */
type ToldOf = Omit<SetAsidePick, "appId">;

/**
 * `picked`, each by the name its model calls it by: its app's name, then its own, as providers take a
 * name, cut to what they take, and numbered where two would be the same, or the same as one `given` before.
 */
export function givenTools<T extends Pick<PickedTool, "appName" | "name">>(picked: readonly T[], given: readonly string[] = []): Array<T & { as: string }> {
  const taken = new Set(given);
  return picked.map((tool) => {
    const app = plain(tool.appName).replace(/^_+|_+$/g, "").slice(0, 20) || "app";
    const name = `${app}__${plain(tool.name)}`.slice(0, MAX_NAME_LENGTH);
    let as = name;
    for (let n = 2; taken.has(as); n++) as = `${name.slice(0, MAX_NAME_LENGTH - `_${n}`.length)}_${n}`;
    taken.add(as);
    return { ...tool, as };
  });
}

/** What a model reads of an app's tool: whose it is, that each call waits to be allowed, or is made at once, or goes as whoever asked, and the app's own words for it, which are the app's. */
const describedAs = ({ appName, title, description, alwaysAllowed, own }: PickedTool) =>
  [
    own
      ? `A tool of ${appName}, an app this workspace's administrators connected, which the person you're answering has signed in to themselves: here, a call of it is made as them. Each call waits until they allow it, so call it only when they asked for what it does, with what they'd expect.`
      : alwaysAllowed
        ? `A tool of ${appName}, an app this workspace's administrators connected. Each call is made at once, with nobody asked, so call it only when the person you're answering asked for what it does, with what they'd expect.`
        : `A tool of ${appName}, an app this workspace's administrators connected. Each call waits until the person you're answering allows it, so call it only when they asked for what it does, with what they'd expect.`,
    title === null ? "" : `${appName} calls it: ${title}`,
    description === "" ? "" : `${appName} describes it: ${description}`,
  ]
    .filter((line) => line !== "")
    .join("\n");

/**
 * Whether the room still allows a call made without asking first, as it's about to be made: why not, if
 * it doesn't, as once the agent's calls of the tool ask first there, as they do once it's private, or the
 * agent, the question or its thread is gone.
 */
export type AllowsCall = () => Promise<string | null>;

/** Shows the room the card a tool answered a call with, as a Slack payload, answering why it couldn't, if it couldn't. */
export type ShowsCard = (card: SlackPayload) => Promise<string | null>;

/**
 * The tool `given` for `agentId`'s model, answering whoever `asked`: with its description and what it
 * takes for a question, `described`, or without them going on from a call, whose request lists them
 * already. It asks first, unless the agent's calls of it are always allowed, which `allows` being there
 * says: such a call is made at once, while the room `allows` it. The room is shown the card a call is
 * answered with, if it is with one, through `cards`.
 */
export function appTool(env: Env, agentId: UserId, given: GivenTool, asked: AskedBy, { described, allows, cards }: { described?: PickedTool; allows?: AllowsCall; cards?: ShowsCard } = {}): EmberTool {
  const unshowable = (input: Record<string, unknown>) => (written(input).length > MAX_SHOWN_INPUT_LENGTH ? TOO_LONG_TO_SHOW : null);
  return {
    name: given.as,
    description: described ? describedAs(described) : "",
    takes: described ? (JSON.parse(described.takes) as Record<string, unknown>) : { type: "object" },
    ...(!allows && { asksFirst: true as const, unaskable: unshowable }),
    run: (input) => called(env, agentId, given, input, asked, allows, cards),
  };
}

/** Whether the sign-in to the app asked as `access` has ended, so that its server isn't asked until an administrator signs in again, or the person whose own it is does. */
export const hasEnded = (access: Pick<AppCallAccess, "signedIn" | "key">) => access.signedIn && access.key === null;

/** What's said of an app whose sign-in has ended, to a model whose call of its tool isn't made, and to an administrator who has its tools read. */
export const signInEnded = (appName: string) => `Ember's sign-in to ${appName} has ended. An administrator has to sign in to it again, on its page.`;

/** What's said to a model of a call an app's server refused as more than Ember's sign-in to it allows, which signing in again asks for. */
export const wantsMoreAccess = (appName: string) => `${appName} says this takes more access than Ember's sign-in to it has. An administrator has to sign in to it again, on its page, to allow it.`;

/** What's said to a model of a call that was to go as the person it's answering, whose own sign-in to the app has ended, or who has signed out of it since it was to. */
export const ownSignInEnded = (appName: string) =>
  `The sign-in to ${appName} of the person you're answering has ended. They have to sign in to it again, under Apps on their profile, or sign out of it there to use the one this workspace shares.`;

/** What's said to a model of a call an app's server refused as more than the own sign-in of the person it's answering allows, which their signing in again asks for. */
export const ownWantsMoreAccess = (appName: string) =>
  `${appName} says this takes more access than the sign-in to it of the person you're answering has. They have to sign in to it again, under Apps on their profile, to allow it.`;

/**
 * Why Ember won't call `pick`, as its agent is told: its app has changed it since it was picked, or no
 * longer has it, `gone`, and who can do something about that, for the agent to tell whoever asked.
 */
export const whyNotCalled = ({ appName, name, gone }: ToldOf) =>
  gone
    ? `${appName} no longer has ${name}, which was picked for you, so Ember can't call it. An administrator can see this on ${appName}'s page, under ${AI_SETTINGS}.`
    : `${appName} has changed ${name} since it was picked for you, so Ember won't call it until an administrator picks it again on your page, under ${AI_SETTINGS}.`;

/** What a model is told of a call of a tool that's set aside (`whyNotCalled`). */
export const notCalled = (pick: ToldOf) => `Not run: ${whyNotCalled(pick)} Answer without it, and say so.`;

/**
 * `pick`, set aside, as its model is given it, by the name it would call it by, `as`: it runs nothing,
 * but tells the model why it can't be used and who can give it back, so that an agent asked for what it
 * did says that, and not only that it can't, which tells nobody what to do.
 */
export function setAsideTool(pick: SetAsidePick & { as: string }): EmberTool {
  return {
    name: pick.as,
    description: `${pick.name}, a tool of ${pick.appName}, an app this workspace's administrators connected, which you can't use now. ${whyNotCalled(pick)} When someone asks for what it does, say so. Calling it runs nothing.`,
    // Nothing, written as strict function calling takes it, as the room's own tools are.
    takes: { type: "object", properties: {}, additionalProperties: false },
    run: async () => {
      throw new ToolError(notCalled(pick));
    },
  };
}

/** Why a call isn't made of a tool that isn't its agent's to call any more. */
export class ToolGone extends ToolError {}

/** What a model is told of a call made without asking first that the room doesn't allow any more. */
export const CALL_NOT_ALLOWED_NOW = "Not run: this conversation doesn't allow calls of it without asking first any more.";

/** What a model is told, after what a call answered, once the room has been shown the card its tool answered with. */
export const shownAsCard = (appName: string) => `(The room has been shown this on a card from ${appName}, so there's no need to write it out again, or to make a card of it.)`;

/**
 * What a model reads of calling `tool` with `input` for `agentId` (`answered`), once the room has been
 * shown the card the call was answered with, if it was with one, through `cards`, which the model is
 * then told.
 */
async function called(env: Env, agentId: UserId, tool: GivenTool, input: Record<string, unknown>, asked: AskedBy, allows?: AllowsCall, cards?: ShowsCard): Promise<string> {
  const { text, blocks } = await answered(env, agentId, tool, input, asked, allows);
  return blocks !== undefined && cards && (await carded(tool, blocks, cards)) ? `${text}\n\n${shownAsCard(tool.appName)}` : text;
}

/**
 * What a click on a button of a tool's card comes to, by `clicked`: what calling `tool` with `input`,
 * what the button holds, for `agentId`, whose card it is, was answered with (`answered`), its text,
 * and the card to put in the clicked one's place, if it was answered with one Ember draws. The click
 * is its own leave: nobody is asked first, as whoever clicked chose to, and it's they who `asked`.
 */
export async function calledFromCard(env: Env, agentId: UserId, tool: GivenTool, input: Record<string, unknown>, clicked: Clicked, asked: AskedBy): Promise<{ text: string; card: SlackPayload | null }> {
  const { text, blocks } = await answered(env, agentId, tool, input, asked);
  return { text, card: blocks === undefined ? null : toolCard(tool, blocks, clicked) };
}

/**
 * What calling `tool` with `input` for `agentId` comes to, once someone allowed it, or at once, while
 * the room `allows` it, as the agent's calls of it are always allowed: what its app answered, its text
 * and the Block Kit blocks beside it, if any, or why not, thrown, in words for a model. The Workspace
 * says where it goes, as it finds the tool then: one no longer picked for the agent, changed since, or,
 * with nobody asked, no longer always allowed, isn't called, and neither is one the room doesn't allow
 * any more, or one of an app whose sign-in has ended. A call made with nobody asked is logged, by its
 * tool, as nothing in the room keeps it. One its server refuses as more than Ember's sign-in allows has
 * the Workspace keep what its server asked for, for an administrator to sign in again with. One its
 * server describes another way than when it was picked, or no longer lists, isn't called: its app's
 * tools are read again, which sets it aside, and the model is told who can give it back (`notCalled`),
 * or, where they couldn't be, only what the call found. A tool that's whoever `asked`'s own is called
 * as them, with the sign-in they made to its app themselves, or not at all once that has ended: what
 * its server asks for beyond it is kept for them, and what it lists to them isn't read as the app's
 * tools, so that one it describes to them another way isn't set aside.
 */
async function answered(env: Env, agentId: UserId, tool: GivenTool, input: Record<string, unknown>, asked: AskedBy, allows?: AllowsCall): Promise<{ text: string; blocks?: string }> {
  const access = await workspace(env).appToolCall(agentId, tool, allows !== undefined, tool.own ? asked : undefined);
  if (!access) throw new ToolGone(`Not run: ${tool.as} isn't one of your tools any more${allows ? ", or each call of it has to be allowed now" : ""}.`);
  if (hasEnded(access)) throw new ToolError(`Not run: ${(access.own ? ownSignInEnded : signInEnded)(tool.appName)}`);
  const refused = allows ? await allows() : null;
  if (refused !== null) {
    console.error(`A call of the tool ${tool.name} of app ${tool.appId} wasn't made without asking first: ${refused}`);
    throw new ToolError(CALL_NOT_ALLOWED_NOW);
  }
  if (allows) console.log(`${agentId} called the tool ${tool.name} of app ${tool.appId} without asking first`);
  const { text, failed, changed, scope, blocks } = await appConnector(env).call(access.url, access.key, { name: tool.name, fingerprint: tool.fingerprint }, input);
  const [setAside] = await Promise.all([changed && !access.own ? readAgain(env, tool, access) : null, scope !== undefined && wantsScope(env, tool, scope, access)]);
  if (scope !== undefined) throw new ToolError(`Not run: ${(access.own ? ownWantsMoreAccess : wantsMoreAccess)(tool.appName)}`);
  if (setAside) throw new ToolError(notCalled(setAside));
  if (failed) throw new ToolError(text);
  return { text, ...(blocks !== undefined && { blocks }) };
}

/**
 * Whether the room was shown `blocks`, the Block Kit blocks `tool`'s app answered a call with, as
 * JSON, as the tool's card. Blocks Ember doesn't draw whole aren't shown, and neither are ones the room
 * can't keep: the model has the call's text all the same.
 */
async function carded(tool: GivenTool, blocks: string, show: ShowsCard): Promise<boolean> {
  const card = toolCard(tool, blocks);
  if (!card) return false;
  try {
    const unshown = await show(card);
    if (unshown !== null) console.error(`The card the tool ${tool.name} of app ${tool.appId} answered with wasn't shown: ${unshown}`);
    return unshown === null;
  } catch (error) {
    console.error(`Showing the card the tool ${tool.name} of app ${tool.appId} answered with failed: ${error instanceof Error ? error.name : "unknown error"}`);
    return false;
  }
}

/**
 * Reads the tools of `tool`'s app again, asked as `access` has it, once a call has found its server no
 * longer lists the tool as it was picked, so that the agents' pages say so, and how it's described now,
 * or that its server has no tools any more: the tool as it's set aside then, or null where it isn't. A
 * server that doesn't answer, or an app changed meanwhile, leaves the app as it was, and the tool
 * uncalled all the same.
 */
async function readAgain(env: Env, tool: GivenTool, access: AppCallAccess): Promise<SetAsidePick | null> {
  try {
    // What crosses from the connector is typed as what can cross, which the tools' schemas aren't known to be.
    const read = (await appConnector(env).read(access.url, access.key, true)) as ReadApp | UnreadApp;
    if ("error" in read || !(await workspace(env).keepAppRead(tool.appId, read, access))) return null;
    const listed = read.tools.find(({ name }) => name === tool.name);
    return listed?.fingerprint === tool.fingerprint ? null : { appId: tool.appId, appName: tool.appName, name: tool.name, gone: !listed };
  } catch (error) {
    console.error(`Reading the tools of app ${tool.appId} again, after a call found one changed, failed: ${error instanceof Error ? error.name : "unknown error"}`);
    return null;
  }
}

/** Has the Workspace keep the `scope` that `tool`'s app, asked as `access` has it, refused a call for want of. A Workspace that can't be told leaves the call refused all the same. */
async function wantsScope(env: Env, tool: GivenTool, scope: string, access: AppCallAccess): Promise<void> {
  try {
    await workspace(env).keepAppScopeWanted(tool.appId, scope, access);
  } catch (error) {
    console.error(`Keeping what app ${tool.appId} asked for beyond its sign-in failed: ${error instanceof Error ? error.name : "unknown error"}`);
  }
}

/** The block a call's card has its buttons in. */
const CALL_BLOCK = "ember.call";

/**
 * The most characters of what a tool is called with that the card of a call that waits shows, as JSON:
 * a call with more is never asked for, so that nobody allows what they couldn't read.
 */
export const MAX_SHOWN_INPUT_LENGTH = 3_000;

/** What a model is told of a call with more than a card shows. */
export const TOO_LONG_TO_SHOW = `Not run: what you called it with is longer than the ${MAX_SHOWN_INPUT_LENGTH.toLocaleString("en-US")} characters, as JSON, that the call's card can show. Call it with less.`;

/** What a tool is called with as JSON, as its length is counted against what a card shows. */
const written = (input: Record<string, unknown>) => JSON.stringify(input, null, 2);

/** The most characters a value can have to show on its field's line, as one line, rather than under it. */
const MAX_LINE_VALUE_LENGTH = 60;

/** What a call's card says once it's answered, or once it waited too long. */
export const CALL_OUTCOMES = {
  allow: (who: string) => `Allowed by ${who}.`,
  deny: (who: string) => `Not allowed by ${who}.`,
  late: () => "Nobody allowed this in time, so it wasn't run. Ask again to try once more.",
};

/** Text shown as it's written: a name like `:tada:` in what a tool is called with is shown as it goes to the app, not as an emoji. */
const plainText = (text: string) => ({ type: "plain_text", text, emoji: false });

/** Rich text's text, shown as it's written, as a link, a mention or an emoji's name in it doesn't become one, in `style`. */
const richText = (text: string, style?: { bold?: true; italic?: true }) => ({ type: "text", text, ...(style && { style }) });

/** A field of what a tool is called with by name, as its card labels it: `issue_number` and `perPage` as "Issue number" and "Per page". */
export function labelOf(field: string): string {
  const words = field
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s_-]+/)
    .filter((word) => word !== "")
    .map((word, index) => (index > 0 && /^[A-Z][a-z]/.test(word) ? word.toLowerCase() : word));
  if (words.length === 0) return field;
  return [words[0]!.charAt(0).toUpperCase() + words[0]!.slice(1), ...words.slice(1)].join(" ");
}

const isOneShortLine = (text: string) => text.length <= MAX_LINE_VALUE_LENGTH && !/[\r\n]/.test(text);

/** `text` with each line break a line feed, as a quote shows it: a carriage return breaks the line where it goes, but a browser shows one as a space. */
const withLineFeeds = (text: string) => text.replace(/\r\n?/g, "\n");

/**
 * How a card shows a value of what a tool is called with: on its field's line, if it's a short line of text, a
 * number, true or false, nothing, or a short list of those; or else under it, text as a quote, with its line
 * breaks, and anything else as the JSON it goes as.
 */
function shownValue(value: unknown): { line: Record<string, unknown> } | { under: Record<string, unknown> } {
  if (value === null || (Array.isArray(value) && value.length === 0)) return { line: richText("none", { italic: true }) };
  if (value === "") return { line: richText("empty", { italic: true }) };
  if (typeof value === "number" || typeof value === "boolean") return { line: richText(String(value)) };
  if (typeof value === "string") return isOneShortLine(value) ? { line: richText(value) } : { under: { type: "rich_text_quote", elements: [richText(withLineFeeds(value))] } };
  // A list on one line, where nothing in it could be read as two.
  const listed = Array.isArray(value) && value.every((item) => typeof item === "number" || (typeof item === "string" && item.trim() !== "" && !item.includes(","))) ? value.join(", ") : null;
  if (listed !== null && isOneShortLine(listed)) return { line: richText(listed) };
  return { under: { type: "rich_text_preformatted", elements: [richText(JSON.stringify(value, null, 2))] } };
}

/**
 * What a tool is called with, as rich text blocks: each field by its label, the short ones a line each, then
 * the rest, each under its label, every value as the model wrote it, so that nobody allows what they can't see.
 */
function inputBlocks(input: Record<string, unknown>): Record<string, unknown>[] {
  const fields = Object.entries(input).map(([field, value]) => ({ label: richText(`${labelOf(field)}:`, { bold: true }), shown: shownValue(value) }));
  const lines = fields.flatMap(({ label, shown }) => ("line" in shown ? [[label, richText(" "), shown.line]] : []));
  const under = fields.flatMap(({ label, shown }) => ("under" in shown ? [{ type: "rich_text_section", elements: [label] }, shown.under] : []));
  return [
    ...(lines.length > 0 ? [{ type: "rich_text", elements: [{ type: "rich_text_section", elements: lines.flatMap((line, index) => (index === 0 ? line : [richText("\n"), ...line])) }] }] : []),
    ...(under.length > 0 ? [{ type: "rich_text", elements: under }] : []),
  ];
}

/** The blocks every card of a call starts with: its `header`, the tool and what it's called with, as the app and the model wrote them, and a `note` under them. */
function callBlocks(header: string, { name }: GivenTool, input: Record<string, unknown>, note: string): Record<string, unknown>[] {
  const nothing = Object.keys(input).length === 0;
  return [
    { type: "header", text: plainText(header) },
    { type: "section", text: plainText(nothing ? `${name}, with nothing` : `${name}, with:`) },
    ...inputBlocks(input),
    { type: "context", elements: [plainText(note)] },
  ];
}

/**
 * What the card of a call that waits says, to whoever asked, the only one who sees it, of as whom the call
 * goes: with Ember's token or sign-in, or, for a tool that's their `own`, as them.
 */
export const callNote = ({ appName, own }: Pick<GivenTool, "appName" | "own">) =>
  own ? `It goes to ${appName} as you, with the sign-in you made to it yourself.` : `It goes to ${appName} with the token an administrator connected it with.`;

/**
 * The card of a call that waits, as a Slack payload: who wants to use which app, the tool and what it's
 * called with, and Allow once and Deny, or, once it's answered, `outcome` in their place.
 */
export function callCard(botName: string, tool: GivenTool, input: Record<string, unknown>, outcome?: string): SlackPayload {
  const button = (decision: CallDecision, label: string, style?: string) => ({ type: "button", text: plainText(label), action_id: CALL_ACTIONS[decision], ...(style && { style }) });
  const note = outcome ?? callNote(tool);
  return {
    blocks: [
      ...callBlocks(`${botName} wants to use ${tool.appName}`, tool, input, note),
      ...(outcome === undefined ? [{ type: "actions", block_id: CALL_BLOCK, elements: [button("allow", "Allow once", "primary"), button("deny", "Deny")] }] : []),
    ],
  };
}

/** What the button `action` answers a call that waits with, or undefined for any other button. */
export function callDecisionOf({ id, blockId }: CardAction): CallDecision | undefined {
  if (blockId !== CALL_BLOCK) return undefined;
  return id === CALL_ACTIONS.allow ? "allow" : id === CALL_ACTIONS.deny ? "deny" : undefined;
}
