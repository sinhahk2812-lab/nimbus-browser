'use strict';

/**
 * The stand-alone Profiles window (features spec F1.7).
 *
 * Shown at start-up when "ask at startup" is on, and whenever deleting or
 * cloning a profile has to close the window that hosted the Profiles tab.
 * It belongs to no profile: it loads nimbus://profiles/?picker=1 in the
 * default session and may only use the `profiles` IPC namespace.
 */

const path = require('path');
const { BrowserWindow, nativeTheme } = require('electron');
const urls = require('./urls');

const PICKER_URL = 'nimbus://profiles/?picker=1';
const PAGE_PRELOAD = path.join(__dirname, 'page-preload.js');
const LOAD_WAIT_MS = 3000;

// Same seeds as the browser windows (DS 2.2.6), so nothing flashes.
const BACKGROUND = { light: '#ECE8E2', dark: '#1A1816' };

function create(ctx) {
  /** @type {Electron.BrowserWindow|null} */
  let win = null;
  /** URLs from the command line waiting for the user's choice of profile. */
  let held = [];
  let loaded = null;

  function isOpen() {
    return !!win && !win.isDestroyed();
  }

  function contents() {
    return isOpen() && !win.webContents.isDestroyed() ? win.webContents : null;
  }

  function isContents(wc) {
    return !!wc && contents() === wc;
  }

  function focus() {
    if (!isOpen()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  /** Remember URLs to open in whichever profile is chosen. */
  function hold(list) {
    for (const url of Array.isArray(list) ? list : []) {
      if (urls.isAllowedTabUrl(url)) held.push(url);
    }
  }

  /** The held URLs; the list is emptied. */
  function heldUrls() {
    const list = held;
    held = [];
    return list;
  }

  /**
   * Open (or focus) the window. Resolves once its page has loaded, so a
   * caller that is about to close other windows never leaves the screen empty.
   * @param {string[]} [list] URLs to hold for the chosen profile
   */
  function open(list) {
    hold(list);
    if (isOpen()) {
      focus();
      return loaded || Promise.resolve();
    }
    win = new BrowserWindow({
      width: 720,
      height: 560,
      minWidth: 480,
      minHeight: 420,
      show: false,
      title: 'Nimbus profiles',
      autoHideMenuBar: true,
      backgroundColor: nativeTheme.shouldUseDarkColors ? BACKGROUND.dark : BACKGROUND.light,
      webPreferences: {
        preload: PAGE_PRELOAD,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        spellcheck: false
      }
    });
    const current = win;
    const wc = current.webContents;
    if (process.platform !== 'darwin') current.setMenuBarVisibility(false);

    // The document never leaves nimbus://profiles/ and never opens windows.
    const guard = (event, target) => {
      const parsed = urls.parse(target);
      if (!parsed || parsed.protocol !== 'nimbus:' || parsed.hostname !== 'profiles') event.preventDefault();
    };
    wc.on('will-navigate', guard);
    wc.on('will-redirect', guard);
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-attach-webview', (event) => event.preventDefault());
    // The page sets "Profiles" as its document title; the window keeps its own.
    current.on('page-title-updated', (event) => event.preventDefault());
    wc.on('zoom-changed', () => {
      if (!wc.isDestroyed()) wc.setZoomFactor(1);
    });
    wc.setVisualZoomLevelLimits(1, 1).catch(() => {});

    let shown = false;
    const show = () => {
      if (shown || current.isDestroyed()) return;
      shown = true;
      current.show();
    };
    current.once('ready-to-show', show);

    loaded = new Promise((resolve) => {
      const timer = setTimeout(resolve, LOAD_WAIT_MS);
      const done = () => {
        clearTimeout(timer);
        show();
        resolve();
      };
      wc.once('did-finish-load', done);
      wc.once('did-finish-load', () => ctx.updater.noteWindowLoaded());
      wc.once('did-fail-load', done);
      current.once('closed', done);
    });

    current.on('closed', () => {
      if (win === current) {
        win = null;
        loaded = null;
      }
      // Nothing was chosen: the URLs have nowhere to go.
      if (ctx.windows.all().length === 0) held = [];
    });

    current.loadURL(PICKER_URL).catch((err) => {
      console.error('[nimbus] could not load the Profiles window:', err && err.message ? err.message : err);
    });
    return loaded;
  }

  function close() {
    if (isOpen()) win.close();
  }

  /** A profile was chosen from this window: it has done its job. */
  function chosen() {
    // Let the invoke reply reach the page before its window goes away.
    setImmediate(close);
  }

  return { PICKER_URL, open, close, chosen, focus, isOpen, contents, isContents, hold, heldUrls };
}

module.exports = { create, PICKER_URL };
