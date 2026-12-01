'use strict';

/**
 * Moving a tab to another window: the "Move tab to new window" menu row and
 * dragging a tab out of the tab strip.
 *
 * A <webview> guest cannot change windows, so a move opens the page again in
 * the destination and closes it in the source once the destination has taken
 * it. What can be carried over is: the address, title and icon, pinned and
 * muted, the tab's back/forward list (navigationHistory.restore) and the scroll
 * position. Zoom follows by itself, because Chromium keeps it per site in the
 * session both windows share.
 *
 * The browser UI never names a destination. A new window always belongs to
 * the profile (and, for a private window, the private session) of the window
 * that asked; an existing window is chosen here, from where the pointer is,
 * and only among windows that share the asking window's profile and session.
 */

const crypto = require('crypto');
const { screen, webContents } = require('electron');
const urls = require('./urls');

/** What the destination UI puts in a <webview src> to ask for a carried-over history. */
const RESTORE_PREFIX = 'about:blank#nimbus-restore-';
const RESTORE_TTL_MS = 60000;
const ADOPT_TIMEOUT_MS = 4000;
const BOOT_TIMEOUT_MS = 30000;
const SCROLL_TIMEOUT_MS = 300;
const MAX_URL = 65536;
const MAX_ICON = 4096;
/** Where the pointer sits in a window opened by a drop: over its first tab. */
const DROP_OFFSET = { x: 150, y: 20 };

