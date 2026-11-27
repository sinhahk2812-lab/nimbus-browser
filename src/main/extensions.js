'use strict';

/**
 * Extensions (features spec F4): the per-profile list, installing from a
 * folder / .zip / .crx, loading into the profile's session, load warnings,
 * icons, and the rules for extension pages in tabs and popups.
 *
 * Rules that everything here follows:
 *   - the profile is the caller's window's profile, never a value from a
 *     renderer; ids and tokens are checked against that profile;
 *   - an extension is loaded only into the session of the profile whose list
 *     names it, never into a private (in-memory) session;
 *   - no path, URL or manifest content is accepted from a renderer: files are
 *     chosen in a native dialog opened here;
 *   - everything read from a manifest is untrusted text: capped here, shown
 *     with textContent there;
 *   - `allowFileAccess` is always false;
 *   - .crx signatures are not verified (crx.js).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { dialog, shell, BrowserWindow } = require('electron');
const { JsonFile } = require('./store');
const unzip = require('./unzip');
const crx = require('./crx');

const MAX_ITEMS = 100;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_ICON_BYTES = 256 * 1024;
const TOKEN_TTL_MS = 10 * 60 * 1000;
const READY_TIMEOUT_MS = 3000;
const UNLOAD_TIMEOUT_MS = 1000;
/** Loading right after an unload can fail to register the service worker (F0.1). */
const RELOAD_SETTLE_MS = 250;
const AUTO_PIN_LIMIT = 3;
/** Where Chromium keeps chrome.storage.local / .sync / .managed, one directory per extension id. */
const EXTENSION_STORAGE_DIRS = ['Local Extension Settings', 'Sync Extension Settings', 'Managed Extension Settings'];

const ID_PATTERN = /^[a-p]{32}$/;
const DIR_PATTERN = /^extensions\/[0-9a-f]{8}$/;
const EXTENSIONS_DIR = 'extensions';
const STAGING_PREFIX = '.staging-';
const PAGE_PREFIX = 'nimbus://extensions/';
const ICON_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

const CAP_NAME = 75;
const CAP_DESCRIPTION = 400;
const CAP_TITLE = 120;
const CAP_MESSAGE = 300;
const CAP_VERSION = 40;
const CAP_PERMISSION = 60;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function coded(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

function cap(value, max) {
  const text = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim() : '';
  return text.length > max ? text.slice(0, max - 1).trimEnd() + '…' : text;
}

function firstLine(value, max) {
  const text = String(value === undefined || value === null ? '' : value).split('\n').map((line) => line.trim()).filter(Boolean)[0] || '';
  return cap(text, max);
}

function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' || process.platform === 'darwin' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function isDirectory(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch (err) {
    return false;
  }
}

/* ------------------------------------------------------------------------ *
 * Manifest reading and description (pure functions, exported for tests)
 * ------------------------------------------------------------------------ */

/** Remove `//` line comments that are outside string literals. */
function stripLineComments(text) {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === '\\') {
        i += 1;
        if (i < text.length) out += text[i];
      } else if (ch === '"') {
        inString = false;
      }
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Read `<dir>/manifest.json`. Throws a coded error: 'no-manifest',
 * 'manifest-invalid' or 'unsupported-type'.
 */
function readManifest(dir) {
  const file = path.join(dir, 'manifest.json');
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    throw coded('no-manifest');
  }
  if (!stat.isFile()) throw coded('no-manifest');
  if (stat.size > MAX_MANIFEST_BYTES) throw coded('manifest-invalid');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw coded('manifest-invalid');
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (err) {
    try {
      manifest = JSON.parse(stripLineComments(text));
    } catch (inner) {
      throw coded('manifest-invalid');
    }
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw coded('manifest-invalid');
  if (typeof manifest.name !== 'string' || !manifest.name.trim() || typeof manifest.version !== 'string' || !manifest.version.trim()) {
    throw coded('manifest-invalid');
  }
  if (manifest.manifest_version !== 2 && manifest.manifest_version !== 3) throw coded('manifest-invalid');
  if (manifest.theme !== undefined || manifest.app !== undefined) throw coded('unsupported-type');
  return manifest;
}

/** A relative path inside `dir` (forward slashes, no query or fragment), or null. */
function insidePath(dir, value) {
  if (typeof value !== 'string') return null;
  let rel = value.split('#')[0].split('?')[0].replace(/\\/g, '/').replace(/^\/+/, '');
  if (!rel || rel.indexOf('\0') !== -1 || /^[a-z][a-z0-9+.-]*:/i.test(rel)) return null;
  const target = path.resolve(dir, rel.split('/').join(path.sep));
  const relative = path.relative(path.resolve(dir), target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  rel = relative.split(path.sep).join('/');
  return rel;
}

/** Resolve a `__MSG_key__` value from the default locale; other values pass through. */
function localise(dir, manifest, value) {
  if (typeof value !== 'string') return '';
  const match = /^__MSG_([A-Za-z0-9_@]+)__$/.exec(value.trim());
  if (!match) return value;
  const locale = typeof manifest.default_locale === 'string' && /^[A-Za-z0-9_-]{1,20}$/.test(manifest.default_locale) ? manifest.default_locale : '';
  if (!locale) return value;
  try {
    const file = path.join(dir, '_locales', locale, 'messages.json');
    if (fs.statSync(file).size > MAX_MANIFEST_BYTES) return value;
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const messages = JSON.parse(text);
    const wanted = match[1].toLowerCase();
    for (const key of Object.keys(messages || {})) {
      if (key.toLowerCase() === wanted && messages[key] && typeof messages[key].message === 'string') return messages[key].message;
    }
  } catch (err) {
    // No such locale file, or not JSON: show the placeholder as it is.
  }
  return value;
}

function iconCandidate(value) {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return null;
  const sizes = Object.keys(value).map(Number).filter((size) => Number.isFinite(size) && size > 0).sort((a, b) => a - b);
  if (!sizes.length) return null;
  const pick = sizes.find((size) => size >= 32) || sizes[sizes.length - 1];
  return typeof value[String(pick)] === 'string' ? value[String(pick)] : null;
}

/** The extension's icon as a data: URL of a raster image, or null. */
function readIcon(dir, manifest) {
  const action = manifest.action || manifest.browser_action || manifest.page_action || {};
  const candidates = [iconCandidate(manifest.icons), iconCandidate(action && action.default_icon)];
  for (const candidate of candidates) {
    const rel = insidePath(dir, candidate);
    if (!rel) continue;
    const type = ICON_TYPES[path.extname(rel).toLowerCase()];
    if (!type) continue;
    try {
      const file = path.join(dir, rel.split('/').join(path.sep));
      // A link inside the folder must not lead out of it.
      const real = fs.realpathSync(file);
      const relative = path.relative(fs.realpathSync(dir), real);
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) continue;
      const stat = fs.statSync(real);
      if (!stat.isFile() || stat.size > MAX_ICON_BYTES || stat.size === 0) continue;
      return 'data:' + type + ';base64,' + fs.readFileSync(real).toString('base64');
    } catch (err) {
      // Named but not there: try the next candidate.
    }
  }
  return null;
}

