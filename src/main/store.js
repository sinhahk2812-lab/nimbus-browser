'use strict';

/**
 * JSON persistence for Nimbus.
 *
 * One file per collection inside the user-data directory:
 *   settings.json, bookmarks.json, history.json, downloads.json,
 *   shortcuts.json, session.json, permissions.json
 *
 * - schema defaults are merged on load;
 * - a file that cannot be parsed is moved aside (<name>.corrupt-<time>.json)
 *   and the collection starts again from its defaults;
 * - writes are debounced and atomic (write <name>.json.tmp, then rename);
 * - flushSync() writes everything that is still pending (called on quit).
 *
 * Pure Node: no Electron import, so it can be exercised from plain `node`.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const urls = require('./urls');

const WRITE_DELAY_MS = 350;
const HISTORY_LIMIT = 20000;
const MAX_TITLE = 512;
const MAX_URL = 8192;
const MAX_FAVICON = 16384;

function newId() {
  return crypto.randomBytes(8).toString('hex');
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function cleanString(value, max) {
  if (typeof value !== 'string') return '';
  return value.length > max ? value.slice(0, max) : value;
}

function cleanFavicon(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_FAVICON) return '';
  return /^(https?:|data:image\/|nimbus:|file:)/i.test(value) ? value : '';
}

/* ------------------------------------------------------------------------ *
 * JsonFile: one debounced, atomic, corruption-safe JSON document
 * ------------------------------------------------------------------------ */

class JsonFile {
  /**
   * @param {string} dir        directory that holds the file
   * @param {string} name       collection name (file is <name>.json)
   * @param {() => any} defaults factory for the default document
   * @param {(raw: any, defaults: any) => any} [normalise] merges/validates loaded data
   * @param {{mode?: number}} [options] mode: permission bits of the file (e.g. 0o600)
   */
  constructor(dir, name, defaults, normalise, options) {
    this.dir = dir;
    this.mode = options && Number.isInteger(options.mode) ? options.mode : null;
    this.name = name;
    this.file = path.join(dir, name + '.json');
    this.tmp = this.file + '.tmp';
    this.defaults = defaults;
    this.normalise = normalise || ((raw, base) => (isPlainObject(raw) ? Object.assign(base, raw) : base));
    this.serialise = null;
    this.data = null;
    this.timer = null;
    this.dirty = false;
    this.writing = null;
    this.generation = 0;
    /** Set by kill(): the file belongs to a deleted profile and is never written again. */
    this.dead = false;
    this.load();
  }

  load() {
    let raw;
    let text = null;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') this.backupCorrupt();
    }
    if (text !== null) {
      try {
        raw = JSON.parse(text);
      } catch (err) {
        this.backupCorrupt();
        raw = undefined;
      }
    }
    try {
      this.data = this.normalise(raw, this.defaults());
    } catch (err) {
      this.backupCorrupt();
      this.data = this.normalise(undefined, this.defaults());
    }
    if (raw === undefined && text !== null) this.save();
  }

  backupCorrupt() {
    try {
      if (fs.existsSync(this.file)) {
        fs.renameSync(this.file, path.join(this.dir, this.name + '.corrupt-' + Date.now() + '.json'));
      }
    } catch (err) {
      // Nothing else can be done; the next successful write replaces the file.
    }
  }

  /** Schedule a write. */
  save() {
    if (this.dead) return;
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.writeAsync();
    }, WRITE_DELAY_MS);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  payload() {
    const value = this.serialise ? this.serialise(this.data) : this.data;
    return JSON.stringify(value, null, this.name === 'history' ? 0 : 2);
  }

  writeAsync() {
    if (this.dead) return this.writing || Promise.resolve();
    if (!this.dirty) return this.writing || Promise.resolve();
    if (this.writing) {
      // A write is in flight; run again when it finishes.
      return this.writing.then(() => this.writeAsync());
    }
    this.dirty = false;
    let text;
    try {
      text = this.payload();
    } catch (err) {
      return Promise.resolve();
    }
    const generation = this.generation;
    this.writing = fs.promises
      .mkdir(this.dir, { recursive: true })
      .then(() => fs.promises.writeFile(this.tmp, text, this.writeOptions()))
      .then(() => {
        // A synchronous flush that happened meanwhile wrote newer data.
        if (generation !== this.generation || this.dead) return fs.promises.unlink(this.tmp);
        return this.applyModeAsync(this.tmp).then(() => fs.promises.rename(this.tmp, this.file));
      })
      .catch(() => {
        this.dirty = true;
      })
      .then(() => {
        this.writing = null;
      });
    return this.writing;
  }

  writeOptions() {
    return this.mode === null ? 'utf8' : { encoding: 'utf8', mode: this.mode };
  }

  /** A temp file left by an earlier run may have other bits: set them before the rename. */
  applyModeAsync(file) {
    if (this.mode === null) return Promise.resolve();
    return fs.promises.chmod(file, this.mode).catch(() => {});
  }

  /** Write pending changes immediately (used on quit). */
  flushSync() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.dead) return;
    if (!this.dirty && !this.writing) return;
    this.dirty = false;
    this.generation += 1;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const tmp = this.file + '.flush.tmp';
      fs.writeFileSync(tmp, this.payload(), this.writeOptions());
      if (this.mode !== null) {
        try {
          fs.chmodSync(tmp, this.mode);
        } catch (err) {
          // Windows: permission bits do not apply.
        }
      }
      fs.renameSync(tmp, this.file);
    } catch (err) {
      this.dirty = true;
    }
  }

  /** Cancel pending writes and refuse new ones (the directory is being deleted). */
  kill() {
    this.dead = true;
    this.dirty = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Resolves once no asynchronous write is in flight. */
  settled() {
    return this.writing ? this.writing.then(() => this.settled()) : Promise.resolve();
  }
}

