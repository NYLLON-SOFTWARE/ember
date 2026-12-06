import { avatarSvg, type DirectoryUser, type User } from "@ember/protocol";
import { displayBody, OPENGRAPH_EMBED_CONTENT_TYPE, previewContent, ROOM_MENTION_CONTENT_TYPE } from "@ember/richtext/dom";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PeopleContext, type People } from "@/hooks/use-directory";
import { RoomsContext, type Rooms } from "@/hooks/use-rooms";
import { marksFor } from "@/lib/search";
import { MessageBody } from "./message-body";
import { SearchMarks } from "./search-marks";

afterEach(() => history.replaceState(null, "", "/"));

/** What a stored body shows on this page, its plain text `plainText`. */
const shown = (html: string, plainText = "") => displayBody(html, plainText, location.hostname);

/** Shows a stored body as a message shows it, returning its content. */
function show(html: string, trailing?: ReactNode, plainText?: string) {
  const { container } = render(<MessageBody nodes={shown(html, plainText)} mentions={[]} trailing={trailing} />);
  return container.querySelector<HTMLElement>(".message-content")!;
}

/** Waits for highlight.js to load and highlight the code block shown last. */
async function highlighted(content: Element) {
  await vi.waitFor(() => expect(content.querySelector("pre:last-of-type [class^=hljs-]")).not.toBeNull());
}