const ALL_HOSTS = new Set(['<all_urls>', '*://*/*', 'http://*/*', 'https://*/*']);
const QUIET_PERMISSIONS = new Set(['storage', 'unlimitedStorage', 'scripting', 'alarms', 'idle', 'contextMenus', 'offscreen', 'sidePanel', 'commands']);
const PERMISSION_SENTENCES = [
  [['tabs', 'activeTab'], 'See the addresses and titles of your open tabs'],
  [['webRequest', 'webRequestBlocking'], 'See the network requests pages make'],
  [['cookies'], 'Read and change cookies'],
  [['history'], 'Read your browsing history'],
  [['bookmarks'], 'Read and change your bookmarks'],
  [['downloads'], 'Manage your downloads'],
  [['clipboardRead'], 'Read what you copy'],
  [['clipboardWrite'], 'Change what you copy'],
  [['notifications'], 'Show notifications'],
  [['geolocation'], 'Know your location'],
  [['nativeMessaging'], 'Talk to other programs on this computer'],
  [['management'], 'See your other extensions']
];
const KNOWN_PERMISSIONS = new Set([].concat(...PERMISSION_SENTENCES.map((entry) => entry[0])));

function stringList(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item) : [];
}

function isHostPattern(value) {
  return value === '<all_urls>' || value.indexOf('://') !== -1;
}

/** What the extension asks for, as plain sentences (F4.8). */
function accessSentences(manifest) {
  const permissions = stringList(manifest.permissions);
  const patterns = stringList(manifest.host_permissions).concat(permissions.filter(isHostPattern));
  for (const script of Array.isArray(manifest.content_scripts) ? manifest.content_scripts : []) {
    if (script && typeof script === 'object') patterns.push(...stringList(script.matches));
  }
  const api = permissions.filter((permission) => !isHostPattern(permission));
  const out = [];
  let everything = false;
  const hosts = new Set();
  for (const pattern of patterns) {
    if (ALL_HOSTS.has(pattern)) {
      everything = true;
      continue;
    }
    const match = /^[^:]+:\/\/([^/]*)/.exec(pattern);
    if (!match) continue;
    let host = match[1].replace(/:[\d*]+$/, '');
    if (host === '*') {
      everything = true;
      continue;
    }
    host = host.replace(/^\*\./, '').toLowerCase();
    if (host) hosts.add(cap(host, 80));
  }
  if (everything) {
    out.push('Read and change everything on all websites you visit, including what you type');
  } else if (hosts.size) {
    const list = Array.from(hosts).sort();
    let where;
    if (list.length === 1) where = list[0];
    else if (list.length <= 3) where = list.slice(0, -1).join(', ') + ' and ' + list[list.length - 1];
    else where = list.slice(0, 3).join(', ') + ' and ' + (list.length - 3) + ' other ' + (list.length - 3 === 1 ? 'site' : 'sites');
    out.push('Read and change everything on ' + where + ', including what you type');
  }
  for (const [names, sentence] of PERMISSION_SENTENCES) {
    if (names.some((name) => api.indexOf(name) !== -1)) out.push(sentence);
  }
  for (const permission of api) {
    if (KNOWN_PERMISSIONS.has(permission) || QUIET_PERMISSIONS.has(permission) || /^declarativeNetRequest/.test(permission)) continue;
    const sentence = 'Use “' + cap(permission, CAP_PERMISSION) + '”';
    if (out.indexOf(sentence) === -1) out.push(sentence);
  }
  return out.slice(0, 40);
}

/**
 * Permissions Electron 45 answers with "Permission 'x' is unknown" (each one
 * was loaded and checked; the table is in README.md). Electron says so itself
 * once the extension is loaded; this list makes the same warning available in
 * the install dialog, before anything is loaded.
 */
const UNSUPPORTED_PERMISSIONS = [
  'bookmarks', 'history', 'downloads', 'cookies', 'notifications', 'windows', 'tabGroups', 'debugger', 'identity', 'webNavigation',
  'sidePanel', 'topSites', 'sessions', 'tts', 'pageCapture', 'tabCapture', 'desktopCapture', 'privacy', 'browsingData',
  'contentSettings', 'fontSettings', 'search', 'readingList', 'gcm'
];
const NO_CONTEXT_MENUS = 'It can’t add items to right-click menus.';
// chrome.webRequest works unless Nimbus has to filter the profile's requests
// with Electron's webRequest (sessions.js): Electron then never calls an
// extension's listeners.
const NO_WEB_REQUEST = 'It can’t see or block network requests in Nimbus.';
const NO_WEB_REQUEST_DNT = 'It can’t see or block network requests while “Send a ‘Do Not Track’ request” is on in Settings.';
const NO_WEB_REQUEST_RESTART = 'It can see network requests again after you restart Nimbus (“Send a ‘Do Not Track’ request” was on).';
// Chromium itself: only Manifest V2 extensions may block with webRequest.
const NO_BLOCKING_MV3 = 'It can see network requests but can’t block them: Chromium allows that only for Manifest V2 extensions.';