/* ------------------------------------------------------------------------ *
 * Settings
 * ------------------------------------------------------------------------ */

const ACCENTS = ['rain', 'sky', 'storm', 'dawn', 'ember', 'moss'];

function defaultSettings() {
  return {
    theme: 'system',
    accent: 'rain',
    density: 'comfortable',
    showBookmarksBar: true,
    showHomeButton: false,
    searchEngine: 'duckduckgo',
    searchEngines: [
      { id: 'duckduckgo', name: 'DuckDuckGo', searchUrl: 'https://duckduckgo.com/?q=%s',
        suggestUrl: 'https://duckduckgo.com/ac/?q=%s&type=list' },
      { id: 'google', name: 'Google', searchUrl: 'https://www.google.com/search?q=%s',
        suggestUrl: 'https://suggestqueries.google.com/complete/search?client=firefox&q=%s' },
      { id: 'bing', name: 'Bing', searchUrl: 'https://www.bing.com/search?q=%s',
        suggestUrl: 'https://api.bing.com/osjson.aspx?query=%s' },
      { id: 'brave', name: 'Brave Search', searchUrl: 'https://search.brave.com/search?q=%s',
        suggestUrl: 'https://search.brave.com/api/suggest?q=%s' },
      { id: 'ecosia', name: 'Ecosia', searchUrl: 'https://www.ecosia.org/search?q=%s',
        suggestUrl: 'https://ac.ecosia.org/autocomplete?q=%s&type=list' },
      { id: 'wikipedia', name: 'Wikipedia', searchUrl: 'https://en.wikipedia.org/w/index.php?search=%s',
        suggestUrl: 'https://en.wikipedia.org/w/api.php?action=opensearch&format=json&limit=6&search=%s' }
    ],
    startup: 'newtab',
    startupUrl: '',
    homeUrl: '',
    downloadPath: '',
    askWhereToSave: false,
    doNotTrack: false,
    blockThirdPartyCookies: false,
    searchSuggestions: true,
    offerToSavePasswords: true,
    offerToFillPasswords: true,
    // The explicit opt-in to storing passwords without real encryption (F3.3).
    allowWeakPasswordStorage: false
  };
}

function isHttpUrl(value) {
  const parsed = urls.parse(value);
  return !!parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:');
}

function cleanEngines(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 50) return null;
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (!isPlainObject(item)) return null;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const searchUrl = typeof item.searchUrl === 'string' ? item.searchUrl.trim() : '';
    const suggestUrl = typeof item.suggestUrl === 'string' ? item.suggestUrl.trim() : '';
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || seen.has(id)) return null;
    if (!name || name.length > 80) return null;
    if (searchUrl.length > 2048 || searchUrl.indexOf('%s') === -1 || !isHttpUrl(searchUrl.replace(/%s/g, 'x'))) return null;
    if (suggestUrl && (suggestUrl.length > 2048 || !isHttpUrl(suggestUrl.replace(/%s/g, 'x')))) return null;
    seen.add(id);
    out.push({ id, name, searchUrl, suggestUrl });
  }
  return out;
}

