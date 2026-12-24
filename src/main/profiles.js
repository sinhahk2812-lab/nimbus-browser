'use strict';

/**
 * Profiles: the registry (<userData>/profiles.json), the one-time migration
 * of a pre-profiles data directory, start-up house-keeping, and the
 * per-profile runtime objects (store, partition, session).
 *
 * The part above create() is pure Node (no Electron import), so the registry
 * and the migration can be exercised from plain `node`.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createStore, defaultSettings, ACCENTS } = require('./store');

const REGISTRY_FILE = 'profiles.json';
const PROFILES_DIR = 'profiles';
const PARTITIONS_DIR = 'Partitions';
const DEFAULT_ID = 'default';
const DEFAULT_NAME = 'Personal';
const ID_PATTERN = /^p[0-9a-f]{8}$/;
const CLONE_DIR_PATTERN = /^\.clone-/;
const IMPORT_DIR_PATTERN = /^\.chrome-import-/;
const MAX_PROFILES = 24;
const MAX_NAME = 32;
const CLOSE_TIMEOUT_MS = 5000;

// C0 and C1 controls, line and paragraph separators.
const CONTROL_CHARS = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]');

const GLYPHS = ['initial', 'profile', 'home', 'briefcase', 'heart', 'star', 'globe', 'code', 'moon', 'sun', 'bell', 'shield'];

/** The collections that existed in the user-data root before profiles. */
const COLLECTIONS = ['settings', 'bookmarks', 'history', 'downloads', 'shortcuts', 'session', 'permissions'];

function isValidId(id) {
  return id === DEFAULT_ID || (typeof id === 'string' && ID_PATTERN.test(id));
}

function partitionFor(id) {
  return id === DEFAULT_ID ? 'persist:nimbus' : 'persist:nimbus-' + id;
}

/** Directory name of a profile's Chromium data inside <userData>/Partitions. */
function partitionDirName(id) {
  return partitionFor(id).slice('persist:'.length);
}

function profileDir(userData, id) {
  return path.join(userData, PROFILES_DIR, id);
}

function partitionDir(userData, id) {
  return path.join(userData, PARTITIONS_DIR, partitionDirName(id));
}

/**
 * Validate a profile name.
 * @returns {{ok: true, name: string}|{ok: false, error: 'name-empty'|'invalid'}}
 */
function cleanName(value) {
  if (typeof value !== 'string') return { ok: false, error: 'invalid' };
  const name = value.trim();
  if (!name) return { ok: false, error: 'name-empty' };
  if (name.length > MAX_NAME || CONTROL_CHARS.test(name)) return { ok: false, error: 'invalid' };
  return { ok: true, name };
}

function nameKey(name) {
  return String(name).trim().toLocaleLowerCase();
}

function nameTaken(profiles, name, exceptId) {
  const key = nameKey(name);
  return profiles.some((profile) => profile.id !== exceptId && nameKey(profile.name) === key);
}

/** The first accent no profile uses yet, else `fallback`. */
function firstFreeAccent(profiles, fallback) {
  const used = new Set(profiles.map((profile) => profile.accent));
  return ACCENTS.find((accent) => !used.has(accent)) || fallback || ACCENTS[0];
}

function newProfileId(profiles) {
  for (;;) {
    const id = 'p' + crypto.randomBytes(4).toString('hex');
    if (!profiles.some((profile) => profile.id === id)) return id;
  }
}