describe("Rich text, safely", () => {
  it("shows the formatting a message keeps", () => {
    const body = [
      "<p><strong>Bold</strong> <em>italic</em> <s>struck</s> <u>underlined</u> <mark>marked</mark> <code>code</code></p>",
      "<h1>Title</h1><h2>Section</h2>",
      "<blockquote><p>Quoted</p><cite>Ada</cite></blockquote>",
      "<ol><li>First</li><li>Second</li></ol>",
      "<hr>",
      '<p><time datetime="2026-10-14">Today</time> <abbr title="HyperText Markup Language">HTML</abbr></p>',
      "<table><tbody><tr><th>Name</th></tr><tr><td>Ada</td></tr></tbody></table>",
    ].join("");
    expect(show(body).innerHTML).toBe(body);
  });

  it("leaves out the whitespace between a table's rows and cells, which no browser shows", () => {
    expect(show("<table>\n  <tbody>\n    <tr>\n      <td>Ada</td>\n    </tr>\n  </tbody>\n</table>").innerHTML).toBe(
      "<table><tbody><tr><td>Ada</td></tr></tbody></table>",
    );
  });

  it("shows no marker for a list item that only holds a list, as Lexxy nests lists", () => {
    const content = show("<ul><li>One</li><li><ul><li>Nested</li></ul></li></ul>");
    const [one, holder, nested] = content.querySelectorAll("li");
    expect(one).not.toHaveAttribute("data-list");
    expect(holder).toHaveAttribute("data-list", "true");
    expect(nested).not.toHaveAttribute("data-list");
  });

  it("builds the message itself rather than setting markup on the page", () => {
    const nodes = shown('<p>Hi <img src="x" onerror="alert(1)"> <a href="https://example.com">there</a></p><pre>puts 1</pre>');
    const setInnerHtml = vi.spyOn(Element.prototype, "innerHTML", "set");
    render(<MessageBody nodes={nodes} mentions={[]} />);
    expect(setInnerHtml.mock.contexts.filter((element) => (element as Element).ownerDocument === document)).toEqual([]);
    expect(document.querySelector("img")).toBeNull();
  });

  it("highlights a code block in the language it names", async () => {
    const content = show('<pre data-language="ruby">def greet = puts "Hi"</pre>');
    await highlighted(content);
    expect(content.querySelector(".hljs-keyword")).toHaveTextContent("def");
    expect(content.querySelector(".hljs-string")).toHaveTextContent('"Hi"');
    expect(content.querySelector("pre")).toHaveTextContent('def greet = puts "Hi"');
  });

  it("highlights a code block in whichever language fits best when it names none it knows", async () => {
    const content = show('<pre data-language="cobol">SELECT name FROM users WHERE id = 1;</pre>');
    await highlighted(content);
    expect(content.querySelector(".hljs-keyword")).toHaveTextContent("SELECT");
  });

  it("copies a highlighted code block's lines without the surrounding prose or another block", async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const content = show('<p>Run this</p><pre data-language="javascript">const a = 1;<br>const b = 2;</pre><pre>another block</pre>');
    await highlighted(content);
    expect(content.querySelector("pre")!.textContent).toBe("const a = 1;\nconst b = 2;");
    expect(content.querySelectorAll(".hljs-keyword")).toHaveLength(2);
    const button = within(content).getAllByRole("button", { name: "Copy code" })[0]!;
    expect(content.querySelector("pre")).toHaveAttribute("data-language", "javascript");
    expect(content.querySelector("pre button")).toBeNull();
    await user.click(button);
    expect(writeText).toHaveBeenCalledWith("const a = 1;\nconst b = 2;");
    expect(button).toHaveClass("text-positive", "motion-safe:animate-success");
    await user.click(button);
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(button).toHaveClass("text-positive", "motion-safe:animate-success");
  });

  it("copies a code block containing a link as plain text, its line breaks kept", async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const content = show("<pre>See https://example.com\n  next line</pre>");
    expect(within(content).getByRole("link")).toHaveTextContent("https://example.com");
    await user.click(within(content).getByRole("button", { name: "Copy code" }));
    expect(writeText).toHaveBeenCalledWith("See https://example.com\n  next line");
    const broken = show("<pre>curl https://example.com<br>echo done</pre>");
    expect(within(broken).getByRole("link")).toHaveTextContent("https://example.com");
    await user.click(within(broken).getByRole("button", { name: "Copy code" }));
    expect(writeText).toHaveBeenLastCalledWith("curl https://example.com\necho done");
  });

  it("copies the lines a code block holds as blocks, as a bot can set them, each on its own line as it shows", async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const content = show("<pre>echo one<div>echo two</div><div><div>echo three</div></div><div></div>echo four<br><p>echo five</p></pre>");
    await user.click(within(content).getByRole("button", { name: "Copy code" }));
    expect(writeText).toHaveBeenCalledWith("echo one\necho two\necho three\necho four\necho five");
  });

  it("copies nothing a code block hides, as the empty paragraph a message's styles hide, which starts no line", async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    // index.css's rule, which tests don't load.
    const styles = document.head.appendChild(document.createElement("style"));
    styles.textContent = ".message-content p:empty { display: none }";
    try {
      const content = show("<pre>echo <p></p>one<div>echo two</div></pre>");
      await user.click(within(content).getByRole("button", { name: "Copy code" }));
      expect(writeText).toHaveBeenCalledWith("echo one\necho two");
    } finally {
      styles.remove();
    }
  });

  it("leaves the button unchanged when the clipboard refuses", async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("Denied"));
    show("<pre>puts 1</pre>");
    const button = screen.getByRole("button", { name: "Copy code" });
    const classes = button.className;
    await user.click(button);
    expect(writeText).toHaveBeenCalledWith("puts 1");
    expect(button.className).toBe(classes);
  });

  it("highlights neither inline code nor a code block with a link in it", async () => {
    const content = show('<p><code>const a = 1;</code></p><pre>See https://example.com</pre><pre data-language="javascript">const b = 2;</pre>');
    await highlighted(content);
    expect(content.querySelector("code [class^=hljs-]")).toBeNull();
    expect(content.querySelector("pre")!.innerHTML).toBe('See <a href="https://example.com" target="_blank" rel="noopener">https://example.com</a>');
  });

  it("puts what follows a message in its last paragraph", () => {
    expect(show("<p>One</p><p>Two</p>", <span>(edited)</span>).innerHTML).toBe("<p>One</p><p>Two <span>(edited)</span></p>");
    expect(show("<ul><li>One</li></ul>", <span>(edited)</span>).innerHTML).toBe("<ul><li>One</li></ul><span>(edited)</span>");
  });
});

