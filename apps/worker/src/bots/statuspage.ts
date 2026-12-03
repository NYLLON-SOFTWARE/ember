import { parseParts, showsAnything, type Card, type CardField, type CardPart } from "@ember/protocol";
import { cardAddress } from "@ember/richtext";
import { markdownHtml, MAX_MARKDOWN_LENGTH } from "./markdown";
import { escapeText, plainTextHtml, utcTime } from "./mrkdwn";
import type { Threading } from "./slack";

// What Atlassian Statuspage's webhooks send (https://support.atlassian.com/statuspage/docs/enable-webhook-notifications/),
// which pages such as githubstatus.com offer their subscribers: its own JSON, with no `text`, so tools that only
// know Statuspage can post to a bot's Slack-compatible address. Cloudflare's status page sends the same `{ meta, incident }`
// from its generic webhook (https://www.cloudflarestatus.com/docs/notifications), with the incident's `latest_update`
// in place of its list of updates. An incident shows as a card of the status page it's from, its name, linked, its
// latest update as the page shows it, its status, impact and affected components, in a bar the color of its impact,
// green once it's resolved, and a maintenance as one in blue with its window; a component's change of status shows as
// a line under the page it's from.

type Payload = Record<string, unknown>;

/** Statuspage's colors for an incident's impact, and for a component's status. */
const COLORS: Record<string, string> = {
  minor: "#f1c40f",
  major: "#e67e22",
  critical: "#e74c3c",
  maintenance: "#3498db",
  operational: "#2fcc66",
  degraded_performance: "#f1c40f",
  partial_outage: "#e67e22",
  major_outage: "#e74c3c",
  under_maintenance: "#3498db",
};

/** The statuses that end an incident or a maintenance, whose card turns green. */
const ENDED = new Set(["resolved", "postmortem", "completed"]);

/** A line break as HTML writes it, which Statuspage shows in an update, as githubstatus.com's have them. */
const LINE_BREAK = /<br\s*\/?>/gi;

/** The card a Statuspage webhook's payload shows, or null when `payload` isn't one. */
export function statuspageCard(payload: Payload): Card | null {
  if (!isObject(payload.meta)) return null;
  const source = sourceOf(payload.meta);
  if (isObject(payload.incident)) return incidentCard(payload.incident, source);
  if (isObject(payload.component_update)) return componentCard(payload.component_update, isObject(payload.component) ? payload.component : {}, source);
  return null;
}

/**
 * The status page a payload is from, as the card's author: the host its subscribers unsubscribe at, such as
 * status.claude.com, linked to the page. Statuspage names the page no other way: its shortlinks are all stspg.io.
 */
function sourceOf(meta: Payload): CardPart | null {
  const unsubscribe = addressOf(meta.unsubscribe);
  if (!unsubscribe) return null;
  const { protocol, host } = new URL(unsubscribe);
  return { kind: "author", name: host, href: `${protocol}//${host}/` };
}

/** The most of a thread's key or scope a message keeps, which a page's id or host and an incident's never come near. */
const MAX_THREAD_KEY_LENGTH = 200;

/**
 * How a payload's message ties to the others from its page, so the room shows each incident once: an
 * incident's updates go in its first one's thread, keyed by its id and its page, the page's id or else the host
 * it's unsubscribed at, as ids are only a page's own, and while it's underway, a component's change of status
 * on its page goes there too. Undefined for an incident without an id, and for a component's change of status
 * from a page that names itself no way.
 */
export function statuspageThreading(payload: Payload): Threading | undefined {
  if (!isObject(payload.meta)) return undefined;
  const page = (isObject(payload.page) ? stringOf(payload.page.id).trim() : "") || hostOf(payload.meta.unsubscribe);
  const scope = `statuspage:${page}`.slice(0, MAX_THREAD_KEY_LENGTH);
  if (isObject(payload.incident)) {
    const incident = stringOf(payload.incident.id).trim();
    if (!incident) return undefined;
    const status = statusOf(payload.incident);
    const phase = ENDED.has(status) ? "over" : status === "scheduled" ? "upcoming" : "underway";
    const at = isoOf(updatedAt(payload.incident));
    return { key: `${scope}:${incident}`.slice(0, MAX_THREAD_KEY_LENGTH), scope, ...(at && { at }), phase };
  }
  return isObject(payload.component_update) && page ? { joins: scope } : undefined;
}

/** The host of the address `url` names, or "" when it names none. */
function hostOf(url: unknown): string {
  const address = addressOf(url);
  return address ? new URL(address).host : "";
}

/** When an incident's latest update was shown, or made, or else when the incident last changed. */
function updatedAt(incident: Payload): unknown {
  const update = latestUpdate([...listOf(incident.incident_updates), incident.latest_update]);
  return update?.display_at ?? update?.created_at ?? incident.updated_at;
}

/** A time a payload says, as an ISO string, so two compare as text, or undefined when it says none. */
function isoOf(value: unknown): string | undefined {
  const seconds = secondsOf(value);
  return seconds === undefined ? undefined : new Date(seconds * 1000).toISOString();
}

/** An incident's status as its latest update says it, or as the incident does. */
function statusOf(incident: Payload): string {
  return stringOf(latestUpdate([...listOf(incident.incident_updates), incident.latest_update])?.status) || stringOf(incident.status);
}

