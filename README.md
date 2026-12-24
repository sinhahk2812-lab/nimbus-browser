# Nimbus

Nimbus is a desktop web browser built on Electron (Chromium). It has tabs in
the title bar, an address bar that searches and autocompletes, bookmarks,
history, downloads, private windows, per-site permissions, light and dark
themes with six accent colours, and a set of built-in pages (`nimbus://newtab/`,
`nimbus://history/`, `nimbus://bookmarks/`, `nimbus://downloads/`,
`nimbus://settings/`). It has profiles, a password manager and partial support
for Chrome-format extensions (see [Extensions](#extensions) for exactly how
partial).

It is plain JavaScript: no bundler, no framework, no build step. The only
dependency is Electron, and every asset the browser needs ships with it, so
the interface works offline.

## Requirements

- [Node.js](https://nodejs.org/) 20 or newer (includes `npm`)
- Windows 10 or newer, macOS 12 or newer, or a current 64-bit Linux desktop

## Install and run

The steps are the same on Windows, macOS and Linux. Open a terminal
(PowerShell or Command Prompt on Windows) in the project folder:

```sh
npm install
npm start
```

`npm install` downloads Electron once (about 100 MB). After that, `npm start`
opens the browser.

Open one or more addresses or local files straight away by putting them after
`--`:

```sh
npm start -- https://example.com ./notes.html
```

If Nimbus is already running, the addresses open as new tabs in the window you
used last.

### Linux notes

- Chromium's sandbox cannot start when the app runs as `root` or inside most
  containers. In those environments use:

  ```sh
  npm run start:nosandbox
  ```

  On a machine without a display (CI, a container), wrap it in a virtual one:
  `xvfb-run -a npm run start:nosandbox`. Do not use this script for everyday
  browsing; the sandbox is an important protection.
- If `npm start` reports that `chrome-sandbox` has the wrong owner or mode, fix
  it once with
  `sudo chown root node_modules/electron/dist/chrome-sandbox && sudo chmod 4755 node_modules/electron/dist/chrome-sandbox`.

## Keyboard shortcuts

Shortcuts work wherever the focus is, including inside a web page.

| Action | Windows / Linux | macOS |
|---|---|---|
| New tab | Ctrl+T | ⌘T |
| Close tab | Ctrl+W, Ctrl+F4 | ⌘W |
| Reopen closed tab | Ctrl+Shift+T | ⇧⌘T |
| Next tab | Ctrl+Tab, Ctrl+PageDown | ⌃Tab, ⌥⌘→ |
| Previous tab | Ctrl+Shift+Tab, Ctrl+PageUp | ⌃⇧Tab, ⌥⌘← |
| Go to tab 1–8 | Ctrl+1 … Ctrl+8 | ⌘1 … ⌘8 |
| Go to last tab | Ctrl+9 | ⌘9 |
| New window | Ctrl+N | ⌘N |
| New private window | Ctrl+Shift+N | ⇧⌘N |
| Profile menu (switch, add or manage profiles) | Ctrl+Shift+M | ⇧⌘M |
| Close window | Ctrl+Shift+W | ⇧⌘W |
| Quit | Ctrl+Q | ⌘Q |
| Focus the address bar | Ctrl+L, Alt+D | ⌘L |
| Find in page | Ctrl+F | ⌘F |
| Find next / previous | Ctrl+G, F3 / Ctrl+Shift+G, Shift+F3 | ⌘G / ⇧⌘G |
| Reload | Ctrl+R, F5 | ⌘R |
| Reload ignoring cache | Ctrl+Shift+R, Ctrl+F5 | ⇧⌘R |
| Back / Forward | Alt+Left / Alt+Right | ⌘[ / ⌘] |
| Home | Alt+Home | ⇧⌘H |
| Zoom in | Ctrl+Plus, Ctrl+= | ⌘Plus, ⌘= |
| Zoom out | Ctrl+- | ⌘- |
| Reset zoom | Ctrl+0 | ⌘0 |
| Bookmark this page | Ctrl+D | ⌘D |
| Show or hide the bookmarks bar | Ctrl+Shift+B | ⇧⌘B |
| History | Ctrl+H | ⌘Y |
| Downloads | Ctrl+J | ⇧⌘J |
| Bookmarks | Ctrl+Shift+O | ⌥⌘B |
| Settings | Ctrl+, | ⌘, |
| Print | Ctrl+P | ⌘P |
| View page source | Ctrl+U | ⌥⌘U |
| Developer tools | F12, Ctrl+Shift+I | ⌥⌘I |
| Full screen | F11 | ⌃⌘F |
| Mute tab | Ctrl+M | ⌃M (⌘M minimises the window) |
| Move between toolbar, tabs, bookmarks bar and page | F6 / Shift+F6 | F6 / ⇧F6 |

In the address bar: Enter opens the selected suggestion, Alt+Enter opens it in
a new tab, Shift+Delete removes a history suggestion, Esc restores the current
address. Start with `?` to force a search.

## Where your data is stored

Nimbus keeps everything on your computer, in one folder:

| System | Folder |
|---|---|
| Windows | `%APPDATA%\Nimbus` |
| macOS | `~/Library/Application Support/Nimbus` |
| Linux | `~/.config/Nimbus` (or `$XDG_CONFIG_HOME/Nimbus`) |

Inside it, each profile has its own set of files:

| Path | Contents |
|---|---|
| `profiles.json` | the list of profiles (name, colour, icon), the last used one and "ask at startup" |
| `profiles/<id>/settings.json` | theme, search engines, start-up, download and privacy settings |
| `profiles/<id>/bookmarks.json` | bookmarks and folders |
| `profiles/<id>/history.json` | visited pages (the 20,000 most relevant entries are kept) |
| `profiles/<id>/downloads.json` | the download list (not the files themselves) |
| `profiles/<id>/shortcuts.json` | pinned and hidden tiles of the new tab page |
| `profiles/<id>/session.json` | the tabs to reopen when Nimbus is set to restore the previous session at start-up |
| `profiles/<id>/permissions.json` | remembered camera, microphone, location and notification choices |
| `profiles/<id>/passwords.json` | saved passwords (encrypted where the system allows it — see [Passwords](#passwords)), their sites and usernames, and the "never save" list. Readable by your user account only (mode 0600) |
| `profiles/<id>/extensions.json` | the profile's extensions: id, where each one comes from, on/off, shown in the toolbar |
| `profiles/<id>/extensions/<8 hex>/` | the unpacked copy of each extension installed from a `.zip` or `.crx` file (folders you load stay where they are) |
| `Partitions/nimbus/` | Chromium's data (cookies, site storage, cache) of the first profile, `default` |
| `Partitions/nimbus-<id>/` | the same for every other profile |
| `request-guard/` | Nimbus's own request-filtering extension, written again from the application at every start (see [Extensions and Nimbus's own request filters](#extensions-and-nimbuss-own-request-filters)). Nothing of yours is in it |
| `app-updates/` | application code downloaded by the updater (`versions/<version>/`), what happened when it was started (`state.json`) and the updater's own settings (`prefs.json`). See [Updates](#updates). It belongs to the application, not to a profile, and deleting it only takes Nimbus back to the version in its own folder |

Versions before profiles kept the seven JSON files directly in the data folder.
On the first start they are moved into `profiles/default/` and become the
profile "Personal"; nothing is deleted, and an interrupted move is finished on
the next start.

The JSON files are written atomically. If one of them is damaged, Nimbus moves
it aside as `<name>.corrupt-<time>.json` and starts that part again from its
defaults instead of failing to launch.

Downloaded files go to your system's Downloads folder unless you choose another
folder, or "Ask where to save each file", in Settings → Downloads.

To use a different data folder (for testing, or to keep a separate installation):

```sh
npm start -- --user-data-dir=/path/to/folder
```

To reset Nimbus completely, quit it and delete the data folder.

## Updates

The Windows download is a folder (about 150 MB zipped) that holds Electron and,
in `resources/app/`, Nimbus's own code (a few hundred kilobytes). Nimbus can
replace that code by itself, so a new version does not mean downloading the
whole folder again. Electron itself is never updated this way.

**Settings → About** shows the running version and has:

- **Check for updates** — asks for the latest version now. A newer one is
  downloaded and checked, and the button becomes **Restart to update**. The
  same offer appears as the first row of the Nimbus menu, whose button gets a
  small dot. Nimbus never restarts by itself; after the restart the tabs of the
  window that was open come back once, whatever "On startup" says.
- **Check automatically** (on by default) — a check about 20 seconds after
  Nimbus starts and every hour while it runs, but at most once in 24 hours,
  followed by the download. Switch it off and nothing is ever requested unless
  you press the button. The setting and the state are the application's: they
  are the same in every profile, and a private window shows them like any other.

What is fetched, and from where: only two files, only from the releases of
<https://github.com/sinhahk2812-lab/nimbus-browser>, over HTTPS, without
cookies or anything from a profile (the request runs in a session of its own
that keeps nothing). `releases/latest/download/nimbus-update.json` names the
version, the Electron version it was made for, and the size and SHA-256 of
`releases/download/v<version>/nimbus-app-<version>.zip`. Redirects are followed
only to `github.com` and `*.githubusercontent.com`.

How it is applied: the package is unpacked into
`app-updates/versions/<version>/` in the [data folder](#where-your-data-is-stored)
— never into the folder Nimbus was started from, which can be read-only. At the
next start a small loader (`src/main/loader.js`, the one file an update cannot
replace) runs the newest unpacked version that is newer than the one in the
application folder and made for the same Electron; older unpacked versions are
then deleted. If a new version fails to start — it throws while loading, or the
process ends before a window has loaded — it is never started again: Nimbus
goes back to the last version that worked, and Settings says so. (A version
that is closed or killed during its very first start, before its window has
appeared, is treated the same way.)

What Nimbus refuses: a version that is not newer than the running one (there
are no downgrades); a package whose size or SHA-256 differs from the manifest;
a package over 40 MB, or unpacking to more than 120 MB or 4,000 files; an
archive with absolute paths, `..`, links, or files outside `package.json` and
`src/`; a build that already failed to start on this computer. A version made
for **another Electron version** cannot be installed this way: Settings says
that a new copy of Nimbus is needed and links to the release page.

### What the update check does not protect against

**Updates are not signed.** There is nowhere to keep a private signing key, so
the only things Nimbus trusts are the HTTPS connection to GitHub and what the
release says about itself. Whoever can publish a release in that repository —
its owner, anyone with write access, anyone who takes over such an account —
can make every installed copy run their code at its next restart, with full
access to the user's profiles and saved passwords. The SHA-256 protects against
a damaged or swapped download, not against a malicious release. Likewise,
anything that can already write to your data folder can change the unpacked
code; that is no more than it could do to the application folder of a portable
install.

Run from source (`npm start`) Nimbus has no updater: the loader always runs the
checkout, and Settings says updates are off.

## Moving a tab to another window

- **From the menu:** right-click a tab → **Move tab to new window**. The row is
  greyed out when the tab is the only one in its window. There is no keyboard
  shortcut for it.
- **By dragging:** drag a tab up or down out of the tab strip (about 16 px
  past its edge) or sideways out of the window. The tab stays dimmed in its
  place and a small copy of it follows the pointer while the pointer is over a
  Nimbus window. Release it
  - over empty space or over a page: the tab opens in a new window with the
    pointer on its tab;
  - on the tab strip of another Nimbus window: the tab is inserted where the
    marker shows, and if it was its window's only tab that window closes.

  Drag it back into its own strip to go on reordering instead; Esc cancels. A
  window's only tab does nothing when released over empty space.
- A tab only moves between windows of the **same profile**, and never between
  a normal and a private window. Released over a window it may not join, it
  opens in a new window of its own kind instead. A tab moved out of a private
  window opens in a second private window that shares the first one's session
  (same sign-ins); that session is thrown away when the last of the windows
  sharing it closes.
- **The page is loaded again in the window it moves to.** A page cannot change
  windows in Electron, so what it holds only in memory can be lost: text typed
  into forms, a playing video's position, a game's state. What does come
  along: the address, the back/forward history, the scroll position, zoom,
  pinned and muted, and the title and icon while it loads. If the move fails,
  the tab stays where it was. A moved tab is not offered by "Reopen closed
  tab".
- Which window is "under the pointer" is decided by which Nimbus window was
  used last, so a Nimbus window hidden behind another application's window can
  still receive a tab dropped at that spot.

## Profiles

A profile is a separate set of everything Nimbus stores: settings, bookmarks,
history, the download list, new-tab shortcuts, the saved session, site
permissions, cookies and site data. Every window belongs to one profile and is
tinted in that profile's colour; the small avatar at the start of the tab
strip shows which (with two or more profiles it also shows the name when there
is room, and the window title names the profile).

- **Switch or add:** click the avatar, or press Ctrl+Shift+M (⇧⌘M). Picking
  another profile focuses its window or opens one.
- **Manage:** `nimbus://profiles/` (app menu → Profiles): add, rename, change
  colour and icon, clone, delete, and "Ask which profile to use when Nimbus
  starts", which shows your profiles before any window opens.
- **Clone:** makes an independent copy of a profile. You choose what comes
  along: settings and shortcuts, bookmarks, history, cookies and site data (so
  the copy stays signed in), saved passwords, extensions. Open tabs and the
  download list are never copied. The source profile's windows are closed
  while it is copied, and nothing is created if the copy fails or is cancelled.
- **Delete:** closes the profile's windows and removes its data. Files you
  downloaded stay where they are. There is always at least one profile, and at
  most 24.
- **Command line:** `--profile=<id>` opens (or focuses) that profile, and opens
  any URLs given with it there. "Copy launch option" on a profile's card gives
  you the exact text. An unknown id is ignored.
- A private window belongs to the profile it was opened from: it uses that
  profile's settings and bookmarks and records nothing.

Profiles separate things for convenience. They are not a security boundary
between people: anyone who can use your account on this computer can open any
profile.

### Import from Chrome

`nimbus://profiles/` has an **Import from Chrome** button. It finds the Chrome,
Chromium and Edge profiles on this computer (or you can point it at a "User
Data" folder, or a single profile folder, yourself), and makes each Chrome
profile you choose into a **new** Nimbus profile — it never merges into or
changes an existing one, and it never changes anything in Chrome. You pick which
profiles and which kinds of data to bring across:

- **Bookmarks**, **browsing history** (web pages only), and the **default
  search engine and homepage**.
- **Saved passwords**, but only the ones Nimbus can actually decrypt on this
  computer (see the limits below). They land in the profile's own vault under
  the same rules as a CSV import, so this works only where Nimbus can store
  passwords (Settings → Passwords).
- **Cookies and sessions**, so you stay signed in where possible. They are
  written into the new profile's own session — Chrome's files are only read.
- **Extensions** are *listed*, not installed: Nimbus reports which you had and
  which were unpacked folders you could re-add, because it cannot install
  Chrome Web Store extensions.

Each imported profile gets a short report of exactly what came across and what
was skipped.

**Chrome must be closed.** Nimbus reads copies of Chrome's databases, and if
Chrome is running (a lock file is present) it stops and asks you to close Chrome
and try again rather than risk reading a half-written database.

**Staying signed in is best-effort, not a promise.** Even when a cookie is
imported, Google, banks and other sites that tie a sign-in to a specific device
or browser will often ask you to sign in again. Expired cookies are dropped.

**What can and cannot be decrypted:**

| Platform | Passwords / cookies | Status |
| --- | --- | --- |
| Linux | `v10`/`v11` with the login keyring (or the built-in "peanuts" fallback when there is no keyring) | works |
| macOS | `v10` with the "Chrome Safe Storage" Keychain key (prompts for Keychain access) | implemented; the Keychain path is untested here |
| Windows | `v10` with the DPAPI key | implemented; the DPAPI path is untested here |
| Windows / macOS | `v20` **App-Bound Encryption** (Chrome 127+) | **not supported** — these values are detected and reported as skipped, never bypassed |

Items Nimbus cannot read are reported as skipped with a count; they are never
dropped silently and no bypass of Chrome's encryption is attempted.

## Passwords

Nimbus can remember the passwords you sign in with, one vault per profile.

- **Save:** after a sign-in goes through, a key appears in the address bar with
  "Save password?" (or "Update password?" when the password of a saved login
  changed): Save, Never for this site, or Not now. Nimbus never saves without
  asking, and never offers in a private window.
- **Fill:** click (or tab into) the username or password field of a site you
  saved a login for and a small list of your logins appears under the field.
  Click one, or press Down and Enter, and both fields are filled. Nothing is
  filled until you choose, and nothing is submitted for you.
- **Manage:** `nimbus://passwords/` (app menu → Passwords): search, show, copy,
  edit, delete (with Undo), add by hand, generate a strong password, the list
  of sites Nimbus never saves for, and import / export as a CSV file in the
  format other browsers use (`name,url,username,password`).
- **Settings → Passwords** has the two switches (offer to save, offer to fill).
  "Clear browsing data" has a "Saved passwords" box.
- Cloning a profile copies its passwords only when "Saved passwords" is ticked.

### How passwords are protected, and how they are not

Passwords are encrypted with a key kept by the operating system: macOS
Keychain, Windows DPAPI, or on Linux the secret service (GNOME Keyring /
KWallet). **On a Linux system without such a keyring there is no real key to
use.** Nimbus then turns saving off, says so on the Passwords page and in
Settings, and saves only after you choose "Save passwords anyway…" — in which
case the passwords are merely scrambled (or, when no encryption is available at
all, stored as readable text) and any program running under your account can
recover them. Site addresses and usernames are never encrypted.

What the password manager protects against:

- **Other websites.** A login is only offered to, and filled into, the
  top-level page of exactly the address it was saved for — same scheme, host
  and port — after your own click or key press. A page cannot read the vault,
  cannot ask for a fill, and cannot tell that Nimbus has a login for it until
  you fill it. Look-alike domains, sub-domains, the `http` version of an
  `https` site, and frames inside a page get nothing.
- **A page that has taken over its own tab's process.** All it can send are
  four narrow messages; Nimbus works out the address itself and checks
  everything. The worst it can do is make "Save password?" appear for its own
  site.
- **Someone reading your profile folder or a backup of it** — when an OS keyring
  is in use. Without one, see above.
- **Shoulder surfing and stale clipboards.** Passwords are hidden until you ask,
  hide again after 30 seconds or when you leave the tab, and a copied password
  is removed from the clipboard after 30 seconds (and when Nimbus quits) unless
  you copied something else in the meantime.

What it does not protect against:

- **Anyone using your unlocked computer account.** There is no master password
  and nothing asks again: whoever can use your session can open the Passwords
  page and show or export everything. Lock your computer.
- **Malware running as you.** It can ask the system for the same key, read
  memory or record what you type.
- **Phishing where you type the password yourself**, and sites that are
  themselves compromised. (Nimbus *not* offering a login on a site you expected
  it for is a useful warning sign, nothing more.)
- **Exported files.** The CSV file is readable text; delete it when you are done.
- **Other profiles.** Profiles are not a security boundary.

There is no sync, no breach checking and no password-strength rating.

Known limits of saving and filling:

- Sign-in forms inside frames (embedded sign-in boxes served from another
  address, for example) are neither saved nor filled.
- Sign-ins that use the browser's own "HTTP authentication" dialog, passkeys,
  or one-time codes are not handled.
- A login saved for `https://example.com` is not offered on
  `https://www.example.com` or `https://login.example.com`: save it once per
  address, or edit the address on the Passwords page.
- Nimbus decides that a sign-in worked when the page that follows has no
  password field (or the form disappears). Sites that show a sign-in form
  again right after signing in, or that keep the form on screen, get no offer;
  sites that leave the sign-in page for another reason within half a minute of
  a typed password can get an offer although the sign-in failed. Use "Not now".
- Two-step sign-ins (username on one page, password on the next) are saved
  without a username; you can type it in the bubble before saving.
- Fields built from something other than a real password box are not seen.

## Extensions

Nimbus can run Chrome-format extensions (Manifest V2 and V3) through Electron's
extension support. **That support covers only part of what Chrome offers, so
many extensions work partly or not at all** — the table below is what was
actually measured. Nimbus adds no stand-ins for missing APIs: when an extension
calls something that is not there, the call fails inside the extension.

Open **Extensions** from the Nimbus menu (or `nimbus://extensions/`).

- **Load a folder…** uses an unpacked extension where it is (the folder that
  contains `manifest.json`). Nimbus never changes it; press **Reload** on its
  card after you edit it.
- **Install from a file…** takes a `.zip` or a `.crx` and unpacks it into the
  profile. **Nimbus cannot check who made the file**: `.crx` signatures are
  not verified, and a `.crx` is treated exactly like a `.zip`. Only add
  extensions from a source you trust. Installing the same extension again
  updates it and keeps its data.
- Before anything is loaded a dialog lists what the extension asks for, and
  what in it will not work here.
- Each card has an on/off switch, **Reload**, **Remove** (which also deletes
  the extension's stored data in the profile), **Options** when the extension
  has an options page (it opens in a tab), and a menu with "Show in toolbar",
  "Show folder" and "Copy ID". Warnings and load errors from Chromium are
  shown on the card.
- An extension with a popup gets a toolbar button when it is shown in the
  toolbar (up to four, fewer in a narrow window); the Extensions button next
  to them lists all of them.

What is not there, by design or because Electron has no such thing: installing
from the Chrome Web Store or from a web page, automatic updates, extensions in
private windows.

Extensions belong to a profile. An extension of one profile is never loaded
into another profile or into a private window, and its pages do not open
there. Cloning a profile with "Extensions" ticked copies the list, the
installed copies and their stored data; extensions installed from a file keep
their id in the clone, and extensions loaded from a folder keep pointing at
that folder.

An extension with access to a site can read everything on it, including what
you type and what the password manager fills in.

### What works (measured on Electron 45)

Each row was checked with the small extensions in `test/fixtures/extensions/`,
running in a tab of a normal window; `npm test` asserts every row.

| Feature | Result | What you see |
|---|---|---|
| Content scripts (Manifest V3 and V2) changing pages | works | |
| Background service worker (MV3) | works | |
| Background page (MV2) | works | Chromium adds its own warning that Manifest V2 is deprecated; it is shown on the card |
| `chrome.runtime` messages between content script, popup, options page and background | works | |
| `chrome.storage.local`, `.session` | works | |
| `chrome.storage.sync` | partly | works as storage, but nothing is synchronised anywhere |
| Toolbar button popup (`action` / `browser_action`) | works | shown in a Nimbus popover that takes the popup's size (up to 800 × 600) |
| Options page (`options_page`, `options_ui`) | works | always opens in a tab, never embedded |
| `chrome.alarms` | works | |
| `chrome.scripting.executeScript`, `insertCSS` | works | |
| `chrome.i18n`, `__MSG_…__` names | works | |
| `chrome.tabs.query`, `get`, `update`, `reload`, `sendMessage` | partly | **Nearly every tab is reported as "active", and an open popup is itself listed as a tab, first.** A popup that asks for "the active tab" (`tabs.query({active: true, currentWindow: true})[0]`) gets itself, and its message goes nowhere ("Receiving end does not exist"). Extensions that pick tabs by id or by URL work |
| `chrome.tabs.create`, `remove` | no | the functions do not exist; extensions cannot open or close tabs |
| `chrome.action.setBadgeText` | no | the call succeeds and nothing happens: the text is not kept and no badge is drawn |
| Toolbar button without a popup (`chrome.action.onClicked`) | no | a listener can be added, but Nimbus shows no button for it, so it is never called |
| `chrome.webRequest`, Manifest V2, also blocking (`webRequestBlocking`) | works, unless "Send a Do Not Track request" is on | listeners are called and a blocking listener really cancels the request: the page's request fails and never reaches the server. Nimbus's own protections (third-party cookies, its internal pages) stay in force next to it. **Not while "Send a Do Not Track request" is on** — see [Extensions and Nimbus's own request filters](#extensions-and-nimbuss-own-request-filters); the card then says "It can't see or block network requests while "Send a 'Do Not Track' request" is on in Settings." |
| `chrome.webRequest`, Manifest V3 | partly | listeners are called (same condition as the row above), but a Manifest V3 extension cannot block: Chromium refuses a `blocking` listener ("webRequestBlocking is only allowed for extensions that are installed using ExtensionInstallForcelist") and the request is served |
| `declarativeNetRequest` static rules | no | the extension loads, the rules are not applied; requests go through. Together with the row above: **Manifest V3 ad and tracker blockers do not block.** Only Manifest V2 blockers, which block with `chrome.webRequest`, can |
| `chrome.contextMenus` | no | `chrome.contextMenus` is undefined; no right-click items |
| `chrome.commands` (keyboard shortcuts) | no | `chrome.commands` is undefined |
| `chrome.notifications` | no | `chrome.notifications` is undefined |
| `bookmarks`, `history`, `downloads`, `cookies`, `windows`, `webNavigation`, `tabGroups`, `sessions`, `topSites`, `identity`, `debugger`, `sidePanel` and the other permissions Electron calls "unknown" | no | the namespace is undefined; the card says "It uses “…”, which Nimbus doesn't support." |
| Side panels, replacing the new tab page (`chrome_url_overrides`) | no | ignored |

Not measured: native messaging (Nimbus warns that it is unavailable, on the
strength of Electron's documentation), `offscreen`, `idle`, `proxy`, `power`
and `management` (the namespaces exist; whether they do anything useful was
not tested), and any real-world extension from the Chrome Web Store.

The same lists are on the Extensions page under "What's supported".

### Extensions and Nimbus's own request filters

Nimbus filters requests itself: it keeps web pages away from its internal
`nimbus://` pages, and, when you switch them on in Settings → Privacy, removes
third-party cookies and adds the Do Not Track headers. It used to do all of
that with Electron's `session.webRequest`, and Electron never calls an
extension's `chrome.webRequest` listeners in a session where the application
listens too. So in the session of a profile's normal windows — the only one
that loads extensions — Nimbus now does it differently:

- **Internal pages.** The `nimbus://` handler itself looks at who is asking
  (`request.initiatorOrigin`) and answers only internal pages and the browser.
- **Third-party cookies.** Nimbus loads a small extension of its own, the
  *request guard* (`src/main/guard/`, copied to `request-guard/` in the data
  folder), before anything else in the profile. It is a Manifest V2 background
  page that removes `Cookie` and `Set-Cookie` from third-party requests with a
  blocking `chrome.webRequest` listener, next to the listeners of your
  extensions. It is not listed on the Extensions page and cannot be switched
  off.
- **Do Not Track.** An extension is never shown the requests that *other
  extensions* make from their own background pages and workers, so the guard
  cannot add the header to those. To keep the header on every request, a
  profile with "Send a Do Not Track request" on is filtered with Electron's
  `webRequest` as before, and **its extensions then see and block no
  requests** — ad blockers included. The cards of the extensions concerned say
  so. Switching the setting on takes effect at once (the profile's extensions
  are restarted); after switching it off, extensions get requests back the
  next time Nimbus starts.

The same fallback is used if the request guard cannot start (for instance
once Chromium drops Manifest V2 altogether): the protections stay, and
extensions lose `chrome.webRequest`.

Private windows load no extensions and are filtered with Electron's
`webRequest`, as before.

Two things to know about the guard:

- An extension you install runs next to it with the same powers. A Manifest
  V2 extension with `webRequestBlocking` can change request headers too,
  cookies included, as it could in Chrome.
- If the guard's background page crashes, Nimbus filters every page loaded
  from then on with Electron's `webRequest` and restarts the guard for the
  pages already open; for a moment in between, the requests of those open
  pages are not filtered.

### Limits

- Up to 100 extensions per profile.
- A package may be at most 100 MB, hold at most 5 000 files, 50 MB per file
  and 250 MB unpacked. Zip64, multi-disk and encrypted archives are refused,
  and so is any archive with an entry that points outside itself (`..`,
  absolute paths, drive letters) or that is a symbolic link.
- Themes and Chrome apps are refused.
- Typing a `chrome-extension://` address of an extension that is not loaded in
  that window's profile (or in a private window) does nothing.
- "Remove" empties the extension's `chrome.storage` (by asking the extension's
  own API just before it is unloaded) and deletes what its pages stored. For
  an extension that is switched off or could not be loaded at that moment only
  the files are deleted, and Chromium may keep serving the old values until
  Nimbus is restarted.
- Nimbus's popup takes its size from Chromium's "preferred size". While
  developer tools are attached to the popup Chromium stops reporting it; the
  popup is then measured once after it has loaded.

### Private windows

A private window (Ctrl+Shift+N / ⇧⌘N) keeps its cookies, site storage and cache
in memory only and throws them away when the window closes (when a tab was
moved out of it into a second private window, when the last of those windows
closes). Pages you visit are
not added to history, the tabs are not saved for restoring, permission choices
are not remembered and no search suggestions are requested. Files you download
and bookmarks you add are kept.

### What Nimbus sends over the network

Besides the pages you open, Nimbus contacts:

- your selected search engine for search suggestions while you type in the
  address bar (switch this off in Settings → Search; never in private windows);
- on Windows and Linux, Chromium's spell-check dictionary server the first time
  a dictionary for your language is needed;
- GitHub, for a newer version of Nimbus: about once a day while "Check
  automatically" is on in Settings → About, and when you press "Check for
  updates" (see [Updates](#updates)). Not when Nimbus is run from source.

"Send a Do Not Track request" adds the `DNT: 1` and `Sec-GPC: 1` headers.
"Block third-party cookies" removes cookies from requests to, and responses
from, sites other than the one in the address bar. While "Send a Do Not Track
request" is on, the profile's extensions cannot see or block network requests
(see [Extensions and Nimbus's own request filters](#extensions-and-nimbuss-own-request-filters)).

## Building an installer

Installers are built with [electron-builder](https://www.electron.build/). The
configuration is already in `package.json` (the `build` section), but the tool
itself is not installed by default. Add it once, then build:

```sh
npm install --save-dev electron-builder
npm run dist
```

The result is written to `dist/`:

| Built on | Output |
|---|---|
| Windows | an NSIS installer (`Nimbus Setup <version>.exe`) |
| macOS | `Nimbus-<version>.dmg` and a `.zip` |
| Linux | an `AppImage` and a `.deb` package |

Build each platform's installer on that platform. Installers are unsigned
unless you configure code signing (see the electron-builder documentation);
unsigned builds show a warning on Windows and must be opened with
right-click → Open on macOS.

## Making a release

A release on GitHub carries three files. Two are the in-app update; the third
is the full download for new installs and for the times Electron changes.

**Automatic:** `.github/workflows/release.yml` does all of this on GitHub.
Whenever `main` carries a `package.json` version that has no release yet, it
builds the three files and publishes release `v<version>` (creating the tag).
So a release is: raise the version, commit, push to `main`. Disable the
workflow in the Actions tab to stop that. The steps below are the same thing
by hand.

1. Raise `version` in `package.json` (`MAJOR.MINOR.PATCH`, digits only — the
   updater compares versions as three numbers and takes nothing with a suffix)
   and commit.
2. Build the update:

   ```sh
   node scripts/make-release.js
   ```

   It writes `dist/release/nimbus-app-<version>.zip` (`package.json` and
   `src/`) and `dist/release/nimbus-update.json` (version, Electron version,
   file name, size, SHA-256, release page). It needs nothing but Node, and the
   same tree gives the same bytes.
3. Build the full Windows download:

   ```sh
   scripts/make-win-zip.sh
   ```

   It downloads Electron's official `win32-x64` zip for the version in
   `node_modules` (once; kept in `dist/cache/`), checks it against Electron's
   `SHASUMS256.txt`, renames `electron.exe` to `Nimbus.exe`, puts
   `package.json` and `src/` into `resources/app/` and writes
   `dist/win/Nimbus-<version>-win-x64.zip`. It needs bash, curl, unzip and zip
   (Linux, macOS, or Git Bash / WSL on Windows).
4. Publish. The tag must be `v<version>`, and the release must not be a draft
   or a pre-release, or `releases/latest` will not point at it:

   ```sh
   gh release create v1.0.1 --title "Nimbus 1.0.1" --notes "What changed" \
     dist/release/nimbus-update.json \
     dist/release/nimbus-app-1.0.1.zip \
     dist/win/Nimbus-1.0.1-win-x64.zip
   ```

Installed copies find it at their next check. Things to know:

- **Upload both update files of the same build.** The manifest holds the
  checksum of the zip next to it; a zip from another run of the script (or from
  another machine with different line endings) is rejected by every client.
- **A new Electron version means a full download.** The manifest carries the
  Electron version from `node_modules`; a copy running another one does not
  install the update and tells its user to download Nimbus again. Use `npm ci`
  so the version stays the one in `package-lock.json` until you mean to change it.
- **`src/main/loader.js` only changes with a full download.** It is the
  package's `main` and lives in the application folder; the copy inside an
  update is never run. What it shares with the rest (described at the top of
  `src/main/update-core.js`) must stay compatible. If it ever cannot, raise
  `LOADER_API` there: copies with the old loader then ask for a full download.
- **A copy built before the updater existed** (it has no `loader.js`) has to be
  replaced by a full download once.
- **A release cannot be taken back by deleting it** from copies that already
  unpacked it; publish a higher version instead.
- There is no GitHub Actions workflow: releases are made by hand, from a
  machine you trust — see [what the update check does not protect against](#what-the-update-check-does-not-protect-against).

## Project layout

```
src/
  main/        main process
    loader.js        the package's `main`: runs this copy or a newer one staged by the updater; roll-back
    main.js          the application: app lifecycle, single-instance handling
    update-core.js   versions, the update manifest and the start-up decision (no Electron; shared with the loader)
    updater.js       self-update: check, download, verify, unpack; automatic checks; restart
    profiles.js      profile registry, migration, per-profile stores and sessions
    profile-clone.js cloning a profile
    picker.js        the stand-alone Profiles window shown at start-up
    windows.js       window creation and registry
    tabmove.js       moving a tab to another window (menu and drag): destinations, history hand-over
    sessions.js      per-session setup: protocol, request filters, user agent
    protocol.js      the nimbus:// protocol
    ipc.js           every IPC channel, with sender validation
    store.js         JSON persistence (settings, bookmarks, history, …)
    downloads.js     download handling
    passwords.js     password manager: offers, fill, Passwords page operations
    vault.js         the per-profile password vault file and its rules
    csv.js           CSV reader and writer (password import / export)
    chrome-import.js import from Chrome: detect profiles, read copies of Chrome's databases (node:sqlite), decrypt where possible, create a new profile per imported Chrome profile
    extensions.js    extensions: per-profile list, install, load, warnings, popup and tab rules
    unzip.js         zip reader on zlib only (extension packages; hostile-input rules)
    crx.js           CRX2 / CRX3 container parsing (signatures are not verified)
    permissions.js   site permission prompts and remembered choices
    guests.js        rules for tab contents (<webview>)
    context-menu.js  native context menus
    app-menu.js      application menu and keyboard shortcuts
    suggest.js       search suggestions
    favicons.js      site icons for the browser UI and internal pages, fetched through the tab's session
    urls.js          URL helpers
    preload.js       preload of the browser UI (window.nimbus)
    page-preload.js  preload of tabs (window.nimbusPage on nimbus:// pages only;
                     sign-in form capture and fill on web pages, exposing nothing)
  renderer/    the browser UI: tab strip, toolbar, popovers
  pages/       built-in nimbus:// pages
  shared/      design tokens and icons used by both
scripts/      release tooling: make-release.js (the in-app update), make-win-zip.sh (the full Windows download),
              lib/zip.js (zip writer, also used by the tests)
test/         end-to-end test, screenshot script and their helpers
  fixtures/extensions/   the small extensions the tests install (also the compatibility probes)
```

`npm run check` syntax-checks every JavaScript file under `src/`, `test/` and `scripts/`.

## Tests

`npm test` runs the end-to-end test (`test/e2e.js`). It starts the real
application, browses a small web server that the test itself starts on
`127.0.0.1` (nothing reaches the internet), and checks tabs, the address bar,
bookmarks, history, find in page, zoom, downloads, permissions, every control
on the settings page, private windows, the error page, session restore, and
(in `test/profiles.e2e.js`) profiles: migration of an old data folder, isolation
between profiles, the Profiles page and cloning, and (in
`test/passwords.e2e.js`) the password manager against two sign-in sites the
test starts itself: saving, updating, filling, the origin rules, the Passwords
page, import and export, and the three protection levels, and (in
`test/regressions.e2e.js`) a site without a favicon, cancelling a tab or
bookmark drag with Esc, and Ctrl+M pressed as a real key, and (in
`test/tabmove.e2e.js`) moving a tab to another window from the menu and by
dragging it with the real pointer: what comes along, dropping on another
window's strip, a window's only tab, the profile and private-window rules, Esc,
and reordering, and (in
`test/extensions.e2e.js`) extensions: loading a folder, installing a `.zip`
and a `.crx` the test builds, archives that try to escape or lie about their
size, the toolbar button and popup, options pages, switching off, reloading,
removing, restart, profiles and cloning, and every row of the compatibility
table above. One of its steps starts the app without Playwright and talks to
the browser UI over a plain DevTools connection, because Chromium stops
reporting a popup's size while a debugger is attached to the popup. That last check sends
the key through X11 (`test/xinput.py`: `python3` with libX11 and libXtst); where
that is not possible (other systems, no `python3`) it prints a `SKIP` line
instead of a result. `test/update.e2e.js` checks self-update against a
release server the test starts on `127.0.0.1` (GitHub is never contacted):
checking, downloading, the checksum, size and archive rules, staging, running
the new code after a restart, automatic checks, clean-up and roll-back. The
address of that server is given in `NIMBUS_TEST_UPDATE_URL`, which only a copy
run from source reads and which may only name `127.0.0.1`. `test/chrome-import.e2e.js`
checks import from Chrome against a synthetic Chrome "User Data" folder the test
builds itself (two profiles, a Bookmarks tree, and History, Login Data and
Cookies as real SQLite databases with Linux `v10`/"peanuts"-encrypted values,
including a `v20` value and a domain-hashed cookie): the decryptors and parsers
in plain Node, then end to end — detecting the profiles, creating a Nimbus
profile for each, landing bookmarks, history, passwords and settings, injecting
the decrypted cookies into the new profile's session (and leaving the expired
and App-Bound ones out), reporting the `v20` values as skipped rather than
dropping them, refusing a locked Chrome and leaving no partial profile,
respecting the 24-profile limit, and the empty-and-choose-a-folder fallback. Any
console error or uncaught exception in the main process, the browser UI or a
built-in page fails the run.

It needs [Playwright](https://playwright.dev/) to be resolvable by Node (it is
not listed as a dependency: `npm install --no-save playwright` is enough; no
Playwright browsers are downloaded or used) and, on Linux, `xvfb-run`. The
script runs Electron with `--no-sandbox` and a throw-away profile directory.

`NIMBUS_E2E_ONLY` runs part of it, for example
`NIMBUS_E2E_ONLY=passwords,extensions xvfb-run -a node test/e2e.js`. The parts
are `unit`, `core`, `profiles`, `passwords`, `regressions`, `extensions`,
`tabmove`, `update` and `chromeImport`;
`profiles` checks data that `core` created, so `core` runs with it.

`npm run screenshots -- <directory>` drives the app the same way and writes
pictures of the main views (it captures the X display with ImageMagick's
`import`, so it is Linux-only).

## Security model

- The browser UI and every tab run sandboxed with context isolation and without
  Node.js integration.
- Web pages get no browser API at all. `window.nimbusPage` exists only on
  top-level `nimbus://` pages, and the main process checks the calling frame on
  every request.
- Saved passwords never reach the browser UI's own process: it is told site
  names and usernames only. A password goes from the main process straight to
  the page it was saved for, after you choose it, or to `nimbus://passwords/`
  when you ask to see it. See [Passwords](#passwords) for what that does and
  does not protect against.
- `nimbus://` pages cannot be embedded in, linked to, or loaded as a resource by
  web content.
- Extensions are added only through a native file dialog opened from
  `nimbus://extensions/`; no web page, extension or command-line switch can
  install or enable one. Their pages get none of Nimbus's own APIs, web content
  cannot navigate to them, and they never get access to local files.
- Tabs can only show `http`, `https`, `file`, `nimbus`, `about:blank`, `data`,
  `blob` and `view-source` addresses, and pages of extensions loaded in that
  window's profile. Pages cannot open local files or other
  applications; the one exception is `mailto:` links, which ask first.
- Application updates come from one GitHub repository over HTTPS and are
  checked against the size and SHA-256 that the release itself states. They are
  **not signed**: see [Updates](#what-the-update-check-does-not-protect-against).
- Site permissions: camera, microphone, location and notifications ask each
  time unless you tick "Remember". Full screen, pointer lock and copying to the
  clipboard are allowed. Everything else is denied.

## Licence

ISC