const SETTING_VALIDATORS = {
  theme: (v) => (['system', 'light', 'dark'].indexOf(v) !== -1 ? v : undefined),
  accent: (v) => (ACCENTS.indexOf(v) !== -1 ? v : undefined),
  density: (v) => (['comfortable', 'compact'].indexOf(v) !== -1 ? v : undefined),
  showBookmarksBar: (v) => (typeof v === 'boolean' ? v : undefined),
  showHomeButton: (v) => (typeof v === 'boolean' ? v : undefined),
  searchEngine: (v) => (typeof v === 'string' && v.length <= 64 ? v : undefined),
  searchEngines: (v) => cleanEngines(v) || undefined,
  startup: (v) => (['newtab', 'restore', 'page'].indexOf(v) !== -1 ? v : undefined),
  startupUrl: (v) => (typeof v === 'string' && v.length <= 2048 && (v === '' || urls.isAllowedTabUrl(v)) ? v.trim() : undefined),
  homeUrl: (v) => (typeof v === 'string' && v.length <= 2048 && (v === '' || urls.isAllowedTabUrl(v)) ? v.trim() : undefined),
  downloadPath: (v) => (typeof v === 'string' && v.length <= 4096 && (v === '' || path.isAbsolute(v)) ? v : undefined),
  askWhereToSave: (v) => (typeof v === 'boolean' ? v : undefined),
  doNotTrack: (v) => (typeof v === 'boolean' ? v : undefined),
  blockThirdPartyCookies: (v) => (typeof v === 'boolean' ? v : undefined),
  searchSuggestions: (v) => (typeof v === 'boolean' ? v : undefined),
  offerToSavePasswords: (v) => (typeof v === 'boolean' ? v : undefined),
  offerToFillPasswords: (v) => (typeof v === 'boolean' ? v : undefined),
  allowWeakPasswordStorage: (v) => (typeof v === 'boolean' ? v : undefined)
};

function mergeSettings(target, patch) {
  let changed = false;
  if (!isPlainObject(patch)) return changed;
  // Engines first, so a patch that replaces the list and the selection together validates.
  const keys = Object.keys(SETTING_VALIDATORS).sort((a, b) => (a === 'searchEngines' ? -1 : b === 'searchEngines' ? 1 : 0));
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
    const value = SETTING_VALIDATORS[key](patch[key]);
    if (value === undefined) continue;
    if (key === 'searchEngine' && !target.searchEngines.some((engine) => engine.id === value)) continue;
    if (JSON.stringify(target[key]) !== JSON.stringify(value)) {
      target[key] = value;
      changed = true;
    }
  }
  if (!target.searchEngines.some((engine) => engine.id === target.searchEngine)) {
    target.searchEngine = target.searchEngines[0].id;
    changed = true;
  }
  return changed;
}

class SettingsStore extends EventEmitter {
  constructor(dir, resolveDownloadPath) {
    super();
    this.resolveDownloadPath = resolveDownloadPath || (() => '');
    this.file = new JsonFile(dir, 'settings', defaultSettings, (raw, base) => {
      mergeSettings(base, raw);
      return base;
    });
  }

  /** Stored values, `downloadPath` possibly empty. */
  raw() {
    return this.file.data;
  }

  /** Public Settings object: `downloadPath` is always a real absolute path. */
  get() {
    const out = clone(this.file.data);
    if (!out.downloadPath) out.downloadPath = this.resolveDownloadPath() || '';
    return out;
  }

  set(patch) {
    if (isPlainObject(patch) && typeof patch.downloadPath === 'string' && patch.downloadPath &&
        patch.downloadPath === this.resolveDownloadPath()) {
      // Choosing the OS folder again keeps following it.
      patch = Object.assign({}, patch, { downloadPath: '' });
    }
    if (mergeSettings(this.file.data, patch)) {
      this.file.save();
      this.emit('change', this.get());
    }
    return this.get();
  }

  currentEngine() {
    const data = this.file.data;
    return data.searchEngines.find((engine) => engine.id === data.searchEngine) || data.searchEngines[0];
  }
}

/* ------------------------------------------------------------------------ *
 * Bookmarks
 * ------------------------------------------------------------------------ */

const ROOTS = [
  { id: 'bar', type: 'folder', title: 'Bookmarks bar', parentId: null, index: 0, createdAt: 0 },
  { id: 'other', type: 'folder', title: 'Other bookmarks', parentId: null, index: 1, createdAt: 0 }
];
const ROOT_IDS = new Set(ROOTS.map((root) => root.id));
const BOOKMARK_LIMIT = 20000;

class BookmarksStore extends EventEmitter {
  constructor(dir) {
    super();
    this.nodes = new Map();
    this.file = new JsonFile(dir, 'bookmarks', () => ({ version: 1, nodes: [] }), (raw, base) => {
      if (isPlainObject(raw) && Array.isArray(raw.nodes)) base.nodes = raw.nodes;
      return base;
    });
    this.file.serialise = () => ({ version: 1, nodes: this.flatChildren() });
    this.hydrate(this.file.data.nodes);
  }

