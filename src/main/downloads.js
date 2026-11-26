'use strict';

/**
 * Downloads (spec 2.2.5): save location, unique file names, live progress,
 * pause / resume / cancel, persistence of the list and taskbar progress.
 * Every profile has its own list; nothing here is shared between profiles.
 */

const fs = require('fs');
const path = require('path');
const { shell } = require('electron');
const { newId } = require('./store');

const PROGRESS_INTERVAL_MS = 250; // at most 4 updates per second per download
const ACTIVE_STATES = new Set(['progressing', 'paused']);

function sanitiseFilename(name) {
  let clean = String(name || '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .trim();
  if (clean.length > 200) {
    const ext = path.extname(clean).slice(0, 20);
    clean = clean.slice(0, 200 - ext.length) + ext;
  }
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(clean)) clean = '_' + clean;
  return clean || 'download';
}

function splitName(filename) {
  const compound = /^(.+?)(\.tar\.[A-Za-z0-9]{1,5})$/.exec(filename);
  if (compound) return { stem: compound[1], ext: compound[2] };
  const ext = path.extname(filename);
  return { stem: ext ? filename.slice(0, -ext.length) : filename, ext };
}

function create(ctx) {
  /**
   * Per-profile state. Download ids are globally unique, every list belongs
   * to one profile.
   * @type {Map<string, {runtime: object, store: object, live: Map, privateIds: Set, saveAsUrls: Set}>}
   */
  const states = new Map();

  function stateFor(runtime) {
    let state = states.get(runtime.id);
    if (!state) {
      state = {
        runtime,
        store: runtime.store.downloads,
        /** id -> { item, lastSent, timer } */
        live: new Map(),
        /** Started in a private window: listed while the app runs, never written. */
        privateIds: new Set(),
        /** URLs the user asked to "Save as…": always show the dialog for these. */
        saveAsUrls: new Set()
      };
      const privateIds = state.privateIds;
      state.store.shouldPersist = (entry) => !privateIds.has(entry.id);
      states.set(runtime.id, state);
    }
    return state;
  }

  function list(runtime) {
    return stateFor(runtime).store.items.map((entry) => Object.assign({}, entry));
  }

  function find(state, id) {
    return state.store.items.find((entry) => entry.id === id) || null;
  }

  function broadcast(state, reason, id) {
    if (state.runtime.dead) return;
    ctx.ipc.broadcastProfile(state.runtime.id, 'nimbus:downloads:updated', {
      reason,
      id: id || null,
      list: state.store.items.map((entry) => Object.assign({}, entry))
    });
  }

  function broadcastProgress(state, id) {
    const liveState = state.live.get(id);
    if (!liveState) return;
    const now = Date.now();
    const wait = PROGRESS_INTERVAL_MS - (now - liveState.lastSent);
    if (wait <= 0) {
      liveState.lastSent = now;
      broadcast(state, 'progress', id);
      return;
    }
    if (liveState.timer) return;
    liveState.timer = setTimeout(() => {
      liveState.timer = null;
      if (!state.live.has(id)) return;
      liveState.lastSent = Date.now();
      broadcast(state, 'progress', id);
    }, wait);
  }

  /** Is a file, or a running download of any profile, already at this path? */
  function pathInUse(candidate) {
    if (fs.existsSync(candidate)) return true;
    const fold = process.platform === 'win32' || process.platform === 'darwin';
    const wanted = fold ? candidate.toLowerCase() : candidate;
    for (const state of states.values()) {
      for (const id of state.live.keys()) {
        const entry = find(state, id);
        if (!entry) continue;
        if ((fold ? entry.path.toLowerCase() : entry.path) === wanted) return true;
      }
    }
    return false;
  }

  /** "name.ext", "name (1).ext", "name (2).ext", … */
  function uniquePath(dir, filename) {
    const { stem, ext } = splitName(filename);
    let candidate = path.join(dir, filename);
    for (let n = 1; pathInUse(candidate) && n < 10000; n += 1) {
      candidate = path.join(dir, stem + ' (' + n + ')' + ext);
    }
    return candidate;
  }

  /** Taskbar progress: the sum of every profile's running downloads. */
  function refreshProgress() {
    let received = 0;
    let total = 0;
    let active = 0;
    let running = 0;
    for (const state of states.values()) {
      for (const id of state.live.keys()) {
        const entry = find(state, id);
        if (!entry || !ACTIVE_STATES.has(entry.state)) continue;
        active += 1;
        if (entry.state === 'progressing') running += 1;
        if (entry.total > 0) {
          received += Math.min(entry.received, entry.total);
          total += entry.total;
        }
      }
    }
    for (const record of ctx.windows.all()) {
      if (record.win.isDestroyed()) continue;
      try {
        if (active === 0) record.win.setProgressBar(-1);
        else if (total === 0) record.win.setProgressBar(2, { mode: running ? 'indeterminate' : 'paused' });
        else record.win.setProgressBar(Math.min(received / total, 1), { mode: running ? 'normal' : 'paused' });
      } catch (err) {
        // Progress bars are a nicety; never let them break a download.
      }
    }
  }

  function describeUrl(url) {
    const text = String(url || '');
    if (/^data:/i.test(text)) return text.slice(0, 64);
    return text.slice(0, 8192);
  }

  function register(state, item, isPrivate) {
    const savePath = item.getSavePath();
    const entry = {
      id: newId(),
      url: describeUrl(item.getURL()),
      filename: path.basename(savePath) || sanitiseFilename(item.getFilename()),
      path: savePath,
      state: 'progressing',
      received: item.getReceivedBytes(),
      total: Math.max(item.getTotalBytes(), 0),
      startedAt: Date.now(),
      speed: 0
    };
    if (isPrivate) state.privateIds.add(entry.id);
    state.store.items.unshift(entry);
    state.live.set(entry.id, { item, lastSent: 0, timer: null });
    state.store.save();
    broadcast(state, 'started', entry.id);
    refreshProgress();
    return entry;
  }

  function dropLive(state, id) {
    const liveState = state.live.get(id);
    if (liveState && liveState.timer) clearTimeout(liveState.timer);
    state.live.delete(id);
    return liveState || null;
  }

  function finish(state, entry, outcome) {
    const liveState = dropLive(state, entry.id);
    const item = liveState ? liveState.item : null;
    if (outcome === 'completed') {
      entry.state = 'completed';
      if (item) {
        entry.received = item.getReceivedBytes();
        entry.total = Math.max(item.getTotalBytes(), entry.received);
        entry.path = item.getSavePath() || entry.path;
        entry.filename = path.basename(entry.path) || entry.filename;
      }
    } else {
      entry.state = outcome === 'cancelled' ? 'cancelled' : 'interrupted';
    }
    entry.speed = 0;
    state.store.save();
    broadcast(state, 'done', entry.id);
    refreshProgress();
  }

  /**
   * 'will-download' of a session that belongs to `runtime`'s profile (its
   * persistent session or one of its private windows).
   */
  function handleWillDownload(runtime, isPrivate, event, item) {
    const state = stateFor(runtime);
    const settings = runtime.store.settings.get();
    const filename = sanitiseFilename(item.getFilename());
    const url = item.getURL();
    const forceDialog = state.saveAsUrls.delete(url);
    let dir = settings.downloadPath;
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (err) {
      dir = ctx.defaultDownloadPath();
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch (inner) {
        // The save dialog below lets the user pick a folder that works.
      }
    }

    let entry = null;
    let dirUsable = true;
    try {
      fs.accessSync(dir, fs.constants.W_OK);
    } catch (err) {
      dirUsable = false;
    }

    if (!settings.askWhereToSave && !forceDialog && dirUsable) {
      item.setSavePath(uniquePath(dir, filename));
      entry = register(state, item, isPrivate);
    } else {
      // Electron shows the native dialog; the list entry is created once a
      // location was chosen. Cancelling the dialog leaves no entry behind.
      item.setSaveDialogOptions({
        title: 'Save file',
        defaultPath: path.join(dir, filename),
        buttonLabel: 'Save'
      });
    }

    item.on('updated', (updateEvent, itemState) => {
      if (!entry) {
        if (!item.getSavePath()) return;
        entry = register(state, item, isPrivate);
      }
      if (!state.live.has(entry.id)) return;
      entry.received = item.getReceivedBytes();
      entry.total = Math.max(item.getTotalBytes(), 0);
      if (itemState === 'interrupted') {
        entry.state = 'paused';
        entry.speed = 0;
      } else if (item.isPaused()) {
        entry.state = 'paused';
        entry.speed = 0;
      } else {
        entry.state = 'progressing';
        entry.speed = Math.max(item.getCurrentBytesPerSecond(), 0);
      }
      broadcastProgress(state, entry.id);
      refreshProgress();
    });

    item.once('done', (doneEvent, outcome) => {
      if (!entry) {
        // Finished before any progress event: list it only when a file was saved.
        if (outcome !== 'completed' || !item.getSavePath()) return;
        entry = register(state, item, isPrivate);
      }
      if (!find(state, entry.id)) {
        // Removed from the list while it was still running.
        dropLive(state, entry.id);
        refreshProgress();
        return;
      }
      finish(state, entry, outcome);
    });
  }

  function pause(runtime, id) {
    const state = stateFor(runtime);
    const liveState = state.live.get(id);
    const entry = find(state, id);
    if (!liveState || !entry || entry.state !== 'progressing') return false;
    liveState.item.pause();
    entry.state = 'paused';
    entry.speed = 0;
    broadcast(state, 'progress', id);
    refreshProgress();
    return true;
  }

  function resume(runtime, id) {
    const state = stateFor(runtime);
    const liveState = state.live.get(id);
    const entry = find(state, id);
    if (!liveState || !entry || entry.state !== 'paused' || !liveState.item.canResume()) return false;
    liveState.item.resume();
    entry.state = 'progressing';
    broadcast(state, 'progress', id);
    refreshProgress();
    return true;
  }

  function cancel(runtime, id) {
    const state = stateFor(runtime);
    const liveState = state.live.get(id);
    if (!liveState || !find(state, id)) return false;
    liveState.item.cancel(); // 'done' (cancelled) updates the entry
    return true;
  }

  function remove(runtime, id) {
    const state = stateFor(runtime);
    const index = state.store.items.findIndex((entry) => entry.id === id);
    if (index === -1) return false;
    state.store.items.splice(index, 1);
    state.privateIds.delete(id);
    const liveState = state.live.get(id);
    if (liveState) liveState.item.cancel();
    state.store.save();
    broadcast(state, 'removed', id);
    return true;
  }

  function removeWhere(state, predicate) {
    const before = state.store.items.length;
    state.store.items = state.store.items.filter((entry) => {
      const drop = !ACTIVE_STATES.has(entry.state) && predicate(entry);
      if (drop) state.privateIds.delete(entry.id);
      return !drop;
    });
    const removed = before - state.store.items.length;
    if (removed) {
      state.store.save();
      broadcast(state, 'cleared', null);
    }
    return removed;
  }

  function clearFinished(runtime) {
    return removeWhere(stateFor(runtime), () => true);
  }

  /** Used by "Clear browsing data". */
  function clearSince(runtime, since) {
    const from = Number.isFinite(since) && since > 0 ? since : 0;
    return removeWhere(stateFor(runtime), (entry) => entry.startedAt >= from);
  }

  function open(runtime, id) {
    const entry = find(stateFor(runtime), id);
    if (!entry || entry.state !== 'completed' || !entry.path || !fs.existsSync(entry.path)) return Promise.resolve(false);
    return shell.openPath(entry.path).then((error) => !error, () => false);
  }

  function showInFolder(runtime, id) {
    const entry = find(stateFor(runtime), id);
    if (!entry || !entry.path || !fs.existsSync(entry.path)) return false;
    shell.showItemInFolder(entry.path);
    return true;
  }

  /** Download `url` from a tab and always ask where to save it. */
  function saveAs(webContents, url) {
    if (!webContents || webContents.isDestroyed() || typeof url !== 'string' || !url) return;
    const runtime = ctx.profiles.ofContents(webContents);
    if (!runtime) return;
    const saveAsUrls = stateFor(runtime).saveAsUrls;
    saveAsUrls.add(url);
    // If the request never turns into a download, do not keep the marker.
    setTimeout(() => saveAsUrls.delete(url), 60000).unref();
    webContents.downloadURL(url);
  }

  /** Running or paused downloads of one profile, or of all profiles. */
  function activeCount(profileId) {
    let count = 0;
    for (const state of states.values()) {
      if (profileId && state.runtime.id !== profileId) continue;
      for (const id of state.live.keys()) {
        const entry = find(state, id);
        if (entry && ACTIVE_STATES.has(entry.state)) count += 1;
      }
    }
    return count;
  }

  /** The profile was deleted (it had no active downloads). */
  function forget(profileId) {
    const state = states.get(profileId);
    if (!state) return;
    for (const id of Array.from(state.live.keys())) dropLive(state, id);
    states.delete(profileId);
  }

  return {
    handleWillDownload,
    list,
    pause,
    resume,
    cancel,
    remove,
    clearFinished,
    clearSince,
    open,
    showInFolder,
    saveAs,
    refreshProgress,
    activeCount,
    forget
  };
}

module.exports = { create, sanitiseFilename };