/**
 * An incident: its name linked to its shortlink, its latest update, its status, impact and the components it
 * affects; or a maintenance, which Statuspage gives the impact `maintenance` and Cloudflare the `incident_type`, with
 * its window in place of its impact.
 */
function incidentCard(incident: Payload, source: CardPart | null): Card | null {
  const update = latestUpdate([...listOf(incident.incident_updates), incident.latest_update]);
  const status = statusOf(incident);
  const maintenance = incident.incident_type === "maintenance" || incident.impact === "maintenance";
  const impact = maintenance ? "maintenance" : stringOf(incident.impact_override) || stringOf(incident.impact);
  const name = stringOf(incident.name).trim();
  const href = addressOf(incident.shortlink);
  const fields: CardField[] = [
    ...field("Status", label(status), true),
    ...field("Impact", maintenance ? "" : label(impact), true),
    ...field("Window", windowOf(incident.scheduled_for, incident.scheduled_until), false),
    ...field("Components", componentsOf(update, incident), false),
  ];
  const body = updateHtml(update);
  const at = secondsOf(updatedAt(incident));
  const candidates: (CardPart | null)[] = [
    source,
    name ? { kind: "title", text: name, ...(href && { href }) } : null,
    body ? { kind: "text", html: body } : null,
    fields.length > 0 ? { kind: "fields", fields } : null,
    at === undefined ? null : { kind: "footer", at },
  ];
  const parts = parseParts(candidates.filter((part) => part !== null), addressOf);
  if (!showsAnything(parts)) return null;
  const color = ENDED.has(status) ? COLORS.operational : colorOf(impact);
  return { source: "attachment", ...(color && { color }), parts };
}

/**
 * An update's text as Statuspage shows it: a postmortem's Markdown, and any other update's lines, with the line
 * breaks it writes in HTML too, though any other tag stays the text it's written in. A postmortem with more
 * Markdown than a Slack payload can hold shows as text.
 */
function updateHtml(update: Payload | undefined): string {
  const text = stringOf(update?.body);
  if (update?.status === "postmortem" && text.length <= MAX_MARKDOWN_LENGTH) return markdownHtml(text);
  return plainTextHtml(text.replace(LINE_BREAK, "\n"), false);
}

/** A component's change of status, on one line: its name, and its status before and after. */
function componentCard(update: Payload, component: Payload, source: CardPart | null): Card | null {
  const name = stringOf(component.name).trim();
  const after = stringOf(update.new_status) || stringOf(component.status);
  const before = stringOf(update.old_status);
  if (!name || !after) return null;
  const change = before && before !== after ? `${label(before)} → ${label(after)}` : label(after);
  const color = colorOf(after);
  const line: CardPart = { kind: "text", html: `<p><strong>${escapeText(name)}</strong>: ${escapeText(change)}</p>` };
  return { source: "attachment", ...(color && { color }), parts: source ? [source, line] : [line] };
}

/** The update an incident's subscribers were last told of: the one shown latest, or the first listed when none says when. */
function latestUpdate(updates: unknown[]): Payload | undefined {
  let latest: Payload | undefined;
  for (const update of updates) {
    if (!isObject(update)) continue;
    if (!latest || (secondsOf(update.display_at ?? update.created_at) ?? -Infinity) > (secondsOf(latest.display_at ?? latest.created_at) ?? -Infinity)) latest = update;
  }
  return latest;
}

/** The components an incident affects, each in its status: those its update names, or else those the incident lists. */
function componentsOf(update: Payload | undefined, incident: Payload): string {
  const affected = listOf(update?.affected_components).flatMap((component) =>
    isObject(component) && stringOf(component.name) ? [[stringOf(component.name), stringOf(component.new_status)]] : [],
  );
  const listed = listOf(incident.components).flatMap((component) =>
    isObject(component) && stringOf(component.name) ? [[stringOf(component.name), stringOf(component.status)]] : [],
  );
  return (affected.length > 0 ? affected : listed).map(([name, status]) => (status ? `${name} (${label(status)})` : name!)).join(", ");
}

/** A maintenance's window, from when it's scheduled until when, in UTC, or "" for an incident, which has none. */
function windowOf(from: unknown, until: unknown): string {
  const start = secondsOf(from);
  if (start === undefined) return "";
  const end = secondsOf(until);
  return end === undefined ? utcTime(start) : `${utcTime(start)} – ${utcTime(end)}`;
}

/** A field of `title` over `value`, or none when there's no value. */
function field(title: string, value: string, short: boolean): CardField[] {
  const html = plainTextHtml(value, false);
  return html ? [{ title, html, short }] : [];
}

/** A status or impact as Statuspage shows it: `partial_outage` as "Partial outage". */
const label = (value: string) => {
  const words = value.replace(/_/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Statuspage's color for an impact or a component's status, or undefined for any other, even a name every object has, such as `constructor`. */
const colorOf = (value: string) => (Object.hasOwn(COLORS, value) ? COLORS[value] : undefined);

/** A moment Statuspage writes, in seconds, or undefined when it isn't one. */
function secondsOf(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : Math.floor(time / 1000);
}

/** An address in a payload that a card can show, a web address on a named host, or undefined. */
const addressOf = (url: unknown) => (typeof url === "string" ? cardAddress(url, "") : undefined);

const isObject = (value: unknown): value is Payload => typeof value === "object" && value !== null && !Array.isArray(value);

const stringOf = (value: unknown) => (typeof value === "string" ? value : "");

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
