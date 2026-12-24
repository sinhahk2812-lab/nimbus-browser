'use strict';

/**
 * IPC surface (spec 2.2.1 / 2.2.2, features spec F0.4).
 *
 * Every handler validates its sender and names the callers it accepts:
 *   'chrome'       – the browser UI document (file://…/src/renderer/index.html)
 *                    in the main frame of a window this process created;
 *   'page'         – a top-level nimbus:// document inside one of our tabs;
 *   'page:<host>'  – only that internal page (e.g. 'page:profiles');
 *   'picker'       – the stand-alone Profiles window;
 *   'web'          – a top-level http(s) document inside one of our tabs
 *                    (only the four send-only password channels, F3.5).
 * Anything else is rejected.
 *
 * The profile of a request is always the profile of the sender's window;
 * no data channel takes a profile id.
 */

const { fileURLToPath } = require('url');
const path = require('path');
const { ipcMain, app, dialog, session, webContents: allWebContents } = require('electron');
const urls = require('./urls');
const { RENDERER_INDEX } = require('./windows');

const HISTORY_THROTTLE_MS = 500;

function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' || process.platform === 'darwin'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function isChromeUrl(url) {
  const parsed = urls.parse(url);
  if (!parsed || parsed.protocol !== 'file:') return false;
  parsed.hash = '';
  parsed.search = '';
  try {
    return samePath(fileURLToPath(parsed.href), RENDERER_INDEX);
  } catch (err) {
    return false;
  }
}

const CHROME = ['chrome'];
const PAGE = ['page'];
const BOTH = ['chrome', 'page'];
const PROFILES_ANY = ['chrome', 'page:profiles', 'picker'];
const PROFILES_MANAGE = ['page:profiles', 'picker'];
const PROFILES_PAGE_PREFIX = 'nimbus://profiles/';
const PASSWORDS_PAGE = ['page:passwords'];
const PASSWORDS_PAGE_PREFIX = 'nimbus://passwords/';
const EXTENSIONS_PAGE = ['page:extensions'];
const HTTP_ORIGIN = /^https?:\/\/[^/\s]+$/;

