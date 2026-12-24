'use strict';

/**
 * Import from Chrome (and other Chromium browsers): turn each of the user's own
 * Chrome profiles into a NEW Nimbus profile, on the same computer, for the same
 * user — a legitimate browser migration of the user's own data.
 *
 * Discipline (mirrors profile-clone.js): one import job at a time, app-wide.
 * No path or profile identity from a renderer is trusted — the renderer only
 * ever hands back an opaque token for a source this process itself discovered
 * and validated. Each source database is copied into a staging directory and
 * read there, never the live file (Chrome must be closed). The commit point is
 * writing the new profile's registry entry: a crash, cancel or failure before
 * it leaves nothing behind (start-up house-keeping removes `.chrome-import-*`).
 * Importing one profile never touches an existing Nimbus profile.
 *
 * Nothing in this file logs a secret, and no password or cookie value is ever
 * sent to the browser-UI renderer or written to a log; only counts travel.
 *
 * Decryption support matrix (see README):
 *   Linux   v10 (AES-128-CBC, PBKDF2 "peanuts")        fully implemented + tested
 *           v11 (keyring key via `secret-tool`)        best effort, untested
 *   Windows v10 (AES-256-GCM, DPAPI master key)        implemented, UNTESTED here
 *           v20 (App-Bound Encryption, "APPB")         detected and reported, never bypassed
 *   macOS   v10 (AES-128-CBC, PBKDF2 1003, Keychain)   implemented, UNTESTED here
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const profilesModule = require('./profiles');
const { defaultSettings, newId } = require('./store');
const {
  MAX_PROFILES, MAX_NAME, PROFILES_DIR, cleanName, nameTaken, firstFreeAccent, GLYPHS
} = profilesModule;

/* The data categories a profile import can bring across. */
const CATEGORIES = ['bookmarks', 'history', 'passwords', 'cookies', 'settings', 'extensions'];

/* Chrome time: microseconds since 1601-01-01. The offset to the Unix epoch. */
const CHROME_EPOCH_OFFSET_SECONDS = 11644473600;

/* AES-128-CBC: Chromium uses an all-spaces IV and the salt "saltysalt". */
const CBC_IV = Buffer.alloc(16, 0x20);
const CBC_SALT = 'saltysalt';
const LINUX_PEANUTS = 'peanuts';

const HISTORY_IMPORT_LIMIT = 20000;
const COPY_FILES = ['Bookmarks', 'History', 'Login Data', 'Web Data', 'Preferences', 'Secure Preferences'];
const COOKIE_REL = path.join('Network', 'Cookies');
const SQLITE_SIDECARS = ['-wal', '-shm', '-journal'];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class ChromeImportError extends Error {
  constructor(code) {
    super('chrome-import: ' + code);
    this.code = code;
  }
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/* ------------------------------------------------------------------------ *
 * Decryption (pure; exercised directly by the unit tests)
 * ------------------------------------------------------------------------ */

/** The first three bytes of an encrypted value: 'v10', 'v11', 'v20' or ''. */
function versionPrefix(buf) {
  if (!buf || buf.length < 3) return '';
  const tag = buf.toString('latin1', 0, 3);
  return /^v(10|11|20)$/.test(tag) ? tag : '';
}

function deriveCbcKey(password, iterations) {
  return crypto.pbkdf2Sync(password, CBC_SALT, iterations, 16, 'sha1');
}

/** AES-128-CBC decrypt of an encrypted value with its 3-byte version prefix removed. */
function decryptCbc(key, buf) {
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, CBC_IV);
  return Buffer.concat([decipher.update(buf.subarray(3)), decipher.final()]);
}

