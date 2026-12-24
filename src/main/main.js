'use strict';

/**
 * Nimbus — the application's main process. Started by loader.js, which is
 * the package's `main` and decides whether this copy or a newer one staged
 * by the updater runs; every path in here is relative to this file.
 */

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { app, dialog, nativeTheme } = require('electron');

const nimbusProtocol = require('./protocol');
const urls = require('./urls');

app.setName('Nimbus');

// No background traffic to Chromium's component-update servers.
app.commandLine.appendSwitch('disable-component-update');

// Electron prints "Failed to load URL: <url> with error: <code>" as a process
// warning for every navigation that fails. In a browser that is ordinary (the
// tab shows the error page) and addresses do not belong on stderr, least of
// all those from private windows. Every other warning is passed on unchanged.
//
// Chromium's warnings about an extension it has just loaded ("Permission
// 'bookmarks' is unknown") arrive the same way, as 'ExtensionLoadWarning'.
// They belong on the Extensions page, next to the extension, not on stderr:
// extensions.js registers the sink once it exists.
let extensionWarningSink = null;
const warningListeners = process.listeners('warning');
process.removeAllListeners('warning');
process.on('warning', (warning) => {
  if (warning && warning.name === 'electron' && /^Failed to load URL: /.test(String(warning.message))) return;
  // node:sqlite is a built-in used by the Chrome importer; its one-time
  // "experimental feature" notice is expected and not application output.
  if (warning && warning.name === 'ExperimentalWarning' && /SQLite/i.test(String(warning.message))) return;
  if (warning && warning.name === 'ExtensionLoadWarning') {
    if (extensionWarningSink) extensionWarningSink(String(warning.message));
    return;
  }
  for (const listener of warningListeners) listener.call(process, warning);
});

// Must happen before 'ready'.
nimbusProtocol.registerScheme();

const OPENABLE_FILE_EXTENSIONS = new Set([
  '.html', '.htm', '.xhtml', '.mhtml', '.mht', '.pdf', '.svg', '.txt', '.xml', '.json',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.mp4', '.webm', '.mp3', '.ogg', '.wav'
]);

/**
 * URLs and files named on a command line. Switches are skipped; a bare
 * argument counts only when it is an http(s)/file URL or an existing file
 * with a type a browser shows.
 */
function urlsFromArgv(argv, workingDirectory) {
  const out = [];
  for (const arg of argv) {
    if (typeof arg !== 'string' || !arg || arg.startsWith('-')) continue;
    if (/^(https?|file):\/\//i.test(arg)) {
      if (urls.isAllowedTabUrl(arg)) out.push(arg);
      continue;
    }
    const file = path.resolve(workingDirectory || process.cwd(), arg);
    if (!OPENABLE_FILE_EXTENSIONS.has(path.extname(file).toLowerCase())) continue;
    try {
      if (fs.statSync(file).isFile()) out.push(pathToFileURL(file).href);
    } catch (err) {
      // Not a file: ignore the argument.
    }
  }
  return out;
}

