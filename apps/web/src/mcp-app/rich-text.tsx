import { createElement, useMemo, type ReactNode } from "react";
import { isWebImage, MAX_PREVIEW_SIZE, type Card, type DirectoryUser, type Message, type Room, type RoomId, type StoredFile, type User, type UserId } from "@ember/protocol";
import type { OutsideAppSession } from "@ember/protocol/outside";
import { displayBody, PRIVATE_ROOM_NAME, type DisplayElement, type DisplayNode, type DisplayPreview } from "@ember/richtext/dom";
import { Attachment as AttachmentIcon, Download, Lock } from "@/components/icons/iconoir";
import { cn } from "@/lib/utils";
import { useOutsideFileLink } from "./client";

const PROP_NAMES: Record<string, string> = { datetime: "dateTime", "xml:lang": "xmlLang" };
const TABLE_PARTS = new Set(["table", "thead", "tbody", "tfoot", "tr"]);

interface MessageContentProps {
  message: Message;
  session: OutsideAppSession;
  /** Whether the view reaches Ember directly, rather than through the tool-polling fallback. */
  realtime: boolean;
  peopleById: Map<UserId, DirectoryUser>;
  roomsById: Map<RoomId, Room>;
  onOpenLink: (url: string) => void;
  onSelectRoom: (roomId: RoomId) => void;
}

/** Resolves a relative Ember path (`/files/...`, `/previews/...`) against the connected Ember origin. */
export function resolveEmberUrl(url: string, apiOrigin: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith("/")) return `${apiOrigin}${url}`;
  return url;
}

/** Formats plain text written in the MCP App composer into clean sanitized HTML paragraphs for `message.create`. */
export function plainTextToMessageHtml(text: string): string {
  const escaped = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
  return escaped
    .split(/\n{2,}/)
    .map((para) => `<p>${para.replace(/\n/g, "<br>")}</p>`)
    .join("");
}

/**
 * Safely renders a stored Ember message body (via `@ember/richtext/dom`'s `displayBody` AST, never
 * `dangerouslySetInnerHTML`), plus signed attachments and bot cards inside Claude's sandbox.
 */
export function McpMessageContent({ message, session, realtime, peopleById, roomsById, onOpenLink, onSelectRoom }: MessageContentProps) {
  const { apiOrigin } = session;
  const apiHost = useMemo(() => {
    try {
      return new URL(apiOrigin).hostname;
    } catch {
      return "";
    }
  }, [apiOrigin]);

  const nodes = useMemo(() => {
    if (!message.body) return [];
    try {
      return displayBody(message.body, message.plainText, apiHost);
    } catch {
      return [{ kind: "text", value: message.plainText } satisfies DisplayNode];
    }
  }, [message.body, message.plainText, apiHost]);

  if (message.deleted) {
    return <p className="text-sm italic text-muted-foreground">This message was deleted.</p>;
  }
  if (message.joined) {
    return <p className="text-sm text-muted-foreground">Joined the room.</p>;
  }

  return (
    <div className="flex flex-col gap-1.5">
      {nodes.length > 0 && (
        <div dir="auto" className="message-content text-[14px] leading-[1.45] text-message-ink">
          {nodes.map((node, i) => (
            <RenderNode
              key={i}
              node={node}
              mentions={message.mentions}
              peopleById={peopleById}
              roomsById={roomsById}
              onOpenLink={onOpenLink}
              onSelectRoom={onSelectRoom}
            />
          ))}
        </div>
      )}
      {message.attachment && <McpAttachment file={message.attachment} session={session} realtime={realtime} onOpenLink={onOpenLink} />}
      {message.cards && message.cards.length > 0 && (
        <div className="flex flex-col gap-1.5 pt-0.5">
          {message.cards.map((card, index) => (
            <McpBotCard key={index} card={card} onOpenLink={onOpenLink} />
          ))}
        </div>
      )}
    </div>
  );
}