/** AES-256-GCM decrypt (Windows v10): prefix(3) | nonce(12) | ciphertext | tag(16). */
function decryptGcm(key, buf) {
  if (buf.length < 3 + 12 + 16) throw new Error('too short');
  const nonce = buf.subarray(3, 15);
  const tag = buf.subarray(buf.length - 16);
  const body = buf.subarray(15, buf.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

/**
 * Modern Chrome prepends a 32-byte SHA-256 of the cookie's host key to the
 * plaintext (domain-bound cookies). Strip it only when it actually matches, so
 * values from older Chrome (no prefix) survive unchanged.
 */
function stripCookieDomainHash(plain, hostKey) {
  if (plain.length < 32 || typeof hostKey !== 'string' || !hostKey) return plain;
  const expected = crypto.createHash('sha256').update(hostKey).digest();
  return plain.subarray(0, 32).equals(expected) ? plain.subarray(32) : plain;
}

/**
 * A decryptor bound to one browser install's os_crypt configuration.
 *   keys: { peanuts?: Buffer, keyring?: Buffer, mac?: Buffer, win?: Buffer }
 * Each key may be absent; a value that needs an absent key is reported, never
 * guessed. `platform` selects the cipher.
 */
function createDecryptor(platform, keys) {
  const k = keys || {};

  function decode(buf, hostKey) {
    const prefix = versionPrefix(buf);
    if (prefix === 'v20') return { ok: false, reason: 'app-bound' };
    try {
      if (platform === 'win32') {
        if (prefix !== 'v10' && prefix !== 'v11') return { ok: false, reason: 'unknown' };
        if (!k.win) return { ok: false, reason: 'no-key' };
        return { ok: true, plain: decryptGcm(k.win, buf), encrypted: true };
      }
      if (prefix === 'v10') {
        const key = platform === 'darwin' ? k.mac : k.peanuts;
        if (!key) return { ok: false, reason: 'no-key' };
        return { ok: true, plain: decryptCbc(key, buf), encrypted: true };
      }
      if (prefix === 'v11') {
        if (!k.keyring) return { ok: false, reason: 'no-key' };
        return { ok: true, plain: decryptCbc(k.keyring, buf), encrypted: true };
      }
      return { ok: false, reason: 'unknown' };
    } catch (err) {
      return { ok: false, reason: 'error' };
    }
  }

  return {
    /** A password blob -> { ok, value } or { ok:false, reason }. No domain hash. */
    password(buf) {
      if (!buf || !buf.length) return { ok: false, reason: 'empty' };
      const out = decode(buf);
      if (!out.ok) return out;
      return { ok: true, value: out.plain.toString('utf8') };
    },
    /** A cookie blob -> { ok, value } (domain hash stripped) or { ok:false, reason }. */
    cookie(buf, hostKey) {
      if (!buf || !buf.length) return { ok: false, reason: 'empty' };
      const out = decode(buf);
      if (!out.ok) return out;
      return { ok: true, value: stripCookieDomainHash(out.plain, hostKey).toString('utf8') };
    }
  };
}

/* ------------------------------------------------------------------------ *
 * Reading Chrome's on-disk formats (pure-ish; Bookmarks/Preferences parsing
 * is exercised by the unit tests)
 * ------------------------------------------------------------------------ */

function chromeSecondsToMs(seconds) {
  return Math.round((Number(seconds) || 0) * 1000);
}

/** Flatten Chrome's Bookmarks JSON into Nimbus bookmark nodes (bar + other). */
function convertBookmarks(raw) {
  const nodes = [];
  if (!isPlainObject(raw) || !isPlainObject(raw.roots)) return nodes;
  const roots = raw.roots;
  const walk = (children, parentId) => {
    if (!Array.isArray(children)) return;
    let index = 0;
    for (const child of children) {
      if (!isPlainObject(child)) continue;
      const title = typeof child.name === 'string' ? child.name : '';
      if (child.type === 'folder') {
        const id = newId();
        nodes.push({ id, type: 'folder', title, parentId, index, createdAt: Date.now() });
        index += 1;
        walk(child.children, id);
      } else if (child.type === 'url' && typeof child.url === 'string' && /^(https?|file|data|about|ftp):/i.test(child.url)) {
        nodes.push({ id: newId(), type: 'bookmark', title, url: child.url, favicon: '', parentId, index, createdAt: Date.now() });
        index += 1;
      }
    }
  };
  // Chrome's bookmark bar -> Nimbus "bar"; everything else -> "other".
  if (isPlainObject(roots.bookmark_bar)) walk(roots.bookmark_bar.children, 'bar');
  if (isPlainObject(roots.other)) walk(roots.other.children, 'other');
  if (isPlainObject(roots.synced)) walk(roots.synced.children, 'other');
  return nodes;
}

/** Turn a `{searchTerms}` template URL into a Nimbus `%s` search URL, or ''. */
function convertTemplateUrl(value) {
  if (typeof value !== 'string' || value.indexOf('{searchTerms}') === -1) return '';
  // %s stands in for the query; drop every other {placeholder} Chrome allows.
  let url = value.split('{searchTerms}').join('\u0000').replace(/\{[^}]*\}/g, '').split('\u0000').join('%s');
  if (!/^https?:\/\//i.test(url) || url.indexOf('%s') === -1 || url.length > 2048) return '';
  return url;
}

/** A Nimbus search-engine entry from Chrome's default search provider, or null. */
function convertSearchEngine(prefs) {
  const data = isPlainObject(prefs) && isPlainObject(prefs.default_search_provider_data)
    ? prefs.default_search_provider_data.template_url_data : null;
  if (!isPlainObject(data)) return null;
  const searchUrl = convertTemplateUrl(data.url);
  if (!searchUrl) return null;
  const name = (typeof data.short_name === 'string' && data.short_name.trim()) ? data.short_name.trim().slice(0, 80) : 'Chrome search';
  const suggestUrl = convertTemplateUrl(data.suggestions_url) || '';
  return { id: 'chrome-import', name, searchUrl, suggestUrl };
}

/** Homepage URL from Chrome's Preferences, or '' when it maps to nothing. */
function convertHomepage(prefs) {
  if (!isPlainObject(prefs)) return '';
  if (prefs.homepage_is_newtabpage === true) return '';
  const home = typeof prefs.homepage === 'string' ? prefs.homepage.trim() : '';
  return /^https?:\/\//i.test(home) && home.length <= 2048 ? home : '';
}

/** List a profile's extensions from Preferences (names + whether re-addable unpacked). */
function listExtensions(prefs, securePrefs) {
  const out = [];
  const seen = new Set();
  const sources = [prefs, securePrefs];
  for (const source of sources) {
    const settings = isPlainObject(source) && isPlainObject(source.extensions) && isPlainObject(source.extensions.settings)
      ? source.extensions.settings : null;
    if (!settings) continue;
    for (const id of Object.keys(settings)) {
      if (seen.has(id) || !/^[a-p]{32}$/.test(id)) continue;
      const entry = settings[id];
      if (!isPlainObject(entry)) continue;
      const manifest = isPlainObject(entry.manifest) ? entry.manifest : {};
      // Skip component/theme extensions and Nimbus-irrelevant internals.
      if (manifest.theme) continue;
      const name = typeof manifest.name === 'string' && manifest.name && manifest.name.indexOf('__MSG_') !== 0
        ? manifest.name.slice(0, 120) : id;
      // location 4 = LOAD (unpacked folder); such an extension could be re-added by folder.
      const unpacked = entry.location === 4 || entry.location === 5;
      seen.add(id);
      out.push({ name, reAddable: !!unpacked });
    }
  }
  return out;
}

/* ------------------------------------------------------------------------ *
 * Platform key acquisition (Windows DPAPI / macOS Keychain / Linux keyring).
 * The Windows and macOS paths cannot be tested on Linux; they are written to
 * fail soft (return null) so the rest of the import still proceeds.
 * ------------------------------------------------------------------------ */

/** Decrypt a DPAPI blob on Windows by shelling out to PowerShell (no native dep). */
function dpapiUnprotect(buf) {
  if (process.platform !== 'win32') return null;
  const b64 = buf.toString('base64');
  const script =
    '$ErrorActionPreference="Stop";' +
    'Add-Type -AssemblyName System.Security;' +
    '$in=[Convert]::FromBase64String($env:NIMBUS_DPAPI_IN);' +
    '$out=[System.Security.Cryptography.ProtectedData]::Unprotect($in,$null,' +
    '[System.Security.Cryptography.DataProtectionScope]::CurrentUser);' +
    '[Console]::Out.Write([Convert]::ToBase64String($out));';
  try {
    const result = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: Object.assign({}, process.env, { NIMBUS_DPAPI_IN: b64 }),
      timeout: 15000,
      maxBuffer: 1024 * 1024
    });
    const key = Buffer.from(String(result).trim(), 'base64');
    return key.length ? key : null;
  } catch (err) {
    return null;
  }
}

