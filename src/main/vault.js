'use strict';

/**
 * The password vault of one profile (features spec F3.4, F3.7, F3.10):
 * <profile dir>/passwords.json, written with mode 0600.
 *
 * Pure except for the injected crypto adapter, so the rules can be checked
 * from plain Node:
 *
 *   crypto = {
 *     protection(): 'os' | 'weak' | 'none',
 *     encrypt(text): Promise<string>,                       // the stored `secret`
 *     decrypt(secret): Promise<{ok, value?, reEncrypt?}>    // ok:false = unreadable here
 *   }
 *
 * Nothing in this file logs, and no error message carries a password.
 */

const crypto = require('crypto');
const { JsonFile } = require('./store');
const csv = require('./csv');

const MAX_LOGINS = 10000;
const MAX_NEVER = 2000;
const MAX_USERNAME = 256;
const MAX_PASSWORD = 1024;
const MAX_SECRET = 16384;
const MAX_IMPORT_ROWS = 20000;
const PROTECTIONS = ['os', 'weak', 'none'];
const EXPORT_HEADER = ['name', 'url', 'username', 'password'];
const HEADER_ALIASES = { login_uri: 'url', login_username: 'username', login_password: 'password' };

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The origin of an http(s) URL (lower-case scheme and host, port only when it
 * is not the default), or null. This is the only thing ever stored for a site.
 */
function originFromUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 4096) return null;
  let parsed;
  try {
    parsed = new URL(value);
  } catch (err) {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!parsed.hostname) return null;
  const origin = parsed.origin;
  return typeof origin === 'string' && /^https?:\/\/[^/]+$/.test(origin) ? origin : null;
}