function create(ctx) {
  /**
   * Work out who is calling.
   * @returns {{kind: 'chrome'|'page'|'picker'|'web', record: object|null, sender: Electron.WebContents, host: string}|null}
   */
  function identify(event) {
    const sender = event.sender;
    let frame = null;
    try {
      frame = event.senderFrame;
    } catch (err) {
      frame = null;
    }
    if (!sender || sender.isDestroyed() || !frame) return null;
    let frameUrl = '';
    let isTop = false;
    try {
      frameUrl = frame.url;
      isTop = frame.parent === null;
    } catch (err) {
      return null;
    }
    if (!isTop) return null;

    const chromeRecord = ctx.windows.byChromeContents(sender);
    if (chromeRecord) {
      return isChromeUrl(frameUrl) ? { kind: 'chrome', record: chromeRecord, sender, host: '' } : null;
    }
    if (ctx.picker && ctx.picker.isContents(sender)) {
      return frameUrl.slice(0, PROFILES_PAGE_PREFIX.length).toLowerCase() === PROFILES_PAGE_PREFIX
        ? { kind: 'picker', record: null, sender, host: 'profiles' }
        : null;
    }
    const guestRecord = ctx.windows.forGuest(sender);
    if (!guestRecord) return null;
    if (urls.isInternalUrl(frameUrl)) {
      return { kind: 'page', record: guestRecord, sender, host: urls.hostOf(frameUrl) };
    }
    if (/^https?:\/\//i.test(frameUrl)) return { kind: 'web', record: guestRecord, sender, host: '' };
    return null;
  }

  function allowed(caller, scopes) {
    if (!caller || !Array.isArray(scopes)) return false;
    for (const scope of scopes) {
      if (scope === caller.kind) return true;
      if (caller.kind === 'page' && scope === 'page:' + caller.host) return true;
    }
    return false;
  }

  /**
   * @param {string} channel
   * @param {string[]} scopes callers that may use the channel
   * @param {Function} fn (caller, ...args)
   */
  function handle(channel, scopes, fn) {
    ipcMain.handle('nimbus:' + channel, async (event, ...args) => {
      const caller = identify(event);
      if (!allowed(caller, scopes)) {
        throw new Error('nimbus: this caller may not use ' + channel);
      }
      return fn(caller, ...args);
    });
  }

  function handleSync(channel, scopes, fn) {
    ipcMain.on('nimbus:' + channel, (event) => {
      let value = null;
      try {
        const caller = identify(event);
        if (allowed(caller, scopes)) value = fn(caller);
      } catch (err) {
        value = null;
      }
      event.returnValue = value;
    });
  }

  /**
   * A send-only channel for web pages (the password capture and fill-offer
   * messages). The sender must be the top frame of an http(s) document in one
   * of our tabs; `fn` gets the origin of that frame as the main process sees
   * it, never one from the payload. A bad message is dropped silently and can
   * never throw.
   */
  function listenWeb(channel, fn) {
    ipcMain.on('nimbus:' + channel, (event, payload) => {
      try {
        const caller = identify(event);
        if (!allowed(caller, ['web'])) return;
        const frame = event.senderFrame;
        if (!frame || frame !== caller.sender.mainFrame) return;
        const origin = frame.origin;
        if (typeof origin !== 'string' || !HTTP_ORIGIN.test(origin)) return;
        const pendingWork = fn(caller, origin, payload);
        if (pendingWork && typeof pendingWork.catch === 'function') pendingWork.catch(() => {});
      } catch (err) {
        // Untrusted input: nothing to report, nothing to log.
      }
    });
  }

  /** Every open nimbus:// tab with the window record that hosts it. */
  function internalGuests() {
    const out = [];
    for (const wc of allWebContents.getAllWebContents()) {
      try {
        if (wc.isDestroyed() || wc.getType() !== 'webview') continue;
        const url = wc.getURL();
        if (!urls.isInternalUrl(url)) continue;
        const record = ctx.windows.forGuest(wc);
        if (record) out.push({ wc, record, url });
      } catch (err) {
        // The tab went away while we were listing.
      }
    }
    return out;
  }

  function sendTo(wc, channel, payload) {
    try {
      if (!wc.isDestroyed()) wc.send(channel, payload);
    } catch (err) {
      // The tab went away between the listing and the send.
    }
  }

  /** Send to every browser UI and every open nimbus:// page (app-wide events). */
  function broadcast(channel, payload) {
    for (const record of ctx.windows.all()) ctx.windows.send(record, channel, payload);
    for (const guest of internalGuests()) sendTo(guest.wc, channel, payload);
  }

  /**
   * Send to every browser UI of one profile (its private windows included)
   * and to every nimbus:// page those windows host.
   */
  function broadcastProfile(profileId, channel, payload) {
    for (const record of ctx.windows.all()) {
      if (record.profileId === profileId) ctx.windows.send(record, channel, payload);
    }
    for (const guest of internalGuests()) {
      if (guest.record.profileId === profileId) sendTo(guest.wc, channel, payload);
    }
  }

  /**
   * Call `fn(send, record)` for everything that shows the list of profiles:
   * every browser UI, every nimbus://profiles/ tab (record = host window) and
   * the picker (record = null). `pagesOnly` leaves the browser UIs out.
   */
  function eachProfilesReceiver(fn, pagesOnly) {
    if (!pagesOnly) {
      for (const record of ctx.windows.all()) {
        fn((channel, payload) => ctx.windows.send(record, channel, payload), record);
      }
    }
    for (const guest of internalGuests()) {
      if (guest.url.slice(0, PROFILES_PAGE_PREFIX.length).toLowerCase() !== PROFILES_PAGE_PREFIX) continue;
      fn((channel, payload) => sendTo(guest.wc, channel, payload), guest.record);
    }
    const pickerContents = ctx.picker ? ctx.picker.contents() : null;
    if (pickerContents) fn((channel, payload) => sendTo(pickerContents, channel, payload), null);
  }

  function throttle(fn, interval) {
    let last = 0;
    let timer = null;
    return () => {
      const wait = interval - (Date.now() - last);
      if (wait <= 0) {
        last = Date.now();
        fn();
      } else if (!timer) {
        timer = setTimeout(() => {
          timer = null;
          last = Date.now();
          fn();
        }, wait);
      }
    };
  }

  /** Change notifications of one profile's store reach only that profile's windows. */
  function watchRuntime(runtime) {
    const id = runtime.id;
    const store = runtime.store;
    store.settings.on('change', (settings) => {
      if (!runtime.dead) broadcastProfile(id, 'nimbus:settings:changed', settings);
    });
    store.bookmarks.on('change', () => {
      if (!runtime.dead) broadcastProfile(id, 'nimbus:bookmarks:changed');
    });
    store.history.on('change', throttle(() => {
      if (!runtime.dead) broadcastProfile(id, 'nimbus:history:changed');
    }, HISTORY_THROTTLE_MS));
    // The vault's changes go to the Passwords pages of the profile only.
    if (runtime.vault) {
      runtime.vault.on('change', () => {
        if (runtime.dead) return;
        for (const guest of internalGuests()) {
          if (guest.record.profileId !== id) continue;
          if (guest.url.slice(0, PASSWORDS_PAGE_PREFIX.length).toLowerCase() !== PASSWORDS_PAGE_PREFIX) continue;
          sendTo(guest.wc, 'nimbus:passwords:changed');
        }
      });
    }
  }

  /** The runtime (store, session) of the caller's profile. */
  function runtimeOf(caller) {
    const runtime = ctx.profiles.of(caller.record);
    if (!runtime) throw new Error('nimbus: this window has no profile');
    return runtime;
  }

  function storeOf(caller) {
    return runtimeOf(caller).store;
  }

  function install() {
    /* ---- synchronous bootstrap --------------------------------------- */
    const profileOf = (caller) => {
      const meta = ctx.profiles.get(caller.record.profileId);
      return meta ? ctx.profiles.publicProfile(meta) : null;
    };
    handleSync('bootstrap:chrome', CHROME, (caller) => ({
      settings: storeOf(caller).settings.get(),
      isPrivate: caller.record.isPrivate,
      platform: process.platform,
      partition: caller.record.partition,
      profile: profileOf(caller),
      profileCount: ctx.profiles.count()
    }));
    handleSync('bootstrap:page', ['page', 'picker'], (caller) => {
      if (caller.kind === 'picker') {
        // The picker belongs to no profile; it borrows the look of the last used one.
        const runtime = ctx.profiles.runtime(ctx.profiles.lastUsedId()) || ctx.profiles.runtime(ctx.profiles.all()[0].id);
        return {
          settings: runtime.store.settings.get(),
          isPrivate: false,
          platform: process.platform,
          profile: null,
          picker: true
        };
      }
      return {
        settings: storeOf(caller).settings.get(),
        isPrivate: caller.record.isPrivate,
        platform: process.platform,
        profile: profileOf(caller),
        picker: false,
        passwordStorage: ctx.passwords.storageInfo(runtimeOf(caller))
      };
    });

    /* ---- window (browser UI only) ------------------------------------ */
    const liveWindow = (caller) => (caller.record.win.isDestroyed() ? null : caller.record.win);
    handle('win:minimize', CHROME, (caller) => {
      const win = liveWindow(caller);
      if (win) win.minimize();
    });
    handle('win:toggleMaximize', CHROME, (caller) => {
      const win = liveWindow(caller);
      if (!win) return;
      if (win.isMaximized()) win.unmaximize();
      else win.maximize();
    });
    handle('win:close', CHROME, (caller) => {
      const win = liveWindow(caller);
      if (win) win.close();
    });
    handle('win:toggleFullscreen', CHROME, (caller) => {
      const win = liveWindow(caller);
      if (win) win.setFullScreen(!win.isFullScreen());
    });
    // New windows always belong to the caller's profile.
    handle('win:newWindow', CHROME, (caller, url) => {
      ctx.windows.createWindow({ profileId: caller.record.profileId, urls: typeof url === 'string' && url ? [url] : [] });
    });
    handle('win:newPrivateWindow', CHROME, (caller, url) => {
      ctx.windows.createWindow({ profileId: caller.record.profileId, urls: typeof url === 'string' && url ? [url] : [], isPrivate: true });
    });
    handle('win:setTitleBarTheme', CHROME, (caller, theme) => {
      ctx.windows.setTitleBarTheme(caller.record, theme);
    });

    /* ---- moving a tab to another window (browser UI only) ------------- */
    // No channel takes a destination: a new window is of the caller's profile
    // and session, an existing one is picked by main from the pointer position.
    handle('tabs:moveToNewWindow', CHROME, (caller, tab) => ctx.tabmove.moveToNewWindow(caller, tab));
    handle('tabs:dragStart', CHROME, (caller, preview) => {
      ctx.tabmove.dragStart(caller, preview);
    });
    handle('tabs:dragMove', CHROME, (caller) => {
      ctx.tabmove.dragMove(caller);
    });
    handle('tabs:dragEnd', CHROME, (caller) => {
      ctx.tabmove.dragEnd(caller);
    });
    handle('tabs:drop', CHROME, (caller, tab, options) => ctx.tabmove.drop(caller, tab, options));
    handle('tabs:adopted', CHROME, (caller, token, result) => ctx.tabmove.adopted(caller, token, result));

    /* ---- settings ----------------------------------------------------- */
    handle('settings:get', BOTH, (caller) => storeOf(caller).settings.get());
    handle('settings:set', BOTH, (caller, patch) => {
      // Storing passwords without real encryption is switched on only by the
      // opt-in dialog of the Passwords page (passwords:optIn).
      if (patch && typeof patch === 'object' && patch.allowWeakPasswordStorage === true) {
        patch = Object.assign({}, patch);
        delete patch.allowWeakPasswordStorage;
      }
      return storeOf(caller).settings.set(patch);
    });

    /* ---- bookmarks ---------------------------------------------------- */
    handle('bookmarks:list', BOTH, (caller) => storeOf(caller).bookmarks.list());
    handle('bookmarks:add', BOTH, (caller, input) => storeOf(caller).bookmarks.add(input));
    handle('bookmarks:addFolder', BOTH, (caller, input) => storeOf(caller).bookmarks.addFolder(input));
    handle('bookmarks:update', BOTH, (caller, id, patch) => storeOf(caller).bookmarks.update(id, patch));
    handle('bookmarks:remove', BOTH, (caller, id) => storeOf(caller).bookmarks.remove(id));
    handle('bookmarks:move', BOTH, (caller, id, target) => storeOf(caller).bookmarks.move(id, target));
    handle('bookmarks:findByUrl', BOTH, (caller, url) => storeOf(caller).bookmarks.findByUrl(url));

    /* ---- history ------------------------------------------------------ */
    handle('history:search', BOTH, (caller, options) => storeOf(caller).history.search(options));
    handle('history:remove', BOTH, (caller, id) => storeOf(caller).history.remove(id));
    handle('history:clear', BOTH, (caller, options) => storeOf(caller).history.clear(options));
    handle('history:suggest', BOTH, (caller, query, limit) => storeOf(caller).history.suggest(query, limit));
    handle('history:topSites', BOTH, (caller, limit) => storeOf(caller).history.topSites(limit));

    /* ---- downloads ---------------------------------------------------- */
    handle('downloads:list', BOTH, (caller) => ctx.downloads.list(runtimeOf(caller)));
    handle('downloads:pause', BOTH, (caller, id) => ctx.downloads.pause(runtimeOf(caller), id));
    handle('downloads:resume', BOTH, (caller, id) => ctx.downloads.resume(runtimeOf(caller), id));
    handle('downloads:cancel', BOTH, (caller, id) => ctx.downloads.cancel(runtimeOf(caller), id));
    handle('downloads:open', BOTH, (caller, id) => ctx.downloads.open(runtimeOf(caller), id));
    handle('downloads:showInFolder', BOTH, (caller, id) => ctx.downloads.showInFolder(runtimeOf(caller), id));
    handle('downloads:remove', BOTH, (caller, id) => ctx.downloads.remove(runtimeOf(caller), id));
    handle('downloads:clearFinished', BOTH, (caller) => ctx.downloads.clearFinished(runtimeOf(caller)));

    /* ---- session (browser UI only) ------------------------------------ */
    handle('session:load', CHROME, (caller) => ctx.windows.bootTabs(caller.record));
    handle('session:save', CHROME, (caller, state) => {
      // A window that is closing because its profile is being deleted has nothing to save to.
      const runtime = ctx.profiles.of(caller.record);
      if (runtime && !caller.record.isPrivate) runtime.store.session.save(state);
    });

    /* ---- search suggestions ------------------------------------------- */
    handle('suggest:search', BOTH, (caller, query) => {
      if (caller.record.isPrivate) return [];
      return ctx.suggest.search(runtimeOf(caller), query);
    });

    /* ---- favicons ------------------------------------------------------ */
    // Fetched by main through the window's own tab session; the answer is a
    // data: URL, or '' when the address holds no usable image. The browser UI
    // asks for one icon at a time, an internal page for a list of them.
    handle('favicons:resolve', CHROME, (caller, url) => ctx.favicons.resolve(caller.record.session, url));
    handle('favicons:resolveAll', PAGE, (caller, list) => ctx.favicons.resolveAll(caller.record.session, list));

    /* ---- clear browsing data ------------------------------------------ */
    handle('data:clear', BOTH, async (caller, options) => {
      const opts = options && typeof options === 'object' ? options : {};
      const since = Number.isFinite(opts.since) && opts.since > 0 ? opts.since : 0;
      const runtime = runtimeOf(caller);
      const ses = runtime.session();
      if (opts.history) runtime.store.history.clear({ since });
      if (opts.downloads) ctx.downloads.clearSince(runtime, since);
      if (opts.passwords === true) await ctx.passwords.clearSince(runtime, since);
      if (opts.cookies) {
        await ses.clearStorageData().catch(() => {});
        await ses.clearAuthCache().catch(() => {});
        ctx.permissions.clearRemembered(runtime);
      }
      if (opts.cache) {
        await ses.clearCache().catch(() => {});
        await ses.clearCodeCaches({}).catch(() => {});
        await ses.clearHostResolverCache().catch(() => {});
        ctx.favicons.forget(ses);
        // The browser UI of every profile runs in the default session. It no
        // longer loads site icons itself (favicons.js keeps them in memory, per
        // tab session, dropped just above); this clears what an older version
        // left there.
        await session.defaultSession.clearCache().catch(() => {});
      }
      return { ok: true };
    });

    /* ---- native menus (browser UI only) ------------------------------- */
    handle('menu:popup', CHROME, (caller, templateId, context, position) =>
      ctx.contextMenu.popupTemplate(caller.record, templateId, context, position));

    /* ---- permissions (browser UI only) -------------------------------- */
    handle('permissions:respond', CHROME, (caller, id, allow, remember) => {
      ctx.permissions.respond(caller.record, id, allow === true, remember === true);
    });

    /* ---- internal pages only ------------------------------------------ */
    handle('page:openUrl', PAGE, (caller, url, options) => {
      if (typeof url !== 'string' || !urls.isAllowedTabUrl(url)) return;
      const opts = options && typeof options === 'object' ? options : {};
      if (opts.newTab) {
        ctx.windows.openTab(caller.record, url.trim(), !!opts.background);
      } else if (!caller.sender.isDestroyed()) {
        caller.sender.loadURL(url.trim()).catch(() => {});
      }
    });
    handle('page:chooseDownloadFolder', PAGE, async (caller) => {
      const win = liveWindow(caller);
      if (!win) return null;
      const result = await dialog.showOpenDialog(win, {
        title: 'Choose download folder',
        defaultPath: storeOf(caller).settings.get().downloadPath,
        buttonLabel: 'Select folder',
        properties: ['openDirectory', 'createDirectory']
      });
      if (result.canceled || !result.filePaths.length) return null;
      return result.filePaths[0];
    });
    handle('page:appInfo', PAGE, (caller) => ({
      name: 'Nimbus',
      version: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome
    }));
    handle('shortcuts:list', PAGE, (caller) => storeOf(caller).shortcuts.list());
    handle('shortcuts:save', PAGE, (caller, list) => {
      storeOf(caller).shortcuts.save(list);
    });
    installProfiles();
    installPasswords();
    installExtensions();
    installUpdates();
  }

  /* ---- updates --------------------------------------------------------- */
  // Application-wide: no profile is involved and no call takes an address.
  function installUpdates() {
    const SETTINGS_PAGE = ['page:settings'];
    handle('updates:status', ['chrome', 'page:settings'], () => ctx.updater.status());
    handle('updates:check', SETTINGS_PAGE, () => ctx.updater.check());
    handle('updates:setAuto', SETTINGS_PAGE, (caller, on) => ctx.updater.setAuto(on === true));
    handle('updates:restart', ['chrome', 'page:settings'], () => ctx.updater.restart());
  }

  /* ---- passwords (F3.13) ---------------------------------------------- */
  function installPasswords() {
    const pw = ctx.passwords;
    // Web pages: send-only, untrusted, validated again in passwords.js.
    listenWeb('passwords:capture', (caller, origin, payload) => pw.onCapture(caller, origin, payload));
    listenWeb('passwords:captureConfirmed', (caller, origin) => pw.onCaptureConfirmed(caller, origin));
    listenWeb('passwords:fieldFocus', (caller, origin, payload) => pw.onFieldFocus(caller, origin, payload));
    listenWeb('passwords:fieldBlur', (caller, origin, payload) => pw.onFieldBlur(caller, origin, payload));

    // Browser UI: site names and usernames only, never a password.
    handle('passwords:resolveOffer', CHROME, (caller, offerId, action, edits) => pw.resolveOffer(caller, offerId, action, edits));
    handle('passwords:fill', CHROME, (caller, webContentsId, token, loginId) => pw.fill(caller, webContentsId, token, loginId));
    handle('passwords:setPickerArmed', CHROME, (caller, webContentsId, armed) => {
      pw.setPickerArmed(caller, webContentsId, armed);
    });
    handle('passwords:dismissPicker', CHROME, (caller, webContentsId) => {
      pw.dismissPicker(caller, webContentsId);
    });
    handle('passwords:tabHidden', CHROME, (caller, webContentsId) => {
      pw.tabHidden(caller, webContentsId);
    });

    // nimbus://passwords/ only (the status also for Settings).
    handle('passwords:status', ['page:settings', 'page:passwords'], (caller) => pw.status(caller));
    handle('passwords:list', PASSWORDS_PAGE, (caller) => pw.list(caller));
    handle('passwords:reveal', PASSWORDS_PAGE, (caller, id) => pw.reveal(caller, id));
    handle('passwords:copy', PASSWORDS_PAGE, (caller, id) => pw.copy(caller, id));
    handle('passwords:copyText', PASSWORDS_PAGE, (caller, text) => pw.copyText(caller, text));
    handle('passwords:add', PASSWORDS_PAGE, (caller, input) => pw.add(caller, input));
    handle('passwords:update', PASSWORDS_PAGE, (caller, id, patch) => pw.update(caller, id, patch));
    handle('passwords:remove', PASSWORDS_PAGE, (caller, id) => pw.remove(caller, id));
    handle('passwords:restore', PASSWORDS_PAGE, (caller, undoToken) => pw.restore(caller, undoToken));
    handle('passwords:removeNever', PASSWORDS_PAGE, (caller, origin) => pw.removeNever(caller, origin));
    handle('passwords:optIn', PASSWORDS_PAGE, (caller) => pw.optIn(caller));
    handle('passwords:importCsv', PASSWORDS_PAGE, (caller) => pw.importCsv(caller));
    handle('passwords:exportCsv', PASSWORDS_PAGE, (caller) => pw.exportCsv(caller));
    handle('passwords:showExported', PASSWORDS_PAGE, (caller, file) => pw.showExported(caller, file));
  }

  /* ---- extensions (F4.10) ---------------------------------------------- */
  function installExtensions() {
    const ext = ctx.extensions;
    // Browser UI: what the toolbar shows, and pinning.
    handle('extensions:list', CHROME, (caller) => ext.listToolbar(caller));
    handle('extensions:setPinned', ['chrome', 'page:extensions'], (caller, id, pinned) => ext.setPinned(caller, id, pinned === true));

    // nimbus://extensions/ only. Nothing here takes a path, a URL or a
    // profile: files are chosen in a native dialog that main opens.
    handle('extensions:listAll', EXTENSIONS_PAGE, (caller) => ext.listPage(caller));
    handle('extensions:pick', EXTENSIONS_PAGE, (caller, kind) => ext.pick(caller, kind));
    handle('extensions:install', EXTENSIONS_PAGE, (caller, token) => ext.install(caller, token));
    handle('extensions:cancel', EXTENSIONS_PAGE, (caller, token) => ext.cancel(caller, token));
    handle('extensions:setEnabled', EXTENSIONS_PAGE, (caller, id, on) => ext.setEnabled(caller, id, on === true));
    handle('extensions:reload', EXTENSIONS_PAGE, (caller, id) => ext.reload(caller, id));
    handle('extensions:remove', EXTENSIONS_PAGE, (caller, id) => ext.remove(caller, id));
    handle('extensions:openOptions', EXTENSIONS_PAGE, (caller, id) => ext.openOptions(caller, id));
    handle('extensions:showFolder', EXTENSIONS_PAGE, (caller, id) => ext.showFolder(caller, id));
  }

  /* ---- profiles (F1.10, F2.6) ----------------------------------------- */
  function installProfiles() {
    handle('profiles:list', PROFILES_ANY, (caller) => ctx.profiles.listFor(caller.record));
    handle('profiles:open', PROFILES_ANY, (caller, id, options) => {
      const opts = options && typeof options === 'object' ? options : {};
      const fromPicker = caller.kind === 'picker';
      const result = ctx.profiles.open(typeof id === 'string' ? id : '', {
        // Only the Profiles page may force a second window.
        newWindow: caller.kind !== 'chrome' && opts.newWindow === true,
        urls: fromPicker ? ctx.picker.heldUrls() : []
      });
      if (fromPicker && result.ok) ctx.picker.chosen();
      return result;
    });
    handle('profiles:create', PROFILES_MANAGE, (caller, input) => {
      const result = ctx.profiles.create(input);
      if (caller.kind === 'picker' && result.ok) ctx.picker.chosen();
      return result;
    });
    handle('profiles:update', PROFILES_MANAGE, (caller, id, patch) => ctx.profiles.update(typeof id === 'string' ? id : '', patch));
    handle('profiles:remove', PROFILES_MANAGE, (caller, id) => ctx.profiles.remove(typeof id === 'string' ? id : '', caller));
    handle('profiles:setAskAtStartup', PROFILES_MANAGE, (caller, on) => ctx.profiles.setAskAtStartup(on === true));
    handle('profiles:clone', PROFILES_MANAGE, (caller, id, options) => ctx.clone.start(typeof id === 'string' ? id : '', options, caller));
    handle('profiles:cancelClone', PROFILES_MANAGE, (caller, jobId) => ctx.clone.cancel(jobId));

    // Import from Chrome (F-import). Only the Profiles page may use these. No
    // channel takes a path or a profile id: detection hands back opaque tokens
    // for sources main itself found, and the folder picker runs in main.
    handle('chromeImport:detect', PROFILES_MANAGE, () => ctx.chromeImport.detect());
    handle('chromeImport:chooseFolder', PROFILES_MANAGE, (caller) => ctx.chromeImport.chooseFolder(caller));
    handle('chromeImport:start', PROFILES_MANAGE, (caller, request) => ctx.chromeImport.start(request, caller));
    handle('chromeImport:cancel', PROFILES_MANAGE, (caller, jobId) => ctx.chromeImport.cancel(jobId));
    handle('chromeImport:current', PROFILES_MANAGE, () => ctx.chromeImport.current());
  }

  return { install, installProfiles, broadcast, broadcastProfile, eachProfilesReceiver, watchRuntime, internalGuests };
}

module.exports = { create };
