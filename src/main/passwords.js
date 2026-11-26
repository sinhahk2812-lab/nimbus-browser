'use strict';

/**
 * Password manager glue (features spec F3.3, F3.6, F3.8, F3.10): protection
 * level and the safeStorage adapter of the vaults, save / update offers, fill
 * offers, the Passwords page operations and the clipboard auto-clear.
 *
 * Rules that hold throughout this file:
 *   - the origin of a message from a web page is the sender frame's own
 *     origin, read by ipc.js; payloads never carry one;
 *   - a plain password is sent to exactly two places: the page it was saved
 *     for (after an explicit choice, with the origin checked again) and
 *     nimbus://passwords/ on Reveal. Never to the browser UI;
 *   - nothing here logs.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, safeStorage, clipboard, dialog, shell, webContents } = require('electron');
const csv = require('./csv');
const vaults = require('./vault');

const LINUX_KEYRINGS = ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'];
const PENDING_MS = 30000;
const OFFER_MS = 5 * 60000;
const BLUR_GRACE_MS = 2000;
const UNDO_MS = 10000;
const CLIPBOARD_CLEAR_MS = 30000;
const RATE_WINDOW_MS = 10000;
const RATE_MAX = 10;
const MAX_FILL_LOGINS = 20;
const PASSWORDS_PAGE_PREFIX = 'nimbus://passwords/';
const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
const MAX_IMPORT_ROWS = 20000;
const EXPORT_NAME = 'Nimbus passwords.csv';

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function create(ctx) {
  /* ---- protection level (F3.3) ---------------------------------------- */

  let level = { protection: 'none', backend: 'unavailable' };
  let levelPromise = null;

  function testOverride(name) {
    if (app.isPackaged) return '';
    const value = process.env[name];
    return typeof value === 'string' ? value : '';
  }

  async function computeLevel() {
    await app.whenReady();
    const forced = testOverride('NIMBUS_TEST_PASSWORD_PROTECTION');
    if (forced === 'none') return { protection: 'none', backend: 'unavailable' };
    let available = false;
    try {
      available = (await safeStorage.isAsyncEncryptionAvailable()) === true;
    } catch (err) {
      available = false;
    }
    if (!available) return { protection: 'none', backend: 'unavailable' };
    let protection = 'os';
    let backend = process.platform === 'darwin' ? 'keychain' : process.platform === 'win32' ? 'dpapi' : 'unknown';
    if (process.platform === 'linux') {
      try {
        backend = safeStorage.getSelectedStorageBackend();
      } catch (err) {
        backend = 'unknown';
      }
      if (LINUX_KEYRINGS.indexOf(backend) === -1) {
        // The key is a constant built into Chromium: obfuscation, not encryption.
        protection = 'weak';
        backend = 'basic_text';
      }
    } else if (process.platform !== 'darwin' && process.platform !== 'win32') {
      protection = 'weak';
      backend = 'basic_text';
    }
    if (forced === 'os' || forced === 'weak') protection = forced;
    return { protection, backend };
  }

  /** Compute the level again; resolves when it is known. */
  function refreshLevel() {
    const run = computeLevel().then((value) => {
      level = value;
    }, () => {
      level = { protection: 'none', backend: 'unavailable' };
    });
    levelPromise = run;
    return run;
  }

  function ready() {
    return levelPromise || refreshLevel();
  }

  /** What every vault encrypts with. */
  const cryptoAdapter = {
    protection: () => level.protection,
    async encrypt(text) {
      await ready();
      if (level.protection === 'none') return 'plain:' + Buffer.from(text, 'utf8').toString('base64');
      return (await safeStorage.encryptStringAsync(text)).toString('base64');
    },
    async decrypt(secret) {
      await ready();
      if (secret.slice(0, 6) === 'plain:') {
        return { ok: true, value: Buffer.from(secret.slice(6), 'base64').toString('utf8'), reEncrypt: level.protection === 'os' };
      }
      if (level.protection === 'none') return { ok: false };
      try {
        const out = await safeStorage.decryptStringAsync(Buffer.from(secret, 'base64'));
        if (!out || typeof out.result !== 'string') return { ok: false };
        return { ok: true, value: out.result, reEncrypt: out.shouldReEncrypt === true };
      } catch (err) {
        return { ok: false };
      }
    }
  };

  /** The vault of a profile directory (profiles.js gives every runtime one). */
  function createVault(dir) {
    return vaults.createVault(dir, () => cryptoAdapter);
  }

  function canStore(runtime) {
    return level.protection === 'os' || runtime.store.settings.raw().allowWeakPasswordStorage === true;
  }

  function storageInfo(runtime) {
    return { protection: level.protection, canStore: canStore(runtime) };
  }

  /* ---- small helpers ---------------------------------------------------- */

  function contentsById(id) {
    if (!Number.isInteger(id)) return null;
    const wc = webContents.fromId(id);
    return wc && !wc.isDestroyed() ? wc : null;
  }

  /** The current committed origin of a tab's top document ('' when unknown). */
  function currentOrigin(wc) {
    try {
      const origin = wc.mainFrame ? wc.mainFrame.origin : '';
      return typeof origin === 'string' ? origin : '';
    } catch (err) {
      return '';
    }
  }

  function hostRecord(wc) {
    return wc && !wc.isDestroyed() ? ctx.windows.forGuest(wc) : null;
  }

  function sendToHost(wc, channel, payload) {
    const record = hostRecord(wc);
    if (record) ctx.windows.send(record, channel, payload);
  }

  /** 10 messages per 10 s per channel and tab; the rest is dropped. */
  const rates = new Map();
  function withinRate(wcId, channel) {
    let perTab = rates.get(wcId);
    if (!perTab) {
      perTab = {};
      rates.set(wcId, perTab);
    }
    const now = Date.now();
    const stamps = (perTab[channel] || []).filter((time) => now - time < RATE_WINDOW_MS);
    if (stamps.length >= RATE_MAX) {
      perTab[channel] = stamps;
      return false;
    }
    stamps.push(now);
    perTab[channel] = stamps;
    return true;
  }

  /* ---- capture -> save / update offer (F3.6) --------------------------- */

  /** wcId -> a captured sign-in waiting to learn whether it succeeded. */
  const pending = new Map();
  /** offerId -> offer (the password stays here, in main). */
  const offers = new Map();

  function dropPending(wcId) {
    const item = pending.get(wcId);
    if (!item) return;
    clearTimeout(item.timer);
    item.password = '';
    pending.delete(wcId);
  }

  function offerOf(wcId) {
    for (const offer of offers.values()) {
      if (offer.wcId === wcId) return offer;
    }
    return null;
  }

  function endOffer(offer) {
    if (!offers.has(offer.id)) return;
    offers.delete(offer.id);
    clearTimeout(offer.timer);
    offer.password = '';
    const wc = contentsById(offer.wcId);
    if (wc) sendToHost(wc, 'nimbus:passwords:offerEnded', { offerId: offer.id });
    else if (offer.record) ctx.windows.send(offer.record, 'nimbus:passwords:offerEnded', { offerId: offer.id });
  }

  function promote(wcId) {
    const item = pending.get(wcId);
    if (!item || !item.verdict || !item.confirmed) return;
    pending.delete(wcId);
    clearTimeout(item.timer);
    const wc = contentsById(wcId);
    const record = hostRecord(wc);
    if (!wc || !record || record.isPrivate || record.profileId !== item.profileId) {
      item.password = '';
      return;
    }
    const previous = offerOf(wcId);
    if (previous) endOffer(previous);
    const offer = {
      id: crypto.randomBytes(8).toString('hex'),
      wcId,
      record,
      profileId: item.profileId,
      kind: item.verdict.kind,
      loginId: item.verdict.id || null,
      origin: item.origin,
      username: item.username,
      password: item.password,
      timer: null
    };
    offer.timer = setTimeout(() => endOffer(offer), OFFER_MS);
    offers.set(offer.id, offer);
    // No password: the browser UI only ever learns the site and the username.
    ctx.windows.send(record, 'nimbus:passwords:offer', {
      offerId: offer.id,
      webContentsId: wcId,
      kind: offer.kind,
      origin: offer.origin,
      username: offer.username
    });
  }

  function onCapture(caller, origin, payload) {
    const wc = caller.sender;
    const wcId = wc.id;
    if (!withinRate(wcId, 'capture')) return;
    if (!isPlainObject(payload)) return;
    const username = payload.username;
    const password = payload.password;
    if (typeof username !== 'string' || username.length > vaults.MAX_USERNAME) return;
    if (typeof password !== 'string' || password.length < 1 || password.length > vaults.MAX_PASSWORD) return;
    const record = caller.record;
    if (!record || record.isPrivate) return;
    const runtime = ctx.profiles.of(record);
    if (!runtime) return;
    if (runtime.store.settings.raw().offerToSavePasswords !== true) return;

    // Registered at once: the navigation that follows a submission can commit
    // before the vault has been consulted.
    dropPending(wcId);
    const item = { origin, username, password, profileId: runtime.id, verdict: null, navigated: false, confirmed: false, timer: null };
    item.timer = setTimeout(() => {
      if (pending.get(wcId) === item) dropPending(wcId);
    }, PENDING_MS);
    pending.set(wcId, item);

    return ready().then(async () => {
      if (pending.get(wcId) !== item) return;
      if (!canStore(runtime) || runtime.dead || runtime.vault.isNever(origin)) {
        dropPending(wcId);
        return;
      }
      const logins = await runtime.vault.loginsFor(origin);
      if (pending.get(wcId) !== item) return;
      const verdict = vaults.classifyCapture(logins, username, password);
      if (verdict.kind === 'same') {
        dropPending(wcId);
        runtime.vault.touch(verdict.id);
        return;
      }
      item.verdict = verdict;
      promote(wcId);
    }).catch(() => {
      if (pending.get(wcId) === item) dropPending(wcId);
    });
  }

  /** The page says the sign-in form is gone (or, after a navigation, that the new page has none). */
  function onCaptureConfirmed(caller, origin) {
    const wcId = caller.sender.id;
    if (!withinRate(wcId, 'captureConfirmed')) return;
    const item = pending.get(wcId);
    if (!item) return;
    // Before a navigation only the document that captured may confirm.
    if (!item.navigated && origin !== item.origin) return;
    item.confirmed = true;
    promote(wcId);
  }

  function resolveOffer(caller, offerId, action, edits) {
    const offer = typeof offerId === 'string' ? offers.get(offerId) : null;
    const wc = offer ? contentsById(offer.wcId) : null;
    if (!offer || !wc || hostRecord(wc) !== caller.record) return { ok: false, error: 'not-found' };
    const runtime = ctx.profiles.of(caller.record);
    if (!runtime || runtime.id !== offer.profileId || caller.record.isPrivate) return { ok: false, error: 'not-found' };
    const { kind, origin, loginId } = offer;
    const password = offer.password;
    let username = offer.username;
    endOffer(offer);
    if (action === 'never') {
      runtime.vault.addNever(origin);
      return { ok: true };
    }
    if (action !== 'save') return { ok: true };
    if (kind === 'save' && isPlainObject(edits) && typeof edits.username === 'string' && edits.username.length <= vaults.MAX_USERNAME) {
      username = edits.username;
    }
    const write = kind === 'update' && loginId
      ? runtime.vault.setPassword(loginId, password).then((result) => (result.ok ? result : runtime.vault.save(origin, username, password)))
      : runtime.vault.save(origin, username, password);
    return write.then((result) => (result.ok ? { ok: true } : { ok: false, error: result.error }), () => ({ ok: false, error: 'failed' }));
  }

  /* ---- field focus -> fill offer (F3.6) -------------------------------- */

  /** wcId -> {token, origin, showing, armed, timer} */
  const fills = new Map();
  /** wcId -> {focus: latest token focused, blur: latest token blurred} */
  const focusState = new Map();

  function endFill(wcId, notify) {
    const fill = fills.get(wcId);
    if (!fill) return;
    clearTimeout(fill.timer);
    fills.delete(wcId);
    if (notify && fill.showing) {
      const wc = contentsById(wcId);
      if (wc) sendToHost(wc, 'nimbus:passwords:fillEnded', { webContentsId: wcId, token: fill.token });
    }
  }

  function finiteRect(rect) {
    if (!isPlainObject(rect)) return null;
    const out = {};
    for (const key of ['x', 'y', 'width', 'height']) {
      if (typeof rect[key] !== 'number' || !Number.isFinite(rect[key])) return null;
      out[key] = rect[key];
    }
    return out;
  }

  function onFieldFocus(caller, origin, payload) {
    const wc = caller.sender;
    const wcId = wc.id;
    if (!withinRate(wcId, 'fieldFocus')) return;
    if (!isPlainObject(payload) || !Number.isInteger(payload.token) || payload.token < 0) return;
    if (payload.kind !== 'username' && payload.kind !== 'password') return;
    const rect = finiteRect(payload.rect);
    if (!rect) return;
    const token = payload.token;
    const record = caller.record;
    const runtime = record ? ctx.profiles.of(record) : null;
    if (!runtime) return;
    if (runtime.store.settings.raw().offerToFillPasswords !== true) return;
    const state = focusState.get(wcId) || { focus: -1, blur: -1 };
    state.focus = token;
    focusState.set(wcId, state);

    return ready().then(() => runtime.vault.loginsFor(origin)).then((logins) => {
      // Nothing saved for this exact origin: the browser UI is told nothing at all.
      if (!logins.length || wc.isDestroyed()) return;
      const now = focusState.get(wcId);
      if (!now || now.focus !== token || now.blur === token) return;
      if (currentOrigin(wc) !== origin || hostRecord(wc) !== record) return;
      endFill(wcId, true);
      fills.set(wcId, { token, origin, showing: true, armed: false, timer: null });
      ctx.windows.send(record, 'nimbus:passwords:fillOffer', {
        webContentsId: wcId,
        token,
        origin,
        kind: payload.kind,
        rect,
        secure: /^https:/.test(origin) && payload.secureAction === true,
        logins: logins.slice(0, MAX_FILL_LOGINS).map((login) => ({ id: login.id, username: login.username }))
      });
    }).catch(() => {});
  }

  function onFieldBlur(caller, origin, payload) {
    const wcId = caller.sender.id;
    if (!withinRate(wcId, 'fieldBlur')) return;
    if (!isPlainObject(payload) || !Number.isInteger(payload.token)) return;
    const state = focusState.get(wcId);
    if (state) state.blur = payload.token;
    const fill = fills.get(wcId);
    if (!fill || fill.token !== payload.token || !fill.showing) return;
    fill.showing = false;
    fill.armed = false;
    sendToHost(caller.sender, 'nimbus:passwords:fillEnded', { webContentsId: wcId, token: fill.token });
    // A click in the browser UI's list blurs the page: the token stays good for a moment.
    clearTimeout(fill.timer);
    fill.timer = setTimeout(() => {
      if (fills.get(wcId) === fill) fills.delete(wcId);
    }, BLUR_GRACE_MS);
  }

  /** The browser UI of the window that hosts tab `wcId`, else null. */
  function hostedBy(caller, wcId) {
    const wc = contentsById(wcId);
    return wc && hostRecord(wc) === caller.record ? wc : null;
  }

  async function fill(caller, wcId, token, loginId) {
    const wc = hostedBy(caller, wcId);
    const pick = fills.get(wcId);
    if (!wc || !pick || pick.token !== token) return { ok: false, error: 'stale' };
    const runtime = ctx.profiles.of(caller.record);
    if (!runtime) return { ok: false, error: 'not-found' };
    const login = runtime.vault.get(loginId);
    if (!login) return { ok: false, error: 'not-found' };
    if (currentOrigin(wc) !== login.origin || pick.origin !== login.origin) return { ok: false, error: 'stale' };
    await ready();
    const password = await runtime.vault.reveal(login.id);
    if (password === null) return { ok: false, error: 'unreadable' };
    // The tab may have moved on while the secret was being read.
    if (wc.isDestroyed() || fills.get(wcId) !== pick || currentOrigin(wc) !== login.origin || hostRecord(wc) !== caller.record) {
      return { ok: false, error: 'stale' };
    }
    pick.showing = false;
    pick.armed = false;
    wc.mainFrame.send('nimbus:passwords:fill', { token, origin: login.origin, username: login.username, password });
    if (!caller.record.isPrivate) runtime.vault.touch(login.id);
    return { ok: true };
  }

  function setPickerArmed(caller, wcId, armed) {
    const pick = hostedBy(caller, wcId) ? fills.get(wcId) : null;
    if (pick) pick.armed = armed === true && pick.showing;
  }

  /** The browser UI closed the list itself (Escape, a press elsewhere) or never showed it. */
  function dismissPicker(caller, wcId) {
    const pick = hostedBy(caller, wcId) ? fills.get(wcId) : null;
    if (!pick) return;
    pick.showing = false;
    pick.armed = false;
  }

  /**
   * The browser UI switched away from a tab. A background tab's document is
   * not told (the UI only hides its panel), so a Passwords page is asked
   * here to hide a revealed password.
   */
  function tabHidden(caller, wcId) {
    const wc = hostedBy(caller, wcId);
    if (!wc) return;
    try {
      if (wc.getURL().slice(0, PASSWORDS_PAGE_PREFIX.length).toLowerCase() === PASSWORDS_PAGE_PREFIX) wc.send('nimbus:passwords:hide');
    } catch (err) {
      // The tab went away.
    }
  }

  /**
   * Keyboard relay: focus stays in the page while the list shows, so the
   * arrow keys (and Enter once a row is highlighted) are taken from the page
   * and sent to the browser UI as commands. Returns true when the key was taken.
   */
  function handleGuestInput(wc, event, input) {
    const pick = fills.get(wc.id);
    if (!pick || !pick.showing || !input || input.type !== 'keyDown') return false;
    if (input.control || input.alt || input.meta || input.shift) return false;
    let name = '';
    if (input.key === 'ArrowDown') name = 'fill-next';
    else if (input.key === 'ArrowUp') name = 'fill-prev';
    else if (input.key === 'Enter' && pick.armed) name = 'fill-choose';
    if (!name) return false;
    const record = hostRecord(wc);
    if (!record) return false;
    event.preventDefault();
    ctx.windows.send(record, 'nimbus:ui:command', { name });
    return true;
  }

  /* ---- tab life cycle (called by guests.js) ----------------------------- */

  function onNavigate(wc, url, httpResponseCode) {
    const wcId = wc.id;
    rates.delete(wcId);
    focusState.delete(wcId);
    endFill(wcId, true);
    const origin = vaults.originFromUrl(url) || '';
    const offer = offerOf(wcId);
    // Same-origin navigations (post-login redirects) keep the offer.
    if (offer && origin !== offer.origin) endOffer(offer);
    const item = pending.get(wcId);
    if (!item) return;
    if (httpResponseCode >= 400) {
      // The server refused the sign-in.
      dropPending(wcId);
      return;
    }
    item.navigated = true;
    item.confirmed = false;
  }

  /**
   * The document after a submission is ready: ask it whether a sign-in form
   * is (still) there. It answers with captureConfirmed when there is none.
   */
  function onDomReady(wc) {
    const item = pending.get(wc.id);
    if (!item || !item.navigated) return;
    try {
      if (/^https?:\/\//.test(currentOrigin(wc))) wc.mainFrame.send('nimbus:passwords:check');
    } catch (err) {
      // The frame went away.
    }
  }

  function onDestroyed(wcId) {
    rates.delete(wcId);
    focusState.delete(wcId);
    dropPending(wcId);
    const fillState = fills.get(wcId);
    if (fillState) {
      clearTimeout(fillState.timer);
      fills.delete(wcId);
    }
    const offer = offerOf(wcId);
    if (offer) endOffer(offer);
    exported.delete(wcId);
  }

  /* ---- clipboard auto-clear (F3.8) -------------------------------------- */

  let copied = null;   // { value, timer }

  function clearDelay() {
    const forced = Number(testOverride('NIMBUS_TEST_CLIPBOARD_CLEAR_MS'));
    return Number.isFinite(forced) && forced > 0 ? forced : CLIPBOARD_CLEAR_MS;
  }

  /** Is a password we copied possibly still on the clipboard? */
  function hasCopied() {
    return !!copied;
  }

  /**
   * Clear the clipboard if it still holds exactly the password we put there.
   * (Electron's clipboard reads are asynchronous.)
   */
  async function clearClipboardNow() {
    if (!copied) return;
    const value = copied.value;
    clearTimeout(copied.timer);
    copied = null;
    try {
      if ((await clipboard.readText()) === value) clipboard.clear();
    } catch (err) {
      // No clipboard on this system.
    }
  }

  async function copyWithClear(text) {
    if (typeof text !== 'string' || !text || text.length > vaults.MAX_PASSWORD) return false;
    if (copied) clearTimeout(copied.timer);
    copied = null;
    try {
      await clipboard.writeText(text);
    } catch (err) {
      return false;
    }
    if (copied) clearTimeout(copied.timer);
    const entry = { value: text, timer: null };
    entry.timer = setTimeout(() => {
      if (copied === entry) clearClipboardNow();
    }, clearDelay());
    copied = entry;
    return true;
  }

  /* ---- the Passwords page (F3.8, F3.10, F3.13) -------------------------- */

  function runtimeOf(caller) {
    const runtime = ctx.profiles.of(caller.record);
    if (!runtime) throw new Error('nimbus: this window has no profile');
    return runtime;
  }

  async function status(caller) {
    await refreshLevel();
    const runtime = runtimeOf(caller);
    return {
      protection: level.protection,
      backend: level.backend,
      canStore: canStore(runtime),
      optedIn: runtime.store.settings.raw().allowWeakPasswordStorage === true,
      count: runtime.vault.count(),
      isPrivate: !!caller.record.isPrivate
    };
  }

  async function list(caller) {
    await ready();
    return runtimeOf(caller).vault.list();
  }

  async function reveal(caller, id) {
    await ready();
    return runtimeOf(caller).vault.reveal(id);
  }

  async function copy(caller, id) {
    await ready();
    const password = await runtimeOf(caller).vault.reveal(id);
    return password === null ? false : copyWithClear(password);
  }

  function copyText(caller, text) {
    return copyWithClear(text);
  }

  async function add(caller, input) {
    await ready();
    const runtime = runtimeOf(caller);
    if (!canStore(runtime)) return { ok: false, error: 'storage-off' };
    return runtime.vault.add(input);
  }

  async function update(caller, id, patch) {
    await ready();
    const runtime = runtimeOf(caller);
    const value = isPlainObject(patch) ? patch : {};
    const newPassword = value.password !== undefined && value.password !== '';
    if (newPassword && !canStore(runtime)) return { ok: false, error: 'storage-off' };
    return runtime.vault.update(id, value);
  }

  /** undoToken -> {login, profileId, timer} */
  const removed = new Map();

  async function remove(caller, id) {
    const runtime = runtimeOf(caller);
    const login = await runtime.vault.remove(id);
    if (!login) return { ok: false, error: 'not-found' };
    const undoToken = crypto.randomBytes(12).toString('hex');
    const entry = { login, profileId: runtime.id, timer: null };
    entry.timer = setTimeout(() => removed.delete(undoToken), UNDO_MS);
    removed.set(undoToken, entry);
    return { ok: true, undoToken };
  }

  async function restore(caller, undoToken) {
    const runtime = runtimeOf(caller);
    const entry = typeof undoToken === 'string' ? removed.get(undoToken) : null;
    if (!entry || entry.profileId !== runtime.id) return { ok: false, error: 'expired' };
    removed.delete(undoToken);
    clearTimeout(entry.timer);
    return (await runtime.vault.restore(entry.login)) ? { ok: true } : { ok: false, error: 'expired' };
  }

  function removeNever(caller, origin) {
    if (typeof origin === 'string') runtimeOf(caller).vault.removeNever(origin);
    return { ok: true };
  }

  /** The explicit opt-in to storing passwords without real encryption. */
  function optIn(caller) {
    runtimeOf(caller).store.settings.set({ allowWeakPasswordStorage: true });
    return { ok: true };
  }

  function liveWindow(caller) {
    return caller.record && !caller.record.win.isDestroyed() ? caller.record.win : null;
  }

  async function importCsv(caller) {
    await ready();
    const runtime = runtimeOf(caller);
    if (!canStore(runtime)) return { ok: false, error: 'storage-off' };
    const win = liveWindow(caller);
    if (!win) return { ok: false, error: 'cancelled' };
    // The path comes from the dialog main opens itself, never from the page.
    const chosen = await dialog.showOpenDialog(win, {
      title: 'Import passwords',
      buttonLabel: 'Import',
      filters: [{ name: 'CSV files', extensions: ['csv'] }],
      properties: ['openFile']
    });
    if (!chosen || chosen.canceled || !chosen.filePaths || !chosen.filePaths.length) return { ok: false, error: 'cancelled' };
    let text;
    try {
      const file = chosen.filePaths[0];
      const info = await fs.promises.stat(file);
      if (!info.isFile()) return { ok: false, error: 'read-failed' };
      if (info.size > MAX_IMPORT_BYTES) return { ok: false, error: 'too-large' };
      text = await fs.promises.readFile(file, 'utf8');
    } catch (err) {
      return { ok: false, error: 'read-failed' };
    }
    if (runtime.dead) return { ok: false, error: 'read-failed' };
    return runtime.vault.importRows(csv.parse(text, { maxRows: MAX_IMPORT_ROWS + 1 }));
  }

  /** wcId of a Passwords page -> the file its last export wrote. */
  const exported = new Map();

  async function exportCsv(caller) {
    await ready();
    const runtime = runtimeOf(caller);
    const win = liveWindow(caller);
    if (!win) return { ok: false, error: 'cancelled' };
    const folder = runtime.store.settings.get().downloadPath || ctx.defaultDownloadPath();
    const chosen = await dialog.showSaveDialog(win, {
      title: 'Export passwords',
      buttonLabel: 'Export',
      defaultPath: path.join(folder, EXPORT_NAME),
      filters: [{ name: 'CSV files', extensions: ['csv'] }]
    });
    if (!chosen || chosen.canceled || !chosen.filePath) return { ok: false, error: 'cancelled' };
    const target = chosen.filePath;
    const temp = target + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    try {
      const out = await runtime.vault.exportCsv();
      await fs.promises.writeFile(temp, out.text, { encoding: 'utf8', mode: 0o600 });
      await fs.promises.chmod(temp, 0o600).catch(() => {});
      await fs.promises.rename(temp, target);
      exported.set(caller.sender.id, target);
      return { ok: true, exported: out.exported, skipped: out.skipped, path: target };
    } catch (err) {
      await fs.promises.unlink(temp).catch(() => {});
      return { ok: false, error: 'write-failed' };
    }
  }

  function showExported(caller, file) {
    if (typeof file !== 'string' || exported.get(caller.sender.id) !== file) return false;
    if (!fs.existsSync(file)) return false;
    shell.showItemInFolder(file);
    return true;
  }

  /** "Clear browsing data" → Saved passwords. */
  function clearSince(runtime, since) {
    return runtime.vault.clear(since);
  }

  /** A profile is gone: forget what was pending for it. */
  function forgetProfile(profileId) {
    for (const offer of Array.from(offers.values())) {
      if (offer.profileId === profileId) endOffer(offer);
    }
    for (const [wcId, item] of Array.from(pending.entries())) {
      if (item.profileId === profileId) dropPending(wcId);
    }
    for (const [token, entry] of Array.from(removed.entries())) {
      if (entry.profileId === profileId) {
        clearTimeout(entry.timer);
        removed.delete(token);
      }
    }
  }

  return {
    refreshLevel,
    ready,
    createVault,
    canStore,
    storageInfo,
    // guest web pages
    onCapture,
    onCaptureConfirmed,
    onFieldFocus,
    onFieldBlur,
    // browser UI
    resolveOffer,
    fill,
    setPickerArmed,
    dismissPicker,
    tabHidden,
    // guests.js
    handleGuestInput,
    onNavigate,
    onDomReady,
    onDestroyed,
    // the Passwords page
    status,
    list,
    reveal,
    copy,
    copyText,
    add,
    update,
    remove,
    restore,
    removeNever,
    optIn,
    importCsv,
    exportCsv,
    showExported,
    // other modules
    clearSince,
    hasCopied,
    clearClipboardNow,
    forgetProfile
  };
}

module.exports = { create };
