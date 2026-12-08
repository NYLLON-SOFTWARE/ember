import { Tokenizer, type MarkedExtension, type Token, type Tokens } from "marked";

// How the ```slack blocks an answer writes its cards' payloads in are read, for its cards (answers.ts) and
// their citations (citations.ts): as CommonMark reads a fenced code block, but for where one ends. A model
// that cites its sources after each part of its answer, as GPT does with links such as ([example.com](…)),
// can cite a card's after its closing fence, on the fence's line. CommonMark doesn't take a fence with words
// after it for the end of a block, so the block would run on to the end of the answer, its payload no longer
// JSON, and show as code. It ends at that fence instead, and the words after the fence are read after it.

/** The language of a fenced code block in which an answer writes a Slack payload, for its cards. */
const CARDS_LANGUAGE = "slack";

/** A fenced code block's language: the first word after its fence, in lowercase, as `slack` in ```Slack json. */
const languageOf = (info: string | undefined) => (info ?? "").trim().split(/\s/)[0]?.toLowerCase();

/** Whether `token` is a ```slack block, whose payload shows as cards. */
export const isCardsBlock = (token: Token): token is Tokens.Code => token.type === "code" && languageOf(token.lang) === CARDS_LANGUAGE;

/** A fenced code block's opening fence, its run of backticks or tildes after the up to three spaces it may be indented by. */
const OPENING_FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** What follows the fence that closes a block, as CommonMark reads one: only more of a fence's characters, and spaces. */
const AFTER_CLOSING_FENCE = /^[`~]* *$/;

/**
 * The ```slack block `code`, ended at the first of its lines that starts with a fence of its opening
 * one's character, at least as long: after that fence and the space after it, leaving the words after
 * them on the line to be read after the block. It's `code` itself when no line does, or that line is its
 * own closing fence.
 */
function closedAtFence(code: Tokens.Code): Tokens.Code {
  const [opening = "", ...lines] = code.raw.split("\n");
  const [, fence] = OPENING_FENCE.exec(opening) ?? [];
  if (!fence) return code;
  const closing = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}`);
  const at = lines.findIndex((line) => closing.test(line));
  if (at < 0) return code;
  const line = lines[at]!;
  const [closed = ""] = closing.exec(line) ?? [];
  const after = line.slice(closed.length);
  if (AFTER_CLOSING_FENCE.test(after)) return code;
  const [space = ""] = /^[ \t]*/.exec(after) ?? [];
  // The lexer reads a block's text a line for each of its lines, without the opening fence's indentation.
  return { ...code, raw: [opening, ...lines.slice(0, at), closed + space].join("\n"), text: code.text.split("\n").slice(0, at).join("\n") };
}

/** How an answer's fenced code blocks are read for its cards: a ```slack block ends at its first fence (`closedAtFence`). */
export const CARD_FENCES: MarkedExtension = {
  tokenizer: {
    fences(src) {
      const code = Tokenizer.prototype.fences.call(this, src);
      return code && isCardsBlock(code) ? closedAtFence(code) : code;
    },
  },
};

/**
 * Whether `block`, one of an answer's blocks as they're read for its cards (`CARD_FENCES`), is a ```slack
 * block that ended at a fence with words after it on its line, as it is when the block after it, `next`,
 * starts on that line.
 */
export const endsMidLine = (block: Token, next: Token | undefined) => isCardsBlock(block) && next !== undefined && !next.raw.startsWith("\n");