const grace: DirectoryUser = { id: "0123456789abcdef", name: "Grace Hopper", bio: null, role: "member", status: "active", avatarUrl: "/users/g.abc/avatar?v=1" };

const GRACE_MENTION = `<action-text-attachment content-type="application/vnd.campfire.mention" sgid="${grace.id}"></action-text-attachment>`;

/**
 * Shows a message mentioning Grace with the directory listing `people`, the message having named whom it
 * mentions as `mentions` does, and saying `body`, if given, where Grace is `GRACE_MENTION`.
 */
function mention(people: People, mentions: User[], body = `<p>Hi ${GRACE_MENTION}!</p>`) {
  const { container } = render(
    <PeopleContext value={people}>
      <MessageBody nodes={shown(body)} mentions={mentions} />
    </PeopleContext>,
  );
  return container.querySelector(".message-content")!;
}

describe("How mentions look", () => {
  it("shows the person's avatar, hidden from screen readers, then their name as the directory lists them now", () => {
    const content = mention(new Map([[grace.id, grace]]), [{ id: grace.id, name: "Grace" }]);
    expect(content).toHaveTextContent("Hi Grace Hopper!");
    const avatar = content.querySelector("p > span > a > img")!;
    expect(avatar).toHaveAttribute("src", grace.avatarUrl);
    expect(avatar).toHaveAttribute("aria-hidden", "true");
  });

  it("names someone the directory doesn't list yet as the message did, by their initials", () => {
    const content = mention(new Map(), [{ id: grace.id, name: "Grace" }]);
    expect(content).toHaveTextContent("Hi Grace!");
    expect(content.querySelector("img")).toHaveAttribute("src", `data:image/svg+xml;base64,${btoa(avatarSvg(grace.id, "Grace"))}`);
  });

  it("shows ☒ for someone no one knows, as a message from before messages named the people they mention doesn't", () => {
    expect(mention(new Map(), []).innerHTML).toBe("<p>Hi ☒!</p>");
    expect(mention(new Map(), [{ id: grace.id, name: "" }]).innerHTML).toBe("<p>Hi ☒!</p>");
  });

  it("shows @here and @channel by their names, in semibold as a person's name is in a mention of them", () => {
    const special = (name: string) => `<action-text-attachment content-type="application/vnd.campfire.mention" sgid="${name}"></action-text-attachment>`;
    expect(mention(new Map(), [], `<p>${special("here")} and ${special("channel")}: standup!</p>`).innerHTML).toBe(
      '<p><span class="font-semibold">@here</span> and <span class="font-semibold">@channel</span>: standup!</p>',
    );
  });
});

/** A stored mention of room `roomId`. */
const roomMention = (roomId: string) => `<action-text-attachment content-type="${ROOM_MENTION_CONTENT_TYPE}" sgid="${roomId}"></action-text-attachment>`;

/** Shows `body` to someone in `rooms`, or before their sidebar has loaded, returning its content. */
function mentioningRooms(rooms: Rooms | null, body: string) {
  const { container } = render(
    <RoomsContext value={rooms}>
      <MessageBody nodes={shown(body)} mentions={[]} />
    </RoomsContext>,
  );
  return container.querySelector(".message-content")!;
}