function start() {
  const ctx = {};
  ctx.defaultDownloadPath = () => {
    try {
      return app.getPath('downloads');
    } catch (err) {
      return path.join(app.getPath('home'), 'Downloads');
    }
  };

  // Profiles first: the migration of a pre-profiles data directory and the
  // start-up house-keeping run before anything reads a store and before any
  // Chromium session exists.
  ctx.profiles = require('./profiles').create(ctx);
  ctx.profiles.migrate();

  ctx.updater = require('./updater').create(ctx);
  ctx.passwords = require('./passwords').create(ctx);
  ctx.extensions = require('./extensions').create(ctx);
  extensionWarningSink = ctx.extensions.noteWarning;
  ctx.ipc = require('./ipc').create(ctx);
  ctx.broadcast = ctx.ipc.broadcast;
  ctx.permissions = require('./permissions').create(ctx);
  ctx.downloads = require('./downloads').create(ctx);
  ctx.sessions = require('./sessions').create(ctx);
  ctx.contextMenu = require('./context-menu').create(ctx);
  ctx.appMenu = require('./app-menu').create(ctx);
  ctx.guests = require('./guests').create(ctx);
  ctx.suggest = require('./suggest').create(ctx);
  ctx.favicons = require('./favicons').create(ctx);
  ctx.windows = require('./windows').create(ctx);
  ctx.tabmove = require('./tabmove').create(ctx);
  ctx.picker = require('./picker').create(ctx);
  ctx.clone = require('./profile-clone').create(ctx);
  ctx.chromeImport = require('./chrome-import').create(ctx);

  /* ---- app-global state that follows the focused profile ---------------- */

  // nativeTheme.themeSource is app-wide while the theme is a per-profile
  // setting: it follows the profile of the most recently focused normal
  // window.
  let themeProfileId = null;
  const applyTheme = () => {
    const runtime = themeProfileId ? ctx.profiles.runtime(themeProfileId) : null;
    const theme = runtime && !runtime.dead ? runtime.store.settings.raw().theme : 'system';
    const source = theme === 'light' || theme === 'dark' ? theme : 'system';
    if (nativeTheme.themeSource !== source) nativeTheme.themeSource = source;
  };
  let appReady = false;
  ctx.onProfileFocused = (record) => {
    if (!appReady) return;
    if (!record.isPrivate && themeProfileId !== record.profileId) {
      themeProfileId = record.profileId;
      applyTheme();
    }
    // "Show bookmarks bar" in the application menu shows the focused profile's state.
    ctx.appMenu.followProfile(record.profileId);
  };
  ctx.onProfileSettingsChanged = (runtime) => {
    if (!appReady) return;
    if (runtime.id === themeProfileId) applyTheme();
    if (runtime.id === ctx.appMenu.builtFor()) ctx.appMenu.install(runtime.id);
  };
  ctx.onProfileRemoved = (id) => {
    if (!appReady) return;
    const focused = ctx.windows.lastFocused({ normalOnly: true });
    if (themeProfileId === id) {
      themeProfileId = focused ? focused.profileId : ctx.profiles.lastUsedId();
      applyTheme();
    }
    if (ctx.appMenu.builtFor() === id) ctx.appMenu.install(focused ? focused.profileId : ctx.profiles.lastUsedId());
  };

  /* ---- opening URLs ------------------------------------------------------ */

  /**
   * Open URLs from a command line or the OS. With a profile id they go to
   * that profile; without one to the most recently focused normal window of
   * any profile. While only the Profiles window is showing they are held for
   * the profile chosen there.
   */
  const openRequested = (list, profileId) => {
    if (profileId) {
      if (ctx.profiles.open(profileId, { urls: list }).ok) return;
      // The profile is being cloned: its URLs go to whatever is open instead.
    }
    if (!ctx.windows.lastFocused({ normalOnly: true }) && ctx.picker.isOpen()) {
      ctx.picker.open(list);
      return;
    }
    ctx.windows.openUrls(list);
  };

  /** Start-up choice (also macOS 'activate' with no windows). */
  const openInitial = (list, argvProfileId) => {
    const choice = ctx.profiles.startupChoice(argvProfileId);
    if (choice.picker) {
      ctx.picker.open(list);
      return;
    }
    if (ctx.windows.createWindow({ profileId: choice.profileId, urls: list })) return;
    // The chosen profile cannot open a window right now: let the user pick.
    ctx.picker.open(list);
  };

  // URLs that arrive before the app is ready (macOS open-url / open-file).
  const earlyUrls = [];
  let ready = false;
  const openExternalRequest = (url) => {
    if (!urls.isAllowedTabUrl(url)) return;
    if (ready) openRequested([url], null);
    else earlyUrls.push(url);
  };
  app.on('open-url', (event, url) => {
    event.preventDefault();
    if (/^https?:/i.test(url)) openExternalRequest(url);
  });
  app.on('open-file', (event, file) => {
    event.preventDefault();
    openExternalRequest(pathToFileURL(file).href);
  });

  app.on('second-instance', (event, argv, workingDirectory) => {
    if (!ready) return;
    const rest = argv.slice(1);
    const list = urlsFromArgv(rest, workingDirectory);
    const profileId = ctx.profiles.profileFromArgv(rest);
    if (list.length) {
      openRequested(list, profileId);
      return;
    }
    if (profileId && ctx.profiles.open(profileId).ok) return;
    const record = ctx.windows.lastFocused();
    if (record) ctx.windows.focus(record);
    else if (ctx.picker.isOpen()) ctx.picker.focus();
    else openInitial([], null);
  });

  // Every tab gets its listeners the moment its webContents exists; anything
  // that is neither our UI nor one of our tabs may not create windows.
  app.on('web-contents-created', (event, contents) => {
    if (contents.getType() === 'webview') {
      ctx.guests.setupGuest(contents);
      return;
    }
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });

  let quitConfirmed = false;
  app.on('before-quit', (event) => {
    const active = ctx.downloads.activeCount();
    if (active > 0 && !quitConfirmed) {
      const choice = dialog.showMessageBoxSync({
        type: 'warning',
        buttons: ['Quit', 'Keep downloading'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        title: 'Quit Nimbus?',
        message: active === 1 ? 'A download is in progress' : active + ' downloads are in progress',
        detail: 'Quitting now stops ' + (active === 1 ? 'it' : 'them') + '. Files that are not finished will be incomplete.'
      });
      if (choice !== 0) {
        event.preventDefault();
        return;
      }
      quitConfirmed = true;
    }
    // Windows closing one after another must not rewrite "last used profile".
    ctx.quitting = true;
    // A password copied from the Passwords page does not outlive the app. The
    // clipboard can only be read asynchronously, so the quit waits for that
    // check (half a second at most) and is then asked for again.
    if (ctx.passwords.hasCopied()) {
      event.preventDefault();
      const done = () => app.quit();
      Promise.race([ctx.passwords.clearClipboardNow(), new Promise((resolve) => setTimeout(resolve, 500))]).then(done, done);
      return;
    }
    // A clone or Chrome import in progress stops; what it left behind is removed at the next start.
    ctx.clone.abort();
    ctx.chromeImport.abort();
    ctx.updater.stop();
    ctx.profiles.flushAllSync();
  });
  app.on('will-quit', () => ctx.profiles.flushAllSync());
  app.on('quit', () => ctx.profiles.flushAllSync());

  app.on('window-all-closed', () => {
    ctx.profiles.flushAllSync();
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('activate', () => {
    if (!ready || ctx.windows.all().length !== 0) return;
    if (ctx.picker.isOpen()) ctx.picker.focus();
    else openInitial([], null);
  });

  app.whenReady().then(() => {
    const argv = process.argv.slice(app.isPackaged ? 1 : 2);
    const argvProfileId = ctx.profiles.profileFromArgv(argv);
    const choice = ctx.profiles.startupChoice(argvProfileId);

    appReady = true;
    themeProfileId = choice.profileId || ctx.profiles.lastUsedId();
    applyTheme();
    ctx.sessions.setupDefault();
    // How well passwords can be protected here (F3.3); not awaited.
    ctx.passwords.refreshLevel();
    ctx.ipc.install();
    ctx.appMenu.install(themeProfileId);

    ready = true;
    // Looks for a new version a little later, in the background; never restarts by itself.
    ctx.updater.start();
    openInitial(urlsFromArgv(argv, process.cwd()).concat(earlyUrls), argvProfileId);
  }).catch((err) => {
    console.error('[nimbus] failed to start:', err);
    app.exit(1);
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  start();
}