  hydrate(rawNodes) {
    this.nodes.clear();
    for (const raw of rawNodes) {
      if (!isPlainObject(raw) || typeof raw.id !== 'string' || !raw.id || ROOT_IDS.has(raw.id) || this.nodes.has(raw.id)) continue;
      const type = raw.type === 'folder' ? 'folder' : 'bookmark';
      const node = {
        id: raw.id,
        type,
        title: cleanString(raw.title, MAX_TITLE),
        parentId: typeof raw.parentId === 'string' ? raw.parentId : 'other',
        index: Number.isFinite(raw.index) ? raw.index : Number.MAX_SAFE_INTEGER,
        createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now()
      };
      if (type === 'bookmark') {
        if (typeof raw.url !== 'string' || !raw.url) continue;
        node.url = cleanString(raw.url, MAX_URL);
        node.favicon = cleanFavicon(raw.favicon);
      }
      this.nodes.set(node.id, node);
    }
    // Repair: parents must be existing folders, and the tree must have no cycles.
    for (const node of this.nodes.values()) {
      const parent = this.nodes.get(node.parentId);
      if (!ROOT_IDS.has(node.parentId) && (!parent || parent.type !== 'folder')) node.parentId = 'other';
    }
    for (const node of this.nodes.values()) {
      const seen = new Set([node.id]);
      let cursor = node;
      while (cursor && !ROOT_IDS.has(cursor.parentId)) {
        cursor = this.nodes.get(cursor.parentId);
        if (!cursor || seen.has(cursor.id)) {
          node.parentId = 'other';
          break;
        }
        seen.add(cursor.id);
      }
    }
    const parents = new Set(ROOT_IDS);
    for (const node of this.nodes.values()) parents.add(node.parentId);
    for (const parentId of parents) this.reindex(parentId);
  }

  children(parentId) {
    const out = [];
    for (const node of this.nodes.values()) if (node.parentId === parentId) out.push(node);
    out.sort((a, b) => a.index - b.index || a.createdAt - b.createdAt);
    return out;
  }

  reindex(parentId, ordered) {
    const list = ordered || this.children(parentId);
    list.forEach((node, index) => {
      node.index = index;
    });
  }

  /** Every non-root node in tree order (depth first, bar then other). */
  flatChildren() {
    const out = [];
    const walk = (parentId) => {
      for (const node of this.children(parentId)) {
        out.push(node);
        if (node.type === 'folder') walk(node.id);
      }
    };
    walk('bar');
    walk('other');
    return out;
  }

  publicNode(node) {
    if (!node) return null;
    const out = {
      id: node.id,
      type: node.type,
      title: node.title,
      parentId: node.parentId,
      index: node.index,
      createdAt: node.createdAt
    };
    if (node.type === 'bookmark') {
      out.url = node.url;
      out.favicon = node.favicon || '';
    }
    return out;
  }

  changed() {
    this.file.save();
    this.emit('change');
  }

  isFolder(id) {
    if (ROOT_IDS.has(id)) return true;
    const node = this.nodes.get(id);
    return !!node && node.type === 'folder';
  }

  list() {
    return ROOTS.map((root) => Object.assign({}, root)).concat(this.flatChildren().map((node) => this.publicNode(node)));
  }

  get(id) {
    if (ROOT_IDS.has(id)) return Object.assign({}, ROOTS.find((root) => root.id === id));
    return this.publicNode(this.nodes.get(id));
  }

  insert(node, parentId) {
    node.parentId = this.isFolder(parentId) ? parentId : 'bar';
    node.index = this.children(node.parentId).length;
    this.nodes.set(node.id, node);
    this.changed();
    return this.publicNode(node);
  }

  add(input) {
    if (!isPlainObject(input) || typeof input.url !== 'string') return null;
    const url = input.url.trim();
    if (!url || url.length > MAX_URL || !urls.isAllowedTabUrl(url)) return null;
    if (this.nodes.size >= BOOKMARK_LIMIT) return null;
    return this.insert({
      id: newId(),
      type: 'bookmark',
      title: cleanString(input.title, MAX_TITLE).trim(),
      url,
      favicon: cleanFavicon(input.favicon),
      createdAt: Date.now()
    }, input.parentId);
  }

  addFolder(input) {
    if (!isPlainObject(input)) return null;
    if (this.nodes.size >= BOOKMARK_LIMIT) return null;
    return this.insert({
      id: newId(),
      type: 'folder',
      title: cleanString(input.title, MAX_TITLE).trim() || 'New folder',
      createdAt: Date.now()
    }, input.parentId);
  }

