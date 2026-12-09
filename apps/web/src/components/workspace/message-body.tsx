import { createElement, useContext, useMemo, useState, type ComponentProps, type ReactNode } from "react";
import { isAppPage, workspacePageOf, type RoomId, type User, type UserId } from "@ember/protocol";
import { displayBody, PRIVATE_ROOM_NAME, type DisplayElement, type DisplayNode, type DisplayPreview } from "@ember/richtext/dom";
import { Lock } from "@/components/icons/iconoir";
import { PageLink } from "@/components/page-link";
import { mentionedPerson, PeopleContext } from "@/hooks/use-directory";
import { usePersonCard } from "@/hooks/use-person-card";
import { roomPath } from "@/hooks/use-route";
import { RoomsContext } from "@/hooks/use-rooms";
import { cn } from "@/lib/utils";
import { CodeBlock } from "./code-block";
import { MessageLinkPreview } from "./message-link-preview";
import { markedRanges, matchesIn, SearchMarks, type Matches } from "./search-marks";
import { AvatarLink, UserAvatar } from "./user-avatar";

/** How many messages one message quotes under the links in it. */
const MESSAGE_LINKS = 3;

/** A message a link in a body points at, on this page's own site. */
export interface MessageLinkTarget {
  roomId: RoomId;
  messageId: string;
}

/**
 * The messages `nodes` links to on `origin`, in the order the links come, each once: a message's permalink,
 * or a thread's, or a reply's in its thread. At most three, which is as many as a message quotes. A link
 * to another site, or to a room without a message, quotes nothing.
 */
