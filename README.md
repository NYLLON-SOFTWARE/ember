<p align="center">
  <img src="docs/screenshots/banner.png" alt="Ember: team chat that's yours, on your own Cloudflare account. Open source, deployed in one click, with no per-seat fees, and every message kept.">
</p>

<p align="center">
  A real-time chat app that runs entirely on Cloudflare.<br>
  Rooms, threads, DMs, huddles, files, search, AI agents, bots and push notifications, deployed in one click.
</p>

<p align="center">
  <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/NYLLON-SOFTWARE/ember-cloudflare"><img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare"></a>
</p>

<p align="center">
  <a href="#everything-your-team-needs">Features</a> ·
  <a href="#ember-and-slack-side-by-side">Ember vs Slack</a> ·
  <a href="#what-it-costs">What it costs</a> ·
  <a href="#get-started">Get started</a> ·
  <a href="docs/self-hosting.md">Self-hosting guide</a>
</p>

## Why Ember

**Pay for the chat, not for every person in it.** Ember is free and open source, and runs on your own
Cloudflare account: free for a small team, and $5 a month for the whole account as you grow. Slack Pro
charges $7.25 for every person, every month, billed annually.

**Keep every message.** Nothing ages out. Slack's free plan shows only the last 90 days and deletes
messages once they're a year old; Ember keeps every message and file for as long as you do.

**Own your conversations.** Messages live in Durable Objects, and files in an R2 bucket, in your
Cloudflare account. Nobody else hosts your team's chat, and the code is yours to read, change and run.

**Nothing to look after.** No servers, containers or databases to patch. One click puts Ember on
Cloudflare's network, quiet rooms hibernate, and every push to your copy deploys again.

## Everything your team needs

### Conversations that stay on topic

Rooms for every project, private rooms for the few who need them, and DMs with one person or a few.
Reply in a thread to keep a room on topic, and tick **Also send to the room** when everyone should see
the answer. Mention people, or the whole room with @channel and @here, and everyone with @everyone in
an open room, which ask first in a room of six or more, and which administrators can keep to
themselves or turn off in a room. Link a room with #: anyone who isn't in a private room sees a lock
and "private room" in place of its name. Quote a message, react with any emoji or a few words of your
own, and edit or delete what you wrote. You see who's here and who's typing, as it happens. Rest the
pointer on someone's name or picture, or tap it on a phone, for a Slack-inspired card that says who
they are and links their website, with buttons to message them or start a huddle.

![Ember's Launch room under its top bar: the sidebar in sections, a deploy bot's card, reactions, and a thread open beside the room](docs/screenshots/hero.png)

<p align="center">
  <sub>The people and conversations in these screenshots are made up: they're the Fernwood team that <code>pnpm seed</code> creates.</sub>
</p>

### Find your way around

A Slack-inspired top bar holds search, Back and Forward, and History, which lists the places you were
just in. Sort the sidebar into named sections that fold, star the rooms you live in, and mute the ones
you only look in now and then: a muted room stays dim, and stays out of **Activity** unless someone
mentions you. Unread rooms stand out, each counting the mentions waiting in it, **Activity** narrows
the list to what you haven't read, and a New line marks where you left off. Mark unread on a message,
from More actions or with Option-click (Alt-click), puts the room back to unread from there, so the
New line sits above that message when you return. Each room's bell says
whether you hear about every message, only mentions, or nothing, and **Pause notifications** quiets
them all for half an hour, a few hours or until tomorrow, with a half-moon on your picture meanwhile.
Whoever joins has a DM with each person already here, which opens with their joining, and ⌘/, or
Ctrl+/, lists the keyboard shortcuts.

### Say it clearly

A Slack-inspired composer puts its formatting over what you write and its buttons under it: bold,
lists, quotes, and code blocks with syntax highlighting, emoji, mentions, and 13 / commands, from
/huddle to /snippet. Drafts wait for you to come back to them, a message can be scheduled for later,
and an audio or video clip of up to five minutes records right where you type. A link gets its
preview a moment after you send it, a code block has a button that copies it, a text file reads as a
snippet in its message, and a message can run to 40,000 characters. Light, dark, or whatever your
system says.

![Ember in dark mode: a chart, a code block, a quote and a CSV read as a snippet in the Engineering room](docs/screenshots/dark.png)