  update(id, patch) {
    const node = this.nodes.get(id);
    if (!node || !isPlainObject(patch)) return null;
    let changed = false;
    if (typeof patch.title === 'string') {
      const title = cleanString(patch.title, MAX_TITLE).trim();
      if (title !== node.title && (node.type === 'bookmark' || title)) {
        node.title = title;
        changed = true;
      }
    }
    if (node.type === 'bookmark') {
      if (typeof patch.url === 'string') {
        const url = patch.url.trim();
        if (url && url.length <= MAX_URL && urls.isAllowedTabUrl(url) && url !== node.url) {
          node.url = url;
          changed = true;
        }
      }
      if (typeof patch.favicon === 'string') {
        const favicon = cleanFavicon(patch.favicon);
        if (favicon !== node.favicon) {
          node.favicon = favicon;
          changed = true;
        }
      }
    }
    if (changed) this.changed();
    return this.publicNode(node);
  }

  descendants(id) {
    const out = [];
    const walk = (parentId) => {
      for (const node of this.children(parentId)) {
        out.push(node);
        if (node.type === 'folder') walk(node.id);
      }
    };
    walk(id);
    return out;
  }

  remove(id) {
    const node = this.nodes.get(id);
    if (!node) return false;
    for (const child of this.descendants(id)) this.nodes.delete(child.id);
    this.nodes.delete(id);
    this.reindex(node.parentId);
    this.changed();
    return true;
  }

  move(id, target) {
    const node = this.nodes.get(id);
    if (!node || !isPlainObject(target)) return null;
    const parentId = typeof target.parentId === 'string' ? target.parentId : node.parentId;
    if (!this.isFolder(parentId)) return null;
    if (node.type === 'folder' && (parentId === id || this.descendants(id).some((child) => child.id === parentId))) return null;

    const sourceParent = node.parentId;
    const siblings = this.children(parentId).filter((item) => item.id !== id);
    let index = Number.isFinite(target.index) ? Math.floor(target.index) : siblings.length;
    if (index < 0 || index > siblings.length) index = siblings.length;
    node.parentId = parentId;
    siblings.splice(index, 0, node);
    this.reindex(parentId, siblings);
    if (sourceParent !== parentId) this.reindex(sourceParent);
    this.changed();
    return this.publicNode(node);
  }

  findByUrl(url) {
    if (typeof url !== 'string' || !url) return null;
    for (const node of this.flatChildren()) {
      if (node.type === 'bookmark' && node.url === url) return this.publicNode(node);
    }
    return null;
  }

  /** Number of direct bookmark children of a folder. */
  bookmarkChildCount(id) {
    return this.children(id).filter((node) => node.type === 'bookmark').length;
  }
}

/* ------------------------------------------------------------------------ *
 * History
 * ------------------------------------------------------------------------ */

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

function matchQuality(query, entry, firstToken) {
  const q = urls.withoutScheme(query.toLowerCase());
  const u = urls.withoutScheme(entry.url).toLowerCase();
  const h = urls.stripWww(urls.hostOf(entry.url));
  if (q && h.indexOf(q) === 0) return 100;
  if (q && u.indexOf(q) === 0) return 80;
  if (firstToken) {
    const words = String(entry.title || '').toLowerCase().split(/[^\p{L}\p{N}]+/u);
    if (words.some((word) => word && word.indexOf(firstToken) === 0)) return 60;
  }
  return 40;
}

function historyBonus(entry, now) {
  let bonus = Math.min(30, 6 * Math.log2(1 + (entry.visitCount || 0)));
  const age = now - entry.lastVisit;
  if (age <= DAY) bonus += 15;
  else if (age <= 7 * DAY) bonus += 8;
  return bonus;
}

function recencyWeight(entry, now) {
  const age = now - entry.lastVisit;
  if (age <= 4 * HOUR) return 1.0;
  if (age <= DAY) return 0.7;
  if (age <= 7 * DAY) return 0.5;
  if (age <= 30 * DAY) return 0.3;
  return 0.1;
}

function frecency(entry, now) {
  return (entry.visitCount || 1) * recencyWeight(entry, now);
}