/* ------------------------------------------------------------------------ *
 * Registry file
 * ------------------------------------------------------------------------ */

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Bring parsed JSON into the registry shape; null when it is unusable. */
function normaliseRegistry(raw) {
  if (!isPlainObject(raw) || !Array.isArray(raw.profiles)) return null;
  const profiles = [];
  for (const item of raw.profiles) {
    if (!isPlainObject(item) || !isValidId(item.id) || profiles.some((profile) => profile.id === item.id)) continue;
    if (profiles.length >= MAX_PROFILES) break;
    const cleaned = cleanName(item.name);
    let name = cleaned.ok ? cleaned.name : '';
    if (!name || nameTaken(profiles, name, null)) name = uniqueFallbackName(profiles, item.id);
    profiles.push({
      id: item.id,
      name,
      accent: ACCENTS.indexOf(item.accent) !== -1 ? item.accent : ACCENTS[0],
      glyph: GLYPHS.indexOf(item.glyph) !== -1 ? item.glyph : GLYPHS[0],
      createdAt: Number.isFinite(item.createdAt) ? item.createdAt : Date.now()
    });
  }
  if (!profiles.length) return null;
  const pendingDeletes = Array.isArray(raw.pendingDeletes)
    ? raw.pendingDeletes.filter((name) => typeof name === 'string' && isPartitionDirName(name))
    : [];
  return {
    version: 1,
    profiles,
    lastUsedId: profiles.some((profile) => profile.id === raw.lastUsedId) ? raw.lastUsedId : profiles[0].id,
    askAtStartup: raw.askAtStartup === true,
    pendingDeletes: Array.from(new Set(pendingDeletes))
  };
}

function isPartitionDirName(name) {
  return name === 'nimbus' || /^nimbus-p[0-9a-f]{8}$/.test(name);
}

function uniqueFallbackName(profiles, id) {
  if (id === DEFAULT_ID && !nameTaken(profiles, DEFAULT_NAME, null)) return DEFAULT_NAME;
  for (let n = profiles.length + 1; ; n += 1) {
    const name = 'Profile ' + n;
    if (!nameTaken(profiles, name, null)) return name;
  }
}

/** @returns {{state: 'missing'|'ok'|'corrupt', registry: object|null}} */
function readRegistry(userData) {
  let text;
  try {
    text = fs.readFileSync(path.join(userData, REGISTRY_FILE), 'utf8');
  } catch (err) {
    return { state: err && err.code === 'ENOENT' ? 'missing' : 'corrupt', registry: null };
  }
  let registry = null;
  try {
    registry = normaliseRegistry(JSON.parse(text));
  } catch (err) {
    registry = null;
  }
  return registry ? { state: 'ok', registry } : { state: 'corrupt', registry: null };
}

/** Synchronous, atomic and durable: tmp file, fsync, rename. */
function writeRegistry(userData, registry) {
  const file = path.join(userData, REGISTRY_FILE);
  const tmp = file + '.tmp';
  fs.mkdirSync(userData, { recursive: true });
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(registry, null, 2), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function readAccent(dir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
    if (isPlainObject(raw) && ACCENTS.indexOf(raw.accent) !== -1) return raw.accent;
  } catch (err) {
    // No settings yet, or unreadable: the default accent applies.
  }
  return ACCENTS[0];
}

function listDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (err) {
    return [];
  }
}

function removeTree(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true });
    return true;
  } catch (err) {
    return false;
  }
}

/** One registry entry per profile directory found on disk (nothing is orphaned). */
function rebuildRegistry(userData) {
  const root = path.join(userData, PROFILES_DIR);
  const found = listDirs(root).filter(isValidId).map((id) => {
    let mtime = 0;
    try {
      mtime = fs.statSync(path.join(root, id)).mtimeMs;
    } catch (err) {
      mtime = 0;
    }
    return { id, mtime };
  });
  if (!found.length) return null;
  // 'default' first, the others in the order their directories were last changed.
  found.sort((a, b) => (a.id === DEFAULT_ID ? -1 : b.id === DEFAULT_ID ? 1 : a.mtime - b.mtime));
  const profiles = [];
  for (const item of found.slice(0, MAX_PROFILES)) {
    profiles.push({
      id: item.id,
      name: uniqueFallbackName(profiles, item.id),
      accent: readAccent(path.join(root, item.id)),
      glyph: GLYPHS[0],
      createdAt: Math.round(item.mtime) || Date.now()
    });
  }
  return { version: 1, profiles, lastUsedId: profiles[0].id, askAtStartup: false, pendingDeletes: [] };
}