### Files, pictures and video

Share files of up to 250 MB. Pictures show in the conversation, GIFs play, videos play in a card
player of Ember's own, and sounds in one that draws their waveform, while everything else is a click
away. Files go to an R2 bucket in your Cloudflare account, which charges nothing for downloads.

![A PDF, two quotes, and a video in Ember's card player, in the Design room](docs/screenshots/files.png)

### Huddles

Call a room or a DM by voice, camera and shared screen, in a Slack-inspired layout, for up to 50
people, over Cloudflare's [Realtime SFU](https://developers.cloudflare.com/realtime/sfu/). A huddle in
a DM rings the others in it, **Invite people** rings whoever else you pick, and whoever doesn't have
Ember in view gets the invitation as a push notification. Video is HD unless an administrator picks
Standard or Full HD, and steps down on a slow connection. Raise a hand, show a sticker, or react with
emoji. Each huddle has a message in its room, whose thread the huddle shows beside the people in it,
and **Huddles**, in the sidebar, lists the ones going on and the recent ones. Administrators turn
huddles on with a Realtime SFU app's keys, and can turn them off in a room.

### Bots that already speak Slack

Point Alertmanager, Grafana, your CI pipeline, or anything else that posts to a Slack incoming webhook
at Ember instead. Every bot gets a Slack-compatible webhook URL for each of its rooms, which takes the
same payloads, with Slack's formatting, attachments and Block Kit cards, and status pages on Atlassian
Statuspage, such as githubstatus.com, post their incidents there as cards. Bots can answer too:
mention one, or DM it, and Ember sends the bot the message, with any files in it, and posts what it
answers within 30 seconds, in the thread it was asked in. A card's buttons can act: a click goes to
the bot, which puts a new card in its place.

![Alerts from a monitoring bot, firing and resolved, in the Support room](docs/screenshots/bots.png)

### Ask @ember

Turn on Ember AI and choose Claude, GPT or Grok, asked through
[Cloudflare AI Gateway](https://developers.cloudflare.com/ai-gateway/), or a model Cloudflare runs
itself on [Workers AI](https://developers.cloudflare.com/workers-ai/). Ember checks for new models
every day, so they show up without an update. Then mention @ember in a room or a thread, or DM it, and
it reads the conversation and answers right there, with links, lists, code, pictures and cards, as a
teammate would. It searches the web too, when you let it, listing the pages its answer came from, and
Claude, GPT and Grok read back through the room and its threads, and search for who said what, but
only in the conversation they're asked in. Administrators set how long it may think and write, and
each person picks their own levels on their profile. When someone joins, @ember welcomes them in
general, mentioning them so everyone can say hello, until an administrator turns that off.

Administrators can add agents of their own too, each with its instructions, model and rooms, such as
one that sums up long threads or drafts replies in Support, and people mention or DM them just the
same. Give an agent apps, other services' [MCP](https://modelcontextprotocol.io) servers, and it uses
the tools you pick for it, once the person who asked allows each call, unless you always allow a tool
in open rooms. **Available Agents**, in everyone's sidebar, lists the agents they can ask, with what
each does and the rooms it's in, and administrators can keep an agent for themselves.

Or make @ember, or an agent, part of a room's conversation, in the room's settings: it reads every
message there, and once the room goes quiet, joins in when it can help, without anyone mentioning it,
and stays quiet when it can't.

It works the other way round too: turn on Outside AI, and an AI app such as Claude or ChatGPT can
connect to Ember as one of its people, to read and search the rooms they're in, and to send messages
as them if they let it, in their DMs and private rooms only if they let it in there as well.

### Find anything

Press ⌘F, or Ctrl+F, to search every message in the rooms and DMs you're in, thread replies included,
and narrow it to a room, to what someone wrote, to what mentions you, or to links, files or threads.
Results come newest or oldest first, with the words they matched marked, and your recent searches are
a key away. Search finds Japanese, Chinese and Korean words inside a sentence, too.

![Search results for "thanks" under its filter chips, each a card naming its DM or room, with the word marked](docs/screenshots/search.png)

### Keep it safe

Anyone can **Report** a message, or someone's name, picture, bio or website, and administrators find
it in Membership, beside **Delete message**, **Remove** and **Ban**. A ban signs someone out, deletes
their messages and blocks their IP addresses. **Block** someone, and their messages fold away for you.
**Blocked words** keeps the words and phrases an administrator lists out of messages, reactions, the
names of files and rooms, and people's names, usernames, bios and websites. And **Delete my
account**, on everyone's profile, deletes their account with their messages, files and reactions.

### On your phone

Add Ember to your home screen on an iPhone or Android phone, or install it on your computer, and turn
on push notifications for the messages you want to hear about. It's made for phones: a drawer for your
rooms, tap targets sized for thumbs, nothing hiding under the notch, and messages written without
signal send once you're back online. To sign in on your phone, scan the QR code on your profile.

![Ember on three phones: the room drawer with search atop it, the Launch room, and a photo in dark mode](docs/screenshots/phones.png)

### Make it yours

Give Ember your community's name, logo and tagline, pick icons for rooms and the navigation, restyle it
with custom CSS, and serve it at your own domain, which Ember walks you through setting up. Then choose
who gets in: anyone with the join link or its QR code, the people you invite by email, anyone with an
address at your company's domain, the members of your [Memberful](https://memberful.com) site, the
people of your identity provider, such as Zitadel, Okta or Google, with single sign-on, or everyone,
with [Cloudflare Turnstile](https://www.cloudflare.com/application-services/products/turnstile/)
keeping bots out.

<p align="center">
  <img src="docs/screenshots/membership.png" width="640" alt="Who can join, in Membership: Open, Join link with its address, Email domain, Memberful and Single sign-on, each with a switch">
</p>

## Ember and Slack, side by side

Slack does more, and charges for it per person. Ember does the everyday core of team chat well, and
it's yours. Slack's plans are as [slack.com/pricing](https://slack.com/pricing) listed them in November
2026.

### Price and ownership

| | Ember | Slack |
|---|---|---|
| **Price** | Free and open source. You pay Cloudflare $0, or $5 a month for the whole account | Free plan, or $7.25 (Pro) or $15 (Business+) per person a month, billed annually |
| **Message history** | Everything, for as long as you keep it | Free: the last 90 days, and messages are deleted after a year. Paid plans: everything |
| **Where it runs** | Your Cloudflare account | Slack's cloud |
| **Source code** | MIT license, on GitHub | Closed |
| **Your own domain** | ✅ such as chat.example.com | — only yourteam.slack.com |
| **Branding** | Name, logo, tagline, room and navigation icons, and custom CSS | Workspace name and icon |

### Everyday chat

| | Ember | Slack |
|---|---|---|
| **Rooms, private rooms and DMs** | ✅ | ✅ |
| **Threads** | ✅ with Also send to the room | ✅ with Also send to the channel |
| **Mentions, quotes, reactions and edits** | ✅ @channel, @here and @everyone as well, #rooms, and react with any emoji or a few words | ✅ plus custom emoji |
| **Rich text, code blocks and link previews** | ✅ | ✅ |
| **Drafts, scheduled messages, / commands, and audio and video clips** | ✅ | ✅ |
| **Huddles, by voice, camera and shared screen** | ✅ for up to 50 people | ✅ (Free: two people, for up to 30 minutes) |
| **Files** | ✅ up to 250 MB each | ✅ up to 1 GB each |
| **Search** | ✅ every message in your rooms and DMs, with filters for rooms, people, links, files and threads | ✅ (Free: the last 90 days) |
| **Unread, Activity, sidebar sections, muted rooms, per-room notifications** | ✅ | ✅ |
| **Phones** | ✅ installable web app with push notifications | ✅ native iPhone and Android apps |
| **Computers** | ✅ any modern browser, or installed as an app | ✅ native Mac, Windows and Linux apps, or the browser |
| **Light and dark** | ✅ | ✅ |
| **Incoming webhooks** | ✅ Slack-compatible, with attachments and Block Kit | ✅ |
| **Bots that answer** | ✅ through a webhook per bot | ✅ through Slack apps |
| **Ways to join** | Join link and QR code, email invitations, email domains, open sign-up with Turnstile, Memberful | Invitations, invite links and approved email domains |
| **Single sign-on** | OpenID Connect with any provider (Zitadel, Keycloak, Okta, Entra ID, Google), with group rules and back-channel logout, and Memberful, for membership communities, whose members can sign in on Ember's own page with a code it emails them | Google on every plan, and SAML SSO with SCIM on Business+ |

### Where Slack does more

| | Ember | Slack |
|---|---|---|
| **Apps and workflows** | Apps for AI agents: another service's MCP server, whose tools you pick for each agent | ✅ a directory of over 2,600 apps (Free: 10 of them) and Workflow Builder |
| **AI** | @ember and agents of your own answer when you mention or DM them, each on the model you choose | ✅ summaries and huddle notes from Pro, and AI search, recaps and translations on Business+ |
| **Canvases and lists** | — | ✅ |
| **Channels shared with other companies** | — | ✅ Slack Connect |
| **Reminders** | — | ✅ |
| **Pinned and saved messages, and custom status** | — | ✅ |
| **Guest accounts** | — | ✅ on paid plans |
| **Exports of every message, DMs included** | — not yet | ✅ on Business+ and up |
| **Support** | GitHub issues | ✅ 24/7 on Business+ |

If your team lives in canvases, workflows and a hundred integrations, Slack earns its price. If you
want fast, calm, searchable chat that you own outright, Ember is built for you.

## What it costs

Ember is free. Cloudflare runs it, at its own prices:

| | What you pay Cloudflare |
|---|---|
| **A small team** | $0 on the [Workers Free](https://developers.cloudflare.com/workers/platform/pricing/) plan. From what we measured each message writes, it carries about 100 people a day sending 30 messages each. |
| **A growing team** | $5 a month on Workers Paid, for the whole account. It includes 50 million database rows written a month, where Free allows 100,000 a day, and bills any use past its allowances. |
| **Files** | 10 GB in [R2](https://developers.cloudflare.com/r2/pricing/) free, then $0.015 per GB a month, with nothing to pay for downloads. |
| **Email, if you want it** | Free with [Resend](https://resend.com), up to 3,000 emails a month and 100 a day, or 3,000 a month included with Workers Paid through Cloudflare Email Service. |
| **@ember and agents, if you turn them on** | Claude, GPT or Grok at their makers' prices, from $0.10 for a million tokens read, paid with [AI Gateway's credits](https://developers.cloudflare.com/ai-gateway/features/unified-billing/), or Workers AI's models, free for 10,000 [Neurons](https://developers.cloudflare.com/workers-ai/platform/pricing/) a day. |
| **Huddles, if you turn them on** | Free for the first 1,000 GB a month that Cloudflare's [Realtime SFU](https://developers.cloudflare.com/realtime/sfu/pricing/) sends, which carries about 2,000 hours of five people talking, or 70 with their cameras on in HD, then $0.05 per GB. |
| **Your own domain, if you want one** | Whatever your registrar charges. |

The free plan's allowances are daily: once a day's are used up, Ember can't save anything new until
they reset at midnight UTC, so move to Workers Paid before your team outgrows them. Against Slack,
billed annually:

| | Slack Pro | Slack Business+ | Ember |
|---|---|---|---|
| **25 people, for a year** | $2,175 | $4,500 | $0 on Workers Free, or $60 on Workers Paid |
| **100 people, for a year** | $8,700 | $18,000 | $60 on Workers Paid, plus any use past its allowances |

[What it costs](docs/self-hosting.md#what-it-costs), in the self-hosting guide, shows how the estimate
was made.

## Get started

### Deploy to Cloudflare

1. Turn on R2 in your Cloudflare dashboard, for the files people share. Each Ember needs a bucket and a
   database of its own, so if your account already runs an Ember, choose Create new when the form picks
   that one's.
2. Click **Deploy to Cloudflare** above. Cloudflare copies Ember to your GitHub or GitLab account, asks
   you to name the Worker, its bucket and its database, to choose where messages live, and to make up a
   setup password, and deploys it. Keep `do-sqlite`, which scales furthest, unless you want every
   message in one D1 database you can query and export, as
   [Storage](docs/self-hosting.md#storage-durable-object-sqlite-or-d1) explains; either way, a team of
   more than about 100 people a day needs Workers Paid. If Cloudflare first has you connect GitHub or
   GitLab, it comes back to a page for deploying one of your own repositories instead: click the button
   again, and Ember's form opens with your account connected. If that first build stops with
   `No package.json ... was found`, Cloudflare built a commit from before it finished copying Ember:
   push any commit to your copy, an edit to its README in GitHub's editor will do, and it builds again.
3. Open your Worker's address, `https://<your Worker>`, type the setup password, and create your
   community and its administrator. Only that password opens setup, so nobody who finds the address
   first can take it over. Forgot it? Give `EMBER_SETUP_PASSWORD` a new value in the Worker's
   **Settings**, under **Variables and Secrets**.
4. Add the Update Ember workflow to your copy, which Cloudflare leaves out with the rest of Ember's
   `.github` folder: the build log says how, with a link to GitHub's editor with it filled in for you
   to commit, or create `.github/workflows/update-ember.yml` in your copy with what
   [Ember's](https://github.com/NYLLON-SOFTWARE/ember-cloudflare/blob/main/.github/workflows/update-ember.yml)
   has.
5. Trim the API token Cloudflare made for your copy's builds, `<your Worker> build token`, which may edit
   nearly everything in your account, every R2 bucket included, though Ember's builds need little of
   that: in **My Profile**, under **API Tokens**, choose **Edit** on it, not Roll, and remove every
   permission but Workers Scripts, Account Settings, User Details and Memberships, and D1 if you chose
   `d1`. [The build's token](docs/self-hosting.md#the-builds-token) says why.
6. Invite your team with the join link on general's welcome card, or by email.

From then on, every push to your copy deploys again, and each new release of Ember arrives in your copy
as a pull request that deploys it once you merge it, while Ember's admin settings say it's out, with a
button that opens the workflow on GitHub to run it sooner. A copy can take the next release's betas
too, only when it asks for them, as [Betas](docs/self-hosting.md#betas) says. The
[self-hosting guide](docs/self-hosting.md) covers updating, deploying from your own machine, a custom
domain, email, push notifications, Memberful, single sign-on, AI, apps, huddles and more.

### Try it on your computer

With Node 22.22.2+, 24.15+ or 26+, and pnpm 10:

```sh
pnpm install
pnpm build      # once, for the app's files that wrangler serves
pnpm dev        # Ember at http://localhost:5173
pnpm seed       # in a second terminal: the made-up Fernwood team sets Ember up and talks
```

`pnpm seed` prints how to sign in as each of the team. [Development](docs/development.md) says more.

## Built on Cloudflare

- **Every room is its own [Durable Object](https://developers.cloudflare.com/durable-objects/)**,
  holding the room's live connections, who's here and who's typing, and, by default, its messages in
  its own SQLite database. Quiet rooms hibernate, so an idle workspace uses next to nothing.
- **Secure by default.** HTTPS everywhere with HSTS, a strict Content Security Policy, passwords hashed
  with scrypt, and setup only with the deploy's own password or link. Removing someone ends their
  sessions within a minute. The [security notes](docs/self-hosting.md#security-notes) have the rest.
- **Tested hard.** The Worker's tests run on both storage backends, and browser tests drive the app on
  a desktop and on seven emulated phones, from a 320px iPhone SE up, and again in Safari's engine.

## Learn more

- [Self-hosting guide](docs/self-hosting.md): deploying, updates and betas, what it costs, custom
  domains, who can join, single sign-on, email, push notifications, files, Ember AI, agents, apps,
  outside AI, huddles and security.
- [Slack-compatible webhooks](docs/slack-webhooks.md): what bots can post, and how it looks.
- [The models file](docs/models.md): the models every copy of Ember offers, and how to change them.
- [Releases](https://github.com/NYLLON-SOFTWARE/ember-cloudflare/releases): what each version of Ember
  brought.
- [Development](docs/development.md): the code's layout, running Ember locally, tests and performance.
- [The database](docs/database.md): Ember's schema beside Campfire's.
- [Security policy](SECURITY.md): how to report a vulnerability privately.

## Credits

Ember grew out of [Campfire](https://github.com/basecamp/once-campfire), 37signals' group chat, and
rebuilds it on Workers and Durable Objects with a design of its own. It's [MIT licensed](LICENSE). Its
icons are [Iconoir](https://iconoir.com)'s, and the made-up team's pictures are credited in
[the seed's files](apps/worker/scripts/seed/files/README.md).

Slack is a trademark of Slack Technologies, LLC. Ember is not created by, affiliated with, or
supported by Slack Technologies, LLC.