describe("How mentions of rooms look", () => {
  const rooms: Rooms = new Map([["otters", { id: "otters", kind: "open", name: "Otter Pond", icon: null }]]);

  it("names a room the reader's in after a #, linking to it, and opens it in place", async () => {
    const content = mentioningRooms(rooms, `<p>See ${roomMention("otters")} today</p>`);
    expect(content).toHaveTextContent("See #Otter Pond today");
    const link = screen.getByRole("link", { name: "#Otter Pond" });
    expect(link).toHaveAttribute("href", "/rooms/otters");
    expect(link).not.toHaveAttribute("target");
    await userEvent.click(link);
    expect(location.pathname).toBe("/rooms/otters");
  });

  it("shows a room the reader isn't in as a lock and private room, linking nowhere", () => {
    const content = mentioningRooms(rooms, `<p>See ${roomMention("secret")}</p>`);
    expect(content).toHaveTextContent("See private room");
    expect(content).not.toHaveTextContent("secret");
    expect(screen.queryByRole("link")).toBeNull();
    expect(content.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  });

  it("names the room without a link of its own inside a link, as a link can't hold another", () => {
    mentioningRooms(rooms, `<p><a href="https://example.com">Notes from ${roomMention("otters")}</a></p>`);
    expect(screen.getAllByRole("link")).toEqual([screen.getByRole("link", { name: "Notes from #Otter Pond" })]);
  });

  it("shows only the # until the sidebar has said which rooms the reader's in", () => {
    expect(mentioningRooms(null, `<p>See ${roomMention("otters")}</p>`).innerHTML).toBe("<p>See #</p>");
  });

  it("shows ☒ for a mention that names no room", () => {
    expect(mentioningRooms(rooms, `<p>See <action-text-attachment content-type="${ROOM_MENTION_CONTENT_TYPE}"></action-text-attachment></p>`).innerHTML).toBe("<p>See ☒</p>");
  });
});

describe("Avatars open people's pages", () => {
  it("links a mention's avatar to the person's page, titled with their name and bio, and follows it in place", async () => {
    const content = mention(new Map([[grace.id, { ...grace, bio: "Wrote the first compiler" }]]), [{ id: grace.id, name: "Grace" }]);
    const link = screen.getByRole("link", { name: "Grace Hopper – Wrote the first compiler" });
    expect(content.querySelector("p > span > a")).toBe(link);
    expect(link).toHaveAttribute("href", `/users/${grace.id}`);
    await userEvent.click(link);
    expect(location.pathname).toBe(`/users/${grace.id}`);
  });

  it("links the avatar of someone the directory doesn't list yet, titled with the name the message gave", () => {
    mention(new Map(), [{ id: grace.id, name: "Grace" }]);
    expect(screen.getByRole("link", { name: "Grace" })).toHaveAttribute("href", `/users/${grace.id}`);
  });

  it("leaves the avatar an image in a mention inside a link, as a link can't hold another", () => {
    const content = mention(new Map([[grace.id, grace]]), [{ id: grace.id, name: "Grace" }], `<p><a href="https://example.com">Ask ${GRACE_MENTION}</a></p>`);
    expect(screen.getAllByRole("link")).toEqual([screen.getByRole("link", { name: "Ask Grace Hopper" })]);
    expect(content.querySelector("a img")).toHaveAttribute("src", grace.avatarUrl);
  });
});

describe("Links in message text", () => {
  it("opens a link to another site in a new tab", () => {
    show("<p>See https://example.com/docs?page=2.</p>");
    const link = screen.getByRole("link", { name: "https://example.com/docs?page=2" });
    expect(link).toHaveAttribute("href", "https://example.com/docs?page=2");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener");
  });

  it("opens a link to one of the app's pages in place", async () => {
    show(`<p>Over in ${location.origin}/rooms/r2?ref=x#m1</p>`);
    const link = screen.getByRole("link");
    expect(link).not.toHaveAttribute("target");
    const length = history.length;
    await userEvent.click(link);
    expect(location.pathname + location.search + location.hash).toBe("/rooms/r2?ref=x#m1");
    expect(history.length).toBe(length + 1);
  });

  it("leaves a link to another address on this site to the browser, in the same tab", () => {
    show(`<p>${location.origin}/qr_code/abc</p>`);
    const link = screen.getByRole("link");
    expect(link).toHaveAttribute("href", `${location.origin}/qr_code/abc`);
    expect(link).not.toHaveAttribute("target");
  });

  it("opens a link in a new tab when its address only starts like this site's", () => {
    // Another port, which Campfire's check, whether the address starts with this site's, takes for this site.
    const lookalike = `${location.origin}1/rooms/r2`;
    expect(new URL(lookalike).origin).not.toBe(location.origin);
    show(`<p>${lookalike}</p>`);
    expect(screen.getByRole("link")).toHaveAttribute("target", "_blank");
  });
});

/** A link preview as the composer adds one. */
function preview(details: Parameters<typeof previewContent>[0]): string {
  const attachment = document.createElement("action-text-attachment");
  attachment.setAttribute("content-type", OPENGRAPH_EMBED_CONTENT_TYPE);
  attachment.setAttribute("content", previewContent(details));
  return attachment.outerHTML;
}

describe("Link previews in messages", () => {
  const basecamp = { href: "https://basecamp.com/", url: "https://basecamp.com/og.png", filename: "Basecamp", description: "Calm, at https://basecamp.com/calm" };

  /** The image of the page a card in `content` is of, or of the site it's on, by its address. */
  const image = (content: HTMLElement, src: string) => content.querySelector<HTMLImageElement>(`img[src="${src}"]`)!;

  it("shows a preview as a card: its title linking to the page in a new tab, its description, its site, and its image, loaded without a referrer", () => {
    const content = show(`<p>Look</p>${preview(basecamp)}`);
    const title = within(content).getByRole("link", { name: "Basecamp" });
    expect(title).toHaveAttribute("href", "https://basecamp.com/");
    expect(title).toHaveAttribute("target", "_blank");
    expect(within(content).getByRole("link", { name: "https://basecamp.com/calm" })).toHaveAttribute("href", "https://basecamp.com/calm");
    expect(content).toHaveTextContent("basecamp.com");
    for (const src of ["https://basecamp.com/og.png", "https://basecamp.com/favicon.ico"]) {
      const shown = image(content, src);
      expect(shown).toHaveAttribute("alt", "");
      expect(shown).toHaveAttribute("loading", "lazy");
      // So the page's site doesn't learn which Ember shows it.
      expect(shown).toHaveAttribute("referrerpolicy", "no-referrer");
    }
  });

  it("names the page's site by its host without www., and by its icon until the site turns out to have none", () => {
    const content = show(preview({ ...basecamp, href: "https://www.basecamp.com/pricing" }));
    expect(content).toHaveTextContent(/^BasecampCalm, at https:\/\/basecamp.com\/calmbasecamp.com$/);
    const icon = image(content, "https://www.basecamp.com/favicon.ico");
    fireEvent.error(icon);
    expect(icon).not.toBeInTheDocument();
    expect(content).toHaveTextContent(/basecamp.com$/);
  });

  it("takes a site's icon from the page's own origin, its port included", () => {
    const content = show(preview({ ...basecamp, href: "https://basecamp.com:8443/calm" }));
    expect(image(content, "https://basecamp.com:8443/favicon.ico")).toBeInTheDocument();
    expect(content).toHaveTextContent(/basecamp.com$/);
  });

  it("opens the page from anywhere on the card, for a pointer only, as the title is the link a keyboard or screen reader reaches", () => {
    const content = show(preview(basecamp));
    const title = within(content).getByRole("link", { name: "Basecamp" });
    // The title's link stretches over the card, under the description's links.
    expect(title).toHaveClass("after:absolute", "after:inset-0");
    expect(title.closest(".relative")).toHaveClass("@container", "rounded-[12px]");
    expect(within(content).getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(["https://basecamp.com/", "https://basecamp.com/calm"]);
    expect(image(content, "https://basecamp.com/og.png").closest("a")).toBeNull();
  });

  it("shows a card without a description shorter, and its image as tall", () => {
    const content = show(preview({ ...basecamp, description: "" }));
    const pageImage = image(content, "https://basecamp.com/og.png");
    expect(pageImage).toHaveClass("size-20");
    expect(pageImage.parentElement).toHaveClass("h-[82px]");
    expect(content).toHaveTextContent(/^Basecampbasecamp.com$/);
  });

  it("shows the title and image unlinked when the preview has no link, or is in one", () => {
    const content = show(`${preview({ filename: "Free cookies", url: "https://example.com/cookies.png" })}<a href="https://example.com/">${preview(basecamp)}</a>`);
    expect(content).toHaveTextContent("Free cookies");
    expect(within(content).getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(["https://example.com/", "https://basecamp.com/calm"]);
    expect(image(content, "https://example.com/cookies.png").closest("a")).toBeNull();
    expect(image(content, "https://basecamp.com/og.png").closest("a")).toHaveAttribute("href", "https://example.com/");
    expect(within(content).getByText("Basecamp").closest("a")).toHaveAttribute("href", "https://example.com/");
  });

  it("shows only the preview of a message that's only its link", () => {
    const content = show(`<p><a href="https://basecamp.com/">https://basecamp.com/</a></p>${preview(basecamp)}`, undefined, "https://basecamp.com/");
    expect(content.querySelector("p")).toBeNull();
    expect(within(content).getByRole("link", { name: "Basecamp" })).toBeInTheDocument();
  });
});

describe("Search results mark what a search matched", () => {
  /** A stored body as a search's results show it, marking `words`. */
  function showMarked(html: string, words: string[]) {
    const { container } = render(
      <SearchMarks value={marksFor(words)}>
        <MessageBody nodes={shown(html)} mentions={[]} />
      </SearchMarks>,
    );
    return container.querySelector<HTMLElement>(".message-content")!;
  }

  it("marks each word it matched, wherever it is in the text, and leaves the text as it was", () => {
    const content = showMarked("<p>Deploying the <strong>deploy</strong> now, not the redeploy</p><ul><li>deploy again</li></ul>", ["deploy", "Deploying"]);
    expect([...content.querySelectorAll("mark[data-search-match]")].map((mark) => mark.textContent)).toEqual(["Deploying", "deploy", "deploy"]);
    expect(content.textContent).toBe("Deploying the deploy now, not the redeploydeploy again");
    expect(content.querySelector("strong mark")).toHaveTextContent("deploy");
  });

  it("marks words in a link's text, which stays a link", () => {
    const content = showMarked('<p>See <a href="https://example.com/launch">the launch notes</a></p>', ["launch"]);
    expect(within(content).getByRole("link", { name: "the launch notes" }).querySelector("mark")).toHaveTextContent("launch");
  });

  it("marks a word in each part of it that formatting splits, but not a part of a longer word, nor words across blocks", () => {
    const content = showMarked("<p><strong>de</strong>ploy, <em>re</em>deploy <span>dep</span><s>loy</s></p><p>de</p><p>ploy</p>", ["deploy"]);
    expect([...content.querySelectorAll("mark[data-search-match]")].map((mark) => mark.textContent)).toEqual(["de", "ploy", "dep", "loy"]);
    expect(content.querySelector("strong mark")).toHaveTextContent("de");
    expect(content.textContent).toBe("deploy, redeploy deploydeploy");
  });

  it("keeps the words it matched in a code block marked once the code is highlighted", async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const content = showMarked('<pre data-language="javascript">const deploy = "deploy now";</pre>', ["deploy"]);
    await highlighted(content);
    expect([...content.querySelectorAll("mark[data-search-match]")].map((mark) => mark.textContent)).toEqual(["deploy", "deploy"]);
    expect(content.querySelector(".hljs-string mark")).toHaveTextContent("deploy");
    expect(content.textContent).toBe('const deploy = "deploy now";');
    await user.click(within(content).getByRole("button", { name: "Copy code" }));
    expect(writeText).toHaveBeenCalledWith('const deploy = "deploy now";');
  });

  it("marks nothing when the search had no words, nor Lexxy's highlights as matches", () => {
    const content = showMarked("<p>Deploy <mark>soon</mark></p>", []);
    expect(content.querySelectorAll("mark")).toHaveLength(1);
    expect(content.querySelector("mark[data-search-match]")).toBeNull();
  });
});