/** Like originFromUrl, but a value without a scheme is taken as https. */
function originFromSite(value) {
  if (typeof value !== 'string') return null;
  const site = value.trim();
  if (!site) return null;
  return originFromUrl(/^[a-z][a-z0-9+.-]*:\/\//i.test(site) ? site : 'https://' + site);
}

/** Is `value` exactly an origin as this file stores it? */
function isOrigin(value) {
  return typeof value === 'string' && originFromUrl(value) === value;
}

function hostOfOrigin(origin) {
  return String(origin).replace(/^https?:\/\//, '');
}

function validUsername(value) {
  return typeof value === 'string' && value.length <= MAX_USERNAME;
}

function validPassword(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= MAX_PASSWORD;
}

function newLoginId() {
  return crypto.randomBytes(8).toString('hex');
}

/** Order of the Passwords page and of the export: host without "www.", then username. */
function compareLogins(a, b) {
  const hostA = hostOfOrigin(a.origin).replace(/^www\./, '');
  const hostB = hostOfOrigin(b.origin).replace(/^www\./, '');
  return hostA.localeCompare(hostB) || a.username.localeCompare(b.username) || (a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0);
}

function defaults() {
  return { version: 1, protection: 'none', logins: [], never: [] };
}

function normalise(raw, base) {
  if (!isPlainObject(raw)) return base;
  if (PROTECTIONS.indexOf(raw.protection) !== -1) base.protection = raw.protection;
  const pairs = new Set();
  const ids = new Set();
  if (Array.isArray(raw.logins)) {
    for (const item of raw.logins) {
      if (base.logins.length >= MAX_LOGINS) break;
      if (!isPlainObject(item) || !isOrigin(item.origin) || !validUsername(item.username)) continue;
      if (typeof item.secret !== 'string' || !item.secret || item.secret.length > MAX_SECRET) continue;
      const pair = item.origin + '\n' + item.username;
      if (pairs.has(pair)) continue;
      let id = typeof item.id === 'string' && /^[0-9a-f]{8,32}$/.test(item.id) ? item.id : newLoginId();
      while (ids.has(id)) id = newLoginId();
      pairs.add(pair);
      ids.add(id);
      const createdAt = Number.isFinite(item.createdAt) ? item.createdAt : Date.now();
      base.logins.push({
        id,
        origin: item.origin,
        username: item.username,
        secret: item.secret,
        createdAt,
        updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : createdAt,
        lastUsedAt: Number.isFinite(item.lastUsedAt) ? item.lastUsedAt : 0,
        timesUsed: Number.isInteger(item.timesUsed) && item.timesUsed >= 0 ? item.timesUsed : 0
      });
    }
  }
  if (Array.isArray(raw.never)) {
    for (const origin of raw.never) {
      if (base.never.length >= MAX_NEVER) break;
      if (isOrigin(origin) && base.never.indexOf(origin) === -1) base.never.push(origin);
    }
  }
  return base;
}

/**
 * Decide what a captured sign-in means for the logins saved for its origin
 * (F3.6). `logins` are the readable logins of that origin with their
 * passwords.
 * @returns {{kind: 'same'|'update'|'save', id?: string}}
 */
function classifyCapture(logins, username, password) {
  const sameUser = logins.find((login) => login.username === username);
  if (sameUser) return sameUser.password === password ? { kind: 'same', id: sameUser.id } : { kind: 'update', id: sameUser.id };
  if (username === '' && logins.length === 1) {
    return logins[0].password === password ? { kind: 'same', id: logins[0].id } : { kind: 'update', id: logins[0].id };
  }
  return { kind: 'save' };
}

/**
 * @param {string} dir profile directory
 * @param {() => object} getCrypto returns the crypto adapter (resolved on use)
 */
function createVault(dir, getCrypto) {
  /** @type {JsonFile|null} read on first use */
  let file = null;
  let dead = false;
  const listeners = [];
  /** id -> {secret, ok}: whether a secret could be read, never the password. */
  const readable = new Map();
  let queue = Promise.resolve();

  function data() {
    if (!file) {
      file = new JsonFile(dir, 'passwords', defaults, normalise, { mode: 0o600 });
      if (dead) file.kill();
    }
    return file.data;
  }

  function adapter() {
    return getCrypto();
  }

  function changed() {
    if (dead) return;
    data().protection = adapter().protection();
    file.save();
    for (const listener of listeners.slice()) {
      try {
        listener();
      } catch (err) {
        // A listener must not break a write.
      }
    }
  }

  /** Run mutations one after another: every one of them awaits the crypto adapter. */
  function serial(fn) {
    const run = queue.then(fn, fn);
    queue = run.then(() => undefined, () => undefined);
    return run;
  }

  function find(id) {
    return typeof id === 'string' ? data().logins.find((login) => login.id === id) || null : null;
  }

  function findPair(origin, username) {
    return data().logins.find((login) => login.origin === origin && login.username === username) || null;
  }

  function publicLogin(login, unreadable) {
    return {
      id: login.id,
      origin: login.origin,
      username: login.username,
      createdAt: login.createdAt,
      updatedAt: login.updatedAt,
      lastUsedAt: login.lastUsedAt,
      unreadable: !!unreadable
    };
  }

  /** The password of a login, or null when it cannot be read on this computer. */
  async function decrypt(login) {
    const secret = login.secret;
    let result;
    try {
      result = await adapter().decrypt(secret);
    } catch (err) {
      result = { ok: false };
    }
    const ok = !!(result && result.ok && typeof result.value === 'string');
    readable.set(login.id, { secret, ok });
    if (!ok) return null;
    if (result.reEncrypt) reEncrypt(login.id, secret, result.value);
    return result.value;
  }

  /** The keyring appeared or its key rotated: store the secret again. */
  function reEncrypt(id, oldSecret, password) {
    serial(async () => {
      const login = find(id);
      if (!login || login.secret !== oldSecret || dead) return;
      let secret;
      try {
        secret = await adapter().encrypt(password);
      } catch (err) {
        return;
      }
      if (typeof secret !== 'string' || !secret || secret === oldSecret || login.secret !== oldSecret) return;
      login.secret = secret;
      readable.set(id, { secret, ok: true });
      changed();
    });
  }

  async function isReadable(login) {
    const known = readable.get(login.id);
    if (known && known.secret === login.secret) return known.ok;
    return (await decrypt(login)) !== null;
  }

  /** Everything the Passwords page lists. No secrets. */
  async function list() {
    const logins = data().logins.slice();
    const out = [];
    for (const login of logins) out.push(publicLogin(login, !(await isReadable(login))));
    out.sort(compareLogins);
    return { logins: out, never: data().never.slice().sort((a, b) => hostOfOrigin(a).localeCompare(hostOfOrigin(b))) };
  }

  function count() {
    return data().logins.length;
  }

  /**
   * Readable logins saved for exactly this origin (F3.7), most recently used
   * first, with their passwords. Main-process use only.
   */
  async function loginsFor(origin) {
    if (!isOrigin(origin)) return [];
    const matches = data().logins.filter((login) => login.origin === origin);
    const out = [];
    for (const login of matches) {
      const password = await decrypt(login);
      if (password !== null) out.push({ id: login.id, origin: login.origin, username: login.username, lastUsedAt: login.lastUsedAt, password });
    }
    out.sort((a, b) => b.lastUsedAt - a.lastUsedAt || a.username.localeCompare(b.username));
    return out;
  }

  /** A login without its secret, or null. */
  function get(id) {
    const login = find(id);
    return login ? { id: login.id, origin: login.origin, username: login.username } : null;
  }

  async function reveal(id) {
    const login = find(id);
    return login ? decrypt(login) : null;
  }

  function add(input) {
    return serial(async () => {
      const value = isPlainObject(input) ? input : {};
      const origin = originFromSite(value.site);
      if (!origin) return { ok: false, error: 'invalid-site' };
      if (!validUsername(value.username) || !validPassword(value.password)) return { ok: false, error: 'invalid' };
      if (findPair(origin, value.username)) return { ok: false, error: 'exists' };
      if (data().logins.length >= MAX_LOGINS) return { ok: false, error: 'limit' };
      const secret = await adapter().encrypt(value.password);
      if (findPair(origin, value.username)) return { ok: false, error: 'exists' };
      const now = Date.now();
      const login = { id: newLoginId(), origin, username: value.username, secret, createdAt: now, updatedAt: now, lastUsedAt: 0, timesUsed: 0 };
      data().logins.push(login);
      readable.set(login.id, { secret, ok: true });
      changed();
      return { ok: true, login: publicLogin(login, false) };
    });
  }

  function update(id, patch) {
    return serial(async () => {
      const login = find(id);
      if (!login) return { ok: false, error: 'not-found' };
      const value = isPlainObject(patch) ? patch : {};
      let origin = login.origin;
      let username = login.username;
      if (value.site !== undefined) {
        origin = originFromSite(value.site);
        if (!origin) return { ok: false, error: 'invalid-site' };
      }
      if (value.username !== undefined) {
        if (!validUsername(value.username)) return { ok: false, error: 'invalid' };
        username = value.username;
      }
      const newPassword = value.password !== undefined && value.password !== '';
      if (newPassword && !validPassword(value.password)) return { ok: false, error: 'invalid' };
      const other = findPair(origin, username);
      if (other && other !== login) return { ok: false, error: 'exists' };
      let secret = login.secret;
      if (newPassword) {
        secret = await adapter().encrypt(value.password);
        if (find(id) !== login) return { ok: false, error: 'not-found' };
        const clash = findPair(origin, username);
        if (clash && clash !== login) return { ok: false, error: 'exists' };
      }
      if (origin === login.origin && username === login.username && secret === login.secret) {
        return { ok: true, login: publicLogin(login, !(await isReadable(login))) };
      }
      login.origin = origin;
      login.username = username;
      if (newPassword) {
        login.secret = secret;
        readable.set(login.id, { secret, ok: true });
      }
      login.updatedAt = Date.now();
      changed();
      return { ok: true, login: publicLogin(login, !(await isReadable(login))) };
    });
  }

  /**
   * Store a sign-in the user agreed to save: a new login, or the new password
   * of the login that already has this origin and username.
   */
  function save(origin, username, password) {
    return serial(async () => {
      if (!isOrigin(origin) || !validUsername(username) || !validPassword(password)) return { ok: false, error: 'invalid' };
      const existing = findPair(origin, username);
      if (!existing && data().logins.length >= MAX_LOGINS) return { ok: false, error: 'limit' };
      const secret = await adapter().encrypt(password);
      const now = Date.now();
      const login = findPair(origin, username);
      if (login) {
        login.secret = secret;
        login.updatedAt = now;
        login.lastUsedAt = now;
        readable.set(login.id, { secret, ok: true });
        changed();
        return { ok: true, id: login.id, updated: true };
      }
      if (data().logins.length >= MAX_LOGINS) return { ok: false, error: 'limit' };
      const created = { id: newLoginId(), origin, username, secret, createdAt: now, updatedAt: now, lastUsedAt: now, timesUsed: 1 };
      data().logins.push(created);
      readable.set(created.id, { secret, ok: true });
      changed();
      return { ok: true, id: created.id, updated: false };
    });
  }

  /** Give an existing login a new password (the "Update password?" offer). */
  function setPassword(id, password) {
    return serial(async () => {
      if (!validPassword(password)) return { ok: false, error: 'invalid' };
      if (!find(id)) return { ok: false, error: 'not-found' };
      const secret = await adapter().encrypt(password);
      const login = find(id);
      if (!login) return { ok: false, error: 'not-found' };
      const now = Date.now();
      login.secret = secret;
      login.updatedAt = now;
      login.lastUsedAt = now;
      readable.set(login.id, { secret, ok: true });
      changed();
      return { ok: true, id: login.id, updated: true };
    });
  }

  /** Remove a login; resolves the removed record (for Undo) or null. */
  function remove(id) {
    return serial(async () => {
      const login = find(id);
      if (!login) return null;
      data().logins.splice(data().logins.indexOf(login), 1);
      readable.delete(login.id);
      changed();
      return login;
    });
  }

  /** Put back a record returned by remove(). */
  function restore(login) {
    return serial(async () => {
      if (!login || findPair(login.origin, login.username) || find(login.id)) return false;
      if (data().logins.length >= MAX_LOGINS) return false;
      data().logins.push(login);
      changed();
      return true;
    });
  }

  /** A saved login was used (filled, or typed again). */
  function touch(id) {
    const login = find(id);
    if (!login) return;
    login.lastUsedAt = Date.now();
    login.timesUsed += 1;
    // Not a change the Passwords page shows: write without notifying.
    if (!dead) file.save();
  }

  function isNever(origin) {
    return data().never.indexOf(origin) !== -1;
  }

  function addNever(origin) {
    if (!isOrigin(origin) || isNever(origin)) return false;
    if (data().never.length >= MAX_NEVER) return false;
    data().never.push(origin);
    changed();
    return true;
  }

  function removeNever(origin) {
    const index = data().never.indexOf(origin);
    if (index === -1) return false;
    data().never.splice(index, 1);
    changed();
    return true;
  }

  /** "Clear browsing data": logins created since `since`; everything (and the never list) for 0. */
  function clear(since) {
    return serial(async () => {
      const from = Number.isFinite(since) && since > 0 ? since : 0;
      const before = data().logins.length + data().never.length;
      data().logins = data().logins.filter((login) => login.createdAt < from);
      if (!from) data().never = [];
      for (const id of Array.from(readable.keys())) {
        if (!find(id)) readable.delete(id);
      }
      if (data().logins.length + data().never.length !== before) changed();
      return true;
    });
  }

  /**
   * Import parsed CSV rows (header row first). Never overwrites.
   * @returns {Promise<{ok: true, imported: number, duplicates: number, invalid: number}|{ok: false, error: 'not-csv'}>}
   */
  function importRows(rows) {
    return serial(async () => {
      if (!Array.isArray(rows) || !rows.length) return { ok: false, error: 'not-csv' };
      const columns = {};
      rows[0].forEach((name, index) => {
        let key = String(name).trim().toLowerCase();
        if (HEADER_ALIASES[key]) key = HEADER_ALIASES[key];
        if (columns[key] === undefined) columns[key] = index;
      });
      if (columns.url === undefined || columns.username === undefined || columns.password === undefined) {
        return { ok: false, error: 'not-csv' };
      }
      let imported = 0;
      let duplicates = 0;
      let invalid = 0;
      const body = rows.slice(1, 1 + MAX_IMPORT_ROWS);
      for (let i = 0; i < body.length; i += 1) {
        const row = body[i];
        const cell = (index) => (typeof row[index] === 'string' ? row[index] : '');
        const origin = originFromSite(cell(columns.url));
        const username = cell(columns.username);
        const password = cell(columns.password);
        if (!origin || !validUsername(username) || !validPassword(password)) {
          invalid += 1;
          continue;
        }
        if (findPair(origin, username)) {
          duplicates += 1;
          continue;
        }
        if (data().logins.length >= MAX_LOGINS) {
          invalid += body.length - i;
          break;
        }
        const secret = await adapter().encrypt(password);
        const now = Date.now();
        const login = { id: newLoginId(), origin, username, secret, createdAt: now, updatedAt: now, lastUsedAt: 0, timesUsed: 0 };
        data().logins.push(login);
        readable.set(login.id, { secret, ok: true });
        imported += 1;
      }
      if (imported) changed();
      return { ok: true, imported, duplicates, invalid };
    });
  }

  /** The export file as text (F3.10); unreadable logins are skipped. */
  async function exportCsv() {
    const logins = data().logins.slice().sort(compareLogins);
    const rows = [EXPORT_HEADER];
    let skipped = 0;
    for (const login of logins) {
      const password = await decrypt(login);
      if (password === null) {
        skipped += 1;
        continue;
      }
      rows.push([hostOfOrigin(login.origin), login.origin + '/', login.username, password]);
    }
    return { text: csv.stringify(rows), exported: rows.length - 1, skipped };
  }

  return {
    list,
    count,
    loginsFor,
    get,
    reveal,
    add,
    update,
    save,
    setPassword,
    remove,
    restore,
    touch,
    isNever,
    addNever,
    removeNever,
    clear,
    importRows,
    exportCsv,
    on(event, listener) {
      if (event === 'change' && typeof listener === 'function') listeners.push(listener);
    },
    flushSync() {
      if (file) file.flushSync();
    },
    settled() {
      return queue.then(() => (file ? file.settled() : undefined));
    },
    /** The profile is being deleted: never write again. */
    kill() {
      dead = true;
      if (file) file.kill();
    }
  };
}

module.exports = {
  createVault,
  classifyCapture,
  originFromUrl,
  originFromSite,
  isOrigin,
  hostOfOrigin,
  compareLogins,
  MAX_LOGINS,
  MAX_USERNAME,
  MAX_PASSWORD
};
