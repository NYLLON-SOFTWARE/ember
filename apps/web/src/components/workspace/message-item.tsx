import { memo, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import type { CardAction, EphemeralMessage, Me, Message, User } from "@ember/protocol";
import { isAllEmoji } from "@ember/richtext/dom";
import { NavArrowRight } from "@/components/icons/iconoir";
import { PageLink } from "@/components/page-link";
import { useAccount } from "@/hooks/use-account";
import { BlockingContext } from "@/hooks/use-blocking";
import { ReportingContext } from "@/hooks/use-reporting";
import { PeopleContext } from "@/hooks/use-directory";
import { usePersonCard } from "@/hooks/use-person-card";
import { messagePath, permalinkOf, personPath, threadPath } from "@/hooks/use-route";
import { cardsQuote, dateTimeLabel, lastReplyLabel, timeLabel } from "@/lib/messages";
import { isPending, type PendingMessage } from "@/lib/room-state";
import { cn } from "@/lib/utils";
import { AgentBadge, isAgent } from "./agent-badge";
import { Attachment } from "./attachment";
import { BotCards } from "./bot-card";
import { HuddleShown, HuddleSummary, HuddleTile, HuddleTitle, isLive } from "./huddle-message";
import { MessageActionsMenu, type MessageActionsHandle } from "./message-actions-menu";
import { MessageBody, shownBody } from "./message-body";
import { MessageBoosts } from "./message-boosts";
import { FixedMessageEditor, MessageEditor, type MessageEditorHandle } from "./message-editor";
import { UploadCard } from "./upload-card";
import { AvatarLink, UserAvatar } from "./user-avatar";

export interface MessageActions {
  /** Returns whether the reaction was sent. */
  boost: (messageId: string, content: string) => boolean;
  /** Returns whether the deletion was sent. */
  unboost: (boostId: string) => boolean;
  /** Returns whether the edit was sent. */
  edit: (messageId: string, body: string) => boolean;
  /** Returns whether the deletion was sent. */
  remove: (messageId: string) => boolean;
  /** Clicks a button that acts on one of a message's cards, answering whether its bot took the click, once the room says. */
  click: (messageId: string, action: CardAction) => Promise<boolean>;
}

/**
 * Opens and closes messages' editors, which the room keeps, so that Up Arrow can open one too, and
 * writes replies in its composer.
 */
export interface MessageEditors {
  /** Opens a message's editor, or focuses it where it's open already, keeping what's written in it. */
  open: (messageId: string) => void;
  /** Closes a message's editor, returning focus to the composer. */
  close: (messageId: string) => void;
  /** Returns focus to the composer, as a message deleted from its editor or More actions goes. */
  returnFocus: () => void;
  /** Keeps a message's editor while it's open, for `open` to focus; called with null as it goes. */
  attach: (messageId: string, editor: MessageEditorHandle | null) => void;
  /** Writes a reply in the composer, starting with `quote`, in place of what's written there. */
  reply: (quote: string) => void;
}

/** The room a thread's panel shows beside, as the reader reads its name, and whether it's a DM. */
export interface ThreadPlace {
  roomName: string;
  direct: boolean;
}

interface Props {
  message: Message | PendingMessage;
  me: Me;
  threaded: boolean;
  /** Whether the message's editor is open in its place. */
  editing: boolean;
  /** What can be done to the message, or null where nothing can, as in a room that's gone. */
  actions: MessageActions | null;
  editors: MessageEditors;
  /**
   * Where a message in a thread's panel is, the thread's message or a reply: there it has no summary of
   * the thread, nor Reply in thread, and a reply also sent to the room says so.
   */
  thread?: ThreadPlace;
  /** Whether the message's thread is open beside its room, which marks it there, as Slack does. */
  open?: boolean;
  /** The name of the room the message is in, which a join line says its author joined, unless `thread` names it. */
  roomName?: string;
  /** Why a failed pending message couldn't be sent, overriding `message.failedReason` or "Not sent". */
  failedReason?: string;
  /** Retries sending a failed pending message. */
  onRetry?: () => void;
  /** Discards a failed pending message. */
  onDiscard?: () => void;
}

/**
 * What shows in place of a message whose text can't be shown, with no author, time, actions or
 * reactions. As `.message--failed.center` does, it centers the message, whose avatar's column stays
 * empty, and fades it, and the text wiggles in a dashed red outline.
 */
function UnrenderableMessage() {
  return (
    <article className="mx-auto grid w-fit grid-cols-[36px_minmax(0,1fr)] gap-x-2 px-5 pt-2 opacity-50 max-md:grid-cols-[30px_minmax(0,1fr)] max-md:gap-x-2.5 max-md:px-3">
      <p className="col-start-2 animate-wiggle py-1 text-center text-sm leading-normal text-message-ink outline outline-dashed outline-negative motion-reduce:animate-none">
        Failed to load message content
      </p>
    </article>
  );
}

/** How many replies a thread has, as its summary and its panel say it. */
export const repliesLabel = (count: number) => (count === 1 ? "1 reply" : `${count} replies`);

/**
 * The summary of a message's thread under it, as Slack's is: the faces of the people who replied last, how
 * many replies there are, and when the newest came, which hovering turns to View thread. It opens the thread.
 */
function ThreadSummary({ message }: { message: Message }) {
  const { count, latestAt, people } = message.thread!;
  const latest = lastReplyLabel(new Date(latestAt));
  return (
    <PageLink
      href={threadPath(message.roomId, message.id)}
      className={cn(
        "group/summary @container col-span-full mt-1 mb-0.5 -ml-[5px] flex w-[min(100%,520px)] items-center gap-2 rounded-lg border border-transparent py-1 pr-2 pl-1 text-[13px] leading-[18px] text-message-muted no-underline",
        "hover:border-message-border hover:bg-background focus-visible:border-message-border focus-visible:bg-background touch:min-h-11 touch:w-auto touch:max-w-full",
      )}
    >
      <span aria-hidden className="flex flex-none gap-1">
        {people.map((person) => (
          <UserAvatar key={person.id} user={person} square className="block size-6 rounded-[4px]" />
        ))}
      </span>
      <strong className="flex-none font-bold text-link">{repliesLabel(count)}</strong>
      <span className="min-w-0 truncate group-hover/summary:hidden group-focus-visible/summary:hidden">
        Last reply <span className="@max-[400px]:hidden">{latest.long}</span>
        <span className="hidden @max-[400px]:inline">{latest.short}</span>
      </span>
      <span className="hidden min-w-0 truncate group-hover/summary:inline group-focus-visible/summary:inline">View thread</span>
      <NavArrowRight className="ml-auto size-4 flex-none opacity-0 group-hover/summary:opacity-100 group-focus-visible/summary:opacity-100" />
    </PageLink>
  );
}

/** A line over a reply's text saying where it's from, or where else it went. */
const CONTEXT = "mb-px max-w-[min(100%,560px)] truncate text-[13px] leading-[18px] text-message-muted";
const CONTEXT_LINK = "text-message-muted no-underline hover:text-link hover:underline";

/**
 * Over a reply outside its thread's panel, as in the room or search results: the start of the message it
 * replies to, which opens the thread at the reply. In the panel, over a reply also sent to the room: that
 * it was, linking to it there.
 */
function ReplyContext({ message, thread }: { message: Message; thread?: ThreadPlace }) {
  if (thread) {
    const link = (
      <PageLink href={messagePath(message.roomId, message.id)} className={CONTEXT_LINK}>
        {thread.direct ? "direct message" : `#${thread.roomName}`}
      </PageLink>
    );
    return <p className={CONTEXT}>{thread.direct ? <>Also sent as {link}</> : <>Also sent to {link}</>}</p>;
  }
  return (
    <p className={CONTEXT}>
      replied to a thread:{" "}
      <PageLink href={threadPath(message.roomId, message.parentId!, message.id)} className={CONTEXT_LINK}>
        {message.parentText || "This message was deleted."}
      </PageLink>
    </p>
  );
}

interface StandInProps {
  message: Message;
  thread?: ThreadPlace;
  open?: boolean;
}

/**
 * A message that keeps its place without showing itself: no author, time, text, actions or reactions,
 * but what `children` says of it, and its thread's summary under it, outside its thread. A blank square
 * stands in for its avatar, with the space above a run's first message, so it doesn't read as the
 * message before it going on.
 */
function StandIn({ message, thread, open, children }: StandInProps & { children: ReactNode }) {
  return (
    <article
      className={cn(
        "group/message relative grid grid-cols-[36px_minmax(0,1fr)] gap-x-2 px-5 pt-1 max-md:grid-cols-[30px_minmax(0,1fr)] max-md:gap-x-2.5 max-md:px-3",
        open && "bg-hover",
      )}
    >
      <div aria-hidden className="mt-2 size-9 rounded-[6px] bg-border max-md:size-[30px]" />
      <div data-body-content className="col-start-2 min-w-0 py-1">
        {children}
        {!thread && message.thread && <ThreadSummary message={message} />}
      </div>
    </article>
  );
}

/** A message deleted while its thread has replies, which keeps its place for them. */
function DeletedMessage(place: StandInProps) {
  return (
    <StandIn {...place}>
      <p className="text-[15px] leading-[22px] text-message-muted">This message was deleted.</p>
    </StandIn>
  );
}

/** What a message from someone you've blocked collapses to. */
export const BLOCKED_MESSAGE = "Message from someone you blocked";

/**
 * A message from someone you've blocked, collapsed, as Discord collapses them, to a button that shows it,
 * so the replies around it still make sense.
 */
function BlockedMessage({ onShow, ...place }: StandInProps & { onShow: () => void }) {
  return (
    <StandIn {...place}>
      <button
        type="button"
        onClick={onShow}
        className="cursor-pointer rounded-[4px] text-start text-[15px] leading-[22px] text-message-muted hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
      >
        {BLOCKED_MESSAGE}
      </button>
    </StandIn>
  );
}

// The names below are the people directory's, which follow a rename, read where they're shown, so a
// change to the directory doesn't render every message again.

/**
 * The author's name as the people directory lists them now, which runs to an ellipsis rather than wrap,
 * linking to their page and opening their card, as Slack's does, then the agent badge for an AI agent.
 */
function Author({ user }: { user: User }) {
  const listed = useContext(PeopleContext).get(user.id) ?? user;
  const opensCard = usePersonCard(user);
  return (
    <>
      <strong className="truncate font-bold text-message-ink">
        <PageLink href={personPath(user.id)} {...opensCard} className="hover:underline">
          {listed.name}
        </PageLink>
      </strong>
      {isAgent(listed) && <AgentBadge />}
    </>
  );
}

/**
 * The line a DM started as someone joined the workspace opens with, as Slack's does: their avatar, name
 * and when they joined, as a message's header shows them, then that they joined, in muted type. It's no
 * message, so it has no permalink, actions or reactions.
 */
export function JoinedItem({ user, at }: { user: User; at: string }) {
  const { name } = useAccount();
  const joined = new Date(at);
  return (
    <article className="relative grid grid-cols-[36px_minmax(0,1fr)] gap-x-2 px-5 pt-1 max-md:grid-cols-[30px_minmax(0,1fr)] max-md:gap-x-2.5 max-md:px-3">
      <AvatarLink user={user} square card className="mt-2 size-9 max-md:size-[30px]" />
      <div className="col-start-2 min-w-0 py-1">
        <h3 className="flex min-h-[22px] items-baseline gap-2 text-[15px] leading-[22px] max-md:flex-wrap max-md:gap-x-2 max-md:gap-y-0.5">
          <Author user={user} />
          <time dateTime={at} title={dateTimeLabel(joined)} className="text-xs leading-[18px] whitespace-nowrap text-message-muted">
            {timeLabel(joined)}
          </time>
        </h3>
        <p className="text-[15px] leading-[22px] text-message-muted">joined {name}</p>
      </div>
    </article>
  );
}

/** What a message only its reader sees says beside its author, as Slack says it of an app's ephemeral message. */
export const ONLY_YOU = "Only visible to you";

/**
 * A message only the reader sees, as the card of a call that waits on them, as Slack shows an app's
 * ephemeral message: its author and time, saying so beside them, as an edited message says it's edited,
 * then its text and cards, whose buttons act. It's none of the room's messages, so it has no permalink,
 * actions or reactions.
 */
export function EphemeralItem({ message, actions }: { message: EphemeralMessage; actions: MessageActions | null }) {
  const created = new Date(message.createdAt);
  const shown = useMemo(() => shownBody(message.body, message.plainText), [message.body, message.plainText]);
  return (
    <article className="relative grid grid-cols-[36px_minmax(0,1fr)] gap-x-2 px-5 pt-1 max-md:grid-cols-[30px_minmax(0,1fr)] max-md:gap-x-2.5 max-md:px-3">
      <AvatarLink user={message.creator} square card className="mt-2 size-9 max-md:size-[30px]" />
      <div className="col-start-2 min-w-0 py-1">
        <h3 className="flex min-h-[22px] items-baseline gap-2 text-[15px] leading-[22px] max-md:flex-wrap max-md:gap-x-2 max-md:gap-y-0.5">
          <Author user={message.creator} />
          <time dateTime={message.createdAt} title={dateTimeLabel(created)} className="text-xs leading-[18px] whitespace-nowrap text-message-muted">
            {timeLabel(created)}
          </time>
          <span className="text-xs leading-[18px] text-message-muted">{ONLY_YOU}</span>
        </h3>
        {message.body !== "" && shown && <MessageBody nodes={shown} mentions={[]} className="touch:pr-8" />}
        <BotCards cards={message.cards} className="touch:pr-8" onAction={actions ? (action) => actions.click(message.id, action) : undefined} />
      </div>
    </article>
  );
}

/**
 * What a join line says in place of its text (`Message.joined`): that its author joined the room, by the
 * name it has now, as Slack's say who joined a channel, and as `JoinedItem` says who joined the workspace.
 */
function JoinedRoom({ roomName, className }: { roomName: string | undefined; className?: string }) {
  return <p className={cn("text-[15px] leading-[22px] text-message-muted", className)}>{roomName === undefined ? "joined the room" : `joined #${roomName}`}</p>;
}

/**
 * One message: a 36px avatar gutter, author and time, then the body. A huddle's message shows its huddle
 * where its author and its text would be (./huddle-message.tsx), and a join line says that its author
 * joined the room in place of its text.
 */
export const MessageItem = memo(function MessageItem({
  message,
  me,
  threaded: follows,
  editing: editorOpen,
  actions,
  editors,
  thread,
  open,
  roomName,
  failedReason,
  onRetry,
  onDiscard,
}: Props) {
  const article = useRef<HTMLElement>(null);
  const menu = useRef<MessageActionsHandle>(null);
  const attachEditor = useCallback((editor: MessageEditorHandle | null) => editors.attach(message.id, editor), [editors, message.id]);
  const pending = isPending(message);
  const upload = isPending(message) ? message.upload : undefined;
  const explicitFailure = pending ? (failedReason ?? message.failedReason) : undefined;
  const failureReason = explicitFailure || "Not sent";
  const hasFailureDetail = explicitFailure !== undefined || onRetry !== undefined || onDiscard !== undefined;
  // The editor shows only while the message can still be changed.
  const editing = editorOpen && actions !== null && !pending;
  const [customizing, setCustomizing] = useState(false);
  const customField = useRef<HTMLInputElement>(null);
  // The Custom reaction form goes as the editor opens, as the editor replaces the whole message.
  if (customizing && (editing || !actions)) setCustomizing(false);
  const mine = message.creator.id === me.id;
  // Someone you've blocked's messages collapse until you show them, but for a huddle's and a join line, which are the room's.
  const blocking = useContext(BlockingContext);
  const openReport = useContext(ReportingContext);
  const blocked = !mine && blocking.blocked.has(message.creator.id);
  const [shownAnyway, setShownAnyway] = useState(false);
  // Blocking them again collapses it again.
  if (shownAnyway && !blocked) setShownAnyway(false);
  const created = new Date(message.createdAt);
  // Any message that mentions you, yours too, as Campfire's message_formatter.js means to mark them,
  // though it looks for an avatar address that mentions don't have, so it never does, and any that
  // notified the room with @here, @channel or @everyone, as Slack marks one for everyone.
  const mentioned = message.notifies !== undefined || message.mentions.some((person) => person.id === me.id);
  const shown = useMemo(() => shownBody(message.body, message.plainText), [message.body, message.plainText]);
  // Quote quotes what the message shows, or the plain text of a bot's cards where they're all it shows.
  const quoted = useMemo(
    () => (message.body === "" && message.cards ? cardsQuote(message.plainText) : (shown ?? [])),
    [message.body, message.cards, message.plainText, shown],
  );
  // A message's plain text holds its cards', which never show large.
  const allEmoji = !message.cards && isAllEmoji(message.plainText);
  // A reply says where it's from, or where else it went, under its author's name, so it never follows on
  // without one.
  const context = message.parentId !== undefined && (!thread || message.alsoSent) && <ReplyContext message={message} thread={thread} />;
  // A blocked person's message shown says whose it is, as the one before may be collapsed.
  const threaded = follows && !context && !blocked;
  // Edited messages are marked, as Slack marks them, so readers can tell a message changed.
  const edited = message.editedAt !== null && <span className="text-xs text-message-muted">(edited)</span>;

  // The permalink: the time, linking to the message, though not while the message is on its way to the
  // room. A follow-up's shows only on hover or focus, after its text, without moving it.
  const timeClass = cn(
    "text-xs leading-[18px] whitespace-nowrap text-message-muted",
    threaded && "col-start-2 row-start-1 mt-[3px] justify-self-start opacity-0 group-hover/message:opacity-100 group-focus-within/message:opacity-100",
  );
  const time = (
    <time dateTime={message.createdAt} title={dateTimeLabel(created)}>
      {timeLabel(created)}
    </time>
  );
  const permalink = pending ? (
    <span className={timeClass}>{time}</span>
  ) : (
    <PageLink href={permalinkOf(message)} className={timeClass}>
      {time}
    </PageLink>
  );

  if (message.deleted) return <DeletedMessage message={message} thread={thread} open={open} />;
  if (blocked && !shownAnyway && !message.huddle && !message.joined) return <BlockedMessage message={message} thread={thread} open={open} onShow={() => setShownAnyway(true)} />;
  if (shown === null) return <UnrenderableMessage />;

  return (
    <article
      ref={article}
      // Pending messages and uploads stay busy until they fail, so screen readers say why they failed rather than every step they take.
      aria-busy={(pending && !message.failed && !upload?.error) || undefined}
      className={cn(
        "group/message relative grid grid-cols-[36px_minmax(0,1fr)] gap-x-2 px-5 hover:bg-message-hover max-md:grid-cols-[30px_minmax(0,1fr)] max-md:gap-x-2.5 max-md:px-3",
        // A message that starts a run has 4px more above it, so a new author starts 12px below the
        // message before, while one person's messages stay 8px apart.
        !threaded && "pt-1",
        // Where Message options is 44px, each message is at least as tall as it, so the buttons of short
        // messages in a row don't overlap.
        "touch:min-h-11",
        pending && !upload && !message.failed && "opacity-60",
        // A huddle that's going on tints its message green, as Slack's does, unless its thread is open beside the room.
        message.huddle && isLive(message.huddle) && !open && "bg-positive/8 hover:bg-positive/8",
        open && "bg-hover",
      )}
    >
      {/* The avatar sits 8px down, level with the author's name, and 4px below where the editor starts. */}
      {!threaded && (message.huddle ? <HuddleTile huddle={message.huddle} /> : <AvatarLink user={message.creator} square card className="mt-2 size-9 max-md:size-[30px]" />)}

      {editing && (message.attachment || message.cards || message.huddle || message.joined) ? (
        <FixedMessageEditor ref={attachEditor} onDelete={() => actions.remove(message.id) && editors.returnFocus()} onClose={() => editors.close(message.id)}>
          {message.attachment ? (
            <Attachment file={message.attachment} />
          ) : message.huddle ? (
            <HuddleShown huddle={message.huddle} roomId={message.roomId} meId={me.id} />
          ) : message.joined ? (
            <JoinedRoom roomName={thread?.roomName ?? roomName} />
          ) : (
            message.body !== "" && <MessageBody nodes={shown} mentions={message.mentions} />
          )}
          {message.cards && <BotCards cards={message.cards} />}
        </FixedMessageEditor>
      ) : editing ? (
        <MessageEditor
          ref={attachEditor}
          message={message}
          onSave={(body) => actions.edit(message.id, body)}
          onDelete={() => actions.remove(message.id) && editors.returnFocus()}
          onClose={() => editors.close(message.id)}
        />
      ) : (
        // The body, which a permalink outlines. A follow-up's time takes a column of its own after the
        // text, which the text gives up its room to only as it runs long.
        <div
          data-body-content
          className={cn(
            "col-start-2 min-w-0",
            allEmoji ? "py-0" : "py-1",
            threaded && "grid grid-cols-[minmax(0,max-content)_minmax(max-content,1fr)] items-start gap-x-2.5 touch:pr-8",
            // A message that mentions you, which wiggles as it shows, as Campfire's messages.css has it.
            mentioned && "animate-wiggle border-l-2 border-mention bg-mention/10 pl-2 motion-reduce:animate-none",
          )}
        >
          {/* The heading, a 15px h3, whose letters are spaced as headings' are. A follow-up's
              holds only its time, which it leaves to the text's grid. */}
          {threaded ? (
            <h3 className="contents text-[15px]">{permalink}</h3>
          ) : (
            <h3 className="flex min-h-[22px] items-baseline gap-2 text-[15px] leading-[22px] max-md:flex-wrap max-md:gap-x-2 max-md:gap-y-0.5 max-md:pr-[22px]">
              {message.huddle ? <HuddleTitle huddle={message.huddle} /> : <Author user={message.creator} />}
              {permalink}
              {edited}
            </h3>
          )}
          {context}

          {/* A grouped message has no header, so its mark follows the text, or the file a bot replaced. Where
              Message options is 44px, the text stops 32px short of the row's end, clear of it. A file message
              shows its file in place of its text, and its upload's
              card until the room has it, a huddle's message what it says of its huddle, and a join line
              that its author joined. A bot's cards follow, with no text before them where it sent none. */}
          {upload ? (
            <div className={threaded ? "col-start-1 row-start-1" : "touch:pr-8"}>
              <UploadCard upload={upload} />
            </div>
          ) : message.huddle ? (
            <HuddleSummary huddle={message.huddle} roomId={message.roomId} meId={me.id} />
          ) : message.joined ? (
            <JoinedRoom roomName={thread?.roomName ?? roomName} className="touch:pr-8" />
          ) : message.attachment ? (
            <div dir="auto" className={threaded ? "col-start-1 row-start-1" : "touch:pr-8"}>
              <Attachment file={message.attachment} />
              {threaded && edited}
            </div>
          ) : (
            (message.body !== "" || !message.cards) && (
              <MessageBody
                nodes={shown}
                mentions={message.mentions}
                emoji={allEmoji}
                trailing={(threaded && edited) || undefined}
                className={threaded ? "col-start-1 row-start-1" : "touch:pr-8"}
              />
            )
          )}

          {message.cards && (
            <BotCards cards={message.cards} className={threaded ? "col-start-1" : "touch:pr-8"} onAction={actions && !pending ? (action) => actions.click(message.id, action) : undefined} />
          )}

          {pending && message.failed && !upload && (
            <div className="col-span-full mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs leading-[18px]">
              <p role={hasFailureDetail ? "alert" : undefined} className="text-destructive wrap-anywhere">
                {failureReason}
              </p>
              {onRetry && (
                <button
                  type="button"
                  onClick={onRetry}
                  className="inline-flex cursor-pointer items-center justify-center rounded-[4px] font-semibold text-link hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground touch:min-h-11 touch:min-w-11 touch:px-1.5"
                >
                  Retry
                </button>
              )}
              {onDiscard && (
                <button
                  type="button"
                  onClick={onDiscard}
                  className="inline-flex cursor-pointer items-center justify-center rounded-[4px] font-medium text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground touch:min-h-11 touch:min-w-11 touch:px-1.5"
                >
                  Discard
                </button>
              )}
            </div>
          )}

          {(message.boosts.length > 0 || customizing) && (
            <MessageBoosts
              message={message}
              me={me}
              threaded={threaded}
              actions={actions}
              customizing={customizing}
              customField={customField}
              onAddBoost={(button) => menu.current?.openReactions(button)}
              onCloseCustom={() => setCustomizing(false)}
              returnFocus={() => menu.current?.focus()}
            />
          )}

          {/* As Slack has it, under the reactions. */}
          {!thread && message.thread && <ThreadSummary message={message} />}
        </div>
      )}

      {actions && !pending && !editing && (
        <MessageActionsMenu
          ref={menu}
          message={message}
          nodes={quoted}
          row={article}
          threaded={threaded}
          editable={mine || me.administrator}
          // A reply shown in the room opens its own thread, which its parent's is.
          threadPath={thread ? undefined : threadPath(message.roomId, message.parentId ?? message.id)}
          onReact={(emoji) => actions.boost(message.id, emoji)}
          onQuote={editors.reply}
          onEdit={() => editors.open(message.id)}
          // As from the editor, the composer takes focus as the message goes.
          onDelete={() => {
            if (!actions.remove(message.id)) return false;
            editors.returnFocus();
            return true;
          }}
          // The form opens with its field focused, or, open already, keeps what's written in it and focuses it.
          onNewBoost={() => (customizing ? customField.current?.focus() : setCustomizing(true))}
          // As the message collapses, the composer takes focus, as it does once a message goes.
          block={
            mine || message.huddle || message.joined
              ? undefined
              : {
                  blocked,
                  onChange: () => {
                    void blocking.setBlocked(message.creator, !blocked);
                    editors.returnFocus();
                  },
                }
          }
          // The composer takes focus once Report closes.
          onReport={mine || message.huddle || message.joined ? undefined : () => openReport({ kind: "message", message }, editors.returnFocus)}
        />
      )}
    </article>
  );
});