class HistoryStore extends EventEmitter {
  constructor(dir) {
    super();
    this.byUrl = new Map();
    this.byId = new Map();
    this.sorted = null;
    this.file = new JsonFile(dir, 'history', () => ({ version: 1, entries: [] }), (raw, base) => {
      if (isPlainObject(raw) && Array.isArray(raw.entries)) base.entries = raw.entries;
      return base;
    });
    this.file.serialise = () => ({ version: 1, entries: this.all() });
    for (const raw of this.file.data.entries) {
      if (!isPlainObject(raw) || typeof raw.url !== 'string' || !raw.url || this.byUrl.has(raw.url)) continue;
      if (!urls.isRecordableUrl(raw.url)) continue;
      const entry = {
        id: typeof raw.id === 'string' && raw.id && !this.byId.has(raw.id) ? raw.id : newId(),
        url: raw.url,
        title: cleanString(raw.title, MAX_TITLE),
        favicon: cleanFavicon(raw.favicon),
        lastVisit: Number.isFinite(raw.lastVisit) ? raw.lastVisit : 0,
        visitCount: Number.isFinite(raw.visitCount) && raw.visitCount > 0 ? Math.floor(raw.visitCount) : 1
      };
      this.byUrl.set(entry.url, entry);
      this.byId.set(entry.id, entry);
    }
    this.file.data.entries = [];
    this.trim();
  }

  /** Entries sorted by lastVisit, newest first. */
  all() {
    if (!this.sorted) {
      this.sorted = Array.from(this.byUrl.values()).sort((a, b) => b.lastVisit - a.lastVisit);
    }
    return this.sorted;
  }

  changed() {
    this.sorted = null;
    this.file.save();
    this.emit('change');
  }

  trim() {
    if (this.byUrl.size <= HISTORY_LIMIT) return;
    const now = Date.now();
    // Drop the entries with the lowest frecency first, oldest first among equals.
    const ranked = Array.from(this.byUrl.values()).sort((a, b) => frecency(a, now) - frecency(b, now) || a.lastVisit - b.lastVisit);
    const excess = ranked.slice(0, this.byUrl.size - HISTORY_LIMIT);
    for (const entry of excess) {
      this.byUrl.delete(entry.url);
      this.byId.delete(entry.id);
    }
    this.sorted = null;
  }

  /**
   * Record a visit.
   * @param {string} url
   * @param {{title?: string, favicon?: string, count?: boolean}} [info]
   */
  addVisit(url, info) {
    if (typeof url !== 'string' || url.length > MAX_URL || !urls.isRecordableUrl(url)) return null;
    const details = info || {};
    const now = Date.now();
    let entry = this.byUrl.get(url);
    if (!entry) {
      entry = { id: newId(), url, title: '', favicon: '', lastVisit: now, visitCount: 1 };
      this.byUrl.set(url, entry);
      this.byId.set(entry.id, entry);
      this.trim();
    } else {
      entry.lastVisit = now;
      if (details.count !== false) entry.visitCount += 1;
    }
    if (typeof details.title === 'string' && details.title) entry.title = cleanString(details.title, MAX_TITLE);
    if (typeof details.favicon === 'string' && details.favicon) entry.favicon = cleanFavicon(details.favicon) || entry.favicon;
    this.changed();
    return entry;
  }

  setTitle(url, title) {
    const entry = this.byUrl.get(url);
    if (!entry || typeof title !== 'string') return;
    const next = cleanString(title, MAX_TITLE);
    if (!next || next === entry.title) return;
    entry.title = next;
    this.changed();
  }

  setFavicon(url, favicon) {
    const entry = this.byUrl.get(url);
    if (!entry) return;
    const next = cleanFavicon(favicon);
    if (!next || next === entry.favicon) return;
    entry.favicon = next;
    this.changed();
  }

  search(options) {
    const opts = isPlainObject(options) ? options : {};
    const limit = Number.isFinite(opts.limit) && opts.limit > 0 ? Math.min(Math.floor(opts.limit), 5000) : 100;
    const offset = Number.isFinite(opts.offset) && opts.offset > 0 ? Math.floor(opts.offset) : 0;
    const from = Number.isFinite(opts.from) ? opts.from : -Infinity;
    const to = Number.isFinite(opts.to) ? opts.to : Infinity;
    const tokens = typeof opts.query === 'string' ? opts.query.toLowerCase().split(/\s+/).filter(Boolean) : [];
    const out = [];
    let skipped = 0;
    for (const entry of this.all()) {
      if (entry.lastVisit < from) break; // sorted, nothing older can match
      if (entry.lastVisit >= to) continue;
      if (tokens.length) {
        const title = entry.title.toLowerCase();
        const url = entry.url.toLowerCase();
        if (!tokens.every((token) => title.indexOf(token) !== -1 || url.indexOf(token) !== -1)) continue;
      }
      if (skipped < offset) {
        skipped += 1;
        continue;
      }
      out.push(Object.assign({}, entry));
      if (out.length >= limit) break;
    }
    return out;
  }

  remove(id) {
    const entry = this.byId.get(id);
    if (!entry) return false;
    this.byId.delete(id);
    this.byUrl.delete(entry.url);
    this.changed();
    return true;
  }

