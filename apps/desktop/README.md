# Ember for desktop

Ember's app for Mac, Windows and Linux. It opens each Ember server's own web app in windows of its own,
so an Ember lives in the Dock or taskbar, with menus, hangs, notifications and a count of what's
unread, wherever the server is hosted. The
app holds no Ember of its own: each server serves its pages as it does to a browser, so the app shows
each server as up to date as the server is.

**It's in beta.** Its Mac app is downloaded, signed and notarized, from Ember's downloads, and updates
itself from there ([Publishing the Mac app](#publishing-the-mac-app)). Every version before its full
release, 1.0.0, calls itself a beta, as "Ember 0.1.0 beta", in its About window and as it updates, while
its number stays plain, so that the betas and the full release are offered by the same feed.
Windows' and Linux's aren't signed yet, so there's no download of them, and the builds GitHub Actions
makes of them are for trying a change. None is released on this repository's Releases page, which is
Ember's ([Releasing](../../docs/development.md#releasing)).

## Using it

The first time it opens, the app asks for the address of an Ember server, such as `chat.example.com`.
It checks that an Ember answers there, over HTTPS (or plain HTTP on your own computer, for
`localhost`), and opens the server's window, where you sign in as you would in a browser. **Servers**
adds more, lists them with ⌘1 to ⌘9 (Ctrl on Windows and Linux) to bring each to the front, and
removes the one in front, which forgets its address and your sign-in there.

- Along the bottom of a server's sign-in page, and its other pages for someone who isn't signed in,
  the app names the server, with **Sign into a different server**, which asks for another server's
  address, as **Add Server…** does. The app draws it itself, so it shows whatever version of Ember the
  server runs, in the server's colors.
- On a Mac, the server's pages reach the top of its window, with the window's buttons in Ember's top
  bar, as Slack's are, so the workspace's theme colors the whole window, its sign-in page included. A
  page that doesn't draw the window's title bar itself, such as a sign-in the window passes through, or
  any page of a server running Ember 0.8.0 beta 7 or older, gets one the app draws.
- Each server keeps its sign-in, storage and permissions apart from every other server's, as a browser
  profile would.
- Closing a server's window puts it out of sight, still running, so its notifications keep coming until
  you quit the app. They show as your system's, once each however many of the server's windows are
  open, naming the server once you've added another, and clicking one opens its page in the server's
  window. The app's icon counts what every server has unread: on the Dock, on a Linux dock that shows
  counts, and drawn over the taskbar's icon on Windows.
- Opening Ember again brings its windows back, as does clicking its icon in the Dock on a Mac. On
  Windows and Linux, the app keeps an icon in the notification area or tray while it runs, where the
  desktop has one: clicking it brings the app back, and its menu opens each server's window, adds a
  server, or quits Ember.
- As it quits, the app remembers which servers' windows were showing, and where, and shows them again as
  it next starts, the rest out of sight, running.
- A server's window stays on the server's own pages. Links elsewhere open in your browser, email
  addresses in your email app, and Sign in with Memberful or SSO, and connecting your account there,
  pass through the server's Memberful site or single sign-on provider, at its custom domain if it has
  one, and come back. A provider that sends you on to another site to sign in opens that one in your
  browser instead. Where Memberful emails you a link to sign in, the link opens in your browser rather
  than the app, so type the code in the same email into the app's window instead. A server that emails
  Memberful's members a code itself asks for it on its own sign-in page, with no link to follow, so
  signing in stays on the server. A server that moves to its custom domain is followed there. A page of
  the server that opens in a new tab opens in a window of its own, which is the server's too.
- The server's own pages may use the camera, microphone and speakers for hangs, notifications, the
  clipboard, full screen and keeping the screen awake, and nothing else. On a Mac, macOS asks once whether Ember
  may use the camera and microphone, and the app says where in System Settings to allow them if not.
- Downloads ask where to save, starting in your Downloads folder.
- Ember's icon follows your system's appearance: macOS 26 draws it light, dark or tinted, as it does
  its own apps' icons, and on Windows and Linux the icon of each of the app's windows turns dark with
  the system while the app runs. Older macOS, and the Start menu, desktop and installer, show it light.
- The Mac app from Ember's downloads keeps itself up to date. It looks for a new version a little after
  it starts and every four hours while it runs, downloads it, and installs it as it quits, or as soon
  as you click the notification that says it's ready. **Check for Updates…** in the Ember menu looks
  now, and turns into **Restart to Update** once a version is ready. Other builds are updated by hand.

Not yet: sharing a screen in a hang, and links that open the app.

## Error reports

The Mac app from Ember's downloads sends NYLLON LLC reports of what goes wrong in it, through PostHog, so
that it can be fixed: errors the app doesn't catch, crashes of the processes that show pages, and pages
and updates that fail to load, each with the app's version, the system's and the error's stack within
the app. A report says what went wrong, never where: no server's address, page, email address, IP
address or message goes with it, nor the name of your home folder, and each copy of the app is known
only by a random id of its own. Errors in a server's own pages aren't reported, as those are the
server's. **Help → Send Error Reports** turns them off, and on again. No other build sends any.

To give the app the PostHog project to send them to, add its **Project API key**, which starts `phc_`
and is public, as the variable `POSTHOG_KEY` in the `desktop-signing` environment
([Signing the Mac app](#signing-the-mac-app)). The app sends to PostHog's US cloud. Each Mac app signed
from then on sends reports, `$exception` events whose `source` says where they came from, which
PostHog's **Error tracking** lists.

## Opening a build that isn't signed

A Mac app signed and notarized in an approved run from the Actions tab
([Signing the Mac app](#signing-the-mac-app)), as each published one is, opens as any app from the
internet does. No other build is signed, so each system warns before it opens one.

- **Mac:** open the `.dmg` and drag Ember into Applications, then open it. The first time, macOS says
  it couldn't verify Ember and doesn't open it. Choose **Done**, open **System Settings**, choose
  **Privacy & Security**, scroll down, and click **Open Anyway** beside the note about Ember. Confirm
  when macOS asks again, with your password if it asks for it, and Ember opens, as it does from then on.
  Since macOS 15, Control-clicking Ember and choosing **Open** no longer gets past the warning. Or run
  `xattr -dr com.apple.quarantine /Applications/Ember.app` in Terminal, then open Ember, which also works
  when macOS says Ember is damaged. An ad hoc build encrypts your sign-ins too, though macOS may ask for
  your keychain's password when each new build starts because each build has a new identity.
  If you used an older ad hoc build, sign out of each Ember site, replace the app, and sign in again
  to start a fresh session.
- **Windows:** run the installer, and when SmartScreen says it protected your PC, choose **More info**,
  then **Run anyway**.
- **Linux:** make the `.AppImage` runnable (`chmod +x Ember-*.AppImage`) and run it, or install the
  `.deb` with `sudo apt install ./Ember-*.deb`.

## Developing it

The app is a project of its own, outside Ember's pnpm workspace, so that installing Ember, Workers
Builds and Deploy to Cloudflare never download Electron. Work on it from this folder:

```sh
pnpm install          # its own lockfile, pnpm-lock.yaml here
pnpm start            # builds it into dist/ and opens it
pnpm typecheck
pnpm test             # the unit tests beside the code (src/*.test.ts)
pnpm test:app         # starts the built app with Playwright and drives it (test/)
pnpm package          # packages it for the system you're on, into release/
pnpm check:mac        # checks startup, cookie encryption and signatures on a Mac, plus notarization with --signed
```

On a Mac without a Developer ID certificate, package it as CI does for a pull request, signed ad hoc:
`pnpm package -c.mac.identity=- -c.mac.hardenedRuntime=false`. Sign-ins stay encrypted, so macOS may
ask for the keychain's password when each ad hoc build starts because each build has a new identity.
Packaging on a Mac needs Xcode 26 or later, whose `actool` compiles the app's Icon Composer icon,
`build/icon.icon`: where another Xcode is selected, point `DEVELOPER_DIR` at Xcode 26's
`Contents/Developer`, as CI does.

The icon's files are made from the web app's: `build/icon.icon` holds the flame in each appearance, white
in the tinted and clear ones, over the light icon's white, or `system-dark` in dark mode, `build/icon.png`
is its light look for Windows' and Linux's packages, and `src/icons/` holds its light and dark looks for
the windows. `apps/web/src/components/icons/README.md` says where they come from. Each appearance's flame
is a layer that the other appearances hide, since `actool` keeps a layer's `hidden-specializations` but
not its `image-name-specializations`. The white's gradient runs from top to bottom, the only way macOS
draws a fill's, so a gradient that ran another way would have to be a layer too.

`pnpm test:app` adds made-up Ember sites, served by the tests on your computer, and keeps each test's
sites in a folder of its own. On Linux it needs a display: run it under `xvfb-run`, and on Ubuntu 24.04
or later let Electron's sandbox start with `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`.

The code calls each server added to the app a site, as `sites.ts` keeps them, and the window that adds
one Add Site. It is in `src/`: `main.ts` starts the app, `site-window.ts` opens each site's window and keeps it
to the site (with `navigation.ts`), `site-session.ts` keeps each site's session and what it may use
(`permissions.ts`), `site-check.ts` checks an address is an Ember, and `pages/` holds the app's own
pages, Add Site and the page a window shows when its site doesn't answer. A site's pages hand the app
what Ember's workspace socket says a push would show, since no push service reaches Electron, and how
many conversations are unread, through `preload/site.cts` and `site-bridge.ts`, which match Ember's
`apps/web/src/lib/desktop-app.ts`, and the same preload draws the server bar on the site's signed-out
pages (`server-bar.ts`); `site-notifications.ts` shows the notifications, `app-badge.ts`
counts the unread on the app's icon (drawn by `badge-image.ts` on Windows), `tray.ts` keeps the
tray's icon, `app-icon.ts` gives the windows the app's icon in the system's appearance on Windows
and Linux, `app-updates.ts` keeps the app up to date where it was packaged with a feed to update
from, as the Mac app published to Ember's downloads is, and `error-reports.ts` sends error reports where it was
packaged with a PostHog project's key ([Error reports](#error-reports)). Electron's security checklist holds throughout: every window is sandboxed with context
isolation and no Node, and only two kinds of page have a preload: Add Site's, which exposes one
function, and the sites' windows', whose bridge, and the server bar's button, the app heeds only from
the site's own pages, and the button only as someone clicks it.

GitHub Actions' **Desktop** workflow type-checks, tests and packages the app on macOS, Windows and
Linux whenever a pull request changes it, checks that the Mac app starts, and keeps each system's
packages for a week, to try, never attached to a release. Run from the Actions tab and approved, it
signs and notarizes main's Mac app too, and publishes it when it's asked to (below). The **Label**
workflow labels a pull request that changes the app alone `desktop`, which keeps it out of Ember's
release notes.

## Signing the Mac app

macOS opens an app from the internet only once it's signed with a Developer ID and notarized by Apple,
which checks it for malware. The Desktop workflow's **mac-signed** job does both for main's app, with
NYLLON LLC's Developer ID: it packages the Mac app signed, with the hardened runtime and sign-ins
encrypted, has Apple notarize each chip's app, staples the ticket to it so that macOS needn't ask Apple
as it first opens the app, checks it all with `pnpm check:mac --signed`, and keeps the packages for a
week as the run's `ember-desktop-macOS-signed` artifact. It runs only when the workflow is run from the
Actions tab (**Desktop**, then **Run workflow**), once the app's tests pass and one of the
`desktop-signing` environment's reviewers approves the run, which is what gives it the environment's
secrets. Only main may use them, so no pull request's code runs beside them, and a run fails while
any is missing. The disk image isn't signed itself, as electron-builder advises: the app in it is.

Setting it up takes NYLLON LLC's Apple Developer account, whose Account Holder alone can make a
Developer ID certificate:

1. **Join the Apple Developer Program** as an organization, unless NYLLON LLC has already, at
   [developer.apple.com/programs/enroll](https://developer.apple.com/programs/enroll/), for $99 a year.
   It takes the company's D-U-N-S number, which [Apple's lookup](https://developer.apple.com/enroll/duns-lookup/)
   finds, or requests from Dun & Bradstreet for free, which can take a week; a website at the company's
   own domain; and the Apple Account, with two-factor authentication, of someone who may sign for the
   company, which Apple may call to check. A person's own membership signs with their name instead.
   Apple turns one into a company's [on request](https://developer.apple.com/help/account/manage-your-team/update-your-account-information/),
   which takes the same, and Apple's support says it keeps its team: do it before the first publish all
   the same, as a copy installs only the updates its own team signed ([below](#publishing-the-mac-app)).
2. **Make a Developer ID Application certificate** for Ember alone, even where the account signs another
   app, so that either can be revoked without the other. On a Mac, in Keychain Access, choose **Keychain
   Access → Certificate Assistant → Request a Certificate From a Certificate Authority**, give an email
   address and a name, and save the request to disk. In the account's
   [Certificates](https://developer.apple.com/account/resources/certificates/add), add a **Developer ID
   Application** certificate with the G2 Sub-CA, upload the request, download the certificate and open
   it, which adds it to your keychain. Then, in Keychain Access's **My Certificates**, export
   **Developer ID Application: NYLLON LLC (…)**, with its private key, as a .p12 with a strong password.
   Keep the file and its password somewhere safe besides GitHub, as Apple can't send the key again.
3. **Make a notary key.** In [App Store Connect](https://appstoreconnect.apple.com/access/integrations/api),
   under **Users and Access → Integrations → App Store Connect API**, the Account Holder first asks for
   access, once. Then add a **Team Key** with **Developer** access (or App Manager, should Apple's notary
   service refuse it), download its .p8 file, which Apple offers only once, and note its Key ID and the
   Issuer ID above the list.
4. **Give them to the workflow.** In this repository's **Settings → Environments**, add one named
   `desktop-signing` and set its **Deployment branches and tags** to **Selected branches and tags** with
   `main` alone. Under **Deployment protection rules**, tick **Required reviewers** and add whoever may
   approve signing the app, leave **Prevent self-review** unticked, so that they can approve the runs
   they start, untick **Allow administrators to bypass configured protection rules**, so that nobody
   else can, and choose **Save protection rules**. Then add these environment secrets:
   - `MAC_CERTIFICATE`: the .p12, in base64, which `base64 -i Certificates.p12 | pbcopy` copies
   - `MAC_CERTIFICATE_PASSWORD`: the .p12's password
   - `APPLE_API_KEY`: the .p8 file's text, `-----BEGIN PRIVATE KEY-----` and all
   - `APPLE_API_KEY_ID`: the key's Key ID
   - `APPLE_API_ISSUER`: the Issuer ID

To sign main's app, run the Desktop workflow from the Actions tab (**Desktop**, then **Run workflow**).
Once the app's tests pass, the run waits for a reviewer: open it, choose **Review deployments**, tick
`desktop-signing`, and choose **Approve and deploy**. **Reject** ends the run unsigned, as does leaving
it 30 days.

Notarizing stops whenever the account has a new agreement to accept, which developer.apple.com shows on
signing in, until the Account Holder accepts it. A Developer ID certificate lasts five years: apps
signed with it still open after, and a new one goes in `MAC_CERTIFICATE` as the first did.

## Publishing the Mac app

The Mac app is published to Ember's downloads: a Cloudflare R2 bucket of NYLLON LLC's, served at an
address of its own, such as `https://downloads.nyllon.com`, never on this repository's Releases page.
The Desktop workflow publishes main's, signed and notarized as above, when it's run from the Actions tab
(**Desktop**, then **Run workflow**) with **Publish** ticked and approved. Under `ember/mac/`, it puts

- each chip's zip and disk image, named with the version, such as `Ember-1.0.0-mac-arm64.zip`, with their
  block maps, which let an update download only what's changed;
- the disk images again as `Ember-mac-arm64.dmg`, for Apple silicon, and `Ember-mac-x64.dmg`, for Intel,
  whose addresses don't change, for a download page to link to;
- and last the feed, `latest-mac.yml`, which offers the version to every copy of the app.

Every signed build updates itself from the downloads once the workflow has their address, the ones kept
to try as well as the ones published.

To publish a version, raise `version` in `apps/desktop/package.json` past the one published, such as
from 1.0.0 to 1.0.1, merge it, run the workflow with **Publish** ticked, and approve the run. Before it
packages anything, the run checks that the bucket takes the version, and once it's published, that the
downloads' address serves it. A version can't be taken back from the copies that have it, so a mistake
is mended with a later one. A publish that stops partway is finished with a later version too: caches
keep a version's files as they first were, so the workflow never replaces them.

Setting it up takes NYLLON LLC's Cloudflare account, the one that holds the domain. A bucket that
already serves other downloads will do as well, as Ember keeps to `ember/mac/` in it: start at step 3,
or at step 2 to give it an address of Ember's own too, since a bucket can have several. Ember's token
can write the whole bucket, though, as no R2 API token is limited to a folder. And should a Cache Rule
on the address keep files longer than they ask, leave `ember/` out of it: the feed and the disk images
whose names don't change have to be fresh.

1. **Make the bucket.** In the [Cloudflare dashboard](https://dash.cloudflare.com/), under **R2 Object
   Storage**, create a bucket, such as `nyllon-downloads`.
2. **Give it its address.** In the bucket's **Settings**, under **Custom Domains**, choose **Add**, enter
   `downloads.nyllon.com` or another name in one of the account's domains, choose **Continue**, then
   **Connect Domain**, and wait for it to be **Active**. Leave the bucket's **Public Development URL**
   off, as Cloudflare advises, since it's rate-limited and only for development.
3. **Make an upload token.** On R2's overview, choose **Manage** beside **API Tokens**, then **Create
   Account API token**, since a user's stops working should the user leave the account. Give it **Object
   Read & Write** permission for that bucket alone. Cloudflare then shows its **Access Key ID** and
   **Secret Access Key**, the secret only this once, and the S3 endpoint to use, such as
   `https://<account ID>.r2.cloudflarestorage.com`.
4. **Give them to the workflow,** in the `desktop-signing` environment ([above](#signing-the-mac-app)):
   - secrets `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`, the token's, and `R2_ENDPOINT`, the S3
     endpoint, kept secret since it names the account
   - variables `R2_BUCKET`, the bucket's name, and `DESKTOP_DOWNLOADS_URL`, its address, with no `/` at
     its end, such as `https://downloads.nyllon.com`

   Then run the workflow with **Publish** ticked and approve the run, which publishes the version in
   `package.json`.

Choose the address and the Apple team once: each copy goes on updating from the address it was
packaged with, and installs only the versions its own team signed.