/** The sentence for what sessions.extensionRequests() reports, or '' when extensions see requests. */
function webRequestSentence(state) {
  if (!state || state.visible) return '';
  if (state.reason === 'dnt') return state.doNotTrack ? NO_WEB_REQUEST_DNT : NO_WEB_REQUEST_RESTART;
  return NO_WEB_REQUEST;
}
const NO_DNR = 'Its request-blocking rules aren’t applied.';

function unsupportedSentence(permission) {
  if (permission === 'contextMenus') return NO_CONTEXT_MENUS;
  return 'It uses “' + cap(permission, CAP_PERMISSION) + '”, which Nimbus doesn’t support.';
}

function popupOf(manifest) {
  const action = manifest.action || manifest.browser_action || null;
  return action && typeof action === 'object' && typeof action.default_popup === 'string' ? action.default_popup : null;
}

/**
 * Warnings that follow from the manifest alone (F4.8, second list). `covered`:
 * sentences already shown. `noWebRequest`: the sentence to show when the
 * extension wants chrome.webRequest and the profile's extensions do not get
 * it at the moment (webRequestSentence), otherwise empty.
 */
function staticWarnings(manifest, covered, noWebRequest) {
  const out = [];
  const permissions = stringList(manifest.permissions);
  const has = (name) => permissions.indexOf(name) !== -1;
  const add = (sentence) => {
    if ((covered || []).indexOf(sentence) === -1 && out.indexOf(sentence) === -1) out.push(sentence);
  };
  const hasAction = ['action', 'browser_action', 'page_action'].some((key) => manifest[key] && typeof manifest[key] === 'object');
  if (hasAction && !popupOf(manifest)) add('Its toolbar button has no popup, so it can’t be used in Nimbus.');
  if (manifest.commands && typeof manifest.commands === 'object') add('Its keyboard shortcuts aren’t available.');
  if (manifest.chrome_url_overrides) add('It can’t replace the new tab page or other Nimbus pages.');
  if (manifest.side_panel) add('Side panels aren’t available.');
  if (has('contextMenus')) add(NO_CONTEXT_MENUS);
  if (has('nativeMessaging')) add('It can’t talk to other programs.');
  if (has('webRequest') || has('webRequestBlocking')) {
    if (noWebRequest) add(noWebRequest);
    else if (has('webRequestBlocking') && Number(manifest.manifest_version) >= 3) add(NO_BLOCKING_MV3);
  }
  if (manifest.declarative_net_request || permissions.some((name) => /^declarativeNetRequest/.test(name))) add(NO_DNR);
  for (const permission of UNSUPPORTED_PERMISSIONS) {
    if (has(permission)) add(unsupportedSentence(permission));
  }
  return out;
}

/** Lines of an ExtensionLoadWarning as the user sees them (F4.8, first list). */
function electronWarningSentences(lines) {
  const out = [];
  for (const line of lines || []) {
    const match = /^Permission '([^']*)' is unknown( or URL pattern is malformed)?\.?$/.exec(line);
    let sentence = match ? unsupportedSentence(match[1]) : cap(line, CAP_MESSAGE);
    if (/^'webRequestBlocking' requires manifest version of 2 or lower\.?$/.test(line)) sentence = NO_BLOCKING_MV3;
    if (sentence && out.indexOf(sentence) === -1) out.push(sentence);
  }
  return out.slice(0, 20);
}

/** Everything the UI shows about an unpacked extension directory. */
function describe(dir, manifest) {
  const action = manifest.action || manifest.browser_action || {};
  const name = cap(localise(dir, manifest, manifest.name), CAP_NAME) || 'Extension';
  const popup = insidePath(dir, popupOf(manifest));
  const optionsValue = manifest.options_ui && typeof manifest.options_ui === 'object' && typeof manifest.options_ui.page === 'string'
    ? manifest.options_ui.page
    : manifest.options_page;
  return {
    name,
    version: cap(manifest.version, CAP_VERSION),
    description: cap(localise(dir, manifest, manifest.description), CAP_DESCRIPTION),
    title: cap(localise(dir, manifest, action && typeof action === 'object' ? action.default_title : ''), CAP_TITLE) || name,
    manifestVersion: manifest.manifest_version,
    icon: readIcon(dir, manifest),
    access: accessSentences(manifest),
    popup,
    options: insidePath(dir, optionsValue)
  };
}

/** The id Chromium gives an unpacked extension without a `key`: derived from its path. */
function idFromPath(dir) {
  const hash = crypto.createHash('sha256').update(Buffer.from(path.resolve(dir), 'utf8')).digest();
  let id = '';
  for (let i = 0; i < 16; i += 1) id += String.fromCharCode(97 + (hash[i] >> 4)) + String.fromCharCode(97 + (hash[i] & 0x0f));
  return id;
}

function keyOf(manifest) {
  if (typeof manifest.key !== 'string') return null;
  const text = manifest.key.replace(/\s+/g, '');
  if (!text || !/^[A-Za-z0-9+/]+=*$/.test(text)) return null;
  const der = Buffer.from(text, 'base64');
  return der.length >= 32 ? der : null;
}

/* ------------------------------------------------------------------------ *
 * The module
 * ------------------------------------------------------------------------ */