export function messageLinksIn(nodes: DisplayNode[], origin = typeof location === "undefined" ? "" : location.origin): MessageLinkTarget[] {
  const found: MessageLinkTarget[] = [];
  const seen = new Set<string>();
  const consider = (href: string | undefined) => {
    if (href === undefined || found.length >= MESSAGE_LINKS) return;
    let url: URL;
    try {
      url = new URL(href, `${origin}/`);
    } catch {
      return;
    }
    if (url.origin !== origin) return;
    const page = workspacePageOf(url.pathname);
    if (page?.page !== "room") return;
    const messageId = page.replyId ?? page.threadId ?? page.messageId;
    if (messageId === undefined) return;
    const key = `${page.roomId}\n${messageId}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ roomId: page.roomId, messageId });
  };
  const walk = (list: DisplayNode[]) => {
    for (const node of list) {
      if (found.length >= MESSAGE_LINKS) return;
      if (node.kind === "preview") {
        consider(node.href);
        walk(node.title);
        walk(node.description);
      } else if (node.kind === "element") {
        if (node.name === "a") consider(node.attrs.href);
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return found;
}

/** React's names for the attributes a message keeps, where they aren't HTML's. */
const PROP_NAMES: Record<string, string> = { datetime: "dateTime", "xml:lang": "xmlLang" };

/** Elements whose whitespace the browser doesn't show, which React won't put in them. */
const TABLE_PARTS = new Set(["table", "thead", "tbody", "tfoot", "tr"]);

/** What a mention of someone no one knows shows. */
export const UNKNOWN_PERSON = "☒";

/**
 * What a stored body shows, or null when it can't be shown. `plainText` is the body's, which tells when a
 * message is only the link its preview is of, and a preview can't link to the page's own host.
 */
export function shownBody(body: string, plainText: string): DisplayNode[] | null {
  try {
    return displayBody(body, plainText, location.hostname);
  } catch (error) {
    console.error("Could not show a message", error);
    return null;
  }
}

interface Props {
  /** The text, as `displayBody` says it shows. */
  nodes: DisplayNode[];
  /** Whom it mentions, as the message named them, for those the people directory doesn't list yet. */
  mentions: User[];
  /** Shows it large, as a message of nothing but emoji shows. */
  emoji?: boolean;
  /** What follows the text: in its last paragraph, when it ends with one, or else after the quotes. */
  trailing?: ReactNode;
  /** Quotes the messages it links to under it. Off for a part of a bot's card, whose cards quote theirs once, under them all. */
  quotes?: boolean;
  className?: string;
}

/**
 * A message's text, built from `displayBody`'s nodes rather than set as markup, with what a search's
 * results mark in it (`SearchMarks`) marked. `.message-content` in index.css styles it.
 */
export function MessageBody({ nodes, mentions, emoji = false, trailing, quotes = true, className }: Props) {
  const marks = useContext(SearchMarks);
  const matches = marks && matchesIn(nodes, marks);
  const last = nodes.at(-1);
  const inLastParagraph = trailing !== undefined && last?.kind === "element" && last.name === "p";
  const children = nodes.map((node, index) => nodeOf(node, mentions, inLastParagraph && index === nodes.length - 1 ? trailing : undefined, false, matches));
  if (quotes) children.push(createElement(MessageQuotes, { key: "quotes", nodes }));
  if (trailing !== undefined && !inLastParagraph) children.push(trailing);
  return createElement("div", { dir: "auto", className: cn("message-content", emoji && "text-[2.4em] leading-[1.4]", className) }, ...children);
}

/** The messages `nodes` links to, quoted one under another, at most three, less the first `skip` that are quoted already. */
export function MessageQuotes({ nodes, skip = 0 }: { nodes: DisplayNode[]; skip?: number }) {
  const targets = useMemo(() => messageLinksIn(nodes).slice(skip), [nodes, skip]);
  return targets.map(({ roomId, messageId }) => createElement(MessageLinkPreview, { key: `${roomId}\n${messageId}`, roomId, messageId }));
}

/** `node` as React draws it, with `trailing` after its text, inside a link if `inLink`, and the `matches` in its text marked. */
function nodeOf(node: DisplayNode, mentions: User[], trailing?: ReactNode, inLink = false, matches: Matches | null = null): ReactNode {
  if (node.kind === "text") return markedRanges(node.value, matches?.get(node));
  if (node.kind === "mention") return createElement(Mention, { userId: node.userId, mentions, inLink });
  // @here, @channel or @everyone, in semibold as a person's name is in a mention of them.
  if (node.kind === "special-mention") return createElement("span", { className: "font-semibold" }, `@${node.mention}`);
  if (node.kind === "room-mention") return createElement(RoomMention, { roomId: node.roomId, inLink });
  if (node.kind === "preview") return createElement(LinkPreview, { preview: node, mentions, inLink });
  const shown = TABLE_PARTS.has(node.name) ? node.children.filter((child) => child.kind !== "text" || child.value.trim() !== "") : node.children;
  const children = shown.map((child) => nodeOf(child, mentions, undefined, inLink || node.name === "a", matches));
  if (trailing !== undefined) children.push(" ", trailing);
  const props = Object.fromEntries(Object.entries(node.attrs).map(([name, value]) => [PROP_NAMES[name] ?? name, value]));
  switch (node.name) {
    case "a":
      return createElement(MessageLink, props, ...children);
    case "pre":
      return createElement(CodeBlock, { ...props, block: node }, ...children);
    case "li":
      return createElement("li", { ...props, "data-list": holdsOnlyAList(node) || undefined }, ...children);
    default:
      return createElement(node.name, props, ...children);
  }
}

/**
 * A mention, styled by Campfire's autocomplete.css: the person's avatar, as tall as the line and linking
 * to their page, then their name as they're named now, in semibold, every time they're mentioned, which
 * all opens their card, as Slack's mentions do. The avatar is a `.btn`'s weight, which its `ch` is
 * measured in. Unlike Campfire's, the mention isn't lifted over what follows, such as the next message's
 * Message options. In a link, the avatar is only an image, as a link can't hold another, and it opens no
 * card, as a tap there follows the link.
 */
function Mention({ userId, mentions, inLink }: { userId: UserId; mentions: User[]; inLink: boolean }) {
  const person = mentionedPerson(useContext(PeopleContext), mentions, userId);
  const opensCard = usePersonCard(inLink ? undefined : person);
  if (!person) return UNKNOWN_PERSON;
  const avatar = "absolute inset-y-0 start-[0.1ch] size-[1.1em] font-medium";
  return (
    <span {...opensCard} className="relative inline-flex items-center ps-[calc(1.1em+1ch/3)] leading-[1.1em] font-semibold">
      {inLink ? <UserAvatar user={person} className={avatar} /> : <AvatarLink user={person} reach="none" card className={avatar} />}
      {person.name}
    </span>
  );
}

/**
 * A mention of a room, as Slack shows one of a channel: its name after a #, in semibold, linking to it, for
 * someone in it, and for anyone else, a lock and "private room", which tells nothing of the room and goes
 * nowhere, as the project's owner picked (2026-11-21). In a link, the name is only text, as a link can't
 * hold another. Until the sidebar loads, which says who's in what, it's only the #.
 */
function RoomMention({ roomId, inLink }: { roomId: RoomId; inLink: boolean }) {
  const rooms = useContext(RoomsContext);
  if (rooms === null) return "#";
  const room = rooms.get(roomId);
  if (!room) {
    return (
      <span className="font-semibold whitespace-nowrap text-message-muted">
        <Lock className="inline-block size-[1em] align-[-0.125em]" /> {PRIVATE_ROOM_NAME}
      </span>
    );
  }
  const name = `#${room.name}`;
  if (inLink) return <span className="font-semibold">{name}</span>;
  return (
    <PageLink href={roomPath(room.id)} className="font-semibold no-underline hover:underline">
      {name}
    </PageLink>
  );
}

/**
 * A link preview, laid out as Slack lays out a link's: a card 716px wide where there's room and 108px tall,
 * of the page's title in bold on one line, its description on two, and its site's icon and name, with its
 * image at the end, cropped to a square as tall as the card. Without a description it's 82px tall. Under
 * 475px wide, as in a thread beside the room or on a phone, the title takes two lines and the description
 * none. Where the title links to the page, the whole card does, for a pointer only, as the title is the
 * link to it a keyboard or screen reader reaches, and the card's edge darkens under the pointer; a link in
 * the description still goes where it leads. Its pictures load as they near the screen, as a room can hold
 * a lot of them, and without a referrer (`RemoteImage`).
 * In a link, nothing in it links, as a link can't hold another.
 */
function LinkPreview({ preview, mentions, inLink }: { preview: DisplayPreview; mentions: User[]; inLink: boolean }) {
  const linked = preview.href !== undefined && !inLink;
  const title = preview.title.map((node) => nodeOf(node, mentions, undefined, inLink || linked));
  const described = preview.description.length > 0;
  const page = preview.href === undefined ? undefined : pageOf(preview.href);
  return (
    <div
      className={cn(
        "@container relative mt-1 mb-1.5 flex w-[716px] max-w-full overflow-clip rounded-[12px] border bg-background whitespace-normal",
        described ? "h-[108px]" : "h-[82px]",
        linked && "transition-[border-color,box-shadow] duration-75 hover:border-message-muted/45 hover:shadow-xs",
      )}
    >
      <div className={cn("flex min-w-0 grow flex-col justify-center p-3", preview.image !== undefined && "border-e")}>
        <div className="mb-1 truncate text-[15px] leading-[1.25] font-bold text-message-ink @max-[475px]:line-clamp-2 @max-[475px]:whitespace-normal">
          {linked
            ? createElement(MessageLink, { href: preview.href, className: "text-message-ink no-underline filter-none after:absolute after:inset-0" }, ...title)
            : title}
        </div>
        {described && (
          <div className="line-clamp-2 text-[13px] leading-[1.25] text-message-ink/80 @max-[475px]:hidden [&_a]:relative">
            {preview.description.map((node) => nodeOf(node, mentions, undefined, inLink))}
          </div>
        )}
        {page !== undefined && <SiteName key={page.origin} page={page} className={cn(described && "pt-1")} />}
      </div>
      {preview.image !== undefined && <RemoteImage src={preview.image} alt="" className={cn("shrink-0 object-cover", described ? "size-[106px]" : "size-20")} />}
    </div>
  );
}

/**
 * The site a link preview's `page` is on, as Slack names it under the text: its icon, the /favicon.ico of the
 * page's origin, which goes where a site has none, and its host's name, without a leading www. In the dark the
 * icon sits on white, as most are drawn for a browser's light tabs, where Slack shows a site's touch icon,
 * which has its own ground.
 */
function SiteName({ page, className }: { page: URL; className?: string }) {
  const [iconShown, setIconShown] = useState(true);
  return (
    <div className={cn("flex min-w-0 items-center text-[13px] leading-[1.25] text-message-muted", className)}>
      {iconShown && <RemoteImage src={new URL("/favicon.ico", page).href} alt="" onError={() => setIconShown(false)} className="me-2 size-4 shrink-0 rounded-[4px] dark:bg-white" />}
      <span className="truncate">{page.hostname.replace(/^www\./, "")}</span>
    </div>
  );
}

/** The address of a link preview's page, where it names a site. */
function pageOf(href: string): URL | undefined {
  const url = urlOf(href);
  return url?.hostname ? url : undefined;
}

/** A list item that holds only a list, as Lexxy nests one list in another, which shows no marker of its own. */
function holdsOnlyAList(item: DisplayElement): boolean {
  const children = item.children.filter((child) => child.kind !== "text" || child.value.trim() !== "");
  return children.length === 1 && children[0]!.kind === "element" && ["ul", "ol"].includes(children[0]!.name);
}

/**
 * An image another site serves, as a link preview's or a bot card's is: loaded once it's near the
 * screen, and without a referrer, so the site doesn't learn which Ember shows it. The site still sees
 * the reader's IP address, which only serving the image through the Worker would hide.
 */
export function RemoteImage(props: Omit<ComponentProps<"img">, "referrerPolicy">) {
  return <img loading="lazy" {...props} referrerPolicy="no-referrer" />;
}

/**
 * A link in a message: an address on this site opens in place, without a page load for one of the app's
 * pages, and any other in a new tab.
 */
export function MessageLink({ href, ...props }: ComponentProps<"a">) {
  if (href === undefined) return <a {...props} />;
  const url = urlOf(href);
  if (url?.origin !== location.origin) return <a href={href} target="_blank" rel="noopener" {...props} />;
  return isAppPage(url.pathname) ? <PageLink href={url.pathname + url.search + url.hash} {...props} /> : <a href={href} {...props} />;
}

function urlOf(href: string): URL | null {
  try {
    return new URL(href, location.href);
  } catch {
    return null;
  }
}
