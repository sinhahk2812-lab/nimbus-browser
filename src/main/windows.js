'use strict';

/**
 * Browser windows: creation, registry and the per-window boot state.
 */

const path = require('path');
const { pathToFileURL } = require('url');
const { BrowserWindow, nativeTheme, session } = require('electron');
const urls = require('./urls');

const RENDERER_INDEX = path.join(__dirname, '..', 'renderer', 'index.html');
const CHROME_URL = pathToFileURL(RENDERER_INDEX).href;
const CHROME_PRELOAD = path.join(__dirname, 'preload.js');
const NORMAL_PARTITION = 'persist:nimbus';
const PRIVATE_FLAG = '--nimbus-private';

const WINDOW_COLORS = {
  light: { color: '#ECE8E2', symbolColor: '#1E1A15' },
  dark: { color: '#1A1816', symbolColor: '#F2EEE8' },
  private: { color: '#1C1530', symbolColor: '#F3EEFB' }
};
const TRAFFIC_LIGHT_SIZE = 12;
const TRAFFIC_LIGHT_X = 14;

function create(ctx) {
  /** @type {Map<number, object>} chrome webContents id -> record */
  const records = new Map();
  let privateCounter = 0;
  /** Profiles that already had their first normal window in this launch. */
  const profilesStarted = new Set();
  let focusCounter = 0;

  function overlayHeight(settings) {
    return settings.density === 'compact' ? 34 : 40;
  }

  function initialColors(isPrivate, settings) {
    if (isPrivate) return WINDOW_COLORS.private;
    const theme = settings.theme;
    const dark = theme === 'dark' || (theme === 'system' && nativeTheme.shouldUseDarkColors);
    return dark ? WINDOW_COLORS.dark : WINDOW_COLORS.light;
  }

  function send(record, channel, payload) {
    if (!record || !record.win || record.win.isDestroyed()) return false;
    const wc = record.win.webContents;
    if (!wc || wc.isDestroyed()) return false;
    wc.send(channel, payload);
    return true;
  }

  function all() {
    return Array.from(records.values());
  }

  function byChromeContents(wc) {
    return wc ? records.get(wc.id) || null : null;
  }

  function byId(id) {
    return records.get(id) || null;
  }

  function byWindow(win) {
    if (!win || win.isDestroyed()) return null;
    return byChromeContents(win.webContents);
  }

  /** The window record hosting a <webview> guest, or null. */
  function forGuest(wc) {
    if (!wc || wc.isDestroyed()) return null;
    let host = null;
    try {
      host = wc.hostWebContents;
    } catch (err) {
      host = null;
    }
    return host ? records.get(host.id) || null : null;
  }

  /** Record for any of our webContents (chrome UI or guest). */
  function forContents(wc) {
    return byChromeContents(wc) || forGuest(wc);
  }

  /**
   * @param {{normalOnly?: boolean, profileId?: string}} [options]
   */
  function lastFocused(options) {
    const normalOnly = !!(options && options.normalOnly);
    const profileId = options && options.profileId ? options.profileId : null;
    let best = null;
    for (const record of records.values()) {
      if (normalOnly && record.isPrivate) continue;
      if (profileId && record.profileId !== profileId) continue;
      if (!best || record.focusedAt > best.focusedAt) best = record;
    }
    return best;
  }

  function focus(record) {
    if (!record || record.win.isDestroyed()) return;
    if (record.win.isMinimized()) record.win.restore();
    record.win.show();
    record.win.focus();
  }

  function cleanUrls(list) {
    return (Array.isArray(list) ? list : []).filter((url) => urls.isAllowedTabUrl(url));
  }

  /**
   * Every window belongs to one profile for its whole life. Returns null
   * when the profile does not exist or may not open windows right now (it is
   * being cloned or deleted).
   *
   * `shareSessionOf` (a private window of the same profile) makes the new
   * private window use that window's in-memory session instead of a fresh one:
   * a tab moved out of a private window stays in its private session.
   * `movedTab` is the single tab the window opens with (a tab moved out of
   * another window, see tabmove.js); `bounds` places the window.
   * @param {{profileId: string, urls?: string[], isPrivate?: boolean, shareSessionOf?: object, movedTab?: object, bounds?: object}} options
   */
  function createWindow(options) {
    const opts = options || {};
    const profileId = typeof opts.profileId === 'string' ? opts.profileId : '';
    const runtime = ctx.profiles.runtime(profileId);
    if (!runtime || runtime.dead || ctx.profiles.isLocked(profileId)) return null;
    const isPrivate = !!opts.isPrivate;
    let partition;
    let tabSession;
    const shared = isPrivate && opts.shareSessionOf && opts.shareSessionOf.isPrivate && opts.shareSessionOf.profileId === profileId &&
      records.get(opts.shareSessionOf.id) === opts.shareSessionOf ? opts.shareSessionOf : null;
    if (shared) {
      partition = shared.partition;
      tabSession = shared.session;
    } else if (isPrivate) {
      partition = 'nimbus-private-' + (++privateCounter);
      tabSession = session.fromPartition(partition);
      ctx.sessions.setup(tabSession, { isPrivate: true, partition, profileId });
    } else {
      partition = runtime.partition;
      tabSession = runtime.session();
    }

    const settings = runtime.store.settings.raw();
    const colors = initialColors(isPrivate, settings);
    const height = overlayHeight(settings);
    const isFirstNormal = !isPrivate && !profilesStarted.has(profileId);
    if (!isPrivate) profilesStarted.add(profileId);

    const parent = BrowserWindow.getFocusedWindow();
    const bounds = {};
    if (opts.bounds && [opts.bounds.x, opts.bounds.y, opts.bounds.width, opts.bounds.height].every(Number.isFinite)) {
      Object.assign(bounds, { x: opts.bounds.x, y: opts.bounds.y, width: opts.bounds.width, height: opts.bounds.height });
    } else if (parent && !parent.isDestroyed() && !parent.isMaximized() && !parent.isFullScreen()) {
      const [x, y] = parent.getPosition();
      bounds.x = x + 28;
      bounds.y = y + 28;
    }

    const webPreferences = {
      preload: CHROME_PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webviewTag: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: true,
      additionalArguments: isPrivate ? [PRIVATE_FLAG] : []
    };
    // A private window's chrome UI lives in the same in-memory partition as its
    // tabs, so nothing its UI keeps touches disk. (Site icons are not loaded by
    // the UI at all: main fetches them through this same session, favicons.js.)
    if (isPrivate) webPreferences.partition = partition;

    const win = new BrowserWindow(Object.assign({
      width: 1280,
      height: 820,
      minWidth: 480,
      minHeight: 360,
      show: false,
      title: isPrivate ? 'Nimbus (Private)' : 'Nimbus',
      backgroundColor: colors.color,
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: colors.color, symbolColor: colors.symbolColor, height },
      trafficLightPosition: { x: TRAFFIC_LIGHT_X, y: Math.round((height - TRAFFIC_LIGHT_SIZE) / 2) },
      autoHideMenuBar: false,
      webPreferences
    }, bounds));

    const wc = win.webContents;
    const record = {
      id: wc.id,
      win,
      profileId,
      isPrivate,
      partition,
      session: tabSession,
      initialUrls: cleanUrls(opts.urls),
      movedTab: opts.movedTab || null,
      onBootTabs: null,
      restoreNext: null,
      isFirstNormal,
      bootState: null,
      focusedAt: ++focusCounter
    };
    records.set(record.id, record);

    // The application menu supplies the accelerators; the bar itself is never shown.
    if (process.platform !== 'darwin') win.setMenuBarVisibility(false);

    // The chrome UI document never navigates anywhere and never opens windows.
    wc.on('will-navigate', (event) => event.preventDefault());
    wc.on('will-redirect', (event) => event.preventDefault());
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-attach-webview', (event, guestPreferences, params) => {
      ctx.guests.hardenAttach(record, event, guestPreferences, params);
    });
    wc.on('did-attach-webview', (event, guest) => {
      ctx.guests.setupGuest(guest);
      // A tab moved here from another window gets its history back before it loads anything.
      const restore = record.restoreNext;
      record.restoreNext = null;
      if (restore) ctx.tabmove.applyRestore(guest, restore);
    });
    wc.on('before-input-event', (event, input) => ctx.appMenu.handleInput(record, event, input, false));
    wc.on('context-menu', (event, params) => ctx.contextMenu.showForChrome(record, params));
    // Pinch/ctrl+wheel must not scale the chrome UI itself.
    wc.on('zoom-changed', () => {
      if (!wc.isDestroyed()) wc.setZoomFactor(1);
    });
    wc.setVisualZoomLevelLimits(1, 1).catch(() => {});

    win.on('focus', () => {
      record.focusedAt = ++focusCounter;
      ctx.profiles.noteFocus(record);
    });
    win.on('enter-full-screen', () => send(record, 'nimbus:ui:fullscreen-changed', { on: true }));
    win.on('leave-full-screen', () => send(record, 'nimbus:ui:fullscreen-changed', { on: false }));
    win.on('maximize', () => send(record, 'nimbus:ui:maximize-changed', { on: true }));
    win.on('unmaximize', () => send(record, 'nimbus:ui:maximize-changed', { on: false }));

    let shown = false;
    const show = () => {
      if (shown || win.isDestroyed()) return;
      shown = true;
      win.show();
    };
    win.once('ready-to-show', show);
    wc.once('did-fail-load', show);
    wc.once('did-finish-load', show);
    // The browser UI is up: an update started for the first time is good.
    wc.once('did-finish-load', () => ctx.updater.noteWindowLoaded());

    win.on('closed', () => {
      records.delete(record.id);
      ctx.permissions.dropWindow(record);
      ctx.tabmove.dropWindow(record);
      ctx.downloads.refreshProgress();
      // A private session lives until the last window that shares it has closed.
      if (isPrivate && !all().some((other) => other.session === tabSession)) ctx.sessions.discard(tabSession);
      // Window counts are part of what the profile menu and page show.
      ctx.profiles.emitChanged();
    });

    // A profile may have things to load before its first window (extensions).
    Promise.resolve(runtime.ready).catch(() => {}).then(() => {
      if (win.isDestroyed()) return null;
      return win.loadFile(RENDERER_INDEX);
    }).catch((err) => {
      console.error('[nimbus] could not load the browser UI:', err && err.message ? err.message : err);
    });
    ctx.profiles.noteFocus(record);
    ctx.profiles.emitChanged();
    return record;
  }

  /**
   * The tabs a window opens at boot (spec 2.2.6; "first normal window" is
   * counted per profile per launch). Decided once per window, so
   * repeated calls get the same answer.
   */
  function bootTabs(record) {
    if (!record.bootState) record.bootState = decideBootTabs(record);
    if (record.onBootTabs) {
      const notify = record.onBootTabs;
      record.onBootTabs = null;
      notify();
    }
    return JSON.parse(JSON.stringify(record.bootState));
  }

  function decideBootTabs(record) {
    const single = (url) => ({ tabs: [{ url, title: '', pinned: false }], activeIndex: 0 });
    if (record.movedTab) return { tabs: [record.movedTab], activeIndex: 0 };
    if (record.initialUrls.length) {
      return {
        tabs: record.initialUrls.map((url) => ({ url, title: '', pinned: false })),
        activeIndex: 0
      };
    }
    const runtime = ctx.profiles.of(record);
    if (record.isFirstNormal && runtime) {
      const settings = runtime.store.settings.raw();
      // After "Restart to update" the tabs come back once, whatever the setting.
      const afterUpdate = ctx.updater.takeRestoreOnce();
      if (settings.startup === 'restore' || afterUpdate) {
        const saved = runtime.store.session.load();
        if (saved.tabs.length >= 1) return saved;
      }
      if (settings.startup === 'page' && settings.startupUrl && urls.isAllowedTabUrl(settings.startupUrl)) {
        return single(settings.startupUrl);
      }
    }
    return single(urls.NEW_TAB_URL);
  }

  /** Ask a window's chrome UI to open a tab. */
  function openTab(record, url, background) {
    if (!urls.isAllowedTabUrl(url)) return false;
    return send(record, 'nimbus:ui:open-tab', { url, background: !!background });
  }

  /**
   * Open URLs as foreground tabs in the most recently focused normal window
   * (of `profileId` when given, else of any profile), creating one when
   * there is none, and focus it. Returns null when no window could be used.
   */
  function openUrls(list, profileId) {
    const valid = cleanUrls(list);
    const target = lastFocused({ normalOnly: true, profileId: profileId || undefined });
    if (!target) {
      const owner = profileId || ctx.profiles.startupChoice(null).profileId || ctx.profiles.lastUsedId();
      return createWindow({ profileId: owner, urls: valid });
    }
    for (const url of valid) openTab(target, url, false);
    focus(target);
    return target;
  }

  function setTitleBarTheme(record, theme) {
    if (!record || record.win.isDestroyed() || !theme || typeof theme !== 'object') return;
    const color = cssColor(theme.color);
    const symbolColor = cssColor(theme.symbolColor);
    const height = Number.isFinite(theme.height) ? Math.min(Math.max(Math.round(theme.height), 24), 80) : undefined;
    if (color) {
      try {
        record.win.setBackgroundColor(color);
      } catch (err) {
        // Colour syntax the platform cannot parse: keep the previous colour.
      }
    }
    if (process.platform === 'darwin') {
      if (height !== undefined && typeof record.win.setWindowButtonPosition === 'function') {
        record.win.setWindowButtonPosition({ x: TRAFFIC_LIGHT_X, y: Math.round((height - TRAFFIC_LIGHT_SIZE) / 2) });
      }
      return;
    }
    const overlay = {};
    if (color) overlay.color = color;
    if (symbolColor) overlay.symbolColor = symbolColor;
    if (height !== undefined) overlay.height = height;
    if (Object.keys(overlay).length === 0) return;
    try {
      record.win.setTitleBarOverlay(overlay);
    } catch (err) {
      // Window controls overlay is unavailable (e.g. while in full screen).
    }
  }

  return {
    CHROME_URL,
    RENDERER_INDEX,
    NORMAL_PARTITION,
    all,
    byChromeContents,
    byId,
    byWindow,
    forGuest,
    forContents,
    lastFocused,
    focus,
    send,
    createWindow,
    bootTabs,
    openTab,
    openUrls,
    setTitleBarTheme
  };
}

/** Accept only plain CSS colour literals (hex, rgb[a], hsl[a]). */
function cssColor(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (text.length > 64) return '';
  if (/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(text)) return text;
  if (/^(rgb|rgba|hsl|hsla)\(\s*[0-9.,%\s/a-z-]+\)$/i.test(text)) return text;
  return '';
}

module.exports = { create, CHROME_URL, RENDERER_INDEX, CHROME_PRELOAD, NORMAL_PARTITION, PRIVATE_FLAG };