function create(ctx) {
  /** Runtimes that have their extension state (a Set keeps dead ones out of reach of the GC only until removal). */
  const attached = new Set();
  /** token -> pending install */
  const tokens = new Map();
  /** absolute path -> lines of the last ExtensionLoadWarning for it */
  const warningsByPath = new Map();

  function normalise(raw) {
    const items = [];
    const seen = new Set();
    const list = raw && typeof raw === 'object' && Array.isArray(raw.items) ? raw.items : [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object' || items.length >= MAX_ITEMS) continue;
      if (typeof entry.id !== 'string' || !ID_PATTERN.test(entry.id) || seen.has(entry.id)) continue;
      const item = {
        id: entry.id,
        source: entry.source,
        enabled: entry.enabled !== false,
        pinned: entry.pinned === true,
        addedAt: Number.isFinite(entry.addedAt) ? entry.addedAt : Date.now(),
        name: cap(entry.name, CAP_NAME) || 'Extension',
        version: cap(entry.version, CAP_VERSION)
      };
      if (entry.source === 'folder') {
        if (typeof entry.path !== 'string' || !path.isAbsolute(entry.path)) continue;
        item.path = entry.path;
      } else if (entry.source === 'zip' || entry.source === 'crx') {
        if (typeof entry.dir !== 'string' || !DIR_PATTERN.test(entry.dir)) continue;
        item.dir = entry.dir;
      } else {
        continue;
      }
      seen.add(item.id);
      items.push(item);
    }
    return { version: 1, items };
  }

  function serialise(data) {
    return {
      version: 1,
      items: data.items.map((item) => {
        const out = { id: item.id, source: item.source };
        if (item.source === 'folder') out.path = item.path;
        else out.dir = item.dir;
        out.enabled = item.enabled;
        out.pinned = item.pinned;
        out.addedAt = item.addedAt;
        out.name = item.name;
        out.version = item.version;
        return out;
      })
    };
  }

  /** Remove what an interrupted or cancelled install left behind. */
  function sweepStaging(runtime) {
    const root = path.join(runtime.dir, EXTENSIONS_DIR);
    let names = [];
    try {
      names = fs.readdirSync(root);
    } catch (err) {
      return;
    }
    for (const name of names) {
      if (name.indexOf(STAGING_PREFIX) !== 0) continue;
      try {
        fs.rmSync(path.join(root, name), { recursive: true, force: true });
      } catch (err) {
        // Tried again at the next start.
      }
    }
  }

  /** Give a profile runtime its extension state. Called once, when the runtime is created. */
  function attach(runtime) {
    const file = new JsonFile(runtime.dir, 'extensions', () => ({ version: 1, items: [] }), (raw) => normalise(raw));
    file.serialise = serialise;
    runtime.extensions = {
      file,
      /** id -> { status, error, lines, ext, meta } */
      live: new Map(),
      queue: Promise.resolve(),
      emitTimer: null,
      flushSync: () => file.flushSync(),
      kill: () => file.kill(),
      settled: () => file.settled()
    };
    attached.add(runtime);
    sweepStaging(runtime);
  }

  function itemsOf(runtime) {
    return runtime.extensions.file.data.items;
  }

  function findItem(runtime, id) {
    return typeof id === 'string' && ID_PATTERN.test(id) ? itemsOf(runtime).find((item) => item.id === id) || null : null;
  }

  function absPathOf(runtime, item) {
    if (item.source === 'folder') return path.resolve(item.path);
    return path.join(runtime.dir, item.dir.split('/').join(path.sep));
  }

  function liveOf(runtime, item) {
    let state = runtime.extensions.live.get(item.id);
    if (!state) {
      state = { status: item.enabled ? 'error' : 'disabled', error: item.enabled ? 'This extension has not been loaded yet.' : null, lines: [], ext: null, meta: undefined, pending: item.enabled };
      runtime.extensions.live.set(item.id, state);
    }
    return state;
  }

  /** What the manifest on disk says (cached until the next load). */
  function metaOf(runtime, item) {
    const state = liveOf(runtime, item);
    if (state.meta !== undefined) return state.meta;
    const dir = absPathOf(runtime, item);
    try {
      const manifest = readManifest(dir);
      state.meta = Object.assign(describe(dir, manifest), { manifest });
    } catch (err) {
      state.meta = null;
    }
    return state.meta;
  }

  /** Run `fn` after everything queued before it for this profile. */
  function enqueue(runtime, fn) {
    const run = runtime.extensions.queue.then(fn, fn);
    runtime.extensions.queue = run.catch(() => {});
    return run;
  }

  /* ---- views ---------------------------------------------------------- */

  /** Why the profile's extensions get no chrome.webRequest events right now ('' when they do). */
  function noWebRequest(runtime) {
    if (!runtime.hasSession() || !ctx.sessions) return '';
    return webRequestSentence(ctx.sessions.extensionRequests(runtime.session()));
  }

  function warningsFor(runtime, state, meta) {
    const unseen = noWebRequest(runtime);
    // "Can see but not block" would contradict "can't see" on the same card.
    const fromElectron = electronWarningSentences(state.lines).filter((sentence) => !(unseen && sentence === NO_BLOCKING_MV3));
    return fromElectron.concat(meta ? staticWarnings(meta.manifest, fromElectron, unseen) : []);
  }

  function pageInfo(runtime, item) {
    const state = liveOf(runtime, item);
    const meta = metaOf(runtime, item);
    const loaded = state.status === 'loaded';
    return {
      id: item.id,
      name: meta ? meta.name : item.name,
      version: meta ? meta.version : item.version,
      description: meta ? meta.description : '',
      manifestVersion: meta ? meta.manifestVersion : 0,
      source: item.source,
      location: item.source === 'folder' ? item.path : '',
      enabled: item.enabled,
      pinned: item.pinned,
      status: !item.enabled ? 'disabled' : state.pending ? 'loading' : state.status,
      error: item.enabled && state.status === 'error' && !state.pending ? state.error : null,
      warnings: warningsFor(runtime, state, meta),
      access: meta ? meta.access : [],
      icon: meta ? meta.icon : null,
      hasPopup: !!(meta && meta.popup),
      hasOptions: loaded && !!(meta && meta.options)
    };
  }

  function pageList(runtime) {
    return itemsOf(runtime).map((item) => pageInfo(runtime, item));
  }

  function toolbarList(runtime) {
    const out = [];
    for (const item of itemsOf(runtime)) {
      const state = liveOf(runtime, item);
      if (!item.enabled || state.status !== 'loaded' || !state.ext) continue;
      const meta = metaOf(runtime, item);
      out.push({
        id: item.id,
        name: meta ? meta.name : item.name,
        title: meta ? meta.title : item.name,
        icon: meta ? meta.icon : null,
        pinned: item.pinned && !!(meta && meta.popup),
        popupUrl: meta && meta.popup ? state.ext.url + meta.popup : null
      });
    }
    return out;
  }

  /** Tell every window and Extensions page of the profile (coalesced). */
  function emit(runtime) {
    const state = runtime.extensions;
    if (state.emitTimer) return;
    state.emitTimer = setTimeout(() => {
      state.emitTimer = null;
      if (runtime.dead) return;
      const toolbar = toolbarList(runtime);
      for (const record of ctx.windows.all()) {
        if (record.profileId === runtime.id) ctx.windows.send(record, 'nimbus:extensions:changed', record.isPrivate ? [] : toolbar);
      }
      const pages = ctx.ipc.internalGuests().filter((guest) => guest.record.profileId === runtime.id &&
        guest.url.slice(0, PAGE_PREFIX.length).toLowerCase() === PAGE_PREFIX);
      if (!pages.length) return;
      const list = pageList(runtime);
      for (const guest of pages) {
        try {
          if (!guest.wc.isDestroyed()) guest.wc.send('nimbus:extensions:changed', list);
        } catch (err) {
          // The tab went away.
        }
      }
    }, 0);
  }

  /* ---- load / unload --------------------------------------------------- */

  /**
   * Chromium reports load warnings as a process warning (main.js hands every
   * 'ExtensionLoadWarning' here and prints none of them).
   */
  function noteWarning(message) {
    const text = String(message || '');
    const match = /^Warnings loading extension at (.*):\s*$/m.exec(text.split('\n')[0] || '');
    if (!match) return;
    const where = path.resolve(match[1]);
    const lines = text.split('\n').slice(1).map((line) => line.trim()).filter(Boolean);
    warningsByPath.set(where, lines);
    for (const runtime of attached) {
      if (runtime.dead) continue;
      for (const item of itemsOf(runtime)) {
        if (!samePath(absPathOf(runtime, item), where)) continue;
        liveOf(runtime, item).lines = lines;
        emit(runtime);
      }
    }
  }

  function loaderMessage(err, dir) {
    let text = firstLine(err && err.message ? err.message : err, 1000);
    // "Loading extension at <path> failed with: <reason>": the reason is the message.
    const prefix = 'Loading extension at ' + dir + ' failed with: ';
    if (text.indexOf(prefix) === 0) text = text.slice(prefix.length);
    return cap(text, CAP_MESSAGE) || 'The extension could not be loaded.';
  }

  /** Load one item into the profile's session and record the outcome on its live state. */
  async function loadItem(runtime, item) {
    const state = liveOf(runtime, item);
    const dir = absPathOf(runtime, item);
    state.meta = undefined;
    state.ext = null;
    state.lines = [];
    warningsByPath.delete(dir);
    if (!isDirectory(dir)) {
      state.pending = false;
      state.status = 'error';
      state.error = item.source === 'folder' ? 'The folder ' + cap(item.path, 200) + ' no longer exists.' : 'The installed files of this extension are missing.';
      return state;
    }
    let ext;
    try {
      ext = await runtime.session().extensions.loadExtension(dir, { allowFileAccess: false });
    } catch (err) {
      state.pending = false;
      state.status = 'error';
      state.error = loaderMessage(err, dir);
      return state;
    }
    if (ext.id !== item.id && ID_PATTERN.test(ext.id)) {
      // A folder without a `key` takes its id from its path.
      runtime.extensions.live.delete(item.id);
      const clash = itemsOf(runtime).find((other) => other !== item && other.id === ext.id);
      if (clash) itemsOf(runtime).splice(itemsOf(runtime).indexOf(clash), 1);
      item.id = ext.id;
      runtime.extensions.live.set(item.id, state);
    }
    state.pending = false;
    state.status = 'loaded';
    state.error = null;
    state.ext = ext;
    state.lines = warningsByPath.get(dir) || [];
    const meta = metaOf(runtime, item);
    const name = meta ? meta.name : cap(ext.name, CAP_NAME);
    const version = meta ? meta.version : cap(ext.version, CAP_VERSION);
    if (name !== item.name || version !== item.version) {
      item.name = name || item.name;
      item.version = version || item.version;
    }
    runtime.extensions.file.save();
    return state;
  }

  /** Unload one extension and wait until Chromium says it is gone. */
  async function unloadId(runtime, id) {
    if (!runtime.hasSession()) return false;
    const extensions = runtime.session().extensions;
    if (!extensions.getExtension(id)) return false;
    await new Promise((resolve) => {
      let timer = null;
      const finish = () => {
        clearTimeout(timer);
        extensions.removeListener('extension-unloaded', onUnloaded);
        resolve();
      };
      const onUnloaded = (event, extension) => {
        if (extension && extension.id === id) finish();
      };
      timer = setTimeout(finish, UNLOAD_TIMEOUT_MS);
      extensions.on('extension-unloaded', onUnloaded);
      try {
        extensions.removeExtension(id);
      } catch (err) {
        finish();
      }
    });
    return true;
  }

  async function unloadItem(runtime, item) {
    const state = liveOf(runtime, item);
    const was = await unloadId(runtime, item.id);
    state.ext = null;
    return was;
  }

  /** Load every enabled extension that is not loaded (start-up, after a clone). */
  function loadAll(runtime) {
    if (!runtime || runtime.dead || !runtime.extensions) return Promise.resolve();
    return enqueue(runtime, async () => {
      for (const item of itemsOf(runtime).slice()) {
        if (runtime.dead) return;
        const state = liveOf(runtime, item);
        if (!item.enabled) {
          state.status = 'disabled';
          state.pending = false;
          continue;
        }
        if (state.status === 'loaded' && state.ext && runtime.session().extensions.getExtension(item.id)) continue;
        await loadItem(runtime, item);
      }
      emit(runtime);
    });
  }

  /** Unload everything (before a clone copies the partition, before a profile is deleted). */
  function unloadAll(runtime) {
    if (!runtime || !runtime.extensions) return Promise.resolve();
    return enqueue(runtime, async () => {
      let any = false;
      for (const item of itemsOf(runtime)) {
        const state = liveOf(runtime, item);
        if (await unloadItem(runtime, item)) any = true;
        if (item.enabled) {
          state.status = 'error';
          state.error = 'This extension is not loaded at the moment.';
          state.pending = true;
        }
      }
      if (any) await sleep(RELOAD_SETTLE_MS);
      if (!runtime.dead) emit(runtime);
    });
  }

  /**
   * Called when the profile's session is first used in a run. Resolves when
   * the extensions are loaded or after three seconds, whichever is first, so
   * a slow or broken extension never keeps a window from opening.
   */
  function start(runtime) {
    const done = loadAll(runtime).catch(() => {});
    return Promise.race([done, sleep(READY_TIMEOUT_MS)]);
  }

  /* ---- rules for tabs and popups --------------------------------------- */

  function extensionIdOf(url) {
    const match = /^chrome-extension:\/\/([a-p]{32})(?:[/?#]|$)/i.exec(typeof url === 'string' ? url.trim() : '');
    return match ? match[1].toLowerCase() : null;
  }

  function isExtensionUrl(url) {
    return typeof url === 'string' && /^chrome-extension:/i.test(url.trim());
  }

  /** May a tab or popup of this window show this chrome-extension: URL? */
  function allowsGuestUrl(record, url) {
    if (!record || record.isPrivate) return false;
    const id = extensionIdOf(url);
    if (!id) return false;
    const runtime = ctx.profiles.of(record);
    if (!runtime || !runtime.extensions) return false;
    const item = findItem(runtime, id);
    if (!item || !item.enabled) return false;
    const state = runtime.extensions.live.get(id);
    return !!state && state.status === 'loaded' && !!state.ext;
  }

  /* ---- pick and install ------------------------------------------------- */

  function dropToken(token) {
    const entry = tokens.get(token);
    if (!entry) return;
    tokens.delete(token);
    clearTimeout(entry.timer);
    if (entry.staging) fs.promises.rm(entry.staging, { recursive: true, force: true }).catch(() => {});
  }

  function runtimeOf(caller) {
    const runtime = ctx.profiles.of(caller.record);
    if (!runtime || !runtime.extensions) throw new Error('nimbus: this window has no profile');
    return runtime;
  }

  function summaryOf(runtime, dir, manifest, source, existing) {
    const info = describe(dir, manifest);
    return {
      name: info.name,
      version: info.version,
      description: info.description,
      icon: info.icon,
      access: info.access,
      warnings: staticWarnings(manifest, [], noWebRequest(runtime)),
      source,
      replaces: existing ? { name: existing.name, version: existing.version } : null
    };
  }

  async function pick(caller, kind) {
    if (kind !== 'folder' && kind !== 'file') return { ok: false, error: 'bad-kind' };
    const runtime = runtimeOf(caller);
    const win = caller.record.win;
    if (!win || win.isDestroyed()) return { ok: false, error: 'cancelled' };
    const result = await dialog.showOpenDialog(win, kind === 'folder'
      ? { title: 'Load an extension folder', buttonLabel: 'Select folder', properties: ['openDirectory'] }
      : { title: 'Install an extension from a file', buttonLabel: 'Open', properties: ['openFile'], filters: [{ name: 'Extension packages', extensions: ['zip', 'crx'] }] });
    if (!result || result.canceled || !Array.isArray(result.filePaths) || !result.filePaths.length) return { ok: false, error: 'cancelled' };
    if (runtime.dead) return { ok: false, error: 'cancelled' };
    const chosen = path.resolve(String(result.filePaths[0]));

    const token = crypto.randomBytes(16).toString('hex');
    const entry = { ownerId: caller.sender.id, profileId: runtime.id, kind, source: 'folder', dir: null, staging: null, manifest: null, keyDer: null, predictedId: null, timer: null };

    try {
      if (kind === 'folder') {
        if (!isDirectory(chosen)) return { ok: false, error: 'no-manifest' };
        if (itemsOf(runtime).some((item) => item.source === 'folder' && samePath(item.path, chosen))) return { ok: false, error: 'already-added' };
        entry.dir = chosen;
        entry.manifest = readManifest(chosen);
      } else {
        let buffer;
        try {
          const stat = await fs.promises.stat(chosen);
          if (!stat.isFile()) return { ok: false, error: 'read-failed' };
          if (stat.size > unzip.DEFAULT_LIMITS.archiveBytes + 1024 * 1024) return { ok: false, error: 'too-large' };
          buffer = await fs.promises.readFile(chosen);
        } catch (err) {
          return { ok: false, error: 'read-failed' };
        }
        let zip = buffer;
        if (crx.isCrx(buffer)) {
          const parsed = crx.parse(buffer);
          zip = parsed.zip;
          entry.keyDer = parsed.publicKey;
          entry.source = 'crx';
        } else {
          entry.source = 'zip';
        }
        // Checked before anything is written; only then does a directory appear.
        unzip.plan(zip);
        entry.staging = path.join(runtime.dir, EXTENSIONS_DIR, STAGING_PREFIX + token);
        await unzip.extract(zip, entry.staging);
        entry.dir = unzip.findRoot(entry.staging);
        if (!entry.dir) throw coded('no-manifest');
        entry.manifest = readManifest(entry.dir);
      }
    } catch (err) {
      if (entry.staging) await fs.promises.rm(entry.staging, { recursive: true, force: true }).catch(() => {});
      const code = err && typeof err.code === 'string' ? err.code : '';
      const known = ['no-manifest', 'manifest-invalid', 'unsupported-type', 'not-crx', 'unsupported-zip', 'unsafe-zip', 'too-large'];
      return { ok: false, error: known.indexOf(code) !== -1 ? code : 'read-failed' };
    }

    const manifestKey = keyOf(entry.manifest);
    if (manifestKey) entry.keyDer = manifestKey;
    entry.predictedId = entry.keyDer ? crx.idFromPublicKey(entry.keyDer) : kind === 'folder' ? idFromPath(entry.dir) : null;
    const existing = entry.predictedId ? findItem(runtime, entry.predictedId) : null;
    if (!existing && itemsOf(runtime).length >= MAX_ITEMS) {
      if (entry.staging) await fs.promises.rm(entry.staging, { recursive: true, force: true }).catch(() => {});
      return { ok: false, error: 'limit' };
    }
    entry.timer = setTimeout(() => dropToken(token), TOKEN_TTL_MS);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
    tokens.set(token, entry);
    return { ok: true, token, summary: summaryOf(runtime, entry.dir, entry.manifest, entry.source, existing) };
  }

  /** The pending install a token stands for, if it belongs to this caller. Single use. */
  function takeToken(caller, token) {
    if (typeof token !== 'string' || !/^[0-9a-f]{32}$/.test(token)) return null;
    const entry = tokens.get(token);
    if (!entry) return null;
    if (entry.ownerId !== caller.sender.id || entry.profileId !== caller.record.profileId) return null;
    tokens.delete(token);
    clearTimeout(entry.timer);
    return entry;
  }

  function cancel(caller, token) {
    const entry = takeToken(caller, token);
    if (entry && entry.staging) fs.promises.rm(entry.staging, { recursive: true, force: true }).catch(() => {});
    return { ok: true };
  }

  function freshDirKey(runtime) {
    for (;;) {
      const key = crypto.randomBytes(4).toString('hex');
      if (!fs.existsSync(path.join(runtime.dir, EXTENSIONS_DIR, key))) return key;
    }
  }

  /** Delete an installed copy. Only ever a directory `extensions/<8 hex>` inside the profile. */
  async function removeInstalledDir(runtime, relDir) {
    if (typeof relDir !== 'string' || !DIR_PATTERN.test(relDir)) return;
    await fs.promises.rm(path.join(runtime.dir, relDir.split('/').join(path.sep)), { recursive: true, force: true }).catch(() => {});
  }

  function install(caller, token) {
    const entry = takeToken(caller, token);
    if (!entry) return Promise.resolve({ ok: false, error: 'expired' });
    const runtime = runtimeOf(caller);
    const discard = () => (entry.staging ? fs.promises.rm(entry.staging, { recursive: true, force: true }).catch(() => {}) : Promise.resolve());

    return enqueue(runtime, async () => {
      if (runtime.dead) {
        await discard();
        return { ok: false, error: 'expired' };
      }
      let dir = entry.dir;
      let relDir = null;
      if (entry.kind === 'file') {
        try {
          // An installed copy always has a `key`, so its id (and with it its
          // stored settings) survives when the profile is cloned.
          const manifest = entry.manifest;
          if (!keyOf(manifest)) {
            let der = entry.keyDer;
            if (!der) {
              der = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' });
            }
            manifest.key = der.toString('base64');
            entry.keyDer = der;
            await fs.promises.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), { encoding: 'utf8', mode: 0o644 });
          }
          entry.predictedId = crx.idFromPublicKey(entry.keyDer);
          // Chromium refuses unpacked extensions that carry its own metadata folder.
          await fs.promises.rm(path.join(dir, '_metadata'), { recursive: true, force: true });
          relDir = EXTENSIONS_DIR + '/' + freshDirKey(runtime);
          const target = path.join(runtime.dir, relDir.split('/').join(path.sep));
          await fs.promises.rename(dir, target);
          await discard();
          dir = target;
        } catch (err) {
          await discard();
          if (relDir) await removeInstalledDir(runtime, relDir);
          return { ok: false, error: 'load-failed', message: 'The files could not be written.' };
        }
      }

      const existing = entry.predictedId ? findItem(runtime, entry.predictedId) : null;
      if (!existing && itemsOf(runtime).length >= MAX_ITEMS) {
        if (relDir) await removeInstalledDir(runtime, relDir);
        return { ok: false, error: 'limit' };
      }
      if (existing && (await unloadItem(runtime, existing))) {
        emit(runtime);
        await sleep(RELOAD_SETTLE_MS);
      }

      warningsByPath.delete(dir);
      let ext;
      try {
        ext = await runtime.session().extensions.loadExtension(dir, { allowFileAccess: false });
      } catch (err) {
        if (relDir) await removeInstalledDir(runtime, relDir);
        // The copy that was there before keeps working.
        if (existing && existing.enabled) await loadItem(runtime, existing);
        emit(runtime);
        return { ok: false, error: 'load-failed', message: loaderMessage(err, dir) };
      }

      const items = itemsOf(runtime);
      const replaced = existing || items.find((item) => item.id === ext.id) || null;
      if (replaced && replaced !== existing) await unloadItem(runtime, replaced).catch(() => {});
      const info = describe(dir, entry.manifest);
      const item = {
        id: ext.id,
        source: entry.source,
        enabled: true,
        pinned: replaced ? replaced.pinned : !!info.popup && items.filter((other) => other.pinned).length < AUTO_PIN_LIMIT,
        addedAt: replaced ? replaced.addedAt : Date.now(),
        name: info.name,
        version: info.version
      };
      if (entry.source === 'folder') item.path = dir;
      else item.dir = relDir;
      if (!info.popup) item.pinned = false;

      if (replaced) {
        runtime.extensions.live.delete(replaced.id);
        items[items.indexOf(replaced)] = item;
        if (replaced.source !== 'folder' && replaced.dir !== relDir) await removeInstalledDir(runtime, replaced.dir);
      } else {
        items.push(item);
      }
      const state = liveOf(runtime, item);
      state.pending = false;
      state.status = 'loaded';
      state.error = null;
      state.ext = ext;
      state.meta = undefined;
      state.lines = warningsByPath.get(dir) || [];
      runtime.extensions.file.save();
      emit(runtime);
      return { ok: true, extension: pageInfo(runtime, item), updated: !!replaced };
    });
  }

  /* ---- manage ----------------------------------------------------------- */

  function setEnabled(caller, id, on) {
    const runtime = runtimeOf(caller);
    if (!findItem(runtime, id)) return Promise.resolve({ ok: false, error: 'not-found' });
    return enqueue(runtime, async () => {
      const item = findItem(runtime, id);
      if (!item) return { ok: false, error: 'not-found' };
      const state = liveOf(runtime, item);
      if (on === true) {
        item.enabled = true;
        if (!(state.status === 'loaded' && state.ext)) await loadItem(runtime, item);
      } else {
        item.enabled = false;
        await unloadItem(runtime, item);
        state.status = 'disabled';
        state.error = null;
        state.pending = false;
        state.lines = [];
      }
      runtime.extensions.file.save();
      emit(runtime);
      return { ok: true, extension: pageInfo(runtime, findItem(runtime, item.id) || item) };
    });
  }

  function setPinned(caller, id, pinned) {
    const runtime = runtimeOf(caller);
    const item = findItem(runtime, id);
    if (!item) return { ok: false, error: 'not-found' };
    const meta = metaOf(runtime, item);
    if (pinned === true && !(meta && meta.popup)) return { ok: false, error: 'no-popup' };
    if (item.pinned !== (pinned === true)) {
      item.pinned = pinned === true;
      runtime.extensions.file.save();
      emit(runtime);
    }
    return { ok: true };
  }

  function reload(caller, id) {
    const runtime = runtimeOf(caller);
    const found = findItem(runtime, id);
    if (!found) return Promise.resolve({ ok: false, error: 'not-found' });
    if (!found.enabled) return Promise.resolve({ ok: false, error: 'disabled' });
    return enqueue(runtime, async () => {
      const item = findItem(runtime, id);
      if (!item) return { ok: false, error: 'not-found' };
      if (!item.enabled) return { ok: false, error: 'disabled' };
      const wasLoaded = await unloadItem(runtime, item);
      // Windows drop the toolbar button and close an open popup meanwhile.
      emit(runtime);
      if (wasLoaded) await sleep(RELOAD_SETTLE_MS);
      await loadItem(runtime, item);
      emit(runtime);
      return { ok: true, extension: pageInfo(runtime, item) };
    });
  }

  /**
   * Empty a loaded extension's chrome.storage. Chromium keeps those databases
   * open (and cached) for as long as it runs, so deleting their files is not
   * enough when the same extension is added again before a restart. The only
   * way in is the extension's own API: a hidden page of the extension (its
   * manifest, which every extension has) is asked to clear the areas, then
   * destroyed. Best effort, three seconds at most.
   */
  async function clearExtensionStorage(runtime, state) {
    if (!state.ext || !runtime.hasSession()) return;
    let win = null;
    try {
      win = new BrowserWindow({
        show: false,
        width: 200,
        height: 200,
        webPreferences: { session: runtime.session(), sandbox: true, contextIsolation: true, nodeIntegration: false }
      });
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      const work = win.loadURL(state.ext.url + 'manifest.json').then(() => win.webContents.executeJavaScript(
        '(async function () { var s = (typeof chrome === "object" && chrome.storage) || {}; var done = [];' +
        'for (var area of ["local", "sync", "session"]) { if (s[area] && s[area].clear) { await s[area].clear(); done.push(area); } } return done; })()'));
      await Promise.race([work, sleep(3000)]);
    } catch (err) {
      // No storage permission, or the page would not load: the files are deleted below all the same.
    }
    try {
      if (win && !win.isDestroyed()) win.destroy();
    } catch (err) {
      // Already gone.
    }
  }

  function remove(caller, id) {
    const runtime = runtimeOf(caller);
    if (!findItem(runtime, id)) return Promise.resolve({ ok: false, error: 'not-found' });
    return enqueue(runtime, async () => {
      const item = findItem(runtime, id);
      if (!item) return { ok: false, error: 'not-found' };
      await clearExtensionStorage(runtime, liveOf(runtime, item));
      await unloadItem(runtime, item);
      const items = itemsOf(runtime);
      items.splice(items.indexOf(item), 1);
      runtime.extensions.live.delete(item.id);
      runtime.extensions.file.save();
      if (item.source !== 'folder') await removeInstalledDir(runtime, item.dir);
      if (runtime.hasSession()) {
        const ses = runtime.session();
        // What its pages stored (localStorage, IndexedDB, caches, service worker) …
        await ses.clearStorageData({ origin: 'chrome-extension://' + item.id }).catch(() => {});
        // … and chrome.storage, which Chromium keeps per extension id in the
        // partition and which clearStorageData does not touch. The extension is
        // unloaded, so nothing has these databases open.
        const partition = ses.storagePath;
        if (partition && ID_PATTERN.test(item.id)) {
          for (const area of EXTENSION_STORAGE_DIRS) {
            await fs.promises.rm(path.join(partition, area, item.id), { recursive: true, force: true }).catch(() => {});
          }
        }
      }
      emit(runtime);
      return { ok: true };
    });
  }

  function openOptions(caller, id) {
    const runtime = runtimeOf(caller);
    const item = findItem(runtime, id);
    if (!item) return { ok: false, error: 'not-found' };
    const state = liveOf(runtime, item);
    const meta = metaOf(runtime, item);
    if (!item.enabled || state.status !== 'loaded' || !state.ext || !meta || !meta.options) return { ok: false, error: 'no-options' };
    const url = state.ext.url + meta.options;
    // Extensions do not run in private windows: the page opens in a normal one.
    if (caller.record.isPrivate) ctx.windows.openUrls([url], runtime.id);
    else ctx.windows.openTab(caller.record, url, false);
    return { ok: true };
  }

  async function showFolder(caller, id) {
    const runtime = runtimeOf(caller);
    const item = findItem(runtime, id);
    if (!item) return false;
    const dir = absPathOf(runtime, item);
    if (!isDirectory(dir)) return false;
    const problem = await shell.openPath(dir);
    return !problem;
  }

  function listToolbar(caller) {
    if (caller.record.isPrivate) return [];
    return toolbarList(runtimeOf(caller));
  }

  function listPage(caller) {
    return pageList(runtimeOf(caller));
  }

  /** A profile is gone: forget its pending installs. */
  function forget(runtime) {
    attached.delete(runtime);
    for (const [token, entry] of tokens) {
      if (entry.profileId === runtime.id) dropToken(token);
    }
  }

  /** Something the cards show changed outside this module (whether extensions see requests). */
  function refresh(runtime) {
    if (runtime && !runtime.dead && runtime.extensions) emit(runtime);
  }

  return {
    attach,
    start,
    refresh,
    loadAll,
    unloadAll,
    forget,
    noteWarning,
    allowsGuestUrl,
    isExtensionUrl,
    extensionIdOf,
    listToolbar,
    listPage,
    pick,
    install,
    cancel,
    setEnabled,
    setPinned,
    reload,
    remove,
    openOptions,
    showFolder
  };
}

module.exports = {
  create,
  // Pure helpers, exported for the plain-Node checks.
  readManifest,
  stripLineComments,
  accessSentences,
  staticWarnings,
  webRequestSentence,
  electronWarningSentences,
  describe,
  idFromPath,
  insidePath,
  MAX_ITEMS
};