/** Steps 2 and 3 of the migration: move the root collections into profiles/default. */
function moveRootCollections(userData) {
  const target = profileDir(userData, DEFAULT_ID);
  fs.mkdirSync(target, { recursive: true });
  for (const name of COLLECTIONS) {
    const from = path.join(userData, name + '.json');
    const to = path.join(target, name + '.json');
    if (fs.existsSync(from)) {
      if (!fs.existsSync(to)) {
        fs.renameSync(from, to);
      } else {
        // An interrupted earlier run followed by a fresh write: keep the
        // profile copy and never delete user data.
        let aside = path.join(userData, name + '.pre-profiles.json');
        if (fs.existsSync(aside)) aside = path.join(userData, name + '.pre-profiles-' + Date.now() + '.json');
        fs.renameSync(from, aside);
      }
    }
    for (const stale of [from + '.tmp', from + '.flush.tmp']) {
      try {
        fs.unlinkSync(stale);
      } catch (err) {
        // Not there.
      }
    }
  }
}

/** Step 5: runs on every start, before any session exists. Returns true when the registry changed. */
function houseKeeping(userData, registry) {
  let changed = false;
  const registered = new Set(registry.profiles.map((profile) => profile.id));
  const profilesRoot = path.join(userData, PROFILES_DIR);
  const partitionsRoot = path.join(userData, PARTITIONS_DIR);

  // Abandoned clone or Chrome-import jobs.
  for (const name of listDirs(profilesRoot)) {
    if (CLONE_DIR_PATTERN.test(name) || IMPORT_DIR_PATTERN.test(name)) removeTree(path.join(profilesRoot, name));
  }

  // Partitions of profiles deleted while their session was alive.
  if (registry.pendingDeletes.length) {
    const live = new Set(registry.profiles.map((profile) => partitionDirName(profile.id)));
    const kept = [];
    for (const name of registry.pendingDeletes) {
      if (!isPartitionDirName(name) || live.has(name)) continue;
      if (!removeTree(path.join(partitionsRoot, name))) kept.push(name);
    }
    registry.pendingDeletes = kept;
    changed = true;
  }

  // Orphans of an interrupted create, clone or delete. Only names that match
  // the id pattern are ever touched.
  for (const name of listDirs(profilesRoot)) {
    if (ID_PATTERN.test(name) && !registered.has(name)) removeTree(path.join(profilesRoot, name));
  }
  for (const name of listDirs(partitionsRoot)) {
    const match = /^nimbus-(p[0-9a-f]{8})$/.exec(name);
    if (match && !registered.has(match[1])) removeTree(path.join(partitionsRoot, name));
  }

  for (const profile of registry.profiles) fs.mkdirSync(profileDir(userData, profile.id), { recursive: true });

  if (!registered.has(registry.lastUsedId)) {
    registry.lastUsedId = registry.profiles[0].id;
    changed = true;
  }
  return changed;
}

/**
 * Migration (first start with profiles) and house-keeping (every start).
 * Synchronous, idempotent, safe to interrupt at any point.
 * @returns {object} the registry
 */
function migrate(userData) {
  fs.mkdirSync(userData, { recursive: true });
  let { state, registry } = readRegistry(userData);
  let write = false;

  if (state === 'corrupt') {
    try {
      fs.renameSync(path.join(userData, REGISTRY_FILE), path.join(userData, 'profiles.corrupt-' + Date.now() + '.json'));
    } catch (err) {
      // It could not be moved; the write below replaces it.
    }
  }
  if (state !== 'ok') {
    // First start with profiles, or a lost registry. Root collections move
    // into profiles/default; a lost registry is rebuilt from the profile
    // directories on disk, so no profile is ever orphaned (and then removed
    // by the house-keeping below).
    const hasRootData = COLLECTIONS.some((name) => fs.existsSync(path.join(userData, name + '.json')));
    const existing = listDirs(path.join(userData, PROFILES_DIR)).filter(isValidId);
    if (hasRootData || !existing.length) moveRootCollections(userData);
    registry = rebuildRegistry(userData);
    write = true;
  }

  if (houseKeeping(userData, registry)) write = true;
  // The registry write is the last step: a crash before it repeats the steps
  // above, which skip whatever was already moved.
  if (write) writeRegistry(userData, registry);
  return registry;
}