  clear(options) {
    const opts = isPlainObject(options) ? options : {};
    const since = Number.isFinite(opts.since) && opts.since > 0 ? opts.since : 0;
    const until = Number.isFinite(opts.until) ? opts.until : Infinity;
    let removed = 0;
    for (const entry of Array.from(this.byUrl.values())) {
      if (entry.lastVisit >= since && entry.lastVisit < until) {
        this.byUrl.delete(entry.url);
        this.byId.delete(entry.id);
        removed += 1;
      }
    }
    if (removed) this.changed();
    return removed;
  }

  suggest(query, limit) {
    const q = typeof query === 'string' ? query.trim() : '';
    if (!q) return [];
    const max = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 50) : 8;
    const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
    const now = Date.now();
    const scored = [];
    for (const entry of this.byUrl.values()) {
      const haystackUrl = entry.url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').toLowerCase();
      const title = entry.title.toLowerCase();
      if (!tokens.every((token) => haystackUrl.indexOf(token) !== -1 || title.indexOf(token) !== -1)) continue;
      scored.push({ entry, score: matchQuality(q, entry, tokens[0]) + historyBonus(entry, now) });
    }
    scored.sort((a, b) => b.score - a.score || b.entry.lastVisit - a.entry.lastVisit);
    return scored.slice(0, max).map((item) => Object.assign({}, item.entry));
  }

  topSites(limit) {
    const max = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 100) : 8;
    const now = Date.now();
    const best = new Map();
    for (const entry of this.byUrl.values()) {
      const parsed = urls.parse(entry.url);
      if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) continue;
      const host = urls.stripWww(parsed.hostname.toLowerCase());
      const current = best.get(host);
      if (!current || entry.visitCount > current.visitCount ||
          (entry.visitCount === current.visitCount && entry.lastVisit > current.lastVisit)) {
        best.set(host, entry);
      }
    }
    return Array.from(best.values())
      .map((entry) => ({ entry, score: entry.visitCount * recencyWeight(entry, now) }))
      .sort((a, b) => b.score - a.score || b.entry.lastVisit - a.entry.lastVisit)
      .slice(0, max)
      .map((item) => Object.assign({}, item.entry));
  }
}

/* ------------------------------------------------------------------------ *
 * Downloads (list persistence only; live items are owned by downloads.js)
 * ------------------------------------------------------------------------ */

const DOWNLOAD_STATES = ['progressing', 'paused', 'completed', 'cancelled', 'interrupted'];
const DOWNLOAD_LIMIT = 1000;

function cleanDownload(raw) {
  if (!isPlainObject(raw) || typeof raw.id !== 'string' || !raw.id) return null;
  let state = DOWNLOAD_STATES.indexOf(raw.state) !== -1 ? raw.state : 'interrupted';
  // Anything that was still running when the app quit cannot be resumed.
  if (state === 'progressing' || state === 'paused') state = 'interrupted';
  return {
    id: raw.id,
    url: cleanString(raw.url, MAX_URL),
    filename: cleanString(raw.filename, 1024),
    path: cleanString(raw.path, 4096),
    state,
    received: Number.isFinite(raw.received) && raw.received > 0 ? raw.received : 0,
    total: Number.isFinite(raw.total) && raw.total > 0 ? raw.total : 0,
    startedAt: Number.isFinite(raw.startedAt) ? raw.startedAt : 0,
    speed: 0
  };
}

class DownloadsStore {
  constructor(dir) {
    /** Filter applied when writing: live, private items are never persisted. */
    this.shouldPersist = () => true;
    this.file = new JsonFile(dir, 'downloads', () => ({ version: 1, items: [] }), (raw, base) => {
      if (isPlainObject(raw) && Array.isArray(raw.items)) {
        const seen = new Set();
        for (const item of raw.items) {
          const clean = cleanDownload(item);
          if (clean && !seen.has(clean.id)) {
            seen.add(clean.id);
            base.items.push(clean);
          }
        }
      }
      base.items.sort((a, b) => b.startedAt - a.startedAt);
      return base;
    });
    this.file.serialise = (data) => ({
      version: 1,
      items: data.items.filter((item) => this.shouldPersist(item)).slice(0, DOWNLOAD_LIMIT).map(cleanDownload)
    });
  }

  /** The live array, newest first. Mutate it and call save(). */
  get items() {
    return this.file.data.items;
  }

  set items(value) {
    this.file.data.items = value;
  }

  save() {
    this.file.save();
  }
}

/* ------------------------------------------------------------------------ *
 * Shortcuts (new-tab tiles), session, remembered permissions
 * ------------------------------------------------------------------------ */

