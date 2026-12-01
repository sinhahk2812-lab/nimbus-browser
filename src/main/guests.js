'use strict';

/**
 * <webview> guests (tab contents): attach hardening, navigation rules,
 * window-open handling, history recording, context menu, keyboard and zoom
 * forwarding.
 */

const path = require('path');
const { fileURLToPath } = require('url');
const { dialog } = require('electron');
const urls = require('./urls');

const PAGE_PRELOAD = path.join(__dirname, 'page-preload.js');

function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' || process.platform === 'darwin'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function create(ctx) {
  /** Guests that already have their listeners. */
  const prepared = new WeakSet();

  /** Is `value` (a path or file: URL) our page preload? */
  function isPagePreload(value) {
    if (typeof value !== 'string' || !value) return false;
    let file = value;
    if (/^file:/i.test(value)) {
      try {
        file = fileURLToPath(value);
      } catch (err) {
        return false;
      }
    }
    return samePath(file, PAGE_PRELOAD);
  }

  /**
   * 'will-attach-webview' on a browser UI window. Guests always get our page
   * preload, no Node integration, context isolation, the sandbox and the
   * partition that belongs to the host window.
   */
  function hardenAttach(record, event, webPreferences, params) {
    const requested = [webPreferences.preload, webPreferences.preloadURL, params.preload].filter(Boolean);
    if (requested.some((value) => !isPagePreload(value))) {
      event.preventDefault();
      return;
    }
    delete webPreferences.preloadURL;
    delete params.preload;
    webPreferences.preload = PAGE_PRELOAD;
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.nodeIntegrationInWorker = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;
    webPreferences.allowRunningInsecureContent = false;
    webPreferences.experimentalFeatures = false;
    webPreferences.webviewTag = false;
    webPreferences.navigateOnDragDrop = false;
    webPreferences.partition = record.partition;
    params.partition = record.partition;
    // A tab moved here from another window: no first load, its history is
    // restored instead as soon as the guest exists ('did-attach-webview').
    record.restoreNext = ctx.tabmove.claimRestore(record, params.src);
    if (record.restoreNext) params.src = '';
    delete params.nodeintegration;
    delete params.nodeintegrationinsubframes;
    delete params.disablewebsecurity;
    delete params.webpreferences;
    delete params.enableblinkfeatures;
    if (typeof params.src === 'string' && params.src && !urls.isAllowedTabUrl(params.src)) {
      params.src = 'about:blank';
    }
    // An extension page (options page, popup) loads only in a normal window
    // of the profile that has that extension loaded and switched on.
    if (typeof params.src === 'string' && /^\s*chrome-extension:/i.test(params.src)) {
      if (ctx.extensions.allowsGuestUrl(record, params.src)) {
        // The popup sizes itself: main forwards 'preferred-size-changed'.
        webPreferences.enablePreferredSizeMode = true;
      } else {
        params.src = 'about:blank';
      }
    }
  }

  /** The failed URL an error-page history entry stands for, or null for any other entry. */
  function failedUrlOf(entry) {
    if (!entry || !urls.isInternalUrl(entry.url)) return null;
    const parsed = urls.parse(entry.url);
    if (!parsed || parsed.hostname !== 'error') return null;
    return parsed.searchParams.get('url') || '';
  }

  /**
   * Keep failed loads from piling up in a tab's history.
   *
   * A failed load leaves two entries: the attempt itself and our error page.
   * "Try again" on that page loads the address afresh, so
   *   - a retry that fails again would stack another attempt + error pair, and
   *   - a retry that works would leave the old pair behind the page (or, when
   *     the attempt itself was reloaded, the error page in front of it):
   *     Back or Forward would then claim a working site cannot be reached.
   * Called when a main-frame navigation has committed.
   */
  function pruneStaleErrorEntries(wc, url) {
    const history = wc.navigationHistory;
    if (!history || typeof history.removeEntryAtIndex !== 'function') return;
    const urlAt = (index) => {
      const entry = index >= 0 ? history.getEntryAtIndex(index) : null;
      return entry ? entry.url : null;
    };
    const failedAt = (index) => (index >= 0 ? failedUrlOf(history.getEntryAtIndex(index)) : null);
    try {
      let index = history.getActiveIndex();
      const failed = failedUrlOf({ url });
      if (failed === null) {
        // A page committed.  [… page, error]: the failed entry itself was retried.
        if (failedAt(index + 1) === url) history.removeEntryAtIndex(index + 1);
        // [… attempt, error, page]: loaded afresh from its error page.
        while (index >= 1 && failedAt(index - 1) === url) {
          history.removeEntryAtIndex(index - 1);
          index -= 1;
          if (index >= 1 && urlAt(index - 1) === url) {
            history.removeEntryAtIndex(index - 1);
            index -= 1;
          }
        }
      } else if (failed && urlAt(index - 1) === failed) {
        // An error page committed.  [… attempt, error, attempt, error]: keep the last pair.
        let attempt = index - 1;
        while (attempt >= 2 && failedAt(attempt - 1) === failed && urlAt(attempt - 2) === failed) {
          history.removeEntryAtIndex(attempt - 1);
          history.removeEntryAtIndex(attempt - 2);
          attempt -= 2;
        }
      }
    } catch (err) {
      // History changed underneath us: leave it as it is.
    }
  }

  function sendCommand(record, name, arg) {
    ctx.windows.send(record, 'nimbus:ui:command', arg === undefined ? { name } : { name, arg });
  }

  /** Called for every webContents of type 'webview' as soon as it exists. */
  function setupGuest(wc) {
    if (!wc || wc.isDestroyed() || prepared.has(wc)) return;
    prepared.add(wc);
    const contentsId = wc.id;
    let lastRecordedUrl = '';
    const host = () => ctx.windows.forGuest(wc);

    // The browser UI drives tabs with <webview>.loadURL(), which Electron relays
    // to this method and whose promise it awaits inside an internal invoke
    // handler. That promise rejects whenever a load fails or is superseded by
    // another one (the error page replacing a failed load, a new address typed
    // while a page is still loading, Stop), and Electron then prints "Error
    // occurred in handler for 'GUEST_VIEW_MANAGER_CALL'" for what is ordinary
    // browsing. Failures reach the UI through 'did-fail-load', so the promise
    // carries nothing: resolve it instead.
    const loadURL = wc.loadURL.bind(wc);
    wc.loadURL = (url, options) => loadURL(url, options).catch(() => {});

    // New windows never open; the host window gets a tab instead.
    wc.setWindowOpenHandler((details) => {
      const record = host();
      if (!record) return { action: 'deny' };
      const opener = wc.getURL();
      let allowed = /^https?:/i.test(opener) || !opener
        ? urls.isWebOpenableUrl(details.url)
        : urls.isAllowedTabUrl(details.url);
      // Only an extension's own pages open that extension's pages.
      if (allowed && urls.isExtensionUrl(details.url)) {
        allowed = urls.originOf(details.url) === urls.originOf(opener) && ctx.extensions.allowsGuestUrl(record, details.url);
      }
      if (allowed) {
        ctx.windows.openTab(record, details.url, details.disposition === 'background-tab');
      }
      return { action: 'deny' };
    });

    // Guests cannot nest webviews.
    wc.on('will-attach-webview', (event) => event.preventDefault());

    // Renderer-initiated navigations: only web-safe schemes, and web content
    // can never send a tab to an internal page.
    const guardNavigation = (event, targetUrl, currentUrl) => {
      if (!urls.isAllowedTabUrl(targetUrl)) {
        event.preventDefault();
        return;
      }
      if (urls.isInternalUrl(targetUrl) && !urls.isInternalUrl(currentUrl)) {
        event.preventDefault();
        return;
      }
      // Only an extension's own pages navigate to that extension's pages.
      if (urls.isExtensionUrl(targetUrl) && urls.originOf(targetUrl) !== urls.originOf(currentUrl)) {
        event.preventDefault();
        return;
      }
      if (/^file:/i.test(targetUrl) && /^https?:/i.test(currentUrl)) event.preventDefault();
    };
    wc.on('will-navigate', (event, targetUrl) => guardNavigation(event, targetUrl, wc.getURL()));
    wc.on('will-redirect', (event, targetUrl, isInPlace, isMainFrame) => {
      // A server redirect may never land on an internal page or a local file.
      if (isMainFrame && !/^https?:/i.test(targetUrl)) event.preventDefault();
    });
    wc.on('will-frame-navigate', (event) => {
      if (event.isMainFrame) return;
      const target = event.url || '';
      let parentUrl = '';
      try {
        parentUrl = event.frame && event.frame.parent ? event.frame.parent.url : '';
      } catch (err) {
        parentUrl = '';
      }
      if (urls.isInternalUrl(target) && !urls.isInternalUrl(parentUrl)) event.preventDefault();
    });

    // Extension popups size themselves ('enablePreferredSizeMode' is set for
    // extension pages only, in hardenAttach).
    wc.on('preferred-size-changed', (event, size) => {
      const owner = host();
      if (!owner || !size || !urls.isExtensionUrl(wc.getURL())) return;
      ctx.windows.send(owner, 'nimbus:extensions:popupSize', {
        webContentsId: contentsId,
        width: Math.round(Number(size.width) || 0),
        height: Math.round(Number(size.height) || 0)
      });
    });

    // History (never for private windows, never for internal pages) goes to
    // the profile of the window that hosts the tab.
    const historyOf = (owner) => {
      const runtime = ctx.profiles.of(owner);
      return runtime ? runtime.store.history : null;
    };
    const record = (url, countVisit) => {
      const owner = host();
      if (!owner || owner.isPrivate || !urls.isRecordableUrl(url)) return;
      const sameAsLast = url === lastRecordedUrl;
      lastRecordedUrl = url;
      const history = historyOf(owner);
      if (history) history.addVisit(url, { count: countVisit && !sameAsLast });
    };
    wc.on('did-navigate', (event, url, httpResponseCode) => {
      ctx.permissions.onNavigate(wc, url);
      ctx.passwords.onNavigate(wc, url, httpResponseCode);
      pruneStaleErrorEntries(wc, url);
      // The page a moved tab comes back with is not a new visit.
      if (ctx.tabmove.takeRestoredCommit(wc, url)) {
        lastRecordedUrl = url;
        return;
      }
      if (httpResponseCode >= 400) {
        lastRecordedUrl = '';
        return;
      }
      record(url, true);
    });
    wc.on('did-navigate-in-page', (event, url, isMainFrame) => {
      if (!isMainFrame) return;
      record(url, true);
      const owner = host();
      const history = owner && !owner.isPrivate ? historyOf(owner) : null;
      if (history) history.setTitle(url, wc.getTitle());
    });
    wc.on('page-title-updated', (event, title, explicitSet) => {
      const owner = host();
      if (!owner || owner.isPrivate || !explicitSet) return;
      const history = historyOf(owner);
      if (history) history.setTitle(wc.getURL(), title);
    });
    wc.on('page-favicon-updated', (event, favicons) => {
      const owner = host();
      if (!owner || owner.isPrivate || !Array.isArray(favicons) || !favicons.length) return;
      const history = historyOf(owner);
      if (!history) return;
      // Pages name icons that do not exist (Chromium guesses /favicon.ico when
      // a page names none): only an address that really holds an image is kept.
      const pageUrl = wc.getURL();
      const icon = favicons[0];
      ctx.favicons.resolve(owner.session, icon).then((data) => {
        if (data && !wc.isDestroyed() && wc.getURL() === pageUrl) history.setFavicon(pageUrl, icon);
      });
    });

    wc.on('context-menu', (event, params) => ctx.contextMenu.showForGuest(wc, params));

    // After a sign-in was submitted, the next document is asked whether the form is gone.
    wc.on('dom-ready', () => ctx.passwords.onDomReady(wc));

    wc.on('before-input-event', (event, input) => {
      // While the saved-logins list shows, the arrow keys and Enter go to it.
      if (ctx.passwords.handleGuestInput(wc, event, input)) return;
      const owner = host();
      if (owner) ctx.appMenu.handleInput(owner, event, input, true);
    });

    // A press inside the page never reaches the browser UI document, and a
    // webview that already has focus does not fire 'focus' again, so tell the
    // host window: it closes passive popovers (zoom bubble, auto-opened
    // downloads popover) the way a click elsewhere in the UI would.
    wc.on('input-event', (event, input) => {
      if (!input || (input.type !== 'mouseDown' && input.type !== 'touchStart' && input.type !== 'gestureTapDown')) return;
      const owner = host();
      if (owner) sendCommand(owner, 'page-pointer-down');
    });

    // Ctrl+wheel goes through the browser UI's zoom steps.
    wc.on('zoom-changed', (event, direction) => {
      const owner = host();
      if (owner) sendCommand(owner, direction === 'in' ? 'zoom-in' : 'zoom-out');
    });

    // "Leave site?" for pages with a beforeunload handler.
    wc.on('will-prevent-unload', (event) => {
      const owner = host();
      if (!owner || owner.win.isDestroyed()) {
        event.preventDefault();
        return;
      }
      const choice = dialog.showMessageBoxSync(owner.win, {
        type: 'question',
        buttons: ['Leave', 'Stay'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        title: 'Leave site?',
        message: 'Leave site?',
        detail: 'Changes you made may not be saved.'
      });
      if (choice === 0) event.preventDefault();
    });

    wc.once('destroyed', () => {
      ctx.permissions.dropContents(contentsId);
      ctx.passwords.onDestroyed(contentsId);
    });
  }

  return { PAGE_PRELOAD, hardenAttach, setupGuest };
}

module.exports = { create, PAGE_PRELOAD };
