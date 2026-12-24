'use strict';

/**
 * End-to-end steps for "Import from Chrome".
 *
 * A synthetic Chrome "User Data" directory is generated here — a Local State
 * with two profiles, a Bookmarks tree and Preferences, and History, Login Data
 * and Cookies as real SQLite databases with Linux v10/"peanuts"-encrypted
 * values (the one decryption path that is fully testable without a keyring).
 * The import is then driven through the real nimbus://profiles/ page API, and
 * the result is checked on disk and in the new profile's Electron session.
 *
 * The plain-Node unit checks exercise the decryptors and the Chrome-format
 * parsers directly.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sleep, waitFor, assert, assertEqual, tempDir, ROOT } = require('./lib');

const CHROME_EPOCH_OFFSET_MS = 11644473600000;

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function peanutsKey() {
  return crypto.pbkdf2Sync('peanuts', 'saltysalt', 1, 16, 'sha1');
}

function encV10(key, plain) {
  const c = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from('v10'), c.update(plain), c.final()]);
}

/** A cookie value encrypted the way modern Chrome does: SHA-256(host) prefix. */
function cookieBlob(key, host, value) {
  const hashed = Buffer.concat([crypto.createHash('sha256').update(host).digest(), Buffer.from(value, 'utf8')]);
  return encV10(key, hashed);
}

function chromeTime(ms) {
  return BigInt(ms + CHROME_EPOCH_OFFSET_MS) * 1000n;
}

/**
 * Build a synthetic Chrome user-data directory. Returns the expected counts so
 * the test can assert against them.
 */
