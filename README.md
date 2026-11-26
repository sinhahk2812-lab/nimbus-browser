# Nimbus

Nimbus is a desktop web browser built on Electron (Chromium). It has tabs in
the title bar, an address bar that searches and autocompletes, bookmarks,
history, downloads, private windows, per-site permissions, light and dark
themes with six accent colours, and a set of built-in pages (`nimbus://newtab/`,
`nimbus://history/`, `nimbus://bookmarks/`, `nimbus://downloads/`,
`nimbus://settings/`).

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
| Mute tab | Ctrl+M | (Tab menu) |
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
| `Partitions/nimbus/` | Chromium's data (cookies, site storage, cache) of the first profile, `default` |
| `Partitions/nimbus-<id>/` | the same for every other profile |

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

### Private windows

A private window (Ctrl+Shift+N / ⇧⌘N) keeps its cookies, site storage and cache
in memory only and throws them away when the window closes. Pages you visit are
not added to history, the tabs are not saved for restoring, permission choices
are not remembered and no search suggestions are requested. Files you download
and bookmarks you add are kept.

### What Nimbus sends over the network

Besides the pages you open, Nimbus contacts:

- your selected search engine for search suggestions while you type in the
  address bar (switch this off in Settings → Search; never in private windows);
- on Windows and Linux, Chromium's spell-check dictionary server the first time
  a dictionary for your language is needed.

"Send a Do Not Track request" adds the `DNT: 1` and `Sec-GPC: 1` headers.
"Block third-party cookies" removes cookies from requests to, and responses
from, sites other than the one in the address bar.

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

## Project layout

```
src/
  main/        main process
    main.js          entry point, app lifecycle, single-instance handling
    profiles.js      profile registry, migration, per-profile stores and sessions
    profile-clone.js cloning a profile
    picker.js        the stand-alone Profiles window shown at start-up
    windows.js       window creation and registry
    sessions.js      per-session setup: protocol, request filters, user agent
    protocol.js      the nimbus:// protocol
    ipc.js           every IPC channel, with sender validation
    store.js         JSON persistence (settings, bookmarks, history, …)
    downloads.js     download handling
    permissions.js   site permission prompts and remembered choices
    guests.js        rules for tab contents (<webview>)
    context-menu.js  native context menus
    app-menu.js      application menu and keyboard shortcuts
    suggest.js       search suggestions
    urls.js          URL helpers
    preload.js       preload of the browser UI (window.nimbus)
    page-preload.js  preload of tabs (window.nimbusPage, nimbus:// pages only)
  renderer/    the browser UI: tab strip, toolbar, popovers
  pages/       built-in nimbus:// pages
  shared/      design tokens and icons used by both
test/         end-to-end test, screenshot script and their helpers
```

`npm run check` syntax-checks every JavaScript file under `src/` and `test/`.

## Tests

`npm test` runs the end-to-end test (`test/e2e.js`). It starts the real
application, browses a small web server that the test itself starts on
`127.0.0.1` (nothing reaches the internet), and checks tabs, the address bar,
bookmarks, history, find in page, zoom, downloads, permissions, every control
on the settings page, private windows, the error page, session restore, and
(in `test/profiles.e2e.js`) profiles: migration of an old data folder, isolation
between profiles, the Profiles page and cloning. Any
console error or uncaught exception in the main process, the browser UI or a
built-in page fails the run.

It needs [Playwright](https://playwright.dev/) to be resolvable by Node (it is
not listed as a dependency: `npm install --no-save playwright` is enough; no
Playwright browsers are downloaded or used) and, on Linux, `xvfb-run`. The
script runs Electron with `--no-sandbox` and a throw-away profile directory.

`npm run screenshots -- <directory>` drives the app the same way and writes
pictures of the main views (it captures the X display with ImageMagick's
`import`, so it is Linux-only).

## Security model

- The browser UI and every tab run sandboxed with context isolation and without
  Node.js integration.
- Web pages get no browser API at all. `window.nimbusPage` exists only on
  top-level `nimbus://` pages, and the main process checks the calling frame on
  every request.
- `nimbus://` pages cannot be embedded in, linked to, or loaded as a resource by
  web content.
- Tabs can only show `http`, `https`, `file`, `nimbus`, `about:blank`, `data`,
  `blob` and `view-source` addresses. Pages cannot open local files or other
  applications; the one exception is `mailto:` links, which ask first.
- Site permissions: camera, microphone, location and notifications ask each
  time unless you tick "Remember". Full screen, pointer lock and copying to the
  clipboard are allowed. Everything else is denied.

## Licence

ISC