/* ------------------------------------------------------------------------ *
 * Runtime (Electron)
 * ------------------------------------------------------------------------ */

function create(ctx) {
  const { app, session } = require('electron');
  const userData = app.getPath('userData');

  /** The live registry. Entries are mutated in place, never replaced. */
  let registry = null;
  /** @type {Map<string, object>} */
  const runtimes = new Map();
  /** Profiles that may not open windows right now (clone source). */
  const locked = new Set();
  /** Profiles being deleted. */
  const removing = new Set();
  let changeQueued = false;

  function save() {
    try {
      writeRegistry(userData, registry);
      return true;
    } catch (err) {
      console.error('[nimbus] could not write profiles.json:', err && err.message ? err.message : err);
      return false;
    }
  }

  function runMigration() {
    registry = migrate(userData);
    return registry;
  }

  function all() {
    return registry.profiles;
  }

  function get(id) {
    return typeof id === 'string' ? registry.profiles.find((profile) => profile.id === id) || null : null;
  }

  function count() {
    return registry.profiles.length;
  }

  /**
   * The runtime of a profile: created lazily, cached, null for unknown ids.
   */
  function runtime(id) {
    const cached = runtimes.get(id);
    if (cached) return cached;
    const meta = get(id);
    if (!meta) return null;
    const dir = profileDir(userData, id);
    const partition = partitionFor(id);
    let ses = null;
    const rt = {
      id,
      meta,
      dir,
      partition,
      partitionPath: partitionDir(userData, id),
      store: createStore(dir, { resolveDownloadPath: ctx.defaultDownloadPath }),
      dead: false,
      /** Resolves when the profile is ready to host a window. */
      ready: Promise.resolve(),
      /** The password vault (F3): its file is read on first use. */
      vault: ctx.passwords.createVault(dir),
      /** Filled in by the extension system. */
      extensions: null,
      session() {
        if (!ses) {
          ses = session.fromPartition(partition);
          ctx.sessions.setup(ses, { isPrivate: false, partition, profileId: id });
          // The session's request filtering is in place before anything loads
          // in it; then the profile's extensions load, before its first window
          // does (F4.7).
          rt.ready = ctx.sessions.whenReady(ses).then(() => ctx.extensions.start(rt));
        }
        return ses;
      },
      hasSession() {
        return !!ses;
      }
    };
    runtimes.set(id, rt);
    // The extension list of the profile; staging left by an interrupted install is removed.
    ctx.extensions.attach(rt);

    // The registry is written durably; a settings write may have been lost.
    if (rt.store.settings.raw().accent !== meta.accent) rt.store.settings.set({ accent: meta.accent });

    rt.store.settings.on('change', (settings) => {
      if (rt.dead) return;
      // Settings → Accent colour and Profiles → Edit → Colour are one value.
      if (settings.accent !== rt.meta.accent && ACCENTS.indexOf(settings.accent) !== -1) {
        rt.meta.accent = settings.accent;
        save();
        emitChanged();
      }
      if (typeof ctx.onProfileSettingsChanged === 'function') ctx.onProfileSettingsChanged(rt);
    });
    ctx.ipc.watchRuntime(rt);
    return rt;
  }

  /** Runtime of a window record. */
  function of(record) {
    if (!record || !record.profileId) return null;
    const rt = runtime(record.profileId);
    return rt && !rt.dead ? rt : null;
  }

  function ofSession(ses) {
    const info = ses ? ctx.sessions.infoFor(ses) : null;
    if (!info || !info.profileId) return null;
    const rt = runtime(info.profileId);
    return rt && !rt.dead ? rt : null;
  }

  /** Runtime for the browser UI or a tab. */
  function ofContents(wc) {
    return of(ctx.windows.forContents(wc));
  }

  function windowsOf(id) {
    return ctx.windows.all().filter((record) => record.profileId === id);
  }

  function publicProfile(profile) {
    return { id: profile.id, name: profile.name, accent: profile.accent, glyph: profile.glyph };
  }

  function info(profile, currentId) {
    const windows = windowsOf(profile.id);
    return {
      id: profile.id,
      name: profile.name,
      accent: profile.accent,
      glyph: profile.glyph,
      createdAt: profile.createdAt,
      windows: windows.length,
      normalWindows: windows.filter((record) => !record.isPrivate).length,
      isCurrent: profile.id === currentId
    };
  }

  /** What list() returns to the window `record` (null: the picker). */
  function listFor(record) {
    const currentId = record && get(record.profileId) ? record.profileId : null;
    return {
      profiles: registry.profiles.map((profile) => info(profile, currentId)),
      currentId,
      lastUsedId: registry.lastUsedId,
      askAtStartup: registry.askAtStartup,
      job: ctx.clone ? ctx.clone.current() : null
    };
  }

  function sendChanged() {
    changeQueued = false;
    ctx.ipc.eachProfilesReceiver((send, record) => send('nimbus:profiles:changed', listFor(record)));
  }

  /** Tell every browser UI, Profiles page and the picker. Coalesced per tick. */
  function emitChanged() {
    if (changeQueued) return;
    changeQueued = true;
    setImmediate(sendChanged);
  }

  /* ---- focus, theme source, last used ---------------------------------- */

  function setLastUsed(id) {
    if (registry.lastUsedId === id || !get(id)) return;
    registry.lastUsedId = id;
    save();
    emitChanged();
  }

  /** A window gained focus or was created. */
  function noteFocus(record) {
    if (ctx.quitting || !record || !get(record.profileId)) return;
    if (!record.isPrivate) setLastUsed(record.profileId);
    if (typeof ctx.onProfileFocused === 'function') ctx.onProfileFocused(record);
  }

  /* ---- start-up --------------------------------------------------------- */

  /** `--profile=<id>` from a command line: the last valid occurrence wins. */
  function profileFromArgv(argv) {
    let found = null;
    for (const arg of Array.isArray(argv) ? argv : []) {
      if (typeof arg !== 'string' || arg.indexOf('--profile=') !== 0) continue;
      const id = arg.slice('--profile='.length);
      found = get(id) ? id : null;
    }
    return found;
  }

  /** @returns {{picker: true}|{profileId: string}} */
  function startupChoice(argvProfileId) {
    if (argvProfileId && get(argvProfileId)) return { profileId: argvProfileId };
    if (registry.askAtStartup && registry.profiles.length >= 2) return { picker: true };
    return { profileId: get(registry.lastUsedId) ? registry.lastUsedId : registry.profiles[0].id };
  }

  /* ---- locks (cloning) -------------------------------------------------- */

  function lock(id) {
    locked.add(id);
  }

  function unlock(id) {
    locked.delete(id);
  }

  function isLocked(id) {
    return locked.has(id) || removing.has(id);
  }

  /* ---- open ------------------------------------------------------------- */

  /**
   * Focus the profile's most recently used normal window, or create one.
   * @param {string} id
   * @param {{newWindow?: boolean, urls?: string[]}} [options]
   */
  function open(id, options) {
    const opts = options || {};
    if (!get(id)) return { ok: false, error: 'not-found' };
    if (isLocked(id)) return { ok: false, error: 'busy' };
    const list = Array.isArray(opts.urls) ? opts.urls : [];
    const existing = opts.newWindow === true ? null : ctx.windows.lastFocused({ normalOnly: true, profileId: id });
    if (existing) {
      for (const url of list) ctx.windows.openTab(existing, url, false);
      ctx.windows.focus(existing);
      return { ok: true };
    }
    return { ok: !!ctx.windows.createWindow({ profileId: id, urls: list }) };
  }

  /* ---- create / update / delete ----------------------------------------- */

  function validateFields(input, required, exceptId) {
    const out = {};
    const source = isPlainObject(input) ? input : {};
    if (required || Object.prototype.hasOwnProperty.call(source, 'name')) {
      const cleaned = cleanName(source.name);
      if (!cleaned.ok) return { ok: false, error: cleaned.error };
      if (nameTaken(registry.profiles, cleaned.name, exceptId)) return { ok: false, error: 'name-taken' };
      out.name = cleaned.name;
    }
    if (required || Object.prototype.hasOwnProperty.call(source, 'accent')) {
      if (ACCENTS.indexOf(source.accent) === -1) return { ok: false, error: 'invalid' };
      out.accent = source.accent;
    }
    if (required || Object.prototype.hasOwnProperty.call(source, 'glyph')) {
      if (GLYPHS.indexOf(source.glyph) === -1) return { ok: false, error: 'invalid' };
      out.glyph = source.glyph;
    }
    return { ok: true, values: out };
  }

  /** Write a new profile's settings.json so its first paint has its colour. */
  function seedSettings(dir, accent) {
    fs.mkdirSync(dir, { recursive: true });
    const settings = Object.assign(defaultSettings(), { accent });
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings, null, 2), 'utf8');
  }

  /** Add a registry entry (also the commit point of a clone). */
  function register(entry) {
    registry.profiles.push(entry);
    if (!save()) {
      registry.profiles.splice(registry.profiles.indexOf(entry), 1);
      return false;
    }
    emitChanged();
    return true;
  }

  function createProfile(input) {
    const checked = validateFields(input, true, null);
    if (!checked.ok) return checked;
    if (registry.profiles.length >= MAX_PROFILES) return { ok: false, error: 'limit' };
    const id = newProfileId(registry.profiles);
    const entry = {
      id,
      name: checked.values.name,
      accent: checked.values.accent,
      glyph: checked.values.glyph,
      createdAt: Date.now()
    };
    try {
      seedSettings(profileDir(userData, id), entry.accent);
    } catch (err) {
      removeTree(profileDir(userData, id));
      return { ok: false, error: 'io' };
    }
    if (!register(entry)) {
      removeTree(profileDir(userData, id));
      return { ok: false, error: 'io' };
    }
    ctx.windows.createWindow({ profileId: id });
    return { ok: true, profile: info(entry, null) };
  }

  function update(id, patch) {
    const entry = get(id);
    if (!entry || removing.has(id)) return { ok: false, error: 'not-found' };
    const checked = validateFields(patch, false, id);
    if (!checked.ok) return checked;
    const previous = publicProfile(entry);
    Object.assign(entry, checked.values);
    if (!save()) {
      Object.assign(entry, previous);
      return { ok: false, error: 'io' };
    }
    if (checked.values.accent) {
      const rt = runtime(id);
      if (rt) rt.store.settings.set({ accent: entry.accent });
    }
    emitChanged();
    return { ok: true, profile: info(entry, null) };
  }

  /** Close windows and wait for them. Resolves true when all are gone. */
  function closeWindows(records, timeout) {
    const waits = records.map((record) => new Promise((resolve) => {
      if (!record.win || record.win.isDestroyed()) {
        resolve();
        return;
      }
      record.win.once('closed', resolve);
      record.win.close();
    }));
    let timer = null;
    const limit = new Promise((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeout || CLOSE_TIMEOUT_MS);
    });
    return Promise.race([Promise.all(waits).then(() => 'closed'), limit]).then((outcome) => {
      clearTimeout(timer);
      return outcome === 'closed';
    });
  }

  /**
   * Keep something on screen when the windows of `id` are about to close:
   * the stand-alone Profiles window opens first when the caller lives in one
   * of them or when no other window would be left.
   */
  async function keepVisible(id, caller) {
    const mine = windowsOf(id);
    if (!mine.length) return;
    const others = ctx.windows.all().length - mine.length;
    const callerInside = !!(caller && caller.record && caller.record.profileId === id);
    if ((callerInside || others === 0) && !ctx.picker.isOpen()) await ctx.picker.open();
  }

  async function remove(id, caller) {
    const entry = get(id);
    if (!entry || removing.has(id)) return { ok: false, error: 'not-found' };
    if (registry.profiles.length <= 1) return { ok: false, error: 'last' };
    if (ctx.clone && ctx.clone.usesProfile(id)) return { ok: false, error: 'busy' };
    if (ctx.downloads.activeCount(id) > 0) return { ok: false, error: 'downloads-active' };

    removing.add(id);
    try {
      await keepVisible(id, caller);
      if (!(await closeWindows(windowsOf(id))) || windowsOf(id).length) {
        return { ok: false, error: 'windows-open' };
      }

      // From here on the profile no longer exists for the UI.
      const rt = runtimes.get(id) || null;
      const hadSession = !!(rt && rt.hasSession());
      if (rt) {
        rt.dead = true;
        rt.store.kill();
        rt.vault.kill();
        ctx.passwords.forgetProfile(id);
        if (rt.extensions) rt.extensions.kill();
        await Promise.resolve(ctx.extensions.unloadAll(rt)).catch(() => {});
        ctx.extensions.forget(rt);
      }
      const index = registry.profiles.indexOf(entry);
      registry.profiles.splice(index, 1);
      const pending = partitionDirName(id);
      if (hadSession && registry.pendingDeletes.indexOf(pending) === -1) registry.pendingDeletes.push(pending);
      if (registry.lastUsedId === id) registry.lastUsedId = registry.profiles[0].id;
      save();
      runtimes.delete(id);
      ctx.downloads.forget(id);

      if (rt) await rt.store.settled().catch(() => {});
      if (rt) await rt.vault.settled().catch(() => {});
      if (rt && rt.extensions) await rt.extensions.settled().catch(() => {});
      await fs.promises.rm(profileDir(userData, id), { recursive: true, force: true }).catch(() => {});

      await session.defaultSession.clearCache().catch(() => {});
      if (!hadSession) {
        await fs.promises.rm(partitionDir(userData, id), { recursive: true, force: true }).catch(() => {});
      } else {
        // Chromium still holds the directory: empty it now, remove it at the next start.
        const ses = rt.session();
        ctx.sessions.retire(ses);
        await ses.closeAllConnections().catch(() => {});
        await ses.clearStorageData().catch(() => {});
        await ses.clearCache().catch(() => {});
        await ses.clearAuthCache().catch(() => {});
      }

      if (typeof ctx.onProfileRemoved === 'function') ctx.onProfileRemoved(id);
      emitChanged();
      return { ok: true };
    } finally {
      removing.delete(id);
    }
  }

  function setAskAtStartup(on) {
    const value = on === true;
    if (registry.askAtStartup !== value) {
      registry.askAtStartup = value;
      save();
      emitChanged();
    }
    return { ok: true, askAtStartup: registry.askAtStartup };
  }

  /** Flush every profile's pending writes (quit). */
  function flushAllSync() {
    for (const rt of runtimes.values()) {
      if (rt.dead) continue;
      rt.store.flushSync();
      if (rt.vault && typeof rt.vault.flushSync === 'function') rt.vault.flushSync();
      if (rt.extensions && typeof rt.extensions.flushSync === 'function') rt.extensions.flushSync();
    }
  }

  return {
    userData,
    migrate: runMigration,
    all,
    get,
    count,
    runtime,
    of,
    ofSession,
    ofContents,
    windowsOf,
    publicProfile,
    info,
    listFor,
    emitChanged,
    noteFocus,
    profileFromArgv,
    startupChoice,
    lastUsedId: () => registry.lastUsedId,
    lock,
    unlock,
    isLocked,
    open,
    create: createProfile,
    update,
    remove,
    register,
    closeWindows,
    keepVisible,
    setAskAtStartup,
    flushAllSync,
    validateFields,
    newId: () => newProfileId(registry.profiles),
    profileDir: (id) => profileDir(userData, id),
    partitionDir: (id) => partitionDir(userData, id)
  };
}

module.exports = {
  create,
  migrate,
  readRegistry,
  writeRegistry,
  cleanName,
  nameTaken,
  firstFreeAccent,
  isValidId,
  partitionFor,
  partitionDirName,
  GLYPHS,
  COLLECTIONS,
  MAX_PROFILES,
  MAX_NAME,
  DEFAULT_ID,
  ID_PATTERN,
  PROFILES_DIR,
  PARTITIONS_DIR,
  REGISTRY_FILE
};