function create(ctx) {
  /** token -> { targetId, entries, index, url, scroll, timer } */
  const restores = new Map();
  /** token -> { targetId, settle } : a window was asked to take a tab */
  const adoptions = new Map();
  /** source record id -> { preview, overId } */
  const drags = new Map();
  /** guests whose first commit is a restored page, not a visit */
  const restoredCommit = new WeakMap();

  const token = () => crypto.randomBytes(16).toString('hex');
  const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');

  /** The guest behind `id`, when it is a tab of `record`'s window. */
  function guestOf(record, id) {
    if (!Number.isInteger(id)) return null;
    let wc = null;
    try {
      wc = webContents.fromId(id) || null;
    } catch (err) {
      wc = null;
    }
    if (!wc || wc.isDestroyed() || wc.getType() !== 'webview') return null;
    return ctx.windows.forGuest(wc) === record ? wc : null;
  }

  /**
   * What a browser UI says about the tab it wants moved. Nothing in it is
   * trusted: the address has to be one a tab may show, and the history is read
   * here, from the guest, never taken from the payload.
   */
  function sanitize(record, input) {
    const o = input && typeof input === 'object' ? input : {};
    const url = typeof o.url === 'string' ? o.url.trim() : '';
    if (!url || url.length > MAX_URL || !urls.isAllowedTabUrl(url)) return null;
    if (urls.isExtensionUrl(url) && !ctx.extensions.allowsGuestUrl(record, url)) return null;
    const ownErrors = (Array.isArray(o.ownErrors) ? o.ownErrors : [])
      .filter((item) => typeof item === 'string' && item.length <= MAX_URL && urls.isInternalUrl(item))
      .slice(0, 20);
    return {
      url,
      title: text(o.title, 512),
      favicon: typeof o.favicon === 'string' && o.favicon.length <= MAX_ICON ? o.favicon : '',
      pinned: o.pinned === true,
      muted: o.muted === true,
      ownErrors,
      guest: guestOf(record, o.webContentsId)
    };
  }

  /** The tab as the destination UI gets it. */
  function publicTab(tab, restoreToken) {
    return {
      url: tab.url,
      title: tab.title,
      favicon: tab.favicon,
      pinned: tab.pinned,
      muted: tab.muted,
      ownErrors: tab.ownErrors,
      restore: restoreToken || ''
    };
  }

  /** Read the back/forward list and the scroll position of the tab's guest. */
  async function capture(tab) {
    const guest = tab.guest;
    if (!guest || guest.isDestroyed()) return null;
    let entries = [];
    let index = -1;
    try {
      entries = guest.navigationHistory.getAllEntries();
      index = guest.navigationHistory.getActiveIndex();
    } catch (err) {
      return null;
    }
    if (!Array.isArray(entries) || !entries.length || index < 0 || index >= entries.length) return null;
    // Every entry has to be something a tab may show; otherwise only the address moves.
    if (!entries.every((entry) => entry && urls.isAllowedTabUrl(entry.url))) return null;
    let scroll = null;
    try {
      const read = guest.executeJavaScript('[window.scrollX, window.scrollY]');
      const value = await Promise.race([read, new Promise((resolve) => setTimeout(() => resolve(null), SCROLL_TIMEOUT_MS))]);
      if (Array.isArray(value) && value.length === 2 && value.every((n) => Number.isFinite(n) && n >= 0 && n < 1e7)) {
        if (value[0] > 0 || value[1] > 0) scroll = { x: Math.round(value[0]), y: Math.round(value[1]) };
      }
    } catch (err) {
      scroll = null;
    }
    return { entries, index, url: entries[index].url, scroll };
  }

  function stash(captured, targetId) {
    if (!captured) return '';
    const id = token();
    const entry = Object.assign({ targetId }, captured);
    entry.timer = setTimeout(() => restores.delete(id), RESTORE_TTL_MS);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
    restores.set(id, entry);
    return id;
  }

  function forget(id) {
    const entry = restores.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    restores.delete(id);
  }

  /**
   * 'will-attach-webview': is this <webview> asking for a carried-over
   * history? Returns it (once) when the token was issued for this window.
   */
  function claimRestore(record, src) {
    if (typeof src !== 'string' || src.slice(0, RESTORE_PREFIX.length) !== RESTORE_PREFIX) return null;
    const id = src.slice(RESTORE_PREFIX.length);
    const entry = restores.get(id);
    if (!entry || entry.targetId !== record.id) return null;
    forget(id);
    return entry;
  }

  /**
   * 'did-attach-webview': the guest exists and has not loaded anything yet,
   * which is the only moment its history can be restored.
   */
  function applyRestore(guest, entry) {
    const fallback = () => {
      let empty = true;
      try {
        empty = guest.isDestroyed() || guest.navigationHistory.getAllEntries().length === 0;
      } catch (err) {
        empty = false;
      }
      // Nothing was restored: at least open the address. (A restored page that
      // failed to load is reported through 'did-fail-load' like any other.)
      if (empty && !guest.isDestroyed()) guest.loadURL(entry.url);
    };
    restoredCommit.set(guest, entry.url);
    if (entry.scroll) {
      guest.once('did-finish-load', () => {
        if (guest.isDestroyed() || guest.getURL() !== entry.url) return;
        guest.executeJavaScript('window.scrollTo(' + Number(entry.scroll.x) + ', ' + Number(entry.scroll.y) + ')').catch(() => {});
      });
    }
    try {
      Promise.resolve(guest.navigationHistory.restore({ entries: entry.entries, index: entry.index })).catch(fallback);
    } catch (err) {
      fallback();
    }
  }

  /** True (once) when `url` committing in `guest` is the page a move restored. */
  function takeRestoredCommit(guest, url) {
    if (!restoredCommit.has(guest)) return false;
    const expected = restoredCommit.get(guest);
    restoredCommit.delete(guest);
    return expected === url;
  }

  /* ---- destinations ---------------------------------------------------- */

  function usable(record) {
    return !!record && !record.win.isDestroyed() && record.win.isVisible() && !record.win.isMinimized();
  }

  function contains(bounds, point) {
    return point.x >= bounds.x && point.x < bounds.x + bounds.width && point.y >= bounds.y && point.y < bounds.y + bounds.height;
  }

  /**
   * The window a tab of `source` may be dropped on at `point` (screen
   * coordinates, DIP): the front-most of our windows under the pointer, and
   * only when it shares the source's profile and session. Electron does not
   * expose the stacking order, so "front-most" is "focused most recently".
   */
  function windowAt(source, point) {
    let top = null;
    for (const record of ctx.windows.all()) {
      if (!usable(record) || !contains(record.win.getContentBounds(), point)) continue;
      if (!top || record.focusedAt > top.focusedAt) top = record;
    }
    if (!top || top === source) return null;
    if (top.profileId !== source.profileId || top.isPrivate !== source.isPrivate || top.session !== source.session) return null;
    return top;
  }

  function clientPoint(record, point) {
    const bounds = record.win.getContentBounds();
    return { x: point.x - bounds.x, y: point.y - bounds.y };
  }

  /** Bounds of a window opened by a drop, so the pointer ends up on its tab. */
  function dropBounds(source, point) {
    let size = { width: 1280, height: 820 };
    if (usable(source) && !source.win.isMaximized() && !source.win.isFullScreen()) {
      const current = source.win.getBounds();
      size = { width: current.width, height: current.height };
    }
    const area = screen.getDisplayNearestPoint(point).workArea;
    const width = Math.min(size.width, area.width);
    const height = Math.min(size.height, area.height);
    const clamp = (value, min, max) => Math.round(Math.min(Math.max(value, min), Math.max(min, max)));
    return {
      x: clamp(point.x - DROP_OFFSET.x, area.x, area.x + area.width - width),
      y: clamp(point.y - DROP_OFFSET.y, area.y, area.y + area.height - height),
      width,
      height
    };
  }

  /**
   * Open `tab` in a new window of the source's profile and session. Resolves
   * once the new window's UI has asked for its tabs; the source keeps its tab
   * unless this says ok.
   */
  function toNewWindow(source, tab, captured, point) {
    const restoreToken = stash(captured, 0);
    const record = ctx.windows.createWindow({
      profileId: source.profileId,
      isPrivate: source.isPrivate,
      shareSessionOf: source.isPrivate ? source : null,
      movedTab: publicTab(tab, restoreToken),
      bounds: point ? dropBounds(source, point) : null
    });
    if (!record) {
      forget(restoreToken);
      return Promise.resolve({ ok: false, reason: 'no-window' });
    }
    if (restoreToken) restores.get(restoreToken).targetId = record.id;
    return new Promise((resolve) => {
      let done = false;
      const settle = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        record.onBootTabs = null;
        if (!ok) forget(restoreToken);
        resolve(ok ? { ok: true, where: 'new-window' } : { ok: false, reason: 'no-window' });
      };
      const timer = setTimeout(() => {
        // The window never started: close it, so the tab is not in two places.
        settle(false);
        if (!record.win.isDestroyed()) record.win.destroy();
      }, BOOT_TIMEOUT_MS);
      record.onBootTabs = () => settle(true);
      record.win.once('closed', () => settle(false));
    });
  }

  /** Ask `target`'s UI to take the tab where the pointer is. */
  function askAdopt(target, tab, captured, point) {
    const restoreToken = stash(captured, target.id);
    const id = token();
    return new Promise((resolve) => {
      const settle = (result) => {
        if (!adoptions.has(id)) return;
        adoptions.delete(id);
        clearTimeout(timer);
        if (!result.ok) forget(restoreToken);
        resolve(result);
      };
      const timer = setTimeout(() => settle({ ok: false, reason: 'timeout' }), ADOPT_TIMEOUT_MS);
      adoptions.set(id, { targetId: target.id, settle });
      const at = clientPoint(target, point);
      const sent = ctx.windows.send(target, 'nimbus:ui:tab-adopt', { token: id, tab: publicTab(tab, restoreToken), x: at.x, y: at.y });
      if (!sent) settle({ ok: false, reason: 'gone' });
    });
  }

  /* ---- what the browser UI calls --------------------------------------- */

  /** Menu: "Move tab to new window". */
  async function moveToNewWindow(caller, input) {
    const tab = sanitize(caller.record, input);
    if (!tab) return { ok: false, reason: 'bad-tab' };
    return toNewWindow(caller.record, tab, await capture(tab), null);
  }

  function showOver(source, point) {
    const drag = drags.get(source.id);
    if (!drag) return;
    const target = windowAt(source, point);
    const targetId = target ? target.id : 0;
    if (drag.overId && drag.overId !== targetId) {
      ctx.windows.send(ctx.windows.byId(drag.overId), 'nimbus:ui:tab-drag', { phase: 'leave' });
    }
    drag.overId = targetId;
    if (target) {
      const at = clientPoint(target, point);
      ctx.windows.send(target, 'nimbus:ui:tab-drag', { phase: 'over', x: at.x, y: at.y, preview: drag.preview });
    }
  }

  /** A tab left its strip: remember what to show in windows it passes over. */
  function dragStart(caller, preview) {
    const o = preview && typeof preview === 'object' ? preview : {};
    dragEnd(caller);
    drags.set(caller.record.id, {
      preview: {
        title: text(o.title, 512),
        favicon: typeof o.favicon === 'string' && o.favicon.length <= MAX_ICON ? o.favicon : '',
        pinned: o.pinned === true
      },
      overId: 0
    });
    showOver(caller.record, screen.getCursorScreenPoint());
  }

  /** The pointer moved (the source UI keeps getting the events: it holds the capture). */
  function dragMove(caller) {
    showOver(caller.record, screen.getCursorScreenPoint());
  }

  function endDrag(recordId) {
    const drag = drags.get(recordId);
    if (!drag) return;
    drags.delete(recordId);
    if (drag.overId) ctx.windows.send(ctx.windows.byId(drag.overId), 'nimbus:ui:tab-drag', { phase: 'leave' });
  }

  function dragEnd(caller) {
    endDrag(caller.record.id);
  }

  /**
   * The tab was released outside its strip. It goes into the window under the
   * pointer when that window may take it and the pointer is on its tab strip;
   * otherwise into a new window at the pointer (unless the UI says the tab is
   * its window's only one: then nothing happens).
   */
  async function drop(caller, input, options) {
    const source = caller.record;
    endDrag(source.id);
    const point = screen.getCursorScreenPoint();
    const tab = sanitize(source, input);
    if (!tab) return { ok: false, reason: 'bad-tab' };
    const allowNewWindow = !!(options && options.allowNewWindow === true);
    const target = windowAt(source, point);
    if (!target && !allowNewWindow) return { ok: false, reason: 'nowhere' };
    const captured = await capture(tab);
    if (target && usable(target)) {
      const result = await askAdopt(target, tab, captured, point);
      if (result.ok) {
        ctx.windows.focus(target);
        return { ok: true, where: 'window', index: result.index };
      }
      // Not on its tab strip: treat the drop like one on empty space.
      if (result.reason !== 'outside') return { ok: false, reason: result.reason };
    }
    if (!allowNewWindow) return { ok: false, reason: 'nowhere' };
    if (source.win.isDestroyed()) return { ok: false, reason: 'gone' };
    return toNewWindow(source, tab, captured, point);
  }

  /** A window's UI answers 'nimbus:ui:tab-adopt'. */
  function adopted(caller, id, result) {
    const entry = typeof id === 'string' ? adoptions.get(id) : null;
    if (!entry || entry.targetId !== caller.record.id) return false;
    const o = result && typeof result === 'object' ? result : {};
    entry.settle(o.ok === true
      ? { ok: true, index: Number.isInteger(o.index) ? o.index : 0 }
      : { ok: false, reason: o.reason === 'outside' ? 'outside' : 'refused' });
    return true;
  }

  /** A window closed: it is no drag source and no destination any more. */
  function dropWindow(record) {
    endDrag(record.id);
    for (const drag of drags.values()) {
      if (drag.overId === record.id) drag.overId = 0;
    }
    for (const entry of Array.from(adoptions.values())) {
      if (entry.targetId === record.id) entry.settle({ ok: false, reason: 'gone' });
    }
  }

  return {
    RESTORE_PREFIX,
    moveToNewWindow,
    dragStart,
    dragMove,
    dragEnd,
    drop,
    adopted,
    claimRestore,
    applyRestore,
    takeRestoredCommit,
    dropWindow
  };
}

module.exports = { create, RESTORE_PREFIX };