/** The macOS Keychain password for a Chromium app (triggers a user prompt). */
function macKeychainPassword(service) {
  if (process.platform !== 'darwin') return null;
  try {
    const out = execFileSync('/usr/bin/security', ['find-generic-password', '-wa', service], { timeout: 15000, maxBuffer: 1024 * 1024 });
    const value = String(out).replace(/\n$/, '');
    return value ? value : null;
  } catch (err) {
    return null;
  }
}

/** The Linux keyring password for a Chromium app via libsecret's `secret-tool`. */
function linuxKeyringPassword() {
  if (process.platform !== 'linux') return null;
  for (const app of ['chrome', 'chromium']) {
    try {
      const out = execFileSync('secret-tool', ['lookup', 'application', app], { timeout: 8000, maxBuffer: 65536 });
      const value = String(out);
      if (value) return value;
    } catch (err) {
      // No secret-tool, or no entry: try the next, then fall back to peanuts/skip.
    }
  }
  return null;
}

/* ------------------------------------------------------------------------ *
 * Module
 * ------------------------------------------------------------------------ */

function create(ctx) {
  const userData = ctx.profiles.userData;
  const profilesRoot = path.join(userData, PROFILES_DIR);

  /** Opaque token -> validated source { browser, basePath, profileDir, chromeName }. */
  const discovered = new Map();
  /** The running job, or null. */
  let job = null;

  /* ---- platform helpers ------------------------------------------------- */

  function testOverrideDir() {
    const { app } = require('electron');
    if (app.isPackaged) return '';
    const value = process.env.NIMBUS_TEST_CHROME_DIR;
    return typeof value === 'string' ? value : '';
  }

  function homeDir() {
    try {
      return require('electron').app.getPath('home');
    } catch (err) {
      return os.homedir();
    }
  }

  /** Candidate user-data directories per platform: { browser, path }. */
  function candidateDirs() {
    const home = homeDir();
    const out = [];
    const add = (browser, dir) => { if (dir) out.push({ browser, path: dir }); };
    if (process.platform === 'win32') {
      const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
      add('Chrome', path.join(local, 'Google', 'Chrome', 'User Data'));
      add('Chrome Beta', path.join(local, 'Google', 'Chrome Beta', 'User Data'));
      add('Chromium', path.join(local, 'Chromium', 'User Data'));
      add('Edge', path.join(local, 'Microsoft', 'Edge', 'User Data'));
    } else if (process.platform === 'darwin') {
      const base = path.join(home, 'Library', 'Application Support');
      add('Chrome', path.join(base, 'Google', 'Chrome'));
      add('Chromium', path.join(base, 'Chromium'));
      add('Edge', path.join(base, 'Microsoft Edge'));
    } else {
      const config = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
      add('Chrome', path.join(config, 'google-chrome'));
      add('Chromium', path.join(config, 'chromium'));
      add('Edge', path.join(config, 'microsoft-edge'));
    }
    const override = testOverrideDir();
    if (override) out.unshift({ browser: 'Chrome', path: override });
    return out;
  }

  function encryptionSupport() {
    if (process.platform === 'win32') {
      return { platform: 'win32', note: 'v10 logins and cookies are decrypted with the DPAPI master key. Chrome 127+ App-Bound (v20) items can\u2019t be read from a closed Chrome and are skipped.' };
    }
    if (process.platform === 'darwin') {
      return { platform: 'darwin', note: 'macOS asks for Keychain access to read saved logins and cookies.' };
    }
    return { platform: 'linux', note: 'Logins and cookies are decrypted where the key is available (keyring, or the fallback key when there is no keyring).' };
  }

  /* ---- detection -------------------------------------------------------- */

  function readJsonFile(file) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      return null;
    }
  }

  /** Is this base directory locked by a running Chromium (so we must not read it)? */
  function looksOpen(basePath) {
    // Linux/macOS leave a SingletonLock symlink while the browser runs; Windows a lockfile.
    for (const name of ['SingletonLock', 'lockfile']) {
      try {
        if (fs.lstatSync(path.join(basePath, name))) return true;
      } catch (err) {
        // Not present: keep looking.
      }
    }
    return false;
  }

  /** Display names for profile directories, from Local State's info cache. */
  function profileNames(localState) {
    const map = {};
    const cache = isPlainObject(localState) && isPlainObject(localState.profile) ? localState.profile.info_cache : null;
    if (isPlainObject(cache)) {
      for (const dir of Object.keys(cache)) {
        if (isPlainObject(cache[dir]) && typeof cache[dir].name === 'string') map[dir] = cache[dir].name;
      }
    }
    return map;
  }

  /** The profile sub-directories that actually hold data under `basePath`. */
  function profileSubdirs(basePath, names) {
    const found = new Set();
    // Anything named in the info cache that exists on disk.
    for (const dir of Object.keys(names)) {
      if (dirHasProfile(path.join(basePath, dir))) found.add(dir);
    }
    // Plus the conventional directories, in case the cache is missing.
    let entries = [];
    try {
      entries = fs.readdirSync(basePath, { withFileTypes: true });
    } catch (err) {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === 'Default' || /^Profile \d+$/.test(entry.name)) {
        if (dirHasProfile(path.join(basePath, entry.name))) found.add(entry.name);
      }
    }
    return Array.from(found).sort((a, b) => (a === 'Default' ? -1 : b === 'Default' ? 1 : a.localeCompare(b)));
  }

  function dirHasProfile(dir) {
    for (const marker of ['Preferences', 'Bookmarks', 'History', 'Secure Preferences']) {
      try {
        if (fs.statSync(path.join(dir, marker)).isFile()) return true;
      } catch (err) {
        // next marker
      }
    }
    return false;
  }

  /** Scan one install; returns a public install descriptor, or null when empty. */
  function scanInstall(browser, basePath) {
    let ok = false;
    try {
      ok = fs.statSync(basePath).isDirectory();
    } catch (err) {
      ok = false;
    }
    if (!ok) return null;
    const localState = readJsonFile(path.join(basePath, 'Local State'));
    const names = profileNames(localState);
    const dirs = profileSubdirs(basePath, names);
    if (!dirs.length) return null;
    const open = looksOpen(basePath);
    const profiles = dirs.map((dir) => {
      const token = 'ci' + crypto.randomBytes(8).toString('hex');
      const chromeName = (typeof names[dir] === 'string' && names[dir].trim()) ? names[dir].trim() : (dir === 'Default' ? 'Person 1' : dir);
      discovered.set(token, { browser, basePath, profileDir: path.join(basePath, dir), chromeName, localStatePath: path.join(basePath, 'Local State') });
      return { token, chromeName: chromeName.slice(0, 120), dir };
    });
    return { browser, path: basePath, open, profiles };
  }

  /** IPC: discover Chrome installs and their profiles. No secrets, no paths out. */
  function detect() {
    discovered.clear();
    const installs = [];
    const seen = new Set();
    for (const cand of candidateDirs()) {
      const key = path.resolve(cand.path);
      if (seen.has(key)) continue;
      seen.add(key);
      const info = scanInstall(cand.browser, cand.path);
      if (info) installs.push(info);
    }
    return { installs, support: encryptionSupport() };
  }

  /** IPC: let the user point at a Chrome folder by hand (native dialog in main). */
  async function chooseFolder(caller) {
    const { dialog } = require('electron');
    const win = caller && caller.record && caller.record.win && !caller.record.win.isDestroyed() ? caller.record.win : null;
    if (!win) return { ok: false, error: 'cancelled' };
    const chosen = await dialog.showOpenDialog(win, {
      title: 'Choose a Chrome profile folder',
      buttonLabel: 'Use this folder',
      properties: ['openDirectory']
    });
    if (!chosen || chosen.canceled || !chosen.filePaths || !chosen.filePaths.length) return { ok: false, error: 'cancelled' };
    const dir = chosen.filePaths[0];
    // The folder may be a whole "User Data" directory or a single profile directory.
    let install = scanInstall('Chrome', dir);
    if (!install && dirHasProfile(dir)) {
      const basePath = path.dirname(dir);
      const localState = readJsonFile(path.join(basePath, 'Local State'));
      const names = profileNames(localState);
      const base = path.basename(dir);
      const token = 'ci' + crypto.randomBytes(8).toString('hex');
      const chromeName = (typeof names[base] === 'string' && names[base].trim()) ? names[base].trim() : (base === 'Default' ? 'Person 1' : base);
      discovered.set(token, { browser: 'Chrome', basePath, profileDir: dir, chromeName, localStatePath: path.join(basePath, 'Local State') });
      install = { browser: 'Chrome', path: dir, open: looksOpen(basePath), profiles: [{ token, chromeName: chromeName.slice(0, 120), dir: base }] };
    }
    if (!install) return { ok: false, error: 'not-chrome' };
    return { ok: true, install };
  }

  /* ---- key material for a source install -------------------------------- */

  /** Build the os_crypt key material (cached per install base path within a job). */
  function keysForInstall(localStatePath) {
    const keys = { peanuts: deriveCbcKey(LINUX_PEANUTS, 1) };
    const localState = readJsonFile(localStatePath);
    const osCrypt = isPlainObject(localState) && isPlainObject(localState.os_crypt) ? localState.os_crypt : {};
    const info = { hasAppBoundKey: typeof osCrypt.app_bound_encrypted_key === 'string' && osCrypt.app_bound_encrypted_key };

    if (process.platform === 'win32') {
      const encoded = typeof osCrypt.encrypted_key === 'string' ? osCrypt.encrypted_key : '';
      if (encoded) {
        try {
          const raw = Buffer.from(encoded, 'base64');
          // The DPAPI master key is prefixed with the ASCII tag "DPAPI".
          const blob = raw.subarray(0, 5).toString('latin1') === 'DPAPI' ? raw.subarray(5) : raw;
          const key = dpapiUnprotect(blob);
          if (key) keys.win = key;
        } catch (err) {
          // Leave keys.win unset: v10 items are then reported, not guessed.
        }
      }
    } else if (process.platform === 'darwin') {
      const password = macKeychainPassword('Chrome Safe Storage');
      if (password) keys.mac = deriveCbcKey(password, 1003);
    } else {
      const password = linuxKeyringPassword();
      if (password) keys.keyring = deriveCbcKey(password, 1);
    }
    return { keys, info };
  }

  /* ---- progress --------------------------------------------------------- */

  function publicJob(current) {
    return {
      jobId: current.id,
      phase: current.phase,
      total: current.tokens.length,
      done: current.reports.length,
      currentName: current.currentName,
      reports: current.reports
    };
  }

  function current() {
    return job ? publicJob(job) : null;
  }

  function isRunning() {
    return !!job;
  }

  function emit(current) {
    const payload = publicJob(current);
    ctx.ipc.eachProfilesReceiver((send) => send('nimbus:chromeImport:progress', payload), true);
  }

  function setPhase(current, phase, name) {
    current.phase = phase;
    if (name !== undefined) current.currentName = name;
    emit(current);
  }

  function checkCancel(current) {
    if (current.cancelRequested) throw new ChromeImportError('cancelled');
  }

  /* ---- staging ---------------------------------------------------------- */

  async function copyIfPresent(from, to) {
    try {
      await fs.promises.copyFile(from, to);
      return true;
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'EISDIR')) return false;
      if (err && (err.code === 'EBUSY' || err.code === 'EACCES' || err.code === 'EPERM')) throw new ChromeImportError('chrome-open');
      return false;
    }
  }

  /** Copy the source databases/files for one profile into `stageSrc`. */
  async function stageSource(source, stageSrc) {
    await fs.promises.mkdir(path.join(stageSrc, 'Network'), { recursive: true, mode: 0o700 });
    for (const name of COPY_FILES) {
      await copyIfPresent(path.join(source.profileDir, name), path.join(stageSrc, name));
    }
    await copyIfPresent(path.join(source.profileDir, COOKIE_REL), path.join(stageSrc, COOKIE_REL));
    // SQLite WAL/SHM sidecars, so a database copied mid-write is still consistent.
    for (const db of ['History', 'Login Data', 'Web Data']) {
      for (const side of SQLITE_SIDECARS) await copyIfPresent(path.join(source.profileDir, db + side), path.join(stageSrc, db + side));
    }
    for (const side of SQLITE_SIDECARS) {
      await copyIfPresent(path.join(source.profileDir, COOKIE_REL + side), path.join(stageSrc, COOKIE_REL + side));
    }
  }

  function openDb(file) {
    let sqlite;
    try {
      sqlite = require('node:sqlite');
    } catch (err) {
      throw new ChromeImportError('no-sqlite');
    }
    try {
      return new sqlite.DatabaseSync(file, { readOnly: true });
    } catch (err) {
      // A copied database that will not open read-only: treat as locked/unreadable.
      throw new ChromeImportError('chrome-open');
    }
  }

  function queryAll(file, sql) {
    if (!fs.existsSync(file)) return [];
    let db = null;
    try {
      db = openDb(file);
      return db.prepare(sql).all();
    } catch (err) {
      if (err instanceof ChromeImportError) throw err;
      return [];
    } finally {
      if (db) {
        try {
          db.close();
        } catch (err) {
          // already closed
        }
      }
    }
  }

  /* ---- reading each category -------------------------------------------- */

  function readHistory(stageSrc) {
    const rows = queryAll(path.join(stageSrc, 'History'),
      'SELECT url, title, visit_count AS visitCount, (last_visit_time/1000000 - ' + CHROME_EPOCH_OFFSET_SECONDS + ') AS lastVisitSec ' +
      'FROM urls WHERE hidden = 0 AND url LIKE \'http%\' ORDER BY last_visit_time DESC LIMIT ' + HISTORY_IMPORT_LIMIT);
    const entries = [];
    const seen = new Set();
    for (const row of rows) {
      const url = typeof row.url === 'string' ? row.url : '';
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const sec = Number(row.lastVisitSec) || 0;
      entries.push({
        id: newId(),
        url,
        title: typeof row.title === 'string' ? row.title.slice(0, 512) : '',
        favicon: '',
        lastVisit: sec > 0 ? sec * 1000 : Date.now(),
        visitCount: Number.isFinite(row.visitCount) && row.visitCount > 0 ? Math.floor(row.visitCount) : 1
      });
    }
    return entries;
  }

  function readLogins(stageSrc, decryptor) {
    const rows = queryAll(path.join(stageSrc, 'Login Data'),
      'SELECT origin_url AS origin, username_value AS username, password_value AS password FROM logins');
    const out = { logins: [], encrypted: 0, empty: 0 };
    for (const row of rows) {
      const origin = typeof row.origin === 'string' ? row.origin : '';
      const username = typeof row.username === 'string' ? row.username : '';
      const blob = row.password ? Buffer.from(row.password) : null;
      if (!origin || !blob || !blob.length) {
        out.empty += 1;
        continue;
      }
      const result = decryptor.password(blob);
      if (!result.ok) {
        if (result.reason === 'app-bound') out.encrypted += 1;
        else out.encrypted += 1;
        continue;
      }
      if (result.value.length < 1 || result.value.length > 1024) continue;
      out.logins.push({ origin, username, password: result.value });
    }
    return out;
  }

  function readCookies(stageSrc, decryptor) {
    const rows = queryAll(path.join(stageSrc, COOKIE_REL),
      'SELECT host_key AS host, name, path, value, encrypted_value AS enc, is_secure AS secure, ' +
      'is_httponly AS httpOnly, samesite AS sameSite, is_persistent AS persistent, ' +
      '(expires_utc/1000000 - ' + CHROME_EPOCH_OFFSET_SECONDS + ') AS expiresSec FROM cookies');
    const out = { cookies: [], appBound: 0, noKey: 0, errors: 0 };
    for (const row of rows) {
      const host = typeof row.host === 'string' ? row.host : '';
      const name = typeof row.name === 'string' ? row.name : '';
      if (!host) continue;
      let value = typeof row.value === 'string' ? row.value : '';
      const blob = row.enc ? Buffer.from(row.enc) : null;
      if (blob && blob.length) {
        const result = decryptor.cookie(blob, host);
        if (!result.ok) {
          if (result.reason === 'app-bound') out.appBound += 1;
          else if (result.reason === 'no-key') out.noKey += 1;
          else out.errors += 1;
          continue;
        }
        value = result.value;
      }
      out.cookies.push({
        host,
        name,
        value,
        path: typeof row.path === 'string' && row.path ? row.path : '/',
        secure: row.secure === 1,
        httpOnly: row.httpOnly === 1,
        sameSite: row.sameSite,
        persistent: row.persistent === 1,
        expiresSec: Number(row.expiresSec) || 0
      });
    }
    return out;
  }

  /* ---- writing the new profile ------------------------------------------ */

  /** A unique Nimbus profile name from Chrome's display name. */
  function uniqueName(chromeName) {
    const cleaned = cleanName(chromeName);
    let base = cleaned.ok ? cleaned.name : 'Imported profile';
    if (nameTaken(ctx.profiles.all(), base, null)) {
      const suffix = ' (Chrome)';
      const candidate = base.slice(0, MAX_NAME - suffix.length).trim() + suffix;
      base = candidate;
    }
    for (let n = 2; nameTaken(ctx.profiles.all(), base, null) && n < 1000; n += 1) {
      const suffix = ' ' + n;
      base = (cleaned.ok ? cleaned.name : 'Imported profile').slice(0, MAX_NAME - suffix.length).trim() + suffix;
    }
    return base;
  }

  function buildSettings(prefs, accent, report) {
    const settings = Object.assign(defaultSettings(), { accent });
    const engine = convertSearchEngine(prefs);
    if (engine && !settings.searchEngines.some((e) => e.id === engine.id)) {
      settings.searchEngines = settings.searchEngines.concat([engine]);
      settings.searchEngine = engine.id;
      report.settings.searchEngine = engine.name;
    }
    const home = convertHomepage(prefs);
    if (home) {
      settings.homeUrl = home;
      settings.showHomeButton = true;
      report.settings.homepage = true;
    }
    return settings;
  }

  function cookieSetArgs(cookie, nowSec) {
    const host = cookie.host;
    const leadingDot = host.charAt(0) === '.';
    const bareHost = leadingDot ? host.slice(1) : host;
    if (!bareHost) return null;
    const url = (cookie.secure ? 'https://' : 'http://') + bareHost + (cookie.path || '/');
    const args = {
      url,
      name: cookie.name,
      value: cookie.value,
      path: cookie.path || '/',
      secure: !!cookie.secure,
      httpOnly: !!cookie.httpOnly
    };
    // A host_key with a leading dot is a domain cookie; otherwise host-only.
    if (leadingDot) args.domain = host;
    if (cookie.sameSite === 0) args.sameSite = 'no_restriction';
    else if (cookie.sameSite === 1) args.sameSite = 'lax';
    else if (cookie.sameSite === 2) args.sameSite = 'strict';
    else args.sameSite = 'unspecified';
    if (cookie.persistent && cookie.expiresSec > 0) args.expirationDate = cookie.expiresSec;
    return args;
  }

  async function injectCookies(runtime, cookies, report) {
    if (!cookies.length) return;
    const ses = runtime.session();
    const nowSec = Date.now() / 1000;
    for (const cookie of cookies) {
      if (cookie.persistent && cookie.expiresSec > 0 && cookie.expiresSec <= nowSec) {
        report.cookies.expired += 1;
        continue;
      }
      const args = cookieSetArgs(cookie, nowSec);
      if (!args) {
        report.cookies.failed += 1;
        continue;
      }
      try {
        await ses.cookies.set(args);
        report.cookies.imported += 1;
      } catch (err) {
        report.cookies.failed += 1;
      }
    }
    try {
      await ses.cookies.flushStore();
    } catch (err) {
      // Best effort.
    }
  }

  function freshReport(source) {
    return {
      chromeName: source.chromeName.slice(0, 120),
      browser: source.browser,
      newName: '',
      newProfileId: null,
      status: 'working',
      error: '',
      bookmarks: { imported: 0 },
      history: { imported: 0 },
      passwords: { imported: 0, duplicates: 0, encrypted: 0, storageOff: false },
      cookies: { imported: 0, appBound: 0, expired: 0, noKey: 0, failed: 0 },
      settings: { searchEngine: null, homepage: false },
      extensions: { reAddable: [], webStore: [] }
    };
  }

  /** Import one Chrome profile into one new Nimbus profile. */
  async function importOne(current, token) {
    const source = discovered.get(token);
    if (!source) throw new ChromeImportError('not-found');
    const report = freshReport(source);
    current.reports.push(report);
    setPhase(current, 'preparing', report.chromeName);

    if (ctx.profiles.count() >= MAX_PROFILES) {
      report.status = 'skipped';
      report.error = 'limit';
      emit(current);
      return;
    }
    if (looksOpen(source.basePath)) throw stamp(report, new ChromeImportError('chrome-open'));

    const newProfileId = ctx.profiles.newId();
    const name = uniqueName(source.chromeName);
    const accent = firstFreeAccent(ctx.profiles.all(), null);
    const fields = ctx.profiles.validateFields({ name, accent, glyph: 'initial' }, true, null);
    if (!fields.ok) throw stamp(report, new ChromeImportError('invalid'));
    report.newName = fields.values.name;

    const stage = path.join(profilesRoot, '.chrome-import-' + newProfileId);
    const stageSrc = path.join(stage, 'src');
    const stageStore = path.join(stage, 'store');
    const finalStore = path.join(profilesRoot, newProfileId);
    let committed = false;

    try {
      await fs.promises.mkdir(stageStore, { recursive: true, mode: 0o700 });
      await fs.promises.mkdir(stageSrc, { recursive: true, mode: 0o700 });

      setPhase(current, 'reading', report.chromeName);
      checkCancel(current);
      await stageSource(source, stageSrc);
      checkCancel(current);

      const { keys } = keysForInstall(source.localStatePath);
      const decryptor = createDecryptor(process.platform, keys);

      const cats = current.categories;
      const prefs = readJsonFile(path.join(stageSrc, 'Preferences')) || {};
      const securePrefs = readJsonFile(path.join(stageSrc, 'Secure Preferences')) || {};

      // Bookmarks and history go into store files written before the commit.
      let bookmarkNodes = [];
      if (cats.bookmarks) {
        bookmarkNodes = convertBookmarks(readJsonFile(path.join(stageSrc, 'Bookmarks')));
        report.bookmarks.imported = bookmarkNodes.filter((n) => n.type === 'bookmark').length;
      }
      let historyEntries = [];
      if (cats.history) {
        historyEntries = readHistory(stageSrc);
        report.history.imported = historyEntries.length;
      }
      if (cats.extensions) {
        const list = listExtensions(prefs, securePrefs);
        report.extensions.reAddable = list.filter((e) => e.reAddable).map((e) => e.name).slice(0, 200);
        report.extensions.webStore = list.filter((e) => !e.reAddable).map((e) => e.name).slice(0, 200);
      }

      // Decrypt passwords and cookies now (before the commit): failures here
      // must leave nothing behind.
      let logins = null;
      if (cats.passwords) logins = readLogins(stageSrc, decryptor);
      let cookieData = null;
      if (cats.cookies) cookieData = readCookies(stageSrc, decryptor);
      checkCancel(current);

      // Write the new profile's store files into the staging directory.
      setPhase(current, 'writing', report.chromeName);
      const settings = buildSettings(cats.settings ? prefs : null, fields.values.accent, report);
      await fs.promises.writeFile(path.join(stageStore, 'settings.json'), JSON.stringify(settings, null, 2), 'utf8');
      if (cats.bookmarks) {
        await fs.promises.writeFile(path.join(stageStore, 'bookmarks.json'), JSON.stringify({ version: 1, nodes: bookmarkNodes }, null, 2), 'utf8');
      }
      if (cats.history) {
        await fs.promises.writeFile(path.join(stageStore, 'history.json'), JSON.stringify({ version: 1, entries: historyEntries }), 'utf8');
      }
      checkCancel(current);

      // Commit: move the store into place and register the profile.
      fs.renameSync(stageStore, finalStore);
      const entry = {
        id: newProfileId,
        name: fields.values.name,
        accent: fields.values.accent,
        glyph: fields.values.glyph,
        createdAt: Date.now()
      };
      if (!ctx.profiles.register(entry)) {
        await fs.promises.rm(finalStore, { recursive: true, force: true }).catch(() => {});
        throw stamp(report, new ChromeImportError('io'));
      }
      committed = true;
      report.newProfileId = newProfileId;

      const runtime = ctx.profiles.runtime(newProfileId);

      // Passwords through the vault, under the same rules and limits as CSV import.
      if (cats.passwords && logins && runtime) {
        await ctx.passwords.ready();
        if (!ctx.passwords.canStore(runtime)) {
          report.passwords.storageOff = true;
          report.passwords.encrypted += 0;
        } else if (logins.logins.length) {
          const rows = [['name', 'url', 'username', 'password']];
          for (const login of logins.logins) rows.push([hostForCsv(login.origin), login.origin, login.username, login.password]);
          const result = await runtime.vault.importRows(rows);
          if (result && result.ok) {
            report.passwords.imported = result.imported;
            report.passwords.duplicates = result.duplicates;
          }
        }
        report.passwords.encrypted = logins.encrypted;
      }

      // Cookies into the new profile's own Electron session.
      if (cats.cookies && cookieData && runtime) {
        report.cookies.appBound = cookieData.appBound;
        report.cookies.noKey = cookieData.noKey;
        report.cookies.failed += cookieData.errors;
        setPhase(current, 'cookies', report.chromeName);
        await injectCookies(runtime, cookieData.cookies, report);
      }

      report.status = 'done';
      emit(current);
    } finally {
      await fs.promises.rm(stage, { recursive: true, force: true }).catch(() => {});
      if (!committed) {
        await fs.promises.rm(finalStore, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  function hostForCsv(origin) {
    try {
      return new URL(origin).host;
    } catch (err) {
      return origin;
    }
  }

  function stamp(report, err) {
    report.status = 'failed';
    report.error = err.code || 'io';
    return err;
  }

  /* ---- the job ---------------------------------------------------------- */

  function readCategories(input) {
    const source = isPlainObject(input) ? input : {};
    const out = {};
    for (const key of CATEGORIES) out[key] = source[key] !== false;
    return out;
  }

  function start(request, caller) {
    const opts = isPlainObject(request) ? request : {};
    const tokens = Array.isArray(opts.tokens) ? opts.tokens.filter((t) => typeof t === 'string' && discovered.has(t)) : [];
    if (!tokens.length) return { ok: false, error: 'not-found' };
    if (job) return { ok: false, error: 'busy' };
    if (ctx.clone && ctx.clone.isRunning && ctx.clone.isRunning()) return { ok: false, error: 'busy' };

    job = {
      id: newId(),
      tokens: tokens.slice(0, MAX_PROFILES),
      categories: readCategories(opts.categories),
      phase: 'preparing',
      currentName: '',
      reports: [],
      cancelRequested: false
    };
    const started = job;
    run(started, caller).catch((err) => {
      console.error('[nimbus] chrome import ended unexpectedly:', err && err.message ? err.message : err);
    });
    return { ok: true, jobId: started.id };
  }

  function cancel(jobId) {
    if (!job || job.id !== jobId) return { ok: false, error: 'not-found' };
    job.cancelRequested = true;
    return { ok: true };
  }

  function abort() {
    if (job) job.cancelRequested = true;
  }

  async function run(current, caller) {
    try {
      for (const token of current.tokens) {
        if (current.cancelRequested) break;
        try {
          await importOne(current, token);
        } catch (err) {
          const code = err instanceof ChromeImportError ? err.code : 'io';
          const report = current.reports[current.reports.length - 1];
          if (report && report.status === 'working') {
            report.status = code === 'cancelled' ? 'cancelled' : 'failed';
            report.error = code === 'cancelled' ? '' : code;
          }
          if (code === 'cancelled') break;
        }
        // Let the UI breathe between profiles.
        await sleep(10);
      }
    } finally {
      current.phase = current.cancelRequested ? 'cancelled' : 'done';
      if (job === current) job = null;
      emit(current);
      ctx.profiles.emitChanged();
    }
  }

  return { detect, chooseFolder, start, cancel, abort, current, isRunning };
}

module.exports = {
  create,
  // Exposed for the unit tests:
  versionPrefix,
  deriveCbcKey,
  decryptCbc,
  decryptGcm,
  stripCookieDomainHash,
  createDecryptor,
  convertBookmarks,
  convertTemplateUrl,
  convertSearchEngine,
  convertHomepage,
  listExtensions,
  chromeSecondsToMs,
  CATEGORIES,
  CHROME_EPOCH_OFFSET_SECONDS,
  CBC_SALT,
  CBC_IV,
  LINUX_PEANUTS
};