class ShortcutsStore {
  constructor(dir) {
    this.file = new JsonFile(dir, 'shortcuts', () => ({ version: 1, items: [] }), (raw, base) => {
      if (isPlainObject(raw) && Array.isArray(raw.items)) base.items = ShortcutsStore.clean(raw.items);
      return base;
    });
  }

  static clean(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const raw of list.slice(0, 500)) {
      if (!isPlainObject(raw) || typeof raw.url !== 'string' || !raw.url || raw.url.length > MAX_URL) continue;
      out.push({
        id: typeof raw.id === 'string' && raw.id ? cleanString(raw.id, 128) : newId(),
        url: raw.url,
        title: cleanString(raw.title, MAX_TITLE),
        favicon: cleanFavicon(raw.favicon),
        kind: raw.kind === 'hidden' ? 'hidden' : 'pinned'
      });
    }
    return out;
  }

  list() {
    return clone(this.file.data.items);
  }

  save(list) {
    this.file.data.items = ShortcutsStore.clean(list);
    this.file.save();
  }
}

function cleanSessionState(raw) {
  const out = { tabs: [], activeIndex: 0 };
  if (!isPlainObject(raw) || !Array.isArray(raw.tabs)) return out;
  for (const tab of raw.tabs.slice(0, 500)) {
    if (!isPlainObject(tab) || typeof tab.url !== 'string' || !urls.isAllowedTabUrl(tab.url) || tab.url.length > MAX_URL) continue;
    const clean = { url: tab.url, title: cleanString(tab.title, MAX_TITLE), pinned: tab.pinned === true };
    const favicon = cleanFavicon(tab.favicon);
    if (favicon) clean.favicon = favicon;
    out.tabs.push(clean);
  }
  const active = Number.isFinite(raw.activeIndex) ? Math.floor(raw.activeIndex) : 0;
  out.activeIndex = Math.min(Math.max(active, 0), Math.max(out.tabs.length - 1, 0));
  return out;
}

class SessionStore {
  constructor(dir) {
    this.file = new JsonFile(dir, 'session', () => ({ tabs: [], activeIndex: 0 }), (raw) => cleanSessionState(raw));
  }

  load() {
    return clone(this.file.data);
  }

  save(state) {
    this.file.data = cleanSessionState(state);
    this.file.save();
  }
}

class PermissionsStore {
  constructor(dir) {
    this.file = new JsonFile(dir, 'permissions', () => ({ version: 1, decisions: {} }), (raw, base) => {
      if (isPlainObject(raw) && isPlainObject(raw.decisions)) {
        for (const key of Object.keys(raw.decisions)) {
          if (typeof raw.decisions[key] === 'boolean') base.decisions[key] = raw.decisions[key];
        }
      }
      return base;
    });
  }

  static key(origin, permission) {
    return origin + '|' + permission;
  }

  /** @returns {boolean|undefined} */
  get(origin, permission) {
    const value = this.file.data.decisions[PermissionsStore.key(origin, permission)];
    return typeof value === 'boolean' ? value : undefined;
  }

  set(origin, permission, allow) {
    this.file.data.decisions[PermissionsStore.key(origin, permission)] = !!allow;
    this.file.save();
  }

  clear() {
    this.file.data.decisions = {};
    this.file.save();
  }
}

/* ------------------------------------------------------------------------ *
 * Store facade
 * ------------------------------------------------------------------------ */

/**
 * @param {string} dir user-data directory
 * @param {{resolveDownloadPath?: () => string}} [options]
 */
function createStore(dir, options) {
  const opts = options || {};
  fs.mkdirSync(dir, { recursive: true });
  const store = {
    dir,
    settings: new SettingsStore(dir, opts.resolveDownloadPath),
    bookmarks: new BookmarksStore(dir),
    history: new HistoryStore(dir),
    downloads: new DownloadsStore(dir),
    shortcuts: new ShortcutsStore(dir),
    session: new SessionStore(dir),
    permissions: new PermissionsStore(dir)
  };
  const files = () => [
    store.settings.file, store.bookmarks.file, store.history.file, store.downloads.file,
    store.shortcuts.file, store.session.file, store.permissions.file
  ];
  /** Write everything that is pending, synchronously. */
  store.flushSync = () => {
    for (const file of files()) file.flushSync();
  };
  /** The profile is being deleted: drop pending writes, never write again. */
  store.kill = () => {
    for (const file of files()) file.kill();
  };
  /** Resolves when no file of this store is being written. */
  store.settled = () => Promise.all(files().map((file) => file.settled())).then(() => undefined);
  return store;
}

module.exports = {
  createStore,
  defaultSettings,
  ACCENTS,
  JsonFile,
  newId,
  HISTORY_LIMIT
};