function RenderNode({
  node,
  mentions,
  peopleById,
  roomsById,
  onOpenLink,
  onSelectRoom,
}: {
  node: DisplayNode;
  mentions: User[];
  peopleById: Map<UserId, DirectoryUser>;
  roomsById: Map<RoomId, Room>;
  onOpenLink: (url: string) => void;
  onSelectRoom: (roomId: RoomId) => void;
}): ReactNode {
  if (node.kind === "text") return node.value;
  if (node.kind === "special-mention") return <span className="font-semibold text-foreground">@{node.mention}</span>;
  if (node.kind === "mention") {
    const person = peopleById.get(node.userId) ?? mentions.find((m) => m.id === node.userId);
    return <span className="rounded bg-hover px-1 py-0.5 font-semibold text-foreground">@{person?.name ?? "Unknown"}</span>;
  }
  if (node.kind === "room-mention") {
    const room = roomsById.get(node.roomId);
    if (!room) {
      return (
        <span className="inline-flex items-center gap-0.5 font-semibold text-message-muted">
          <Lock className="size-3" />
          {PRIVATE_ROOM_NAME}
        </span>
      );
    }
    return (
      <button
        type="button"
        onClick={() => onSelectRoom(room.id)}
        className="inline cursor-pointer rounded bg-hover px-1 py-0.5 font-semibold text-foreground hover:underline"
      >
        #{room.kind === "direct" ? "direct" : room.name}
      </button>
    );
  }
  if (node.kind === "preview") {
    return <McpLinkPreview preview={node} onOpenLink={onOpenLink} />;
  }
  const el = node as DisplayElement;
  const shown = TABLE_PARTS.has(el.name) ? el.children.filter((c) => c.kind !== "text" || c.value.trim() !== "") : el.children;
  const children = shown.map((child, idx) => (
    <RenderNode key={idx} node={child} mentions={mentions} peopleById={peopleById} roomsById={roomsById} onOpenLink={onOpenLink} onSelectRoom={onSelectRoom} />
  ));
  const props: Record<string, unknown> = Object.fromEntries(Object.entries(el.attrs).map(([name, value]) => [PROP_NAMES[name] ?? name, value]));
  if (el.name === "a") {
    const href = typeof el.attrs.href === "string" ? el.attrs.href : "";
    return (
      <a
        href={href}
        onClick={(event) => {
          event.preventDefault();
          if (href) onOpenLink(href);
        }}
        className="text-link underline decoration-1 underline-offset-2 hover:opacity-80"
      >
        {children}
      </a>
    );
  }
  if (el.name === "pre") {
    return (
      <pre className="my-1.5 overflow-x-auto rounded-md border border-border bg-surface p-2.5 font-mono text-xs text-foreground">
        {children}
      </pre>
    );
  }
  return createElement(el.name, props, ...children);
}

function plainNodes(nodes: DisplayNode[]): string {
  return nodes
    .map((n) => {
      if (n.kind === "text") return n.value;
      if (n.kind === "special-mention") return `@${n.mention}`;
      if (n.kind === "element") return plainNodes(n.children);
      return "";
    })
    .join("");
}

function McpLinkPreview({ preview, onOpenLink }: { preview: DisplayPreview; onOpenLink: (url: string) => void }) {
  const titleText = plainNodes(preview.title);
  const descText = plainNodes(preview.description);
  const href = preview.href;
  return (
    <button
      type="button"
      disabled={!href}
      onClick={() => href && onOpenLink(href)}
      className="mt-1 flex w-full max-w-md cursor-pointer flex-col gap-0.5 rounded-lg border border-border bg-surface px-3 py-2 text-start transition-colors hover:bg-hover disabled:cursor-default"
    >
      {titleText && <span className="text-sm font-semibold text-foreground">{titleText}</span>}
      {descText && <span className="line-clamp-2 text-xs text-muted-foreground">{descText}</span>}
      {href && <span className="truncate text-[11px] text-link">{href}</span>}
    </button>
  );
}

/**
 * Ember's address of what shows `file` in its message: the file itself for a video, a sound or a GIF
 * small enough to play, its preview for another picture that has one, the file for a small picture
 * that hasn't, or null for a file shown as a link.
 */