function buildSyntheticChrome(base) {
  const sqlite = require('node:sqlite');
  const key = peanutsKey();
  const now = Date.now();

  fs.mkdirSync(base, { recursive: true });
  writeJson(path.join(base, 'Local State'), {
    profile: { info_cache: { Default: { name: 'Alice' }, 'Profile 1': { name: 'Bob' } } },
    os_crypt: {}
  });

  /* ---- Default profile (Alice): the full set ---- */
  const def = path.join(base, 'Default');
  fs.mkdirSync(path.join(def, 'Network'), { recursive: true });

  writeJson(path.join(def, 'Bookmarks'), {
    roots: {
      bookmark_bar: { children: [
        { type: 'url', name: 'Example', url: 'https://example.com/' },
        { type: 'folder', name: 'Work', children: [{ type: 'url', name: 'Docs', url: 'https://docs.example/' }] }
      ] },
      other: { children: [{ type: 'url', name: 'Other', url: 'https://other.example/' }] }
    }
  });

  writeJson(path.join(def, 'Preferences'), {
    homepage: 'https://home.example/',
    homepage_is_newtabpage: false,
    default_search_provider_data: { template_url_data: {
      short_name: 'Example Search',
      url: 'https://search.example/?q={searchTerms}',
      suggestions_url: 'https://search.example/ac?q={searchTerms}'
    } },
    extensions: { settings: {
      aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: { location: 1, manifest: { name: 'Store Blocker' } },
      bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb: { location: 4, manifest: { name: 'Dev Helper' } }
    } }
  });

  const history = new sqlite.DatabaseSync(path.join(def, 'History'));
  history.exec('CREATE TABLE urls(id INTEGER PRIMARY KEY, url LONGVARCHAR, title LONGVARCHAR, visit_count INTEGER DEFAULT 0, typed_count INTEGER DEFAULT 0, last_visit_time INTEGER, hidden INTEGER DEFAULT 0)');
  const hi = history.prepare('INSERT INTO urls(url,title,visit_count,last_visit_time,hidden) VALUES(?,?,?,?,?)');
  hi.run('https://example.com/', 'Example Domain', 5, chromeTime(now - 1000), 0);
  hi.run('https://news.example/', 'News', 2, chromeTime(now - 50000), 0);
  hi.run('https://hidden.example/', 'Hidden', 1, chromeTime(now - 2000), 1); // hidden -> excluded
  hi.run('chrome://settings/', 'Settings', 9, chromeTime(now - 500), 0);      // non-http -> excluded
  history.close();

  const logins = new sqlite.DatabaseSync(path.join(def, 'Login Data'));
  logins.exec('CREATE TABLE logins(origin_url VARCHAR, username_value VARCHAR, password_value BLOB, signon_realm VARCHAR)');
  const li = logins.prepare('INSERT INTO logins(origin_url,username_value,password_value) VALUES(?,?,?)');
  li.run('https://site-a.example/login', 'alice', encV10(key, Buffer.from('pw-a-123')));
  li.run('https://site-b.example/', 'bob@example.com', encV10(key, Buffer.from('pw-b-456')));
  li.run('https://appbound.example/', 'carol', Buffer.concat([Buffer.from('v20'), crypto.randomBytes(40)])); // v20 -> encrypted, skipped
  logins.close();

  const cookies = new sqlite.DatabaseSync(path.join(def, 'Network', 'Cookies'));
  cookies.exec('CREATE TABLE cookies(creation_utc INTEGER, host_key TEXT, name TEXT, value TEXT, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, is_persistent INTEGER, encrypted_value BLOB)');
  const ci = cookies.prepare('INSERT INTO cookies(creation_utc,host_key,name,value,path,expires_utc,is_secure,is_httponly,samesite,is_persistent,encrypted_value) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
  const future = chromeTime(now + 7 * 24 * 3600 * 1000);
  const past = chromeTime(now - 24 * 3600 * 1000);
  ci.run(0, '.example.com', 'sid', '', '/', future, 1, 1, 1, 1, cookieBlob(key, '.example.com', 'SESSIONVALUE'));
  ci.run(0, 'host.example', 'hostonly', '', '/app', future, 0, 0, 2, 1, cookieBlob(key, 'host.example', 'HOSTVAL'));
  ci.run(0, '.expired.example', 'old', '', '/', past, 1, 0, 0, 1, cookieBlob(key, '.expired.example', 'OLD'));
  ci.run(0, '.appbound.example', 'ab', '', '/', future, 1, 0, 0, 1, Buffer.concat([Buffer.from('v20'), crypto.randomBytes(40)]));
  cookies.close();

  /* ---- Profile 1 (Bob): just one bookmark ---- */
  const p1 = path.join(base, 'Profile 1');
  writeJson(path.join(p1, 'Preferences'), {});
  writeJson(path.join(p1, 'Bookmarks'), {
    roots: { bookmark_bar: { children: [{ type: 'url', name: 'Bob Link', url: 'https://bob.example/' }] }, other: { children: [] } }
  });

  return {
    expect: {
      alice: { bookmarks: 3, history: 2, passwords: 2, passwordsEncrypted: 1, cookies: 2, cookiesExpired: 1, cookiesAppBound: 1 },
      bob: { bookmarks: 1 }
    }
  };
}

/* ------------------------------------------------------------------------ *
 * Plain-Node unit checks (decryptors + parsers), no app running.
 * ------------------------------------------------------------------------ */

function unitChecks(scratchDirs) {
  const ci = require(path.join(ROOT, 'src', 'main', 'chrome-import.js'));
  const key = peanutsKey();

  // version prefix detection
  assertEqual(ci.versionPrefix(Buffer.from('v10abc')), 'v10', 'prefix v10');
  assertEqual(ci.versionPrefix(Buffer.from('v11abc')), 'v11', 'prefix v11');
  assertEqual(ci.versionPrefix(Buffer.from('v20abc')), 'v20', 'prefix v20');
  assertEqual(ci.versionPrefix(Buffer.from('ab')), '', 'prefix too short');
  assertEqual(ci.versionPrefix(Buffer.from('xyz123')), '', 'prefix unrecognised');

  // Linux v10 ("peanuts") password round-trip with a known plaintext
  const linux = ci.createDecryptor('linux', { peanuts: key });
  const pw = linux.password(encV10(key, Buffer.from('hunter2!')));
  assert(pw.ok && pw.value === 'hunter2!', 'linux v10 password decrypts to the known plaintext', pw);

  // cookie: the 32-byte domain hash is stripped only when it matches
  const okCookie = linux.cookie(cookieBlob(key, '.example.com', 'abc=1'), '.example.com');
  assert(okCookie.ok && okCookie.value === 'abc=1', 'cookie domain-hash prefix stripped', okCookie);
  const noHash = linux.cookie(encV10(key, Buffer.from('plain-value')), 'some.host');
  assert(noHash.ok && noHash.value === 'plain-value', 'a cookie without a matching hash keeps its whole value', noHash);

  // v20 / App-Bound is reported, never guessed
  const ab = linux.cookie(Buffer.concat([Buffer.from('v20'), crypto.randomBytes(20)]), '.x.example');
  assert(!ab.ok && ab.reason === 'app-bound', 'v20 cookie is reported as app-bound', ab);

  // a value that needs a key we do not have is reported, not guessed
  const noKey = ci.createDecryptor('linux', {}).cookie(Buffer.concat([Buffer.from('v11'), crypto.randomBytes(32)]), 'h');
  assert(!noKey.ok && noKey.reason === 'no-key', 'v11 without a keyring key is reported as no-key', noKey);

  // Windows v10 GCM branch: a round-trip proves the format parsing/branching
  const winKey = crypto.randomBytes(32);
  const nonce = crypto.randomBytes(12);
  const gc = crypto.createCipheriv('aes-256-gcm', winKey, nonce);
  const body = Buffer.concat([gc.update(Buffer.from('winpw')), gc.final()]);
  const gblob = Buffer.concat([Buffer.from('v10'), nonce, body, gc.getAuthTag()]);
  const win = ci.createDecryptor('win32', { win: winKey });
  const winOut = win.password(gblob);
  assert(winOut.ok && winOut.value === 'winpw', 'windows v10 GCM branch decrypts a round-tripped value', winOut);
  const winV20 = win.password(Buffer.concat([Buffer.from('v20'), crypto.randomBytes(40)]));
  assert(!winV20.ok && winV20.reason === 'app-bound', 'windows v20 is reported app-bound', winV20);

  // bookmark tree flattening
  const nodes = ci.convertBookmarks({ roots: {
    bookmark_bar: { children: [
      { type: 'url', name: 'A', url: 'https://a.test/' },
      { type: 'folder', name: 'F', children: [{ type: 'url', name: 'B', url: 'https://b.test/' }] }
    ] },
    other: { children: [{ type: 'url', name: 'C', url: 'https://c.test/' }] }
  } });
  assertEqual(nodes.filter((n) => n.type === 'bookmark').length, 3, 'three bookmarks flattened');
  assertEqual(nodes.filter((n) => n.type === 'folder').length, 1, 'one folder flattened');
  const folder = nodes.find((n) => n.type === 'folder');
  assert(nodes.some((n) => n.title === 'B' && n.parentId === folder.id), 'nested bookmark keeps its folder parent');
  assert(nodes.some((n) => n.title === 'C' && n.parentId === 'other'), 'the "other" tree maps to the other root');

  // search-engine + homepage mapping
  const engine = ci.convertSearchEngine({ default_search_provider_data: { template_url_data: {
    short_name: 'My', url: 'https://s.test/?q={searchTerms}&x={count}', suggestions_url: 'https://s.test/ac?q={searchTerms}'
  } } });
  assert(engine && engine.name === 'My' && engine.searchUrl.indexOf('%s') !== -1 && engine.searchUrl.indexOf('{') === -1, 'template URL becomes a %s search URL', engine);
  assertEqual(ci.convertHomepage({ homepage: 'https://home.test/', homepage_is_newtabpage: false }), 'https://home.test/', 'homepage maps through');
  assertEqual(ci.convertHomepage({ homepage: 'https://home.test/', homepage_is_newtabpage: true }), '', 'a new-tab homepage maps to nothing');

  // extension listing: unpacked ones are flagged re-addable
  const exts = ci.listExtensions({ extensions: { settings: {
    aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: { location: 1, manifest: { name: 'Store Ext' } },
    bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb: { location: 4, manifest: { name: 'Dev Ext' } },
    cccccccccccccccccccccccccccccccc: { location: 1, manifest: { name: 'Theme', theme: {} } }
  } } }, {});
  assertEqual(exts.length, 2, 'the theme extension is skipped');
  assert(exts.some((e) => e.name === 'Dev Ext' && e.reAddable), 'an unpacked extension is re-addable');
  assert(exts.some((e) => e.name === 'Store Ext' && !e.reAddable), 'a Web Store extension is not re-addable');
}

/* ------------------------------------------------------------------------ *
 * App-driven acceptance steps
 * ------------------------------------------------------------------------ */

async function openProfilesPage(d) {
  const page = await d.go('nimbus://profiles/');
  await waitFor(() => page.evaluate(() => !!(window.nimbusPage && window.nimbusPage.chromeImport)), 'the chrome-import API on the Profiles page');
  return page;
}

async function runImport(page, tokens, categories) {
  await page.evaluate(() => {
    window.__imp = [];
    window.nimbusPage.chromeImport.onProgress((p) => window.__imp.push(p));
  });
  const started = await page.evaluate((args) => window.nimbusPage.chromeImport.start(args), { tokens: tokens, categories: categories || {} });
  assert(started && started.ok, 'the import job started', started);
  return waitFor(() => page.evaluate(() => {
    const list = window.__imp;
    const last = list[list.length - 1];
    return last && (last.phase === 'done' || last.phase === 'cancelled') ? last : null;
  }), 'the import to finish', { timeout: 30000 });
}

async function run(env) {
  const { step, launch, makeDriver, problems, scratchDirs } = env;

  const chromeDir = tempDir('nimbus-e2e-chrome-');
  scratchDirs.push(chromeDir);
  const expected = buildSyntheticChrome(chromeDir).expect;

  await step('chrome-import: detect two Chrome profiles and import them into new Nimbus profiles with data, passwords and cookies', async () => {
    const userDataDir = tempDir('nimbus-e2e-ci-');
    scratchDirs.push(userDataDir);
    const session = await launch({ userDataDir, problems, env: { NIMBUS_TEST_CHROME_DIR: chromeDir, NIMBUS_TEST_PASSWORD_PROTECTION: 'os' } });
    try {
      const d = makeDriver(session.app, session.ui);
      const page = await openProfilesPage(d);

      const detection = await page.evaluate(() => window.nimbusPage.chromeImport.detect());
      assert(detection && Array.isArray(detection.installs) && detection.installs.length >= 1, 'an install was detected', detection);
      const profilesFound = [];
      detection.installs.forEach((install) => install.profiles.forEach((p) => profilesFound.push(p)));
      const alice = profilesFound.find((p) => p.chromeName === 'Alice');
      const bob = profilesFound.find((p) => p.chromeName === 'Bob');
      assert(alice && bob, 'both Chrome profiles are listed by display name', profilesFound.map((p) => p.chromeName));

      const beforeCount = await page.evaluate(() => window.nimbusPage.profiles.list().then((l) => l.profiles.length));
      const final = await runImport(page, [alice.token, bob.token], {});
      assertEqual(final.reports.length, 2, 'two per-profile reports');
      const rAlice = final.reports.find((r) => r.chromeName === 'Alice');
      const rBob = final.reports.find((r) => r.chromeName === 'Bob');
      assertEqual(rAlice.status, 'done', 'Alice imported');
      assertEqual(rBob.status, 'done', 'Bob imported');

      // Counts in the report
      assertEqual(rAlice.bookmarks.imported, expected.alice.bookmarks, 'Alice bookmark count');
      assertEqual(rAlice.history.imported, expected.alice.history, 'Alice history count (hidden and non-http excluded)');
      assertEqual(rAlice.passwords.imported, expected.alice.passwords, 'Alice password count');
      assertEqual(rAlice.passwords.encrypted, expected.alice.passwordsEncrypted, 'Alice v20 password reported, not dropped');
      assertEqual(rAlice.cookies.imported, expected.alice.cookies, 'Alice cookie count');
      assertEqual(rAlice.cookies.expired, expected.alice.cookiesExpired, 'Alice expired cookie reported');
      assertEqual(rAlice.cookies.appBound, expected.alice.cookiesAppBound, 'Alice v20 cookie reported as app-bound');
      assertEqual(rAlice.settings.searchEngine, 'Example Search', 'Alice search engine mapped');
      assertEqual(rAlice.settings.homepage, true, 'Alice homepage mapped');
      assert(rAlice.extensions.webStore.indexOf('Store Blocker') !== -1, 'a Web Store extension is listed as not re-installable', rAlice.extensions);
      assert(rAlice.extensions.reAddable.indexOf('Dev Helper') !== -1, 'an unpacked extension is listed as re-addable', rAlice.extensions);
      assertEqual(rBob.bookmarks.imported, expected.bob.bookmarks, 'Bob bookmark count');

      // Two new profiles exist
      const list = await page.evaluate(() => window.nimbusPage.profiles.list());
      assertEqual(list.profiles.length, beforeCount + 2, 'two new Nimbus profiles were created');
      assert(list.profiles.some((p) => p.name === 'Alice') && list.profiles.some((p) => p.name === 'Bob'), 'the new profiles are named from Chrome', list.profiles.map((p) => p.name));

      // Store files on disk match
      const aliceDir = path.join(userDataDir, 'profiles', rAlice.newProfileId);
      const bm = JSON.parse(fs.readFileSync(path.join(aliceDir, 'bookmarks.json'), 'utf8'));
      assertEqual(bm.nodes.filter((n) => n.type === 'bookmark').length, 3, 'bookmarks.json holds the imported bookmarks');
      assert(bm.nodes.some((n) => n.title === 'Example' && n.url === 'https://example.com/' && n.parentId === 'bar'), 'a bar bookmark landed correctly', bm.nodes);
      assert(bm.nodes.some((n) => n.type === 'folder' && n.title === 'Work'), 'the Work folder landed');
      const hist = JSON.parse(fs.readFileSync(path.join(aliceDir, 'history.json'), 'utf8'));
      assertEqual(hist.entries.length, 2, 'history.json holds the http(s) visits');
      assert(hist.entries.some((e) => e.url === 'https://example.com/' && e.visitCount === 5), 'a history entry kept its visit count', hist.entries);
      assert(!hist.entries.some((e) => /^chrome:/.test(e.url) || /hidden/.test(e.url)), 'hidden and non-http history were excluded');
      const settings = JSON.parse(fs.readFileSync(path.join(aliceDir, 'settings.json'), 'utf8'));
      assertEqual(settings.homeUrl, 'https://home.example/', 'homepage reached settings.json');
      assertEqual(settings.showHomeButton, true, 'the home button was turned on');
      assert(settings.searchEngines.some((e) => e.name === 'Example Search' && e.id === settings.searchEngine), 'the Chrome search engine was added and selected', settings.searchEngine);

      // Passwords reached the vault (written shortly after the import finished)
      const pwFile = path.join(aliceDir, 'passwords.json');
      await waitFor(() => {
        if (!fs.existsSync(pwFile)) return false;
        try {
          return JSON.parse(fs.readFileSync(pwFile, 'utf8')).logins.length === 2;
        } catch (err) {
          return false;
        }
      }, 'passwords.json to hold the two imported logins');

      // Cookies really landed in the new profile's Electron session
      const cookieData = await session.app.evaluate(({ session: ses }, id) =>
        ses.fromPartition('persist:nimbus-' + id).cookies.get({}), rAlice.newProfileId);
      const sid = cookieData.find((c) => c.name === 'sid');
      assert(sid && sid.value === 'SESSIONVALUE' && sid.httpOnly === true && sid.secure === true, 'the decrypted session cookie is in the session with its flags', sid);
      const hostOnly = cookieData.find((c) => c.name === 'hostonly');
      assert(hostOnly && hostOnly.value === 'HOSTVAL', 'the host-only cookie landed', hostOnly);
      assert(!cookieData.some((c) => c.name === 'old'), 'the expired cookie was not injected');
      assert(!cookieData.some((c) => c.name === 'ab'), 'the app-bound (v20) cookie was not injected');

      // No staging left behind; existing profiles untouched
      const leftovers = fs.readdirSync(path.join(userDataDir, 'profiles')).filter((n) => /^\.chrome-import-/.test(n));
      assertEqual(leftovers.length, 0, 'no import staging directory remains');
    } finally {
      await session.close();
    }
  });

  await step('chrome-import: a locked Chrome (SingletonLock present) is refused and leaves nothing behind', async () => {
    const userDataDir = tempDir('nimbus-e2e-ci-lock-');
    scratchDirs.push(userDataDir);
    const lock = path.join(chromeDir, 'SingletonLock');
    fs.writeFileSync(lock, 'locked');
    const session = await launch({ userDataDir, problems, env: { NIMBUS_TEST_CHROME_DIR: chromeDir } });
    try {
      const d = makeDriver(session.app, session.ui);
      const page = await openProfilesPage(d);
      const detection = await page.evaluate(() => window.nimbusPage.chromeImport.detect());
      const alice = detection.installs[0].profiles.find((p) => p.chromeName === 'Alice');
      assertEqual(detection.installs[0].open, true, 'the install is reported as open');
      const beforeCount = (await page.evaluate(() => window.nimbusPage.profiles.list())).profiles.length;
      const final = await runImport(page, [alice.token], {});
      assertEqual(final.reports[0].status, 'failed', 'the import failed');
      assertEqual(final.reports[0].error, 'chrome-open', 'with a "close Chrome" reason');
      const list = await page.evaluate(() => window.nimbusPage.profiles.list());
      assertEqual(list.profiles.length, beforeCount, 'no profile was created from a locked Chrome');
      const leftovers = fs.readdirSync(path.join(userDataDir, 'profiles')).filter((n) => /^\.chrome-import-/.test(n));
      assertEqual(leftovers.length, 0, 'no partial staging directory remains after a refusal');
    } finally {
      await session.close();
      fs.unlinkSync(lock);
    }
  });

  await step('chrome-import: the profile limit is respected and no Chrome was found is reported calmly', async () => {
    // Pre-seed a registry that already holds the maximum number of profiles.
    const userDataDir = tempDir('nimbus-e2e-ci-full-');
    scratchDirs.push(userDataDir);
    const full = [];
    for (let i = 0; i < 24; i += 1) {
      const id = i === 0 ? 'default' : 'p' + (0x10000000 + i).toString(16).slice(-8);
      full.push({ id, name: i === 0 ? 'Personal' : 'Profile ' + (i + 1), accent: 'rain', glyph: 'initial', createdAt: Date.now() });
      writeJson(path.join(userDataDir, 'profiles', id, 'settings.json'), { accent: 'rain' });
    }
    writeJson(path.join(userDataDir, 'profiles.json'), { version: 1, profiles: full, lastUsedId: 'default', askAtStartup: false, pendingDeletes: [] });

    const session = await launch({ userDataDir, problems, env: { NIMBUS_TEST_CHROME_DIR: chromeDir } });
    try {
      const d = makeDriver(session.app, session.ui);
      const page = await openProfilesPage(d);
      const detection = await page.evaluate(() => window.nimbusPage.chromeImport.detect());
      const alice = detection.installs[0].profiles.find((p) => p.chromeName === 'Alice');
      const final = await runImport(page, [alice.token], {});
      assertEqual(final.reports[0].status, 'skipped', 'import is skipped at the profile limit');
      assertEqual(final.reports[0].error, 'limit', 'the skip reason is the limit');
      assertEqual((await page.evaluate(() => window.nimbusPage.profiles.list())).profiles.length, 24, 'still exactly 24 profiles');
    } finally {
      await session.close();
    }
  });

  await step('chrome-import: with no Chrome present, detection returns an empty list (the UI says so calmly)', async () => {
    const userDataDir = tempDir('nimbus-e2e-ci-none-');
    scratchDirs.push(userDataDir);
    const session = await launch({ userDataDir, problems, env: { NIMBUS_TEST_CHROME_DIR: path.join(userDataDir, 'no-such-chrome') } });
    try {
      const d = makeDriver(session.app, session.ui);
      const page = await openProfilesPage(d);
      const detection = await page.evaluate(() => window.nimbusPage.chromeImport.detect());
      assertEqual(detection.installs.length, 0, 'no installs found');
      // The "choose a folder" fallback validates and reads an arbitrary folder.
      await session.app.evaluate(({ dialog }, dir) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] }); }, chromeDir);
      const chosen = await page.evaluate(() => window.nimbusPage.chromeImport.chooseFolder());
      assert(chosen && chosen.ok && chosen.install.profiles.length === 2, 'the chosen folder is recognised as a Chrome user-data directory', chosen);
    } finally {
      await session.close();
    }
  });
}

module.exports = { unitChecks, run, buildSyntheticChrome };