function shownAddressOf(file: StoredFile): string | null {
  const small = file.byteSize <= MAX_PREVIEW_SIZE;
  if (file.contentType.startsWith("video/") || file.contentType.startsWith("audio/") || (file.contentType === "image/gif" && small)) return file.url;
  return file.previewUrl ?? (isWebImage(file.contentType) && small ? file.url : null);
}

function McpAttachment({ file, session, realtime, onOpenLink }: { file: StoredFile; session: OutsideAppSession; realtime: boolean; onOpenLink: (url: string) => void }) {
  const url = resolveEmberUrl(file.url, session.apiOrigin);
  const downloadUrl = resolveEmberUrl(file.downloadUrl, session.apiOrigin);
  const shown = shownAddressOf(file);
  // Ember opens a file for a session's cookie, which the sandbox hasn't got, so it's shown from a link
  // made for this connection, while opening it hands its address to the person's browser.
  const src = useOutsideFileLink(shown, session, realtime);

  if (shown !== null && src !== null) {
    if (file.contentType.startsWith("video/")) {
      return <video src={src} crossOrigin="anonymous" controls preload="metadata" className="max-h-72 max-w-full rounded-lg border border-border bg-surface" />;
    }
    if (file.contentType.startsWith("audio/")) {
      return <audio src={src} crossOrigin="anonymous" controls preload="metadata" className="w-full max-w-sm" />;
    }
    return (
      <button
        type="button"
        onClick={() => onOpenLink(url)}
        className="block w-fit max-w-full cursor-pointer overflow-hidden rounded-lg border border-border bg-surface"
        title={`Open ${file.name}`}
      >
        <img src={src} crossOrigin="anonymous" alt={file.name} loading="lazy" className="max-h-64 max-w-full object-contain" />
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={() => onOpenLink(downloadUrl)}
      className="flex w-fit max-w-full cursor-pointer items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-start text-sm hover:bg-hover"
    >
      <AttachmentIcon className="size-4 flex-none text-muted-foreground" />
      <span className="truncate font-medium text-foreground">{file.name}</span>
      <Download className="size-3.5 flex-none text-muted-foreground" />
    </button>
  );
}

function McpBotCard({ card, onOpenLink }: { card: Card; onOpenLink: (url: string) => void }) {
  const barColor =
    card.color === "good" ? "bg-positive" : card.color === "warning" ? "bg-warning" : card.color === "danger" ? "bg-negative" : "bg-border";
  return (
    <div className="relative max-w-lg overflow-hidden rounded-lg border border-border bg-surface py-2.5 pe-3 ps-4 text-sm">
      <span aria-hidden="true" className={cn("absolute inset-y-0 start-0 w-1", barColor)} />
      <div className="flex flex-col gap-1">
        {card.parts.map((part, i) => {
          if (part.kind === "title" || part.kind === "header") {
            return part.kind === "title" && part.href ? (
              <button
                key={i}
                type="button"
                onClick={() => onOpenLink(part.href!)}
                className="w-fit cursor-pointer text-start font-semibold text-link hover:underline"
              >
                {part.text}
              </button>
            ) : (
              <div key={i} className="font-semibold text-foreground">
                {part.text}
              </div>
            );
          }
          if (part.kind === "text") {
            return (
              <p key={i} className="text-xs text-message-ink">
                {part.html.replace(/<[^>]+>/g, "")}
              </p>
            );
          }
          if (part.kind === "fields") {
            return (
              <div key={i} className="grid grid-cols-2 gap-2 pt-0.5 text-xs">
                {part.fields.map((field, j) => (
                  <div key={j} className={cn(!field.short && "col-span-2")}>
                    {field.title && <div className="font-semibold text-foreground">{field.title}</div>}
                    <div className="text-message-muted">{field.html.replace(/<[^>]+>/g, "")}</div>
                  </div>
                ))}
              </div>
            );
          }
          if (part.kind === "footer") {
            return (
              <div key={i} className="text-[11px] text-muted-foreground">
                {part.text}
              </div>
            );
          }
          return null;
        })}
      </div>
    </div>
  );
}
