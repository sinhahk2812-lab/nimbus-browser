'use strict';

/**
 * End-to-end steps for extensions (FEATURES_SPEC F4.13). Called from
 * test/e2e.js; starts its own small site and launches the app on fresh data
 * directories.
 *
 * Everything is driven through the real UI and the real IPC. Done inside the
 * main process, because it cannot be done from outside:
 *   - replacing the native open dialog and `shell.openPath`;
 *   - calling an IPC handler with a sender that is not allowed to use it (the
 *     real webContents and frame objects are passed, so the checks run
 *     unmodified).
 *
 * One step starts the app without Playwright (plain child process, a raw
 * DevTools connection to the browser UI only): Chromium stops reporting a
 * guest's preferred size while a debugger is attached to that guest, and
 * Playwright attaches to every guest, so the popup's own sizing path can only
 * be observed that way.
 *
 * The fixtures under test/fixtures/extensions/ are also the compatibility
 * probes whose results README.md reports; the steps named "compatibility"
 * assert every row of that table.
 *
 * Screenshots are taken only when NIMBUS_EXT_SHOTS names a directory.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const { sleep, waitFor, assert, assertEqual, tempDir, ROOT, makeZip, zipEntriesOf, makeCrx3, makeCrx2, privacyRoutes, checkPrivacy } = require('./lib');

const FIXTURES = path.join(__dirname, 'fixtures', 'extensions');
const MB = 1024 * 1024;
const NOT_A_PACKAGE = 'That file isn’t a valid extension package.';

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function listTree(dir) {
  const out = [];
  const walk = (current, rel) => {
    let names = [];
    try {
      names = fs.readdirSync(current, { withFileTypes: true });
    } catch (err) {
      return;
    }
    for (const entry of names) {
      const name = rel ? rel + '/' + entry.name : entry.name;
      out.push(name);
      if (entry.isDirectory()) walk(path.join(current, entry.name), name);
    }
  };
  walk(dir, '');
  return out.sort();
}

/* ------------------------------------------------------------------------ *
 * Plain-Node checks of unzip.js, crx.js and the manifest rules (no app)
 * ------------------------------------------------------------------------ */

async function unitChecks(scratchDirs) {
  const unzip = require(path.join(ROOT, 'src', 'main', 'unzip.js'));
  const crx = require(path.join(ROOT, 'src', 'main', 'crx.js'));
  const ext = require(path.join(ROOT, 'src', 'main', 'extensions.js'));
  const dir = tempDir('nimbus-e2e-unzip-');
  scratchDirs.push(dir);
  const codeOf = async (fn) => {
    try {
      await fn();
      return 'accepted';
    } catch (err) {
      return err && err.code ? err.code : 'threw ' + String(err);
    }
  };

  // stored + deflated entries, nested directories, things that are skipped
  const big = Buffer.alloc(70000, 'nimbus ');
  const good = makeZip([
    { name: 'manifest.json', data: '{"a":1}' },
    { name: 'dir/', data: '' },
    { name: 'dir/stored.txt', data: 'stored text', store: true },
    { name: 'dir/deep/big.bin', data: big },
    { name: '__MACOSX/._manifest.json', data: 'junk' },
    { name: 'dir/.DS_Store', data: 'junk' },
    { name: '_metadata/verified_contents.json', data: '{}' },
    { name: 'back\\slash.txt', data: 'windows separators' }
  ]);
  assertEqual(unzip.list(good).length, 8, 'list() reads the central directory');
  const out = path.join(dir, 'good');
  const result = await unzip.extract(good, out);
  assertEqual(JSON.stringify(result), JSON.stringify({ files: 4, bytes: 7 + 11 + 70000 + 18 }), 'extract() reports files and bytes');
  assertEqual(JSON.stringify(listTree(out)), JSON.stringify(['back', 'back/slash.txt', 'dir', 'dir/deep', 'dir/deep/big.bin', 'dir/stored.txt', 'manifest.json']), 'directories are made on demand; macOS droppings and _metadata are skipped');
  assert(fs.readFileSync(path.join(out, 'dir', 'deep', 'big.bin')).equals(big), 'a deflated entry is restored byte for byte');
  assertEqual(fs.readFileSync(path.join(out, 'dir', 'stored.txt'), 'utf8'), 'stored text', 'a stored entry too');
  assertEqual(fs.statSync(path.join(out, 'manifest.json')).mode & 0o777, 0o644, 'files are written 0644');
  assertEqual(unzip.findRoot(out), out, 'root: manifest.json at the top');
  const nested = path.join(dir, 'nested');
  await unzip.extract(makeZip([{ name: 'my-ext/manifest.json', data: '{}' }, { name: 'my-ext/a.js', data: '1' }]), nested);
  assertEqual(unzip.findRoot(nested), path.join(nested, 'my-ext'), 'root: the only top-level directory (a zip of a folder)');
  const none = path.join(dir, 'none');
  await unzip.extract(makeZip([{ name: 'a/manifest.json', data: '{}' }, { name: 'b/x.js', data: '1' }]), none);
  assertEqual(unzip.findRoot(none), null, 'root: two top-level directories and no manifest at the top is not an extension');

  // hostile names: the whole archive is refused and nothing is written
  const hostile = {
    '../evil.txt': [{ name: '../evil.txt', data: 'x' }],
    'nested ..': [{ name: 'ok.txt', data: 'fine' }, { name: 'a/b/../../../evil.txt', data: 'x' }],
    'absolute': [{ name: '/etc/evil.txt', data: 'x' }],
    'backslash traversal': [{ name: '..\\evil.txt', data: 'x' }],
    'drive letter': [{ name: 'C:/evil.txt', data: 'x' }],
    'NUL byte': [{ name: 'a\0b.txt', data: 'x' }],
    'symbolic link': [{ name: 'ok.txt', data: 'fine' }, { name: 'link', data: '/etc/passwd', mode: 0o120777 }],
    'same name twice': [{ name: 'a.txt', data: '1' }, { name: 'a.txt', data: '2' }]
  };
  for (const label of Object.keys(hostile)) {
    const target = path.join(dir, 'hostile');
    assertEqual(await codeOf(() => unzip.extract(makeZip(hostile[label]), target)), 'unsafe-zip', 'hostile archive (' + label + ')');
    assert(!fs.existsSync(target), 'nothing is written for a hostile archive (' + label + ')');
  }
  assert(!fs.existsSync(path.join(dir, 'evil.txt')) && !fs.existsSync(path.join(os.tmpdir(), 'evil.txt')), 'no file escaped');

  // limits, all decided from the central directory before anything is inflated or written
  const limits = path.join(dir, 'limits');
  assertEqual(await codeOf(() => unzip.extract(makeZip([{ name: 'big.bin', data: 'x', declaredSize: 50 * MB + 1 }]), limits)), 'too-large', 'one file over 50 MB');
  assertEqual(await codeOf(() => unzip.extract(makeZip([1, 2, 3, 4, 5, 6].map((n) => ({ name: n + '.bin', data: 'x', declaredSize: 45 * MB }))), limits)), 'too-large', 'more than 250 MB in total');
  assertEqual(await codeOf(() => unzip.extract(makeZip(Array.from({ length: 5001 }, (unused, n) => ({ name: 'f' + n, data: '', store: true }))), limits)), 'too-large', 'more than 5 000 entries');
  assertEqual(await codeOf(() => unzip.extract(makeZip(Array.from({ length: 5000 }, (unused, n) => ({ name: 'f' + n, data: '', store: true }))), path.join(dir, 'many'))), 'accepted', 'exactly 5 000 entries are fine');
  assertEqual(await codeOf(() => unzip.extract(good, limits, { archiveBytes: good.length - 1 })), 'too-large', 'the archive size limit');
  assert(!fs.existsSync(limits), 'nothing is written when a limit is exceeded');

  // archives that lie, or that are not supported
  const lies = path.join(dir, 'lies');
  assertEqual(await codeOf(() => unzip.extract(makeZip([{ name: 'a.txt', data: Buffer.alloc(100000, 'a'), declaredSize: 10 }]), lies)), 'unsupported-zip', 'an entry that inflates past its declared size (a bomb)');
  assertEqual(await codeOf(() => unzip.extract(makeZip([{ name: 'a.txt', data: 'hello', crc: 12345 }]), path.join(dir, 'crc'))), 'unsupported-zip', 'a CRC-32 mismatch');
  assertEqual(await codeOf(() => unzip.plan(makeZip([{ name: 'a.txt', data: 'secret', flags: 0x0801 }]))), 'unsupported-zip', 'an encrypted entry');
  assertEqual(await codeOf(() => unzip.plan(Buffer.from('this is not a zip file at all, just some text'))), 'unsupported-zip', 'not a zip');
  assertEqual(await codeOf(() => unzip.plan(Buffer.alloc(0))), 'unsupported-zip', 'an empty file');
  const zip64 = Buffer.from(good);
  zip64.writeUInt16LE(0xffff, zip64.length - 22 + 10);
  zip64.writeUInt16LE(0xffff, zip64.length - 22 + 8);
  assertEqual(await codeOf(() => unzip.plan(zip64)), 'unsupported-zip', 'zip64 markers');
  const multiDisk = Buffer.from(good);
  multiDisk.writeUInt16LE(1, multiDisk.length - 22 + 4);
  assertEqual(await codeOf(() => unzip.plan(multiDisk)), 'unsupported-zip', 'a multi-disk archive');
  assertEqual(await codeOf(() => unzip.plan(good.subarray(0, good.length - 30))), 'unsupported-zip', 'a truncated archive');
  const lzma = Buffer.from(makeZip([{ name: 'a.txt', data: 'x', store: true }]));
  lzma.writeUInt16LE(14, lzma.length - 22 - 46 - 5 + 10);
  assertEqual(await codeOf(() => unzip.plan(lzma)), 'unsupported-zip', 'a compression method other than stored or deflate');

  // crx
  const zip = makeZip([{ name: 'manifest.json', data: '{}' }]);
  const v3 = makeCrx3(zip);
  const parsed3 = crx.parse(v3.crx);
  assert(parsed3.zip.equals(zip) && parsed3.publicKey.equals(v3.publicKey), 'CRX3: the zip and the public key named by crx_id are found');
  assertEqual(crx.idFromPublicKey(parsed3.publicKey), v3.id, 'the extension id is derived from the key');
  assert(/^[a-p]{32}$/.test(v3.id), 'ids are 32 letters a–p', v3.id);
  const v2 = makeCrx2(zip);
  const parsed2 = crx.parse(v2.crx);
  assert(parsed2.zip.equals(zip) && parsed2.publicKey.equals(v2.publicKey), 'CRX2: key and zip are found');
  const badHeader = Buffer.from(v3.crx);
  badHeader.writeUInt32LE(v3.crx.length, 8);
  const otherVersion = Buffer.from(v3.crx);
  otherVersion.writeUInt32LE(4, 4);
  const badV2 = Buffer.from(v2.crx);
  badV2.writeUInt32LE(v2.crx.length, 12);
  const garbageHeader = Buffer.concat([v3.crx.subarray(0, 12), Buffer.alloc(v3.crx.readUInt32LE(8), 0xff), zip]);
  for (const [label, buffer] of [['a header longer than the file', badHeader], ['version 4', otherVersion], ['a CRX2 signature longer than the file', badV2],
    ['a zip', zip], ['eight bytes', v3.crx.subarray(0, 8)], ['a header that is not protobuf', garbageHeader], ['nothing', Buffer.alloc(0)]]) {
    assertEqual(await codeOf(() => crx.parse(buffer)), 'not-crx', 'crx.parse refuses ' + label);
  }
  assertEqual(crx.isCrx(v3.crx) && !crx.isCrx(zip), true, 'isCrx looks at the magic number');

  // manifests
  const manifests = path.join(dir, 'manifests');
  const write = (name, text) => {
    const target = path.join(manifests, name);
    fs.mkdirSync(target, { recursive: true });
    if (text !== null) fs.writeFileSync(path.join(target, 'manifest.json'), text);
    return target;
  };
  const manifestCode = (name, text) => codeOf(() => ext.readManifest(write(name, text)));
  assertEqual(await manifestCode('missing', null), 'no-manifest', 'no manifest.json');
  assertEqual(await manifestCode('broken', '{ "name": "x", '), 'manifest-invalid', 'broken JSON');
  assertEqual(await manifestCode('no-version', '{"manifest_version":3,"name":"x"}'), 'manifest-invalid', 'no version');
  assertEqual(await manifestCode('mv1', '{"manifest_version":1,"name":"x","version":"1"}'), 'manifest-invalid', 'manifest_version 1');
  assertEqual(await manifestCode('array', '[]'), 'manifest-invalid', 'not an object');
  assertEqual(await manifestCode('theme', '{"manifest_version":3,"name":"x","version":"1","theme":{}}'), 'unsupported-type', 'a theme');
  assertEqual(await manifestCode('app', '{"manifest_version":2,"name":"x","version":"1","app":{}}'), 'unsupported-type', 'a Chrome app');
  assertEqual(await manifestCode('huge', '{"manifest_version":3,"name":"x","version":"1","pad":"' + 'x'.repeat(MB) + '"}'), 'manifest-invalid', 'a manifest over 1 MB');
  const commented = ext.readManifest(write('comments', '﻿{\n  // a comment\n  "manifest_version": 3, // trailing\n  "name": "has // inside a string",\n  "version": "1.0"\n}'));
  assertEqual(commented.name, 'has // inside a string', 'a BOM and // comments outside strings are tolerated');

  // what an extension asks for, as sentences
  const access = (manifest) => ext.accessSentences(manifest);
  assertEqual(JSON.stringify(access({ host_permissions: ['http://127.0.0.1/*'], permissions: ['storage', 'bookmarks'] })),
    JSON.stringify(['Read and change everything on 127.0.0.1, including what you type', 'Read and change your bookmarks']), 'one host, one API');
  assertEqual(access({ content_scripts: [{ matches: ['<all_urls>'] }] })[0], 'Read and change everything on all websites you visit, including what you type', '<all_urls> in a content script');
  assertEqual(access({ permissions: ['*://*/*'] })[0], 'Read and change everything on all websites you visit, including what you type', 'a host pattern among MV2 permissions');
  assertEqual(access({ host_permissions: ['https://*.b.example/*', 'https://a.example/*', 'https://b.example/x'] })[0],
    'Read and change everything on a.example and b.example, including what you type', 'hosts are de-duplicated and sorted');
  assertEqual(access({ host_permissions: ['https://e.example/*', 'https://d.example/*', 'https://c.example/*', 'https://b.example/*', 'https://a.example/*'] })[0],
    'Read and change everything on a.example, b.example, c.example and 2 other sites, including what you type', 'more than three hosts');
  assertEqual(JSON.stringify(access({ permissions: ['tabs', 'activeTab', 'storage', 'alarms', 'scripting', 'declarativeNetRequest', 'somethingNew'] })),
    JSON.stringify(['See the addresses and titles of your open tabs', 'Use “somethingNew”']), 'each sentence once; quiet permissions say nothing; unknown ones are named');
  assertEqual(JSON.stringify(access({})), '[]', 'nothing asked for');

  // warnings
  assertEqual(JSON.stringify(ext.electronWarningSentences(['Permission \'bookmarks\' is unknown.', 'Permission \'contextMenus\' is unknown.', 'Something else happened.', 'Permission \'bookmarks\' is unknown.'])),
    JSON.stringify(['It uses “bookmarks”, which Nimbus doesn’t support.', 'It can’t add items to right-click menus.', 'Something else happened.']), 'Electron\'s lines become sentences, each once');
  assertEqual(JSON.stringify(ext.staticWarnings({ action: {}, commands: { a: {} }, chrome_url_overrides: { newtab: 'x.html' }, side_panel: {}, permissions: ['contextMenus', 'nativeMessaging', 'webRequest', 'webRequestBlocking', 'cookies', 'alarms'], declarative_net_request: {} }, [])),
    JSON.stringify(['Its toolbar button has no popup, so it can’t be used in Nimbus.', 'Its keyboard shortcuts aren’t available.', 'It can’t replace the new tab page or other Nimbus pages.', 'Side panels aren’t available.',
      'It can’t add items to right-click menus.', 'It can’t talk to other programs.', 'Its request-blocking rules aren’t applied.', 'It uses “cookies”, which Nimbus doesn’t support.']),
    'the static rules, in order (alarms work, so they are not warned about; webRequest works unless the profile says otherwise)');
  // chrome.webRequest: nothing to say while extensions get it, one sentence for each reason they do not
  const wantsRequests = { manifest_version: 2, permissions: ['webRequest', 'webRequestBlocking'] };
  assertEqual(JSON.stringify([{ visible: true, reason: null, doNotTrack: false }, { visible: false, reason: 'dnt', doNotTrack: true }, { visible: false, reason: 'dnt', doNotTrack: false }, { visible: false, reason: 'unavailable', doNotTrack: false }, null]
    .map((state) => ext.staticWarnings(wantsRequests, [], ext.webRequestSentence(state)))),
  JSON.stringify([[], ['It can’t see or block network requests while “Send a ‘Do Not Track’ request” is on in Settings.'],
    ['It can see network requests again after you restart Nimbus (“Send a ‘Do Not Track’ request” was on).'], ['It can’t see or block network requests in Nimbus.'], []]),
  'the webRequest warning follows what the profile\'s session reports');
  assertEqual(JSON.stringify(ext.staticWarnings({ manifest_version: 2, permissions: ['storage'] }, [], 'It can’t see or block network requests in Nimbus.')), '[]', 'an extension that does not ask for webRequest is never warned about it');
  const blockingV3 = 'It can see network requests but can’t block them: Chromium allows that only for Manifest V2 extensions.';
  assertEqual(JSON.stringify(ext.staticWarnings({ manifest_version: 3, permissions: ['webRequest', 'webRequestBlocking'] }, [])), JSON.stringify([blockingV3]), 'a Manifest V3 extension that asks to block is told it cannot');
  assertEqual(JSON.stringify(ext.staticWarnings({ manifest_version: 3, permissions: ['webRequest'] }, [])), '[]', 'one that only watches is not');
  assertEqual(JSON.stringify(ext.electronWarningSentences(['\'webRequestBlocking\' requires manifest version of 2 or lower.'])), JSON.stringify([blockingV3]), 'and Chromium\'s own line about it becomes that sentence');
  assertEqual(JSON.stringify(ext.staticWarnings({ action: { default_popup: 'p.html' }, permissions: ['bookmarks'] }, ['It uses “bookmarks”, which Nimbus doesn’t support.'])), '[]', 'a warning Electron already gave is not repeated');

  // describe(): untrusted text is capped, paths stay inside the folder, __MSG_ values are resolved
  const described = write('described', JSON.stringify({
    manifest_version: 3, name: '__MSG_appName__', version: '9'.repeat(100), description: 'd'.repeat(1000), default_locale: 'en',
    action: { default_popup: '../../outside.html', default_title: '__MSG_missing__' }, options_page: '/options.html?x=1#y', icons: { 16: '../../../etc/passwd', 48: 'icon.svg' }
  }));
  fs.mkdirSync(path.join(described, '_locales', 'en'), { recursive: true });
  fs.writeFileSync(path.join(described, '_locales', 'en', 'messages.json'), JSON.stringify({ APPNAME: { message: 'N'.repeat(200) } }));
  const info = ext.describe(described, ext.readManifest(described));
  assertEqual(info.name.length, 75, 'the name is resolved from _locales (case-insensitively) and capped at 75 characters');
  assertEqual(info.description.length, 400, 'the description is capped at 400');
  assertEqual(info.title, '__MSG_missing__', 'an unresolved placeholder is shown as it is');
  assertEqual(info.popup, null, 'a popup path that leaves the folder is ignored');
  assertEqual(info.options, 'options.html', 'the options path is made relative, without query or fragment');
  assertEqual(info.icon, null, 'an icon outside the folder, or one that is not a raster image, is not used');
}

/* ------------------------------------------------------------------------ *
 * The site the extensions act on
 * ------------------------------------------------------------------------ */

/** Nimbus loads this extension of its own into every profile (src/main/guard.js); it is not one of the user's. */
const GUARD_NAME = 'Nimbus request guard';

async function startSite() {
  const requests = [];
  const privacyLog = [];
  /** path -> the DNT header of the last request for it ('' when there was none). */
  const dnt = {};
  const server = http.createServer((req, res) => {
    if (privacyRoutes(req, res, privacyLog)) return;
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push(url.pathname);
    dnt[url.pathname] = req.headers.dnt || '';
    const html = (title, body) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>' + title + '</title><link rel="icon" href="data:,"></head><body style="font:16px system-ui;margin:32px">' + body + '</body></html>');
    };
    if (url.pathname === '/requests') {
      // Three requests an extension may try to block; the page records what came back.
      html('Request test', '<h1>Request test</h1><script>Promise.all(["/dnr-blocked.txt","/wr-blocked.txt","/plain.txt"].map(function (address) {' +
        'return fetch(address).then(function (response) { return response.text(); }).then(function (text) { return "served"; }, function () { return "blocked"; }); }))' +
        '.then(function (results) { var data = document.documentElement.dataset; data.fetchDnr = results[0]; data.fetchWr = results[1]; data.fetchPlain = results[2]; data.fetchDone = "1"; });</script>');
    } else if (/\.txt$/.test(url.pathname)) {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      res.end('served');
    } else if (url.pathname === '/blank-target') {
      html('Opened From Popup', '<h1>Opened from the popup</h1>');
    } else if (url.pathname === '/escape') {
      html('Escape attempt', '<h1>Escape attempt</h1><button id="go" type="button">Go</button><p id="said">idle</p>');
    } else {
      html('Site ' + url.pathname, '<h1>Site ' + url.pathname + '</h1><p>A page for the extension tests.</p>');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return {
    base: 'http://127.0.0.1:' + server.address().port,
    port: server.address().port,
    requests,
    privacyLog,
    dnt,
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

/* ------------------------------------------------------------------------ *
 * A raw DevTools connection to one target (no Playwright)
 * ------------------------------------------------------------------------ */

function cdp(wsUrl) {
  const socket = new WebSocket(wsUrl);
  const pending = new Map();
  let next = 0;
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data));
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  });
  let closed = false;
  const ready = new Promise((resolve, reject) => {
    socket.addEventListener('open', () => resolve());
    socket.addEventListener('error', () => reject(new Error('the DevTools connection failed')));
  });
  // The app went away: nothing that is still waiting will ever be answered.
  socket.addEventListener('close', () => {
    closed = true;
    for (const { reject } of pending.values()) reject(new Error('the DevTools connection closed'));
    pending.clear();
  });
  return {
    ready,
    send(method, params, sessionId) {
      next += 1;
      const id = next;
      const message = { id, method, params: params || {} };
      if (sessionId) message.sessionId = sessionId;
      return new Promise((resolve, reject) => {
        if (closed) {
          reject(new Error('the DevTools connection closed'));
          return;
        }
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify(message));
      });
    },
    close() {
      socket.close();
    }
  };
}

/* ------------------------------------------------------------------------ *
 * The steps
 * ------------------------------------------------------------------------ */

async function run(options) {
  const { launch, makeDriver, problems, scratchDirs } = options;
  /**
   * Every step starts from a quiet UI: a step that failed half-way may have
   * left a popover or a dialog open, and that must not fail the steps after it.
   */
  const step = (name, fn) => options.step(name, async () => {
    if (session) {
      for (const uiPage of d.uiPages()) {
        await uiPage.evaluate(() => { if (window.NB && window.NB.pop.current) window.NB.pop.close('silent'); }).catch(() => {});
      }
      for (const guest of d.guests()) {
        if (!/^nimbus:\/\/extensions\//.test(guest.url())) continue;
        await guest.evaluate(() => {
          document.querySelectorAll('dialog[open]').forEach((node) => node.close());
          document.querySelectorAll('.toast').forEach((node) => node.remove());
        }).catch(() => {});
      }
    }
    await fn();
  });
  const shotsDir = process.env.NIMBUS_EXT_SHOTS || '';
  const site = await startSite();
  const base = site.base;
  const userDataDir = tempDir('nimbus-e2e-extensions-');
  const filesDir = tempDir('nimbus-e2e-extfiles-');
  scratchDirs.push(userDataDir, filesDir);
  const profileDir = (id) => path.join(userDataDir, 'profiles', id);
  const listFile = (id) => path.join(profileDir(id), 'extensions.json');
  const installedDirs = (id) => listTree(path.join(profileDir(id), 'extensions')).filter((name) => name.indexOf('/') === -1);
  const diskItems = (id) => (fs.existsSync(listFile(id)) ? readJson(listFile(id)).items : []);
  const diskWhen = (id, test, label) => waitFor(() => {
    const items = diskItems(id);
    return test(items) ? items : null;
  }, label + ' in extensions.json', { timeout: 8000 });

  let session = null;
  let app = null;
  let ui = null;
  let d = null;

  async function stop() {
    const running = session;
    session = null;
    if (running) await running.close();
  }

  async function start(dir) {
    await stop();
    session = await launch({ userDataDir: dir || userDataDir, problems });
    app = session.app;
    ui = session.ui;
    d = makeDriver(app, ui);
  }

  /* ---- fixtures the steps install -------------------------------------- */

  /** A working copy of a fixture (the repository's own files are never edited or loaded in place). */
  function copyFixture(name, target) {
    const dest = path.join(filesDir, target || name);
    fs.cpSync(path.join(FIXTURES, name), dest, { recursive: true });
    return dest;
  }
  const helloDir = copyFixture('hello');
  const popupFile = path.join(helloDir, 'popup.html');
  fs.writeFileSync(popupFile, fs.readFileSync(popupFile, 'utf8').replace('http://127.0.0.1/blank-target', base + '/blank-target'));

  /** The Hello fixture under another name, marking pages with its own data attribute. */
  function variantEntries(name, marker, version, prefix) {
    return zipEntriesOf(path.join(FIXTURES, 'hello'), prefix).map((entry) => {
      const file = entry.name.split('/').pop();
      if (file === 'manifest.json') {
        const manifest = JSON.parse(entry.data.toString('utf8'));
        manifest.name = name;
        manifest.version = version || manifest.version;
        return { name: entry.name, data: JSON.stringify(manifest, null, 2) };
      }
      if (file === 'content.js') return { name: entry.name, data: 'document.documentElement.dataset.' + marker + ' = \'yes\';\n' };
      return entry;
    });
  }
  const writeFile = (name, buffer) => {
    const file = path.join(filesDir, name);
    fs.writeFileSync(file, buffer);
    return file;
  };
  // a zip of a folder (the usual way people zip an extension) and a .crx
  const zipFile = writeFile('zipped.zip', makeZip(variantEntries('Zipped', 'nimbusZipped', '2.0.0', 'zipped-extension')));
  const packed = makeCrx3(makeZip(variantEntries('Packed', 'nimbusPacked', '1.59.0')));
  const crxFile = writeFile('packed.crx', packed.crx);
  // the same extension id (same key is not possible with a fresh signature: the update is a .zip carrying the key)
  const updateEntries = variantEntries('Packed', 'nimbusPacked', '1.60.0').map((entry) => {
    if (entry.name !== 'manifest.json') return entry;
    const manifest = JSON.parse(entry.data);
    manifest.key = packed.publicKey.toString('base64');
    return { name: entry.name, data: JSON.stringify(manifest) };
  });
  const updateFile = writeFile('packed-update.zip', makeZip(updateEntries));

  /* ---- main-process stand-ins ------------------------------------------- */

  /** Replace the native open dialog: it "returns" `file` (null = cancelled) and records how it was asked. */
  const stubOpen = (file) => app.evaluate(({ dialog }, chosen) => {
    global.__extDialogs = global.__extDialogs || [];
    dialog.showOpenDialog = async (...args) => {
      const opts = args[args.length - 1] || {};
      global.__extDialogs.push({ title: opts.title || '', properties: opts.properties || [], filters: opts.filters || [], hadWindow: args.length === 2 });
      return chosen === null ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [chosen] };
    };
    return true;
  }, file);
  const dialogsAsked = () => app.evaluate(() => (global.__extDialogs || []).slice());

  const invokeAs = (contentsId, channel, args) => app.evaluate(async ({ ipcMain, webContents }, input) => {
    const handler = ipcMain._invokeHandlers.get(input.channel);
    if (!handler) return { missing: true };
    const sender = webContents.fromId(input.contentsId);
    try {
      return { value: await handler({ sender, senderFrame: sender.mainFrame }, ...input.args) };
    } catch (err) {
      return { rejected: String(err && err.message) };
    }
  }, { contentsId, channel, args: args || [] });
  const chromeContentsId = async (uiPage) => {
    const win = await app.browserWindow(uiPage || ui);
    return win.evaluate((browserWindow) => browserWindow.webContents.id);
  };
  const guestContentsId = (uiPage) => (uiPage || ui).evaluate(() => window.NB.tabs.active().webview.getWebContentsId());

  /* ---- page helpers ------------------------------------------------------ */

  async function extPage(uiPage) {
    await (uiPage || ui).evaluate(() => window.NB.commands.run('open-extensions'));
    const page = await d.waitForActive('nimbus://extensions/', uiPage || ui);
    await waitFor(() => page.evaluate(() => !document.querySelector('#state .loading-state')), 'the Extensions page to list its extensions');
    return page;
  }
  const cards = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#grid .ext-card')).map((card) => ({
    id: card.getAttribute('data-id'),
    status: card.getAttribute('data-status'),
    name: card.querySelector('.ext-name').textContent,
    version: card.querySelector('.ext-version').textContent,
    on: card.querySelector('.switch').getAttribute('aria-checked') === 'true',
    switchLabel: card.querySelector('.switch').getAttribute('aria-label'),
    hasImage: !!card.querySelector('.ext-plate img'),
    access: Array.from(card.querySelectorAll('.ext-access li, .ext-access-none')).map((node) => node.textContent),
    warnings: Array.from(card.querySelectorAll('.ext-warnings li')).map((node) => node.textContent),
    error: card.querySelector('.ext-error') ? card.querySelector('.ext-error').textContent : null,
    meta: card.querySelector('.ext-meta').textContent,
    buttons: Array.from(card.querySelectorAll('.ext-footer button')).map((button) => (button.textContent || button.getAttribute('aria-label')) + (button.disabled ? ' (disabled)' : ''))
  })));
  const cardNamed = async (page, name) => (await cards(page)).find((card) => card.name === name) || null;
  const cardLocator = (page, id) => page.locator('.ext-card[data-id="' + id + '"]');
  const toastText = (page) => page.evaluate(() => {
    const node = document.querySelector('.toast .toast-text');
    return node ? node.textContent : '';
  });
  const waitToast = (page, text) => waitFor(async () => (await toastText(page)) === text, 'the toast ' + JSON.stringify(text), { timeout: 12000 }).catch(async (err) => {
    err.message += '; toast shown: ' + JSON.stringify(await toastText(page));
    throw err;
  });
  const dialogInfo = (page) => page.evaluate(() => {
    const node = document.querySelector('dialog[open]');
    if (!node) return null;
    const texts = (selector) => Array.from(node.querySelectorAll(selector)).map((item) => item.textContent);
    return {
      title: node.querySelector('.dialog-title').textContent,
      message: node.querySelector('.dialog-message') ? node.querySelector('.dialog-message').textContent : '',
      name: texts('.ext-dialog-name')[0] || '',
      version: texts('.ext-dialog-version')[0] || '',
      can: texts('.ext-dialog-can')[0] || '',
      access: texts('.ext-dialog-list li'),
      plain: texts('.ext-dialog-plain')[0] || '',
      warnings: texts('.ext-warnings li'),
      note: texts('.ext-dialog-note')[0] || '',
      buttons: texts('.dialog-footer button'),
      focused: document.activeElement ? document.activeElement.textContent : ''
    };
  });
  const waitDialog = (page, title) => waitFor(async () => {
    const info = await dialogInfo(page);
    return info && info.title === title ? info : null;
  }, 'the dialog ' + JSON.stringify(title));
  const dialogGone = (page) => waitFor(() => page.evaluate(() => !document.querySelector('dialog[open]')), 'the dialog to close');

  /** "Load a folder…" / "Install from a file…" with the native dialog answering `file`. */
  async function pickWith(page, kind, file) {
    await stubOpen(file);
    await page.locator(kind === 'folder' ? '#load-folder' : '#install-file').click();
  }
  /** The whole flow: pick, confirm in the dialog, wait for the toast. Returns the new card. */
  async function addExtension(page, kind, file, name) {
    await pickWith(page, kind, file);
    await waitDialog(page, 'Add “' + name + '”?');
    await page.locator('dialog[open] .btn-primary').click();
    await waitToast(page, '“' + name + '” added');
    return waitFor(() => cardNamed(page, name), 'the card of ' + name);
  }

  const toolbar = (uiPage) => (uiPage || ui).evaluate(() => {
    const group = document.getElementById('ext-actions');
    const shown = (node) => !!node && node.getClientRects().length > 0;
    return {
      hidden: group.hidden,
      visible: shown(group),
      actions: Array.from(group.querySelectorAll('.ext-action')).filter(shown).map((button) => ({
        id: button.dataset.extId, name: button.getAttribute('aria-label'), title: button.title, hasImage: !!button.querySelector('img'), expanded: button.getAttribute('aria-expanded')
      })),
      menuButton: shown(document.getElementById('btn-extensions'))
    };
  });
  const setWidth = async (width, uiPage) => {
    const win = await app.browserWindow(uiPage || ui);
    await win.evaluate((browserWindow, w) => browserWindow.setSize(w, 820), width);
    await waitFor(() => (uiPage || ui).evaluate((w) => window.innerWidth === w, width), 'the window to be ' + width + ' px wide');
  };
  const popupState = (uiPage) => (uiPage || ui).evaluate(() => {
    const el = document.querySelector('#layer .ext-popup:not([data-closing])');
    if (!el || !window.NB.pop.isOpen('ext-popup')) return null;
    const body = el.querySelector('.ext-popup-body').getBoundingClientRect();
    const box = el.getBoundingClientRect();
    const wv = el.querySelector('webview');
    let url = '';
    try {
      url = wv ? wv.getURL() : '';
    } catch (err) {
      url = '';
    }
    return {
      name: el.querySelector('.ext-popup-name').textContent, label: el.getAttribute('aria-label'), role: el.getAttribute('role'),
      width: Math.round(body.width), height: Math.round(body.height), left: Math.round(box.left), right: Math.round(box.right), top: Math.round(box.top),
      url, loading: el.querySelector('.ext-popup-body').hasAttribute('data-loading'), text: el.querySelector('.ext-popup-body').textContent,
      focus: document.activeElement ? document.activeElement.tagName : ''
    };
  });
  const popupClosed = (uiPage) => waitFor(async () => (await popupState(uiPage)) === null, 'the popup to close');
  /** The Playwright page of the open popup. */
  const popupGuest = (popupUrl) => waitFor(() => d.guests().find((page) => page.url() === popupUrl) || null, 'the popup\'s page');
  const openPopupOf = async (name, uiPage) => {
    await (uiPage || ui).locator('.ext-action[aria-label="' + name + '"]').click();
    const state = await waitFor(async () => {
      const now = await popupState(uiPage);
      return now && !now.loading && /^chrome-extension:/.test(now.url) ? now : null;
    }, 'the popup of ' + name);
    return { state, page: await popupGuest(state.url) };
  };
  /** Click something in a popup that closes the popup: the page may be gone before the click is acknowledged. */
  const clickAndVanish = (popupPage, selector) => popupPage.locator(selector).click().catch((err) => {
    if (!/has been closed/.test(String(err && err.message))) throw err;
  });
  /**
   * A menu that has only just been drawn over a page: Chromium may still route a
   * click at that spot to the page underneath (its hit-test data is a frame or
   * two behind). People are not that fast; the test waits a moment.
   */
  const menuSettled = () => sleep(300);
  const focusedLabel = (uiPage) => (uiPage || ui).evaluate(() => (document.activeElement ? document.activeElement.getAttribute('aria-label') || document.activeElement.tagName : ''));

  /** After an address was typed: where the tab is, and how many guests show an extension page of that window. */
  const typedOutcome = async (uiPage) => {
    const tab = await d.activeTab(uiPage);
    const contents = await uiPage.evaluate(() => window.NB.tabs.list.map((entry) => {
      try {
        return entry.webview ? entry.webview.getURL() : '';
      } catch (err) {
        return '';
      }
    }));
    return { url: tab.url, loading: tab.loading, guests: contents.filter((url) => /^chrome-extension:/.test(url)).length };
  };

  async function newTab(uiPage) {
    await (uiPage || ui).evaluate(() => window.NB.commands.run('new-tab'));
    await d.waitForActive('nimbus://newtab/', uiPage || ui);
  }
  async function visit(url, uiPage) {
    await newTab(uiPage);
    return d.go(url, uiPage || ui);
  }
  const dataOf = (guest) => guest.evaluate(() => Object.assign({}, document.documentElement.dataset));
  const closeOtherTabs = (uiPage) => (uiPage || ui).evaluate(() => {
    const T = window.NB.tabs;
    T.list.slice().forEach((tab) => {
      if (tab.id !== T.activeId) T.close(tab.id, { focus: false });
    });
  });

  async function shot(name, uiPage) {
    if (!shotsDir) return;
    fs.mkdirSync(shotsDir, { recursive: true });
    const page = uiPage || ui;
    const point = await page.evaluate(() => {
      const rect = document.getElementById('tabstrip-drag').getBoundingClientRect();
      return { x: Math.round(rect.right - 12), y: Math.round(rect.top + rect.height / 2) };
    });
    // a tooltip a tab showed earlier would otherwise still be on the display
    for (const guest of d.guests()) await guest.mouse.move(2, 2).catch(() => {});
    await page.mouse.move(point.x - 6, point.y);
    await page.mouse.move(point.x, point.y);
    await sleep(500);
    const win = await app.browserWindow(page);
    const b = await win.evaluate((browserWindow) => {
      browserWindow.moveTop();
      return browserWindow.getBounds();
    });
    execFileSync('import', ['-display', process.env.DISPLAY, '-window', 'root', '-crop', b.width + 'x' + b.height + '+' + b.x + '+' + b.y, '+repage', path.join(shotsDir, name + '.png')]);
  }
  const setTheme = (theme) => ui.evaluate((value) => window.nimbus.settings.set({ theme: value }), theme);

  const ids = {};
  let page = null;

  /* ======================================================================
   * 1. The page, loading a folder
   * ==================================================================== */
  await step('extensions: the Extensions page opens from the app menu and the sidebar, with the compatibility notice and the empty state', async () => {
    await start();
    await setTheme('light');
    await ui.locator('#btn-menu').click();
    await waitFor(() => d.popoverOpen('app-menu'), 'the app menu');
    assertEqual(await ui.locator('.menu-app .menu-row', { hasText: 'Extensions' }).count(), 1, 'the app menu has an Extensions row');
    await ui.locator('.menu-app .menu-row', { hasText: 'Extensions' }).click();
    page = await d.waitForActive('nimbus://extensions/');
    assertEqual(await page.title(), 'Extensions', 'document title');
    const first = await page.evaluate(() => ({
      nav: Array.from(document.querySelectorAll('.nav-item')).map((item) => item.textContent.trim() + (item.getAttribute('aria-current') ? '*' : '')),
      heading: document.querySelector('h1').textContent,
      actions: Array.from(document.querySelectorAll('.page-actions button')).map((button) => button.textContent.trim()),
      noticeRole: document.getElementById('notice').getAttribute('role'),
      noticeTitle: document.querySelector('.ext-notice-title').textContent,
      noticeBody: document.querySelector('.ext-notice-body').textContent,
      summary: document.querySelector('#supported summary').textContent,
      works: Array.from(document.querySelectorAll('#works li')).map((item) => item.textContent),
      partly: Array.from(document.querySelectorAll('#partly li')).map((item) => item.textContent),
      broken: Array.from(document.querySelectorAll('#broken li')).map((item) => item.textContent),
      privateBanner: !document.getElementById('private-banner').hidden,
      empty: document.querySelector('#state .empty-title') ? document.querySelector('#state .empty-title').textContent : '',
      emptyBody: document.querySelector('#state .empty-body') ? document.querySelector('#state .empty-body').textContent : '',
      emptyButton: document.querySelector('#state .btn') ? document.querySelector('#state .btn').textContent.trim() : '',
      gridHidden: document.getElementById('grid').hidden
    }));
    assertEqual(JSON.stringify(first.nav), JSON.stringify(['Bookmarks', 'History', 'Downloads', 'Passwords', 'Extensions*', 'Profiles', 'Settings']), 'the sidebar lists the pages, Extensions current');
    assertEqual(first.heading + ' | ' + first.actions.join(' | '), 'Extensions | Load a folder… | Install from a file…', 'header');
    assertEqual(first.noticeRole + ': ' + first.noticeTitle, 'note: Not every Chrome extension works in Nimbus', 'the compatibility notice is there');
    assertEqual(first.noticeBody, 'Nimbus supports only part of what Chrome offers to extensions, so some will work partly or not at all. Extensions can\'t be installed from the Chrome Web Store, don\'t update by themselves, and don\'t run in private windows.', 'its text');
    assertEqual(first.summary, 'What\'s supported', 'the details summary');
    assert(first.works.length >= 6 && first.partly.length >= 2 && first.broken.length >= 6, 'the three lists are filled', first);
    assert(first.broken.some((line) => /^Request-blocking rules \(declarativeNetRequest\), so Manifest V3 ad and tracker blockers don’t block$/.test(line)), 'the notice says that declarativeNetRequest rules, and so Manifest V3 blockers, do not block', first.broken);
    assert(!first.broken.some((line) => /webRequest/.test(line)), 'chrome.webRequest is no longer listed as not working', first.broken);
    assert(first.partly.some((line) => /chrome\.webRequest/.test(line) && /Manifest V2 ad and tracker blockers block/.test(line) && /not while “Send a ‘Do Not Track’ request” is on/.test(line) && /Manifest V3 extensions can watch requests but not block them/.test(line)),
      'chrome.webRequest is listed as working in part: Manifest V2 only, and not with Do Not Track', first.partly);
    assert(first.partly.some((line) => /active one/.test(line)), 'the notice names the active-tab problem', first.partly);
    assert(!first.works.some((line) => /webRequest|contextMenus|notifications/i.test(line)), 'nothing that failed the probes is listed as working', first.works);
    assertEqual(first.privateBanner, false, 'no private banner in a normal window');
    assertEqual(first.empty + ' | ' + first.emptyBody + ' | ' + first.emptyButton, 'No extensions yet | Install one from a .zip or .crx file, or load a folder you’re working on. | Install from a file…', 'the empty state');
    assertEqual(first.gridHidden, true, 'no grid yet');
    assertEqual((await toolbar()).hidden, true, 'no extensions: the toolbar area is hidden');
    assert(!fs.existsSync(listFile('default')), 'no extensions.json before anything is added');
    await shot('ext-1-empty-state');
    // the other shell pages link here too
    for (const name of ['bookmarks', 'history', 'downloads', 'passwords', 'profiles', 'settings']) {
      const html = fs.readFileSync(path.join(ROOT, 'src', 'pages', name, 'index.html'), 'utf8');
      assert(/<a class="nav-item" href="nimbus:\/\/extensions\/"><span class="icon" data-icon="extension"><\/span><span>Extensions<\/span><\/a>/.test(html), 'the sidebar of nimbus://' + name + '/ has Extensions');
    }
    assertEqual(await d.menuCommand('Extensions'), true, 'the application menu has an Extensions item');
  });

  await step('extensions: "Load a folder…" shows what the extension can access before anything is loaded; Cancel adds nothing, "Add extension" adds a card', async () => {
    const stderrBefore = problems.length;
    await pickWith(page, 'folder', helloDir);
    const info = await waitDialog(page, 'Add “Hello”?');
    const asked = (await dialogsAsked()).pop();
    assertEqual(JSON.stringify(asked.properties) + asked.hadWindow, '["openDirectory"]true', 'main opened a folder dialog on the window');
    assertEqual(info.name + ' / ' + info.version, 'Hello / Version 1.0.0', 'name and version');
    assertEqual(info.can, 'It can:', 'the access heading');
    assertEqual(JSON.stringify(info.access), JSON.stringify(['Read and change everything on 127.0.0.1, including what you type', 'Read and change your bookmarks']), 'the access list');
    assertEqual(JSON.stringify(info.warnings), JSON.stringify(['It uses “bookmarks”, which Nimbus doesn’t support.']), 'the static warning, before any load');
    assertEqual(info.note, 'Nimbus will use this folder as it is. Changes you make there take effect when you reload the extension.', 'the folder note');
    assertEqual(JSON.stringify(info.buttons), JSON.stringify(['Cancel', 'Add extension']), 'buttons');
    assertEqual(info.focused, 'Cancel', 'focus starts on Cancel');
    assertEqual(await app.evaluate(({ session }) => session.fromPartition('persist:nimbus').extensions.getAllExtensions().map((loaded) => loaded.name).join()), GUARD_NAME, 'nothing is loaded while the dialog is open (but Nimbus\'s own request guard)');
    await page.locator('dialog[open] .btn-secondary').click();
    await dialogGone(page);
    await sleep(300);
    assertEqual((await cards(page)).length, 0, 'Cancel adds nothing');
    assert(!fs.existsSync(listFile('default')), 'and writes nothing');
    assertEqual(await app.evaluate(({ session }) => session.fromPartition('persist:nimbus').extensions.getAllExtensions().map((loaded) => loaded.name).join()), GUARD_NAME, 'and loads nothing');

    const card = await addExtension(page, 'folder', helloDir, 'Hello');
    ids.hello = card.id;
    assert(/^[a-p]{32}$/.test(card.id), 'the card carries the extension id', card.id);
    assertEqual(card.version + ' ' + card.status + ' ' + card.on + ' ' + card.hasImage, '1.0.0 loaded true true', 'version, status, switch and icon image');
    assertEqual(card.switchLabel, 'Turn Hello on or off', 'the switch is labelled');
    assertEqual(JSON.stringify(card.access), JSON.stringify(['Read and change everything on 127.0.0.1, including what you type', 'Read and change your bookmarks']), 'the card lists the access');
    assertEqual(card.meta, 'ID ' + card.id + ' · Loaded from ' + (helloDir.length > 48 ? helloDir.slice(0, 24) + '…' + helloDir.slice(-23) : helloDir), 'id and source');
    assertEqual(JSON.stringify(card.buttons), JSON.stringify(['Options', 'Reload', 'Remove', 'More options for Hello']), 'footer');
    assertEqual(card.error, null, 'no error block');
    // Electron's own warning about the unknown permission is captured, shown once, and never printed
    await waitFor(async () => (await cardNamed(page, 'Hello')).warnings.length > 0, 'the load warning on the card');
    await sleep(400);
    assertEqual(JSON.stringify((await cardNamed(page, 'Hello')).warnings), JSON.stringify(['It uses “bookmarks”, which Nimbus doesn’t support.']), 'the warning appears exactly once');
    await session.drainMainErrors();
    assertEqual(JSON.stringify(problems.slice(stderrBefore)), '[]', 'loading the extension wrote nothing to stderr and logged no error');

    const items = await diskWhen('default', (list) => list.length === 1, 'one item');
    assertEqual(JSON.stringify(Object.keys(items[0])), JSON.stringify(['id', 'source', 'path', 'enabled', 'pinned', 'addedAt', 'name', 'version']), 'the stored fields');
    assertEqual([items[0].id, items[0].source, items[0].path, items[0].enabled, items[0].pinned, items[0].name, items[0].version].join('|'), [card.id, 'folder', helloDir, true, true, 'Hello', '1.0.0'].join('|'), 'the stored item');
    assertEqual(JSON.stringify(installedDirs('default')), '[]', 'a folder is used in place: nothing is copied into the profile');
    assert(!fs.existsSync(path.join(helloDir, '_metadata')) && !/"key"/.test(fs.readFileSync(path.join(helloDir, 'manifest.json'), 'utf8')), 'the user\'s folder is not modified');
    assertEqual(await app.evaluate(({ session }, id) => {
      const loaded = session.fromPartition('persist:nimbus').extensions.getExtension(id);
      return loaded ? loaded.name : null;
    }, card.id), 'Hello', 'it is loaded in the profile\'s session');
    // the same folder again
    await pickWith(page, 'folder', helloDir);
    await waitToast(page, 'That folder is already added.');
  });

  /* ======================================================================
   * 2. It really runs — and only where it should
   * ==================================================================== */
  await step('extensions: the content script changes web pages of this profile, never Nimbus pages or a private window', async () => {
    const guest = await visit(base + '/one');
    assertEqual((await dataOf(guest)).nimbusExt, 'hello', 'the content script ran on a page of the test site');
    assertEqual(await guest.evaluate(() => typeof window.chrome === 'object' && !!window.chrome.runtime), false, 'the page itself gets no chrome.runtime');
    for (const internal of ['nimbus://passwords/', 'nimbus://settings/', 'nimbus://extensions/']) {
      const internalGuest = await d.go(internal);
      await sleep(200);
      assertEqual((await dataOf(internalGuest)).nimbusExt, undefined, 'no content script on ' + internal);
    }
    const priv = await d.openPrivateWindow();
    const privGuest = await d.go(base + '/private-one', priv);
    await sleep(400);
    assertEqual((await dataOf(privGuest)).nimbusExt, undefined, 'no content script in a private window');
    const privBar = await toolbar(priv);
    assertEqual(privBar.hidden + '/' + privBar.visible + '/' + privBar.actions.length, 'true/false/0', 'the toolbar area is hidden in a private window');
    assertEqual(JSON.stringify(await priv.evaluate(() => window.nimbus.extensions.list())), '[]', 'main reports no extensions to a private window');
    // an extension page does not load there, typed or as a new tab
    const optionsUrl = 'chrome-extension://' + ids.hello + '/options.html';
    await d.omnibox(optionsUrl, { page: priv });
    await sleep(900);
    assertEqual(JSON.stringify(await typedOutcome(priv)), JSON.stringify({ url: base + '/private-one', loading: false, guests: 0 }), 'typing an extension page\'s address in a private window loads nothing');
    await priv.evaluate((url) => window.NB.tabs.create({ url, activate: true }), optionsUrl);
    await waitFor(async () => {
      const tab = await d.activeTab(priv);
      return tab && tab.loaded && !tab.loading;
    }, 'the new private tab to settle');
    const privTab = await d.activeGuest(priv);
    assertEqual(await privTab.evaluate(() => location.href + '|' + document.body.textContent.length), 'about:blank|0', 'a new private tab aimed at an extension page stays blank');
    // the Extensions page still manages the profile's list there, and says so
    const privPage = await extPage(priv);
    assertEqual(await privPage.evaluate(() => document.getElementById('private-banner').hidden ? '' : document.getElementById('private-banner').textContent), 'You\'re in a private window. Extensions don\'t run here.', 'the private banner');
    assertEqual((await cards(privPage)).map((card) => card.name).join(), 'Hello', 'the profile\'s extension is listed');
    const privWindow = await app.browserWindow(priv);
    await privWindow.evaluate((browserWindow) => browserWindow.close());
    await waitFor(() => priv.isClosed(), 'the private window to close');
    await closeOtherTabs();
    page = await extPage();
  });

  /* ======================================================================
   * 3. Toolbar, popup, menu
   * ==================================================================== */
  await step('extensions: the toolbar shows the pinned extension\'s button; how many fit follows the window width', async () => {
    await setWidth(1280);
    const wide = await toolbar();
    assertEqual(wide.hidden + '/' + wide.visible + '/' + wide.menuButton, 'false/true/true', 'the area and the Extensions button show');
    assertEqual(JSON.stringify(wide.actions), JSON.stringify([{ id: ids.hello, name: 'Hello', title: 'Hello from the test extension', hasImage: true, expanded: 'false' }]), 'one action button: accessible name, title from the manifest, the extension\'s icon');
    const order = await ui.evaluate(() => Array.from(document.getElementById('toolbar').children).map((node) => node.id));
    assertEqual(order.indexOf('ext-actions'), order.indexOf('omnibox') + 1, 'the area sits right after the address bar');
    assertEqual(order.indexOf('btn-downloads'), order.indexOf('ext-actions') + 1, 'and before Downloads');
    assertEqual(await ui.evaluate(() => {
      const group = document.getElementById('ext-actions');
      return group.getAttribute('role') + '/' + group.getAttribute('aria-label') + '/' + document.getElementById('btn-extensions').getAttribute('aria-haspopup');
    }), 'group/Extensions/menu', 'roles');
    const actionsWhen = (count, label) => waitFor(async () => (await toolbar()).actions.length === count, label, { timeout: 3000 });
    await setWidth(800);
    await sleep(300);
    assertEqual((await toolbar()).actions.length, 1, 'at 800 px the action button still shows');
    assert(await ui.evaluate(() => document.getElementById('omnibox').getBoundingClientRect().width >= 120), 'the address bar keeps its minimum width');
    await setWidth(640);
    await actionsWhen(0, 'no action button at 640 px');
    assertEqual((await toolbar()).menuButton, true, 'at 640 px only the Extensions button remains');
    await setWidth(1280);
    await actionsWhen(1, 'the button to be back at 1280 px');
    // part of the toolbar's roving focus
    await ui.locator('#btn-reload').focus();
    for (let i = 0; i < 12 && (await focusedLabel()) !== 'Hello'; i += 1) await ui.keyboard.press('ArrowRight');
    assertEqual(await focusedLabel(), 'Hello', 'the arrow keys reach the action button');
    await ui.keyboard.press('ArrowRight');
    assertEqual(await focusedLabel(), 'Extensions', 'and then the Extensions button');
  });

  await step('extensions: the popup opens under its button, takes the page\'s size, and works — storage, Escape, window.close(), a link', async () => {
    const guest = await visit(base + '/popup-host');
    assertEqual((await dataOf(guest)).nimbusExt, 'hello', 'a page is open behind the popup');
    const tabsBefore = (await d.tabs()).length;
    let opened = await openPopupOf('Hello');
    assertEqual(opened.state.url, 'chrome-extension://' + ids.hello + '/popup.html', 'the webview shows the extension\'s popup');
    assertEqual(opened.state.name + '/' + opened.state.label + '/' + opened.state.role, 'Hello/Hello/dialog', 'the head names the extension; the popover is a labelled dialog');
    assertEqual((await toolbar()).actions[0].expanded, 'true', 'the button is marked expanded');
    const sized = await waitFor(async () => {
      const now = await popupState();
      return now && Math.abs(now.width - 300) <= 2 && Math.abs(now.height - 180) <= 2 ? now : null;
    }, 'the popup body to be 300 × 180', { timeout: 3000 });
    const buttonRect = await ui.evaluate(() => {
      const rect = document.querySelector('.ext-action').getBoundingClientRect();
      return { right: Math.round(rect.right), bottom: Math.round(rect.bottom) };
    });
    assert(Math.abs(sized.right - buttonRect.right) <= 1 && sized.top >= buttonRect.bottom, 'it hangs under its button, right-aligned', { sized, buttonRect });
    await waitFor(async () => (await popupState()).focus === 'WEBVIEW', 'keyboard focus inside the popup');
    // the popup page is the extension's own: chrome.* yes, Nimbus's APIs no
    assertEqual(JSON.stringify(await opened.page.evaluate(() => ({ nimbus: typeof window.nimbus, nimbusPage: typeof window.nimbusPage, storage: typeof chrome.storage.local.get, require: typeof window.require }))),
      JSON.stringify({ nimbus: 'undefined', nimbusPage: 'undefined', storage: 'function', require: 'undefined' }), 'the popup has chrome.storage and none of Nimbus\'s APIs');
    assertEqual(await opened.page.locator('#count').textContent(), 'Clicked 0 times', 'the counter starts at 0');
    await opened.page.locator('#count').click();
    await waitFor(async () => (await opened.page.locator('#count').textContent()) === 'Clicked 1 time', 'the counter to change (chrome.storage.local works)');
    await shot('ext-7-popup-open');

    // Escape (pressed inside the popup) closes it; focus returns to the action button
    const popupContents = await ui.evaluate(() => document.querySelector('.ext-popup webview').getWebContentsId());
    await app.evaluate(({ webContents }, id) => {
      const contents = webContents.fromId(id);
      contents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      contents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    }, popupContents);
    await popupClosed();
    assertEqual(await focusedLabel(), 'Hello', 'focus is back on the action button');
    assertEqual((await toolbar()).actions[0].expanded, 'false', 'and it is no longer marked expanded');
    await waitFor(() => !d.guests().some((candidate) => /popup\.html$/.test(candidate.url())), 'the popup\'s guest to be destroyed');

    // the count was stored
    opened = await openPopupOf('Hello');
    await waitFor(async () => (await opened.page.locator('#count').textContent()) === 'Clicked 1 time', 'the stored count in a fresh popup');
    // pressing the same button again closes it (and does not open it anew)
    const buttonCentre = await ui.evaluate(() => {
      const rect = document.querySelector('.ext-action[aria-label="Hello"]').getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    });
    await ui.mouse.click(buttonCentre.x, buttonCentre.y);
    await popupClosed();
    await sleep(300);
    assertEqual(await popupState(), null, 'it stays closed');
    // window.close() in the popup
    opened = await openPopupOf('Hello');
    await clickAndVanish(opened.page, '#close');
    await popupClosed();
    // the close button in the head
    opened = await openPopupOf('Hello');
    await ui.locator('.ext-popup-head .icon-btn').click();
    await popupClosed();
    // a click outside
    opened = await openPopupOf('Hello');
    await ui.mouse.click(200, 400);
    await popupClosed();
    // a target=_blank link opens a tab and closes the popup
    opened = await openPopupOf('Hello');
    await clickAndVanish(opened.page, '#link');
    await d.waitForActive(base + '/blank-target');
    await popupClosed();
    assertEqual((await d.tabs()).length, tabsBefore + 1, 'exactly one tab was opened');
    assertEqual((await d.activeTab()).title, 'Opened From Popup', 'it shows the linked page');
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
  });

  await step('extensions: the Extensions menu lists the extension with its pin; unpinning removes the button, and the row still opens the popup', async () => {
    const menuRows = () => ui.evaluate(() => Array.from(document.querySelectorAll('.menu-extensions .menu-row')).map((row) => {
      const pin = row.querySelector('.menu-row-btn');
      return {
        label: row.querySelector('.menu-label').textContent, disabled: row.getAttribute('aria-disabled') === 'true',
        hint: row.querySelector('.menu-hint') ? row.querySelector('.menu-hint').textContent : '',
        hasImage: !!row.querySelector('.menu-icon img'),
        pin: pin ? { pressed: pin.getAttribute('aria-pressed'), label: pin.getAttribute('aria-label') } : null
      };
    }));
    await ui.locator('#btn-extensions').click();
    await waitFor(() => d.popoverOpen('ext-menu'), 'the Extensions menu');
    await menuSettled();
    assertEqual(JSON.stringify(await menuRows()), JSON.stringify([
      { label: 'Hello', disabled: false, hint: '', hasImage: true, pin: { pressed: 'true', label: 'Remove Hello from the toolbar' } },
      { label: 'Manage extensions', disabled: false, hint: '', hasImage: false, pin: null }
    ]), 'the menu rows');
    assertEqual(await ui.evaluate(() => document.querySelector('.menu-extensions').getAttribute('aria-label')), 'Extensions', 'the menu is labelled');
    // unpin: the menu stays open and refreshes
    await ui.locator('.menu-extensions .menu-row-btn').click();
    await waitFor(async () => (await menuRows())[0].pin.pressed === 'false', 'the pin to be released');
    assertEqual((await menuRows())[0].pin.label, 'Show Hello in the toolbar', 'its label follows');
    assert(await d.popoverOpen('ext-menu'), 'the menu stayed open');
    const bar = await toolbar();
    assertEqual(bar.actions.length + '/' + bar.menuButton, '0/true', 'the action button is gone, the Extensions button stays');
    await diskWhen('default', (list) => list[0].pinned === false, 'pinned: false');
    // the row opens the popup, anchored to the Extensions button
    await ui.locator('.menu-extensions .menu-row', { hasText: 'Hello' }).click();
    const state = await waitFor(async () => {
      const now = await popupState();
      return now && !now.loading ? now : null;
    }, 'the popup from the menu row');
    const anchor = await ui.evaluate(() => Math.round(document.getElementById('btn-extensions').getBoundingClientRect().right));
    assert(Math.abs(state.right - anchor) <= 1, 'the popup hangs under the Extensions button', { state, anchor });
    await d.key('Escape');
    await popupClosed();
    assertEqual(await focusedLabel(), 'Extensions', 'focus returns to the Extensions button');
    // pin it again from the card's menu on the page
    page = await extPage();
    await cardLocator(page, ids.hello).locator('.ext-more').click();
    const check = page.locator('.menu [role="menuitemcheckbox"]');
    assertEqual(await check.textContent() + '/' + await check.getAttribute('aria-checked'), 'Show in toolbar/false', 'the card menu has the same switch');
    assertEqual(JSON.stringify(await page.evaluate(() => Array.from(document.querySelectorAll('.menu .menu-item')).map((item) => item.textContent))), JSON.stringify(['Show in toolbar', 'Show folder', 'Copy ID']), 'the card menu');
    await check.click();
    await waitFor(async () => (await toolbar()).actions.length === 1, 'the action button to return');
    await diskWhen('default', (list) => list[0].pinned === true, 'pinned: true');
    await page.keyboard.press('Escape');
    // "Manage extensions" switches to the page
    await visit(base + '/elsewhere');
    await ui.locator('#btn-extensions').click();
    await waitFor(() => d.popoverOpen('ext-menu'), 'the Extensions menu again');
    await menuSettled();
    await ui.locator('.menu-extensions .menu-row', { hasText: 'Manage extensions' }).click();
    page = await d.waitForActive('nimbus://extensions/');
    await closeOtherTabs();
  });

  /* ======================================================================
   * 4. Extension pages in tabs; what may reach what
   * ==================================================================== */
  await step('extensions: "Options" opens the options page in a tab marked "Extension"; web content cannot go there and the page gets no Nimbus API', async () => {
    const optionsUrl = 'chrome-extension://' + ids.hello + '/options.html';
    const before = (await d.tabs()).length;
    await cardLocator(page, ids.hello).locator('[data-action="options"]').click();
    const options = await d.waitForActive(optionsUrl);
    assertEqual((await d.tabs()).length, before + 1, 'a new tab');
    await waitFor(async () => (await options.locator('#status').textContent()) === 'loaded', 'the options page to read chrome.storage');
    await options.locator('#greeting').fill('good morning');
    await options.locator('#save').click();
    await waitFor(async () => (await options.locator('#status').textContent()) === 'saved', 'the options page to write chrome.storage');
    const chip = await ui.evaluate(() => {
      const node = document.getElementById('site-chip');
      return { label: node.querySelector('.site-chip-label').textContent, aria: node.getAttribute('aria-label'), disabled: node.disabled, icon: node.querySelector('.icon').dataset.icon };
    });
    assertEqual(JSON.stringify(chip), JSON.stringify({ label: 'Extension', aria: 'Extension page', disabled: true, icon: 'extension' }), 'the site chip');
    assertEqual(await ui.evaluate(() => document.getElementById('btn-star').hidden), true, 'no bookmark star on an extension page');
    assertEqual(await ui.evaluate(() => document.getElementById('omnibox-display').textContent), optionsUrl, 'the address is shown in full');
    assertEqual((await d.activeTab()).title, 'Hello options', 'the tab title');
    assertEqual(await ui.evaluate(() => {
      const icon = window.NB.tabs.active().iconEl.querySelector('.icon');
      return icon ? icon.dataset.icon : null;
    }), 'extension', 'the tab shows the extension glyph');
    // the page is the extension's own: no Nimbus API, and main answers none of its calls
    assertEqual(JSON.stringify(await options.evaluate(() => ({ nimbus: typeof window.nimbus, nimbusPage: typeof window.nimbusPage, chrome: typeof chrome.runtime.id }))),
      JSON.stringify({ nimbus: 'undefined', nimbusPage: 'undefined', chrome: 'string' }), 'no window.nimbus / nimbusPage on an extension page');
    const optionsId = await guestContentsId();
    for (const channel of ['nimbus:extensions:listAll', 'nimbus:extensions:pick', 'nimbus:extensions:install', 'nimbus:extensions:list', 'nimbus:settings:get', 'nimbus:bookmarks:list', 'nimbus:passwords:list', 'nimbus:page:openUrl']) {
      const answer = await invokeAs(optionsId, channel, ['folder']);
      assert(typeof answer.rejected === 'string' && /may not use/.test(answer.rejected), 'main rejects ' + channel + ' from an extension page', answer);
    }
    assertEqual(await app.evaluate(({ ipcMain, webContents }, id) => {
      const contents = webContents.fromId(id);
      const event = { sender: contents, senderFrame: contents.mainFrame, returnValue: 'untouched' };
      ipcMain.emit('nimbus:bootstrap:page', event);
      return event.returnValue;
    }, optionsId), null, 'the page bootstrap answers an extension page with nothing');
    // not recorded in history
    assert(!(await ui.evaluate(() => window.nimbus.history.search({ limit: 200 }))).some((entry) => /^chrome-extension:/.test(entry.url)), 'extension pages are not written to history');
    await ui.evaluate(() => window.NB.commands.run('close-tab'));

    // a web page cannot send its tab there, nor open it
    const web = await visit(base + '/escape');
    const webContentsId = await guestContentsId();
    await web.evaluate((url) => {
      document.getElementById('go').addEventListener('click', () => {
        document.getElementById('said').textContent = 'trying';
        location.href = url;
      });
    }, optionsUrl);
    // (not a Playwright click: it would wait for the navigation that main refuses)
    await web.evaluate(() => { setTimeout(() => document.getElementById('go').click(), 0); });
    await sleep(900);
    assertEqual(await web.evaluate(() => location.pathname + ' ' + document.getElementById('said').textContent), '/escape trying', 'location.href = chrome-extension://… leaves the page where it is');
    assertEqual((await d.activeTab()).url, base + '/escape', 'and the tab too');
    const tabsNow = (await d.tabs()).length;
    await web.evaluate((url) => { setTimeout(() => window.open(url, '_blank'), 0); }, optionsUrl);
    await sleep(500);
    assertEqual((await d.tabs()).length, tabsNow, 'window.open of an extension page from the web opens nothing');
    assertEqual(await app.evaluate(({ webContents }, id) => webContents.fromId(id).getURL(), webContentsId), base + '/escape', 'main agrees');
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
    page = await extPage();
  });

  await step('extensions: the management channels answer only nimbus://extensions/, take no profile or path, and "pick" opens a dialog only for a known kind', async () => {
    const pageId = await guestContentsId();
    const chromeId = await chromeContentsId();
    // from the Extensions page itself the list is served
    assertEqual((await invokeAs(pageId, 'nimbus:extensions:listAll', [])).value.length, 1, 'nimbus://extensions/ may list');
    // pick with an unknown kind: an error, and no dialog
    await stubOpen(helloDir);
    const asked = (await dialogsAsked()).length;
    for (const kind of ['zip', '', null, 42, { kind: 'folder' }, ['folder'], '../folder']) {
      assertEqual(JSON.stringify(await page.evaluate((value) => window.nimbusPage.extensions.pick(value), kind)), JSON.stringify({ ok: false, error: 'bad-kind' }), 'pick(' + JSON.stringify(kind) + ')');
    }
    assertEqual((await dialogsAsked()).length, asked, 'no native dialog was opened');
    // a real token, so that only the caller differs
    const picked = await page.evaluate(() => window.nimbusPage.extensions.pick('folder'));
    assertEqual(picked.error, 'already-added', 'the fixture folder is already added (no token for it)');
    const other = copyFixture('hello', 'hello-token');
    await stubOpen(other);
    const token = (await page.evaluate(() => window.nimbusPage.extensions.pick('folder'))).token;
    assert(/^[0-9a-f]{32}$/.test(token), 'a token is issued', token);
    // the browser UI and other internal pages may not install
    assert(/may not use/.test((await invokeAs(chromeId, 'nimbus:extensions:install', [token])).rejected || ''), 'the browser UI may not install');
    await newTab();
    const settings = await d.go('nimbus://settings/');
    const settingsId = await guestContentsId();
    for (const channel of ['install', 'pick', 'listAll', 'setEnabled', 'reload', 'remove', 'openOptions', 'showFolder', 'cancel']) {
      assert(/may not use/.test((await invokeAs(settingsId, 'nimbus:extensions:' + channel, [token])).rejected || ''), 'nimbus://settings/ may not use extensions:' + channel);
    }
    assertEqual(await settings.evaluate(() => typeof window.nimbusPage.extensions), 'undefined', 'the namespace is not exposed on other internal pages');
    assertEqual(await ui.evaluate(() => Object.keys(window.nimbus.extensions).sort().join()), 'list,onChange,onPopupSize,setPinned', 'the browser UI gets the toolbar calls only');
    assert(/may not use/.test((await invokeAs(chromeId, 'nimbus:extensions:listAll', [])).rejected || ''), 'the browser UI may not use the page list');
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
    page = await d.waitForActive('nimbus://extensions/');
    // a token belongs to the tab it was issued to; ids and tokens that are not this profile's mean nothing
    await ui.evaluate(() => { window.NB.tabs.create({ url: 'nimbus://extensions/', activate: true }); });
    await waitFor(async () => (await guestContentsId().catch(() => pageId)) !== pageId, 'a second Extensions tab to become the active one');
    const second = await d.waitForActive('nimbus://extensions/');
    const secondId = await guestContentsId();
    assert(secondId !== pageId, 'a second Extensions tab');
    assertEqual(JSON.stringify((await invokeAs(secondId, 'nimbus:extensions:install', [token])).value), JSON.stringify({ ok: false, error: 'expired' }), 'another tab cannot use the token');
    assertEqual(JSON.stringify(await second.evaluate(() => window.nimbusPage.extensions.install('f'.repeat(32)))), JSON.stringify({ ok: false, error: 'expired' }), 'an invented token');
    for (const bad of ['../../etc', 'a'.repeat(32), '', null, { id: ids.hello }]) {
      assertEqual(JSON.stringify(await second.evaluate((value) => window.nimbusPage.extensions.setEnabled(value, false), bad)), JSON.stringify({ ok: false, error: 'not-found' }), 'setEnabled(' + JSON.stringify(bad) + ')');
      assertEqual(JSON.stringify(await second.evaluate((value) => window.nimbusPage.extensions.remove(value), bad)), JSON.stringify({ ok: false, error: 'not-found' }), 'remove(' + JSON.stringify(bad) + ')');
      assertEqual(JSON.stringify(await second.evaluate((value) => window.nimbusPage.extensions.reload(value), bad)), JSON.stringify({ ok: false, error: 'not-found' }), 'reload(' + JSON.stringify(bad) + ')');
      assertEqual(JSON.stringify(await second.evaluate((value) => window.nimbusPage.extensions.openOptions(value), bad)), JSON.stringify({ ok: false, error: 'not-found' }), 'openOptions(' + JSON.stringify(bad) + ')');
      assertEqual(await second.evaluate((value) => window.nimbusPage.extensions.showFolder(value), bad), false, 'showFolder(' + JSON.stringify(bad) + ')');
    }
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
    page = await d.waitForActive('nimbus://extensions/');
    // the token still works where it was issued, exactly once; cancel drops it
    assertEqual(JSON.stringify(await page.evaluate((value) => window.nimbusPage.extensions.cancel(value), token)), JSON.stringify({ ok: true }), 'cancel');
    assertEqual(JSON.stringify(await page.evaluate((value) => window.nimbusPage.extensions.install(value), token)), JSON.stringify({ ok: false, error: 'expired' }), 'a cancelled token is spent');
    assertEqual((await cards(page)).length, 1, 'nothing was added by any of this');
    assertEqual(diskItems('default').length, 1, 'on disk neither');
    fs.rmSync(other, { recursive: true, force: true });
    // "Show folder" asks the system for the extension's own directory; "Copy ID"
    await app.evaluate(({ shell }) => {
      global.__extOpened = [];
      shell.openPath = async (target) => {
        global.__extOpened.push(target);
        return '';
      };
    });
    await cardLocator(page, ids.hello).locator('.ext-more').click();
    await page.locator('.menu .menu-item', { hasText: 'Show folder' }).click();
    await waitFor(async () => (await app.evaluate(() => global.__extOpened.length)) === 1, 'shell.openPath to be called');
    assertEqual(await app.evaluate(() => global.__extOpened[0]), helloDir, 'with the extension\'s folder, chosen by main');
    await cardLocator(page, ids.hello).locator('.ext-more').click();
    await page.locator('.menu .menu-item', { hasText: 'Copy ID' }).click();
    await waitToast(page, 'ID copied');
    assertEqual(await app.evaluate(({ clipboard }) => clipboard.readText()), ids.hello, 'the id is on the clipboard');
  });

  /* ======================================================================
   * 5. Off, on, reload
   * ==================================================================== */
  await step('extensions: switching off unloads it (no content script, no toolbar button); switching on restores both', async () => {
    await cardLocator(page, ids.hello).locator('.switch').click();
    await waitToast(page, '“Hello” turned off');
    const off = await waitFor(async () => {
      const card = await cardNamed(page, 'Hello');
      return card && card.status === 'disabled' ? card : null;
    }, 'the card to show as off');
    assertEqual(off.on + '/' + JSON.stringify(off.buttons), 'false/["Reload (disabled)","Remove","More options for Hello"]', 'switch off, Reload disabled, no Options');
    assertEqual(await page.evaluate(() => getComputedStyle(document.querySelector('.ext-card')).opacity), '1', 'a disabled card is not dimmed by opacity');
    await waitFor(async () => (await toolbar()).hidden, 'the toolbar area to hide');
    await diskWhen('default', (list) => list[0].enabled === false, 'enabled: false');
    assertEqual(await app.evaluate(({ session }, id) => !!session.fromPartition('persist:nimbus').extensions.getExtension(id), ids.hello), false, 'it is unloaded from the session');
    const guest = await visit(base + '/while-off');
    await sleep(300);
    assertEqual((await dataOf(guest)).nimbusExt, undefined, 'no content script while it is off');
    assertEqual(JSON.stringify(await page.evaluate((id) => window.nimbusPage.extensions.reload(id), ids.hello)), JSON.stringify({ ok: false, error: 'disabled' }), 'main refuses to reload an extension that is off');
    // its pages no longer open
    await ui.evaluate((url) => window.NB.tabs.create({ url, activate: true }), 'chrome-extension://' + ids.hello + '/options.html');
    await waitFor(async () => {
      const tab = await d.activeTab();
      return tab && tab.loaded && !tab.loading;
    }, 'the tab to settle');
    assertEqual(await (await d.activeGuest()).evaluate(() => location.href), 'about:blank', 'a tab aimed at a disabled extension\'s page stays blank');
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
    page = await d.waitForActive('nimbus://extensions/');

    await cardLocator(page, ids.hello).locator('.switch').click();
    await waitToast(page, '“Hello” turned on');
    await waitFor(async () => (await toolbar()).actions.length === 1, 'the action button to return');
    await diskWhen('default', (list) => list[0].enabled === true, 'enabled: true');
    const again = await visit(base + '/back-on');
    assertEqual((await dataOf(again)).nimbusExt, 'hello', 'the content script is back');
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
    page = await d.waitForActive('nimbus://extensions/');
  });

  await step('extensions: "Reload" picks up edits made in the folder; a manifest broken meanwhile shows as an error on the card and is recovered from', async () => {
    const stderrBefore = problems.length;
    const contentFile = path.join(helloDir, 'content.js');
    fs.writeFileSync(contentFile, 'document.documentElement.dataset.nimbusExt = \'hello2\';\n');
    // an open popup closes when its extension is reloaded
    await openPopupOf('Hello');
    await cardLocator(page, ids.hello).locator('[data-action="reload"]').evaluate((button) => button.click());
    await waitFor(() => cardLocator(page, ids.hello).locator('[data-action="reload"]').evaluate((button) => button.disabled && /Reloading…/.test(button.textContent)), 'the button to read "Reloading…"').catch(() => {});
    await popupClosed();
    await waitToast(page, '“Hello” reloaded');
    const guest = await visit(base + '/after-reload');
    assertEqual((await dataOf(guest)).nimbusExt, 'hello2', 'newly loaded pages get the edited script');
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
    page = await d.waitForActive('nimbus://extensions/');
    assertEqual(JSON.stringify((await cardNamed(page, 'Hello')).warnings), JSON.stringify(['It uses “bookmarks”, which Nimbus doesn’t support.']), 'the warning is still listed once after a reload');

    // break the manifest, reload: error block with the loader's message as text
    const manifestFile = path.join(helloDir, 'manifest.json');
    const manifestText = fs.readFileSync(manifestFile, 'utf8');
    fs.writeFileSync(manifestFile, manifestText.replace('"version": "1.0.0"', '"version": "<b>not a version</b>"'));
    await cardLocator(page, ids.hello).locator('[data-action="reload"]').click();
    await waitToast(page, '“Hello” couldn’t be loaded');
    const broken = await waitFor(async () => {
      const card = await cardNamed(page, 'Hello');
      return card && card.status === 'error' ? card : null;
    }, 'the error state on the card');
    assert(/^This extension couldn’t be loaded\./.test(broken.error) && /version/i.test(broken.error), 'the error block carries the loader\'s message', broken.error);
    assertEqual(broken.on, true, 'the switch stays on');
    assertEqual(await page.evaluate(() => document.querySelectorAll('.ext-card b, .ext-error b').length), 0, 'markup in a loader message is text');
    assertEqual(broken.version, '<b>not a version</b>', 'and so is a version that looks like markup');
    assertEqual((await toolbar()).hidden, true, 'an extension that failed to load has no toolbar button');
    await shot('ext-4-card-with-warning-and-error');
    fs.writeFileSync(manifestFile, manifestText);
    await cardLocator(page, ids.hello).locator('[data-action="reload"]').click();
    await waitToast(page, '“Hello” reloaded');
    assertEqual((await cardNamed(page, 'Hello')).status, 'loaded', 'fixing the folder and reloading recovers');
    await session.drainMainErrors();
    assertEqual(JSON.stringify(problems.slice(stderrBefore)), '[]', 'none of this printed anything');
  });

  /* ======================================================================
   * 6. Installing from files
   * ==================================================================== */
  await step('extensions: "Install from a file…" unpacks a .zip into the profile, gives it a key, and says that the file cannot be verified', async () => {
    await pickWith(page, 'file', zipFile);
    const info = await waitDialog(page, 'Add “Zipped”?');
    const asked = (await dialogsAsked()).pop();
    assertEqual(JSON.stringify(asked.filters) + JSON.stringify(asked.properties), JSON.stringify([{ name: 'Extension packages', extensions: ['zip', 'crx'] }]) + '["openFile"]', 'the file dialog filter');
    assertEqual(info.note, 'Nimbus can’t check who made this file. Only add extensions from a source you trust.', 'the dialog says the file cannot be verified');
    assertEqual(info.version + ' / ' + info.focused, 'Version 2.0.0 / Cancel', 'version; focus on Cancel');
    assert(!/verified|publisher|store/i.test(await page.evaluate(() => document.querySelector('dialog[open]').textContent)), 'nothing claims the file is verified');
    // while the dialog is open the files are staged, nothing is loaded
    assert(installedDirs('default').length === 1 && /^\.staging-[0-9a-f]{32}$/.test(installedDirs('default')[0]), 'a staging directory inside the profile', installedDirs('default'));
    await shot('ext-3-install-dialog');
    // cancel: nothing stays
    await page.locator('dialog[open] .btn-secondary').click();
    await dialogGone(page);
    await waitFor(() => installedDirs('default').length === 0, 'the staging directory to be removed on cancel');
    assertEqual((await cards(page)).length, 1, 'Cancel adds nothing');

    const card = await addExtension(page, 'file', zipFile, 'Zipped');
    ids.zipped = card.id;
    assertEqual(card.version + ' ' + card.status + ' ' + card.hasImage, '2.0.0 loaded true', 'the card');
    assertEqual(card.meta, 'ID ' + card.id + ' · Installed from a .zip file', 'the source line');
    const item = (await diskWhen('default', (list) => list.length === 2, 'two items'))[1];
    assertEqual(JSON.stringify(Object.keys(item)), JSON.stringify(['id', 'source', 'dir', 'enabled', 'pinned', 'addedAt', 'name', 'version']), 'the stored fields of an installed copy');
    assert(item.source === 'zip' && /^extensions\/[0-9a-f]{8}$/.test(item.dir), 'source zip and a directory relative to the profile', item);
    assertEqual(JSON.stringify(installedDirs('default')), JSON.stringify([item.dir.split('/')[1]]), 'exactly the installed directory, no staging left');
    const manifest = readJson(path.join(profileDir('default'), item.dir, 'manifest.json'));
    assertEqual(manifest.name, 'Zipped', 'the manifest of the folder inside the zip is at the root of the copy');
    assert(typeof manifest.key === 'string' && manifest.key.length > 300, 'the copy\'s manifest has a key');
    assertEqual(require('./lib').extensionIdOf(Buffer.from(manifest.key, 'base64')), item.id, 'and the id is the one that key gives');
    assert(!fs.existsSync(path.join(profileDir('default'), 'extensions', item.dir.split('/')[1], 'zipped-extension')), 'the wrapping folder is not kept');
    const guest = await visit(base + '/zipped');
    assertEqual(JSON.stringify([(await dataOf(guest)).nimbusExt, (await dataOf(guest)).nimbusZipped]), JSON.stringify(['hello2', 'yes']), 'both extensions act on the page');
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
    page = await d.waitForActive('nimbus://extensions/');
    assertEqual((await toolbar()).actions.map((action) => action.name).join(), 'Hello,Zipped', 'two action buttons');
  });

  await step('extensions: a .crx keeps the id of its public key; installing the same extension again is an update and leaves one item', async () => {
    const card = await addExtension(page, 'file', crxFile, 'Packed');
    ids.packed = card.id;
    assertEqual(card.id, packed.id, 'the id is the one derived from the CRX\'s public key');
    assertEqual(card.meta, 'ID ' + packed.id + ' · Installed from a .crx file', 'the source line');
    const item = (await diskWhen('default', (list) => list.length === 3, 'three items'))[2];
    assertEqual(item.source + '/' + item.version, 'crx/1.59.0', 'stored as crx');
    assertEqual(readJson(path.join(profileDir('default'), item.dir, 'manifest.json')).key, packed.publicKey.toString('base64'), 'the manifest got the CRX\'s key');
    // some state that an update must keep
    const first = await openPopupOf('Packed');
    await first.page.locator('#count').click();
    await first.page.locator('#count').click();
    await waitFor(async () => (await first.page.locator('#count').textContent()) === 'Clicked 2 times', 'two clicks stored');
    await d.key('Escape');
    await popupClosed();
    // unpin it, so that the update can be seen to keep that too
    assertEqual(JSON.stringify(await page.evaluate((id) => window.nimbusPage.extensions.setPinned(id, false), packed.id)), JSON.stringify({ ok: true }), 'unpin');

    // the same .crx again: an update dialog
    await pickWith(page, 'file', crxFile);
    const same = await waitDialog(page, 'Update “Packed”?');
    assertEqual(same.version + ' / ' + JSON.stringify(same.buttons), 'Version 1.59.0 → 1.59.0 / ["Cancel","Update"]', 'the update dialog');
    await page.locator('dialog[open] .btn-secondary').click();
    await dialogGone(page);
    // a newer version with the same key
    await pickWith(page, 'file', updateFile);
    const update = await waitDialog(page, 'Update “Packed”?');
    assertEqual(update.version, 'Version 1.59.0 → 1.60.0', 'old and new version');
    const oldDir = item.dir;
    await page.locator('dialog[open] .btn-primary').click();
    await waitToast(page, '“Packed” updated to 1.60.0');
    const items = await diskWhen('default', (list) => list.length === 3 && list[2].version === '1.60.0', 'the updated item');
    assertEqual(items.filter((entry) => entry.id === packed.id).length, 1, 'exactly one item with that id');
    assertEqual(items[2].pinned + '/' + items[2].enabled + '/' + (items[2].addedAt === item.addedAt), 'false/true/true', 'pinned, enabled and its place in the list are kept');
    assert(items[2].dir !== oldDir && !fs.existsSync(path.join(profileDir('default'), oldDir)), 'the old copy is deleted');
    assertEqual(installedDirs('default').length, 2, 'two installed directories (Zipped and Packed)');
    assertEqual((await cards(page)).filter((entry) => entry.name === 'Packed').map((entry) => entry.version).join(), '1.60.0', 'one card, new version');
    assertEqual(await app.evaluate(({ session }, id) => session.fromPartition('persist:nimbus').extensions.getExtension(id).version, packed.id), '1.60.0', 'the new version is the one loaded');
    // its stored data survived
    assertEqual(JSON.stringify(await page.evaluate((id) => window.nimbusPage.extensions.setPinned(id, true), packed.id)), JSON.stringify({ ok: true }), 'pin again');
    const after = await openPopupOf('Packed');
    await waitFor(async () => (await after.page.locator('#count').textContent()) === 'Clicked 2 times', 'the count to survive the update');
    await d.key('Escape');
    await popupClosed();
    await diskWhen('default', (list) => list[2].pinned === true, 'Packed pinned again');
  });

  await step('extensions: hostile and broken packages are refused with a plain message and leave nothing behind', async () => {
    const before = JSON.stringify(installedDirs('default'));
    const itemsBefore = JSON.stringify(diskItems('default'));
    const manifestEntry = { name: 'manifest.json', data: JSON.stringify({ manifest_version: 3, name: 'Evil', version: '1.0' }) };
    const cases = [
      ['an entry named ../evil.txt', makeZip([manifestEntry, { name: '../evil.txt', data: 'escaped' }]), NOT_A_PACKAGE],
      ['an entry that climbs out deeper', makeZip([manifestEntry, { name: 'a/../../../../evil.txt', data: 'escaped' }]), NOT_A_PACKAGE],
      ['an absolute entry name', makeZip([manifestEntry, { name: path.join(filesDir, 'evil.txt'), data: 'escaped' }]), NOT_A_PACKAGE],
      ['a drive-letter entry name', makeZip([manifestEntry, { name: 'C:\\evil.txt', data: 'escaped' }]), NOT_A_PACKAGE],
      ['a symbolic link entry', makeZip([manifestEntry, { name: 'link-to-passwd', data: '/etc/passwd', mode: 0o120777 }]), NOT_A_PACKAGE],
      ['a NUL byte in a name', makeZip([manifestEntry, { name: 'a\0.js', data: 'x' }]), NOT_A_PACKAGE],
      ['a CRC mismatch', makeZip([manifestEntry, { name: 'a.js', data: 'x', crc: 1 }]), NOT_A_PACKAGE],
      ['a file that is neither zip nor crx', Buffer.from('MZ this is some other kind of file entirely'), NOT_A_PACKAGE],
      ['a CRX with a header longer than the file', (() => {
        const bad = Buffer.from(packed.crx);
        bad.writeUInt32LE(bad.length, 8);
        return bad;
      })(), NOT_A_PACKAGE],
      ['a hostile zip inside a valid CRX', makeCrx3(makeZip([manifestEntry, { name: '../evil.txt', data: 'escaped' }])).crx, NOT_A_PACKAGE],
      ['more than 250 MB declared in total', makeZip([manifestEntry].concat([1, 2, 3, 4, 5, 6].map((n) => ({ name: 'pad' + n + '.bin', data: 'x', declaredSize: 45 * MB })))), 'That extension is too large to install.'],
      ['one file over 50 MB declared', makeZip([manifestEntry, { name: 'huge.bin', data: 'x', declaredSize: 51 * MB }]), 'That extension is too large to install.'],
      ['more than 5 000 entries', makeZip([manifestEntry].concat(Array.from({ length: 5000 }, (unused, n) => ({ name: 'f/' + n + '.txt', data: '', store: true })))), 'That extension is too large to install.'],
      ['a zip without manifest.json', makeZip([{ name: 'readme.txt', data: 'hello' }]), 'That file doesn’t contain an extension (no manifest.json).'],
      ['a manifest that is not JSON', makeZip([{ name: 'manifest.json', data: '{ nope' }]), 'This extension’s manifest.json can’t be read.'],
      ['a theme', makeZip([{ name: 'manifest.json', data: JSON.stringify({ manifest_version: 3, name: 'Theme', version: '1', theme: {} }) }]), 'Themes and Chrome apps aren’t supported.']
    ];
    for (const [label, buffer, message] of cases) {
      const file = writeFile('hostile.bin', buffer);
      await pickWith(page, 'file', file);
      await waitToast(page, message);
      assertEqual(await page.evaluate(() => !!document.querySelector('dialog[open]')), false, label + ': no install dialog');
      await waitFor(() => JSON.stringify(installedDirs('default')) === before, label + ': nothing left under extensions/ (no staging either)', { timeout: 4000 });
      // dismiss the toast so that the next one is a new one
      await page.evaluate(() => document.querySelectorAll('.toast').forEach((node) => node.remove()));
    }
    for (const escaped of [path.join(profileDir('default'), 'evil.txt'), path.join(profileDir('default'), 'extensions', 'evil.txt'), path.join(userDataDir, 'evil.txt'),
      path.join(userDataDir, 'profiles', 'evil.txt'), path.join(filesDir, 'evil.txt'), path.join(os.tmpdir(), 'evil.txt'), path.join(profileDir('default'), 'extensions', 'link-to-passwd')]) {
      assert(!fs.existsSync(escaped), 'nothing was written to ' + escaped);
    }
    assertEqual(JSON.stringify(diskItems('default')), itemsBefore, 'the list is unchanged');
    assertEqual((await cards(page)).length, 3, 'three cards as before');
    // a file that cannot be read, and a cancelled dialog
    await pickWith(page, 'file', path.join(filesDir, 'does-not-exist.zip'));
    await waitToast(page, 'The file couldn’t be read.');
    await page.evaluate(() => document.querySelectorAll('.toast').forEach((node) => node.remove()));
    await pickWith(page, 'file', null);
    await sleep(300);
    assertEqual((await toastText(page)) + '|' + (await page.evaluate(() => !!document.querySelector('dialog[open]'))), '|false', 'cancelling the native dialog does nothing');
    // a package whose extension Chromium refuses: the dialog closes, an error toast, nothing kept
    const refused = writeFile('refused.zip', makeZip([{ name: 'manifest.json', data: JSON.stringify({ manifest_version: 3, name: 'Refused', version: '1.0', background: { service_worker: 42 } }) }]));
    await pickWith(page, 'file', refused);
    await waitDialog(page, 'Add “Refused”?');
    await page.locator('dialog[open] .btn-primary').click();
    await dialogGone(page);
    const toast = await waitFor(async () => {
      const text = await toastText(page);
      return /^“Refused” couldn’t be added: /.test(text) ? text : null;
    }, 'the error toast for a package Chromium refuses');
    assert(toast.length <= '“Refused” couldn’t be added: '.length + 120, 'the loader message is cut to 120 characters', toast);
    await waitFor(() => JSON.stringify(installedDirs('default')) === before, 'the refused copy to be deleted', { timeout: 4000 });
    assertEqual(JSON.stringify(diskItems('default')), itemsBefore, 'and nothing is added to the list');
    // folders
    const brokenDir = path.join(filesDir, 'broken-folder');
    fs.mkdirSync(brokenDir);
    fs.writeFileSync(path.join(brokenDir, 'manifest.json'), '{ "name": "Broken", ');
    await page.evaluate(() => document.querySelectorAll('.toast').forEach((node) => node.remove()));
    await pickWith(page, 'folder', brokenDir);
    await waitToast(page, 'This extension’s manifest.json can’t be read.');
    await page.evaluate(() => document.querySelectorAll('.toast').forEach((node) => node.remove()));
    await pickWith(page, 'folder', filesDir);
    await waitToast(page, 'That folder doesn’t contain an extension (no manifest.json).');
  });

  await step('extensions: names, descriptions and versions from a manifest are shown as text, never as markup', async () => {
    const rawName = '<img src=x onerror="document.title=\'pwned-name\'"><b>Bold</b> & co';
    const rawDescription = '<script>document.title=\'pwned-description\'</script><i>markup</i> in a description is text';
    const dir = copyFixture('html-name');
    await pickWith(page, 'folder', dir);
    const info = await waitDialog(page, 'Add “' + rawName + '”?');
    assertEqual(info.name, rawName, 'the dialog shows the name verbatim');
    assertEqual(info.plain, 'It doesn’t ask for any special access.', 'no access asked for');
    assertEqual(await page.evaluate(() => document.querySelectorAll('dialog[open] img:not(.ext-plate img), dialog[open] b, dialog[open] script, dialog[open] i').length), 0, 'no element was made from it in the dialog');
    await page.locator('dialog[open] .btn-primary').click();
    await waitToast(page, '“' + rawName + '” added');
    const card = await waitFor(() => cardNamed(page, rawName), 'the card with the raw name');
    ids.html = card.id;
    assertEqual(card.switchLabel, 'Turn ' + rawName + ' on or off', 'the switch label is an attribute value');
    assertEqual(await cardLocator(page, card.id).locator('.ext-desc').textContent(), rawDescription, 'the description verbatim');
    assertEqual(await page.evaluate((id) => {
      const node = document.querySelector('.ext-card[data-id="' + id + '"]');
      return node.querySelectorAll('.ext-name *, .ext-desc *, b, i, script').length + '/' + node.querySelectorAll('img').length;
    }, card.id), '0/0', 'no element was made from the name or the description on the card');
    assertEqual(JSON.stringify(card.access), JSON.stringify(['No special access.']), 'an extension that asks for nothing');
    assertEqual(await page.title(), 'Extensions', 'no script ran: the page title is untouched');
    // the browser UI: menu row and (no popup, so) no button
    await ui.locator('#btn-extensions').click();
    await waitFor(() => d.popoverOpen('ext-menu'), 'the Extensions menu');
    await menuSettled();
    const row = await ui.evaluate((name) => {
      const found = Array.from(document.querySelectorAll('.menu-extensions .menu-row')).find((node) => node.querySelector('.menu-label').textContent === name);
      return found ? { disabled: found.getAttribute('aria-disabled'), hint: found.querySelector('.menu-hint').textContent, inner: found.querySelectorAll('.menu-label *').length, pin: !!found.querySelector('.menu-row-btn') } : null;
    }, rawName);
    assertEqual(JSON.stringify(row), JSON.stringify({ disabled: 'true', hint: 'No popup', inner: 0, pin: false }), 'the menu row: text only, disabled, "No popup", no pin');
    assertEqual(await ui.evaluate(() => document.title.indexOf('pwned')), -1, 'nothing ran in the browser UI');
    await d.key('Escape');
    assertEqual(JSON.stringify(await page.evaluate((id) => window.nimbusPage.extensions.setPinned(id, true), card.id)), JSON.stringify({ ok: false, error: 'no-popup' }), 'main refuses to pin an extension without a popup');
    await cardLocator(page, card.id).locator('.ext-more').click();
    const pin = page.locator('.menu [role="menuitemcheckbox"]');
    assertEqual(await pin.getAttribute('aria-disabled') + '/' + await pin.getAttribute('title'), 'true/This extension has no popup', 'the card menu says why it cannot be shown in the toolbar');
    await page.keyboard.press('Escape');
  });

  /* ======================================================================
   * 7. What really works: the compatibility table of README.md
   * ==================================================================== */
  await step('extensions: compatibility — MV3 service worker, messaging, storage, alarms and scripting work; context menus, commands, notifications and badges do not', async () => {
    const probeDir = copyFixture('probe-mv3');
    const card = await addExtension(page, 'folder', probeDir, 'Nimbus API probe');
    ids.probe = card.id;
    // three are pinned already, so a fourth is not pinned by itself
    assertEqual(diskItems('default').filter((item) => item.pinned).length, 3, 'three pinned extensions');
    await waitFor(async () => (await ui.evaluate(() => window.nimbus.extensions.list())).some((entry) => entry.name === 'Nimbus API probe' && !entry.pinned), 'the probe to be listed, not pinned');
    assertEqual(JSON.stringify(await page.evaluate((id) => window.nimbusPage.extensions.setPinned(id, true), card.id)), JSON.stringify({ ok: true }), 'pin the probe');
    await waitFor(async () => (await cardNamed(page, 'Nimbus API probe')).warnings.length >= 3, 'the load warnings');
    assertEqual(JSON.stringify((await cardNamed(page, 'Nimbus API probe')).warnings), JSON.stringify([
      'It can’t add items to right-click menus.',
      'It uses “notifications”, which Nimbus doesn’t support.',
      'Its keyboard shortcuts aren’t available.'
    ]), 'the card warns about exactly the three things that the probe then finds missing');
    const guest = await visit(base + '/probe?probe=1');
    const result = JSON.parse(await waitFor(() => guest.evaluate(() => document.documentElement.dataset.probeResult || ''), 'the probe\'s report', { timeout: 40000 }));
    const data = await dataOf(guest);
    // (b) service worker + runtime messaging + storage
    assertEqual(JSON.parse(data.probePing).from + '/' + JSON.parse(data.probePing).pong, 'service worker/true', 'content script ↔ service worker messaging works');
    assertEqual([result.storageLocal, result.storageSession, result.storageSync].join(), 'ok,ok,ok', 'chrome.storage local, session and sync work in the worker');
    // (g)
    assertEqual(result.alarms, 'fired', 'chrome.alarms fires');
    assertEqual(JSON.stringify(result.scriptingExecuteScript), JSON.stringify({ result: 'Site /probe' }), 'chrome.scripting.executeScript runs in the tab and returns its result');
    assertEqual(data.probeScripting, 'ran', 'and its effect is in the page');
    assertEqual(result.scriptingInsertCSS, 'inserted', 'chrome.scripting.insertCSS resolves');
    assertEqual(await guest.evaluate(() => getComputedStyle(document.documentElement).outlineColor), 'rgb(1, 2, 3)', 'and the style applies');
    assertEqual(result.contextMenus, 'missing', 'chrome.contextMenus is undefined');
    assertEqual(result.commands, 'missing', 'chrome.commands is undefined');
    assertEqual(result.notifications, 'missing', 'chrome.notifications is undefined');
    assertEqual(JSON.stringify(result.badge), JSON.stringify({ text: '' }), 'chrome.action.setBadgeText resolves but the text is not kept');
    assertEqual(await ui.evaluate(() => document.querySelectorAll('.ext-action [class*="badge"]').length), 0, 'and no badge is drawn');
    assertEqual(result.i18n.language.slice(0, 2), 'en', 'chrome.i18n answers');
    // tabs
    assertEqual([result.tabs.create, result.tabs.remove, result.tabs.update, result.tabs.reload, result.tabs.get, result.tabs.sendMessage].join(), 'undefined,undefined,function,function,function,function', 'chrome.tabs has query/get/update/reload/sendMessage but no create or remove');
    assertEqual(JSON.stringify(result.tabsGet), JSON.stringify({ url: base + '/probe?probe=1', title: 'Site /probe' }), 'chrome.tabs.get describes the sender\'s tab');
    assert(result.tabs.active >= 2, 'more than one tab is reported as "active"', result.tabs);
    // webRequest: a Manifest V3 worker is told about requests (it cannot block them)
    assert(result.webRequest && result.webRequest.before >= 1 && result.webRequest.completed >= 1, 'chrome.webRequest listeners of a Manifest V3 worker are called', result.webRequest);
    for (const name of ['windows', 'webNavigation', 'cookies', 'bookmarks', 'history', 'downloads', 'sidePanel', 'identity', 'tabGroups', 'topSites', 'sessions']) {
      assertEqual(result.present[name], false, 'chrome.' + name + ' is not there');
    }
    await session.drainMainErrors();
  });

  await step('extensions: compatibility — a popup reads storage and reaches the worker; "the active tab" is the wrong tab, tabs.sendMessage by id works', async () => {
    // two web tabs: /probe (opened above) in the background, /front in front
    const front = await visit(base + '/front');
    await waitFor(async () => !!(await dataOf(front)).probePing, 'the content script on the front tab');
    const opened = await openPopupOf('Nimbus API probe');
    await waitFor(async () => {
      const now = await popupState();
      return now && now.width === 360 && now.height >= 220;
    }, 'the popup to take its page\'s size (360 wide)', { timeout: 3000 });
    await waitFor(async () => (await opened.page.locator('#count').textContent()) === '0', 'the popup to read chrome.storage');
    await opened.page.locator('#bump').click();
    await waitFor(async () => (await opened.page.locator('#count').textContent()) === '1', 'the service worker to answer the popup');
    await opened.page.locator('#to-tab').click();
    const reply = JSON.parse(await waitFor(() => opened.page.locator('#reply').textContent(), 'the popup\'s attempt to message the active tab'));
    const seen = JSON.parse(await opened.page.locator('#tabs').textContent());
    assert(seen.active >= 3, 'tabs.query({active: true, currentWindow: true}) returns several tabs', seen);
    assertEqual(seen.urls[0], opened.state.url, 'and the first of them is the popup itself');
    assert(seen.urls.indexOf(base + '/probe?probe=1') !== -1, 'a background tab is among the "active" ones', seen);
    assertEqual(reply.error, 'Could not establish connection. Receiving end does not exist.', 'so the message to "the active tab" fails');
    assertEqual((await dataOf(front)).probeFromPopup, undefined, 'the front tab did not get it');
    // with ids from a URL query the same API works
    await opened.page.locator('#to-web').click();
    const replies = JSON.parse(await waitFor(() => opened.page.locator('#web-replies').textContent(), 'the replies of the web tabs'));
    assertEqual(JSON.stringify(replies.map((entry) => entry.reply && entry.reply.url).sort()), JSON.stringify([base + '/front', base + '/probe?probe=1']), 'tabs.sendMessage reaches each tab when given its id');
    assertEqual((await dataOf(front)).probeFromPopup, 'hello web tab', 'and the content script received it');
    await d.key('Escape');
    await popupClosed();
    // (d) the options page declared with options_ui
    page = await extPage();
    await cardLocator(page, ids.probe).locator('[data-action="options"]').click();
    const options = await d.waitForActive('chrome-extension://' + ids.probe + '/options.html');
    await waitFor(async () => (await options.locator('#count').textContent()) === '1', 'the options page to show the stored count');
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
    await closeOtherTabs();
    page = await extPage();
  });

  const DNT_ON = 'It can’t see or block network requests while “Send a ‘Do Not Track’ request” is on in Settings.';
  const DNT_RESTART = 'It can see network requests again after you restart Nimbus (“Send a ‘Do Not Track’ request” was on).';
  /** The console line of a page whose request an extension cancelled is the expected outcome, not a problem. */
  const dropBlockedNoise = (from) => {
    for (let i = problems.length - 1; i >= from; i -= 1) {
      if (/ERR_BLOCKED_BY_CLIENT/.test(problems[i].text) && /\/requests/.test(problems[i].where)) problems.splice(i, 1);
    }
  };
  /** Load the page with the three requests; what it and the MV2 background page report. */
  async function requestsPage() {
    const guest = await visit(base + '/requests');
    await waitFor(async () => (await dataOf(guest)).fetchDone === '1', 'the page\'s three requests');
    const ping = JSON.parse(await waitFor(async () => (await dataOf(guest)).mv2Ping || '', 'the MV2 background page\'s answer'));
    const data = await dataOf(guest);
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
    return { data, ping };
  }
  /** A request the MV2 extension makes itself, from its background page. */
  const ownRequest = (name) => app.evaluate(({ webContents }, args) => {
    const background = webContents.getAllWebContents().find((wc) => wc.getType() === 'backgroundPage' && wc.getURL().indexOf('chrome-extension://' + args.id + '/') === 0);
    if (!background) return 'no background page';
    return background.executeJavaScript('fetch(' + JSON.stringify(args.url) + ').then(function (response) { return response.text(); })');
  }, { id: ids.mv2, url: base + '/' + name });
  const mv2Card = async () => {
    page = await extPage();
    return waitFor(async () => {
      const card = await cardNamed(page, 'MV2 request blocker');
      return card && card.status === 'loaded' ? card : null;
    }, 'the MV2 card, loaded');
  };

  await step('extensions: compatibility — an MV2 background page sees requests and really blocks one with chrome.webRequest, and Nimbus\'s own protections hold next to it; a declarativeNetRequest rule still blocks nothing', async () => {
    const stderrBefore = problems.length;
    const mv2 = await addExtension(page, 'folder', copyFixture('mv2-webrequest'), 'MV2 request blocker');
    ids.mv2 = mv2.id;
    await pickWith(page, 'folder', copyFixture('dnr-block'));
    const dnrDialog = await waitDialog(page, 'Add “DNR blocker”?');
    assertEqual(JSON.stringify(dnrDialog.warnings), JSON.stringify(['Its request-blocking rules aren’t applied.']), 'the install dialog already says that the rules are not applied');
    await page.locator('dialog[open] .btn-primary').click();
    await waitToast(page, '“DNR blocker” added');
    const dnr = await waitFor(() => cardNamed(page, 'DNR blocker'), 'the DNR card');
    ids.dnr = dnr.id;
    await waitFor(async () => (await cardNamed(page, 'MV2 request blocker')).warnings.length >= 1, 'the MV2 warning');
    const mv2Warnings = (await cardNamed(page, 'MV2 request blocker')).warnings;
    assert(mv2Warnings.length === 1 && /^Manifest version 2 is deprecated/.test(mv2Warnings[0]), 'the card shows Chromium\'s own Manifest V2 line and no longer says that requests cannot be seen or blocked', mv2Warnings);
    assertEqual(JSON.stringify(dnr.warnings), JSON.stringify(['Its request-blocking rules aren’t applied.']), 'the DNR card warns');
    assertEqual(dnr.status + '/' + mv2.status, 'loaded/loaded', 'both load');
    const { data, ping } = await requestsPage();
    assertEqual(ping.pong + '/' + ping.from, 'true/background page', 'the MV2 background page runs and answers its content script');
    assertEqual(data.fetchPlain, 'served', 'an ordinary request is served');
    assertEqual(data.fetchWr, 'blocked', 'the request the MV2 extension cancels with a blocking webRequest listener fails in the page');
    assert(ping.seen >= 4 && ping.completed >= 3, 'its onBeforeRequest and onCompleted listeners were called for the page and its requests', ping);
    assertEqual(ping.blocked, 1, 'and it cancelled exactly one');
    assertEqual(site.requests.indexOf('/wr-blocked.txt'), -1, 'the cancelled request never reached the server');
    assertEqual(data.fetchDnr, 'served', 'the request the declarativeNetRequest rule should block is served');
    assert(site.requests.indexOf('/dnr-blocked.txt') !== -1, 'the server really received it');
    dropBlockedNoise(stderrBefore);
    // Nimbus's own request protections, with a blocking webRequest extension enabled
    await newTab();
    await checkPrivacy({ ui, go: (url) => d.go(url), port: site.port, log: site.privacyLog, problems, label: 'next to a webRequest extension', dnt: false, tag: 'x' });
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
    const again = await requestsPage();
    assertEqual(again.data.fetchWr + '/' + again.data.fetchPlain, 'blocked/served', 'the extension still blocks after the third-party cookie setting was switched on and off');
    dropBlockedNoise(stderrBefore);
    page = await d.waitForActive('nimbus://extensions/');
    await session.drainMainErrors();
    assertEqual(JSON.stringify(problems.slice(stderrBefore)), '[]', 'loading an MV2 extension printed nothing (its deprecation warning is on the card)');
  });

  await step('extensions: "Do Not Track" and chrome.webRequest exclude each other — while it is on every request carries DNT, an extension\'s own included, the extension sees nothing and its card says so; off and restarted, it blocks again', async () => {
    const stderrBefore = problems.length;
    // off (how the profile started): the extension sees requests, none of them carries DNT
    assertEqual(await ownRequest('own-off.txt'), 'served', 'the background page\'s own request is served');
    assertEqual(site.dnt['/own-off.txt'], '', 'no DNT while the setting is off');
    // switched on while the profile is running
    await ui.evaluate(() => window.nimbus.settings.set({ doNotTrack: true }));
    await waitFor(async () => (await cardNamed(page, 'MV2 request blocker')).warnings.indexOf(DNT_ON) !== -1, 'the card to say that Do Not Track is in the way');
    assertEqual(JSON.stringify((await cardNamed(page, 'DNR blocker')).warnings), JSON.stringify(['Its request-blocking rules aren’t applied.']), 'an extension that does not use chrome.webRequest gets no such line');
    assert((await cardNamed(page, 'Nimbus API probe')).warnings.indexOf(DNT_ON) !== -1, 'the Manifest V3 extension that watches requests gets it too');
    await mv2Card();
    await waitFor(async () => (await ownRequest('own-on.txt')) === 'served' && site.dnt['/own-on.txt'] === '1', 'a request the extension makes itself to carry DNT (its background page was started again)', { timeout: 10000 });
    let seen = await requestsPage();
    assertEqual(seen.data.fetchWr + '/' + seen.data.fetchPlain, 'served/served', 'the extension no longer blocks');
    assertEqual(seen.ping.seen + '/' + seen.ping.blocked, '0/0', 'its listeners are not called');
    assertEqual(site.dnt['/requests'] + site.dnt['/plain.txt'] + site.dnt['/wr-blocked.txt'], '111', 'the page and its requests carry DNT');
    await newTab();
    await checkPrivacy({ ui, go: (url) => d.go(url), port: site.port, log: site.privacyLog, problems, label: 'with Do Not Track switched on next to extensions', tag: 'y' });
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
    // checkPrivacy leaves the setting off: the extension gets requests back at the next start, not before
    page = await extPage();
    await waitFor(async () => (await cardNamed(page, 'MV2 request blocker')).warnings.indexOf(DNT_RESTART) !== -1, 'the card to say that a restart is needed');
    seen = await requestsPage();
    assertEqual(seen.data.fetchWr, 'served', 'until then it still does not block');
    // a start with the setting on
    await ui.evaluate(() => window.nimbus.settings.set({ doNotTrack: true }));
    await waitFor(async () => (await cardNamed(page, 'MV2 request blocker')).warnings.indexOf(DNT_ON) !== -1, 'the card to name Do Not Track again');
    await sleep(700);
    await start();
    const startedOn = await mv2Card();
    assert(startedOn.warnings.indexOf(DNT_ON) !== -1, 'after a start with Do Not Track on the card says so', [startedOn.warnings, await d.settings()]);
    assertEqual(await ownRequest('own-start.txt'), 'served', 'the extension\'s own request is served');
    assertEqual(site.dnt['/own-start.txt'], '1', 'and carries DNT');
    seen = await requestsPage();
    assertEqual(seen.data.fetchWr + '/' + seen.ping.seen + '/' + site.dnt['/requests'], 'served/0/1', 'the extension sees nothing, the page\'s requests carry DNT');
    // a start with the setting off: everything as before
    await ui.evaluate(() => window.nimbus.settings.set({ doNotTrack: false }));
    page = await extPage();
    await waitFor(async () => (await cardNamed(page, 'MV2 request blocker')).warnings.indexOf(DNT_RESTART) !== -1, 'the card to ask for a restart');
    await sleep(700);
    await start();
    const card = await mv2Card();
    assert(card.warnings.length === 1 && /^Manifest version 2 is deprecated/.test(card.warnings[0]), 'after a start with it off the card has no line about requests', card.warnings);
    seen = await requestsPage();
    assertEqual(seen.data.fetchWr + '/' + seen.data.fetchPlain + '/' + seen.ping.blocked, 'blocked/served/1', 'and the extension blocks again');
    assertEqual(site.dnt['/requests'], '', 'without DNT');
    dropBlockedNoise(stderrBefore);
    page = await extPage();
    await closeOtherTabs();
    await session.drainMainErrors();
    assertEqual(JSON.stringify(problems.slice(stderrBefore)), '[]', 'none of this printed anything');
  });

  await step('extensions: the page with several cards in the light and dark themes, at 480 px, and the toolbar overflow', async () => {
    await setWidth(1280);
    const names = (await cards(page)).map((card) => card.name);
    assertEqual(names.length, 7, 'seven extensions are installed', names);
    const pinned = (await ui.evaluate(() => window.nimbus.extensions.list())).filter((entry) => entry.pinned).map((entry) => entry.name);
    assert(pinned.length >= 4, 'at least four are pinned', pinned);
    const shownWhen = (count, label) => waitFor(async () => (await toolbar()).actions.length === count, label, { timeout: 3000 });
    await shownWhen(4, 'four action buttons at most at 1280 px');
    await setWidth(1000);
    await shownWhen(3, 'three action buttons at 1000 px');
    // the menu reaches the ones that do not fit, and says which have no popup
    await ui.locator('#btn-extensions').click();
    await waitFor(() => d.popoverOpen('ext-menu'), 'the Extensions menu with every extension');
    await menuSettled();
    const rows = await ui.evaluate(() => Array.from(document.querySelectorAll('.menu-extensions .menu-row')).map((row) => {
      const pin = row.querySelector('.menu-row-btn');
      return row.querySelector('.menu-label').textContent.slice(0, 12) + '|' + (pin ? pin.getAttribute('aria-pressed') : row.getAttribute('aria-disabled') === 'true' ? 'no popup' : '-');
    }));
    assertEqual(JSON.stringify(rows), JSON.stringify(['Hello|true', 'Zipped|true', 'Packed|true', '<img src=x o|no popup', 'Nimbus API p|true', 'MV2 request |false', 'DNR blocker|no popup', 'Manage exten|-']), 'every loaded extension is in the menu: pinned, not pinned, or without a popup');
    await shot('ext-6-toolbar-and-menu');
    await d.key('Escape');
    await setWidth(800);
    await shownWhen(1, 'one action button at 800 px');
    await setWidth(1280);
    await shownWhen(4, 'four again at 1280 px');
    const layout = await page.evaluate(() => {
      const grid = document.getElementById('grid');
      const tops = Array.from(grid.children).map((card) => Math.round(card.getBoundingClientRect().left));
      return { columns: new Set(tops).size, overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth };
    });
    assert(layout.columns >= 2 && !layout.overflow, 'the cards form a grid without horizontal overflow', layout);
    await page.evaluate(() => window.scrollTo(0, 0));
    await shot('ext-2-page-light');
    await setTheme('dark');
    await waitFor(() => page.evaluate(() => document.documentElement.getAttribute('data-theme') === 'dark'), 'the dark theme on the page');
    await shot('ext-2-page-dark');
    await page.locator('#supported summary').click();
    await page.evaluate(() => { document.querySelector('.ext-card .ext-access summary').click(); });
    await shot('ext-8-details-dark');
    await page.locator('#supported summary').click();
    await setTheme('light');
    await waitFor(() => page.evaluate(() => document.documentElement.getAttribute('data-theme') === 'light'), 'the light theme again');
    // narrow window: one column, nothing cut off
    await setWidth(480);
    const narrow = await page.evaluate(() => {
      const grid = document.getElementById('grid');
      const lefts = Array.from(grid.children).map((card) => Math.round(card.getBoundingClientRect().left));
      const widest = Math.max.apply(null, Array.from(grid.children).map((card) => card.getBoundingClientRect().right));
      return { columns: new Set(lefts).size, overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth, inside: widest <= window.innerWidth };
    });
    assertEqual(JSON.stringify(narrow), JSON.stringify({ columns: 1, overflow: false, inside: true }), 'one column at 480 px, no horizontal scrolling');
    await setWidth(1280);
    // every card control is reachable by keyboard and labelled
    const unlabelled = await page.evaluate(() => Array.from(document.querySelectorAll('.ext-card button, .page-actions button')).filter((button) => !(button.textContent.trim() || button.getAttribute('aria-label'))).length);
    assertEqual(unlabelled, 0, 'every button has a name');
    assertEqual(await page.evaluate(() => Array.from(document.querySelectorAll('.ext-card .ext-more')).every((button) => button.title && button.getAttribute('aria-label') === button.title)), true, 'icon-only buttons have a label and a tooltip');
  });

  /* ======================================================================
   * 8. Remove
   * ==================================================================== */
  await step('extensions: "Remove" asks first, unloads, deletes an installed copy (never a user\'s folder) and its stored data', async () => {
    for (const id of [ids.html, ids.mv2, ids.dnr, ids.probe]) {
      assertEqual(JSON.stringify(await page.evaluate((value) => window.nimbusPage.extensions.remove(value), id)), JSON.stringify({ ok: true }), 'remove a probe extension');
    }
    await waitFor(async () => (await cards(page)).length === 3, 'three cards left');
    // an installed copy
    const zippedDir = diskItems('default').find((item) => item.id === ids.zipped).dir;
    await cardLocator(page, ids.zipped).locator('[data-action="remove"]').click();
    const confirm = await waitDialog(page, 'Remove “Zipped”?');
    assertEqual(confirm.message + ' / ' + JSON.stringify(confirm.buttons) + ' / ' + confirm.focused, 'Its settings and data in this profile are removed too. / ["Cancel","Remove"] / Cancel', 'the confirmation; focus on Cancel');
    await page.locator('dialog[open] .btn-secondary').click();
    await dialogGone(page);
    assertEqual((await cards(page)).length, 3, 'Cancel removes nothing');
    await cardLocator(page, ids.zipped).locator('[data-action="remove"]').click();
    await waitDialog(page, 'Remove “Zipped”?');
    await page.locator('dialog[open] .btn-danger').click();
    await waitToast(page, '“Zipped” removed');
    await waitFor(async () => (await cards(page)).length === 2, 'the card to go');
    await waitFor(() => !fs.existsSync(path.join(profileDir('default'), zippedDir)), 'the installed directory to be deleted');
    await diskWhen('default', (list) => list.length === 2 && !list.some((item) => item.id === ids.zipped), 'the item gone');
    assertEqual(await app.evaluate(({ session }, id) => !!session.fromPartition('persist:nimbus').extensions.getExtension(id), ids.zipped), false, 'it is unloaded');
    assertEqual((await toolbar()).actions.map((action) => action.name).join(), 'Hello,Packed', 'its toolbar button is gone');
    const guest = await visit(base + '/after-remove');
    assertEqual((await dataOf(guest)).nimbusZipped, undefined, 'its content script no longer runs');
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
    page = await d.waitForActive('nimbus://extensions/');
    // its stored data goes with it: the same package installed again (same id) starts from nothing
    const shortLived = makeCrx3(makeZip(variantEntries('Short-lived', 'nimbusShort', '1.0.0')));
    const shortFile = writeFile('short-lived.crx', shortLived.crx);
    await addExtension(page, 'file', shortFile, 'Short-lived');
    await page.evaluate((id) => window.nimbusPage.extensions.setPinned(id, true), shortLived.id);
    let short = await openPopupOf('Short-lived');
    await short.page.locator('#count').click();
    await waitFor(async () => (await short.page.locator('#count').textContent()) === 'Clicked 1 time', 'a stored click');
    await d.key('Escape');
    await popupClosed();
    assertEqual(JSON.stringify(await page.evaluate((id) => window.nimbusPage.extensions.remove(id), shortLived.id)), JSON.stringify({ ok: true }), 'remove it');
    await waitFor(async () => !(await cardNamed(page, 'Short-lived')), 'its card to go');
    const reinstalled = await addExtension(page, 'file', shortFile, 'Short-lived');
    assertEqual(reinstalled.id, shortLived.id, 'the same id again');
    await page.evaluate((id) => window.nimbusPage.extensions.setPinned(id, true), shortLived.id);
    short = await openPopupOf('Short-lived');
    await sleep(400);
    assertEqual(await short.page.locator('#count').textContent(), 'Clicked 0 times', 'chrome.storage of the removed extension is gone');
    await d.key('Escape');
    await popupClosed();
    assertEqual(JSON.stringify(await page.evaluate((id) => window.nimbusPage.extensions.remove(id), shortLived.id)), JSON.stringify({ ok: true }), 'and remove it for good');
    await waitFor(async () => (await cards(page)).length === 2, 'two cards again');
    // a folder: the confirmation says the folder stays, and it does
    const probeCopy = copyFixture('probe-mv3', 'probe-again');
    const again = await addExtension(page, 'folder', probeCopy, 'Nimbus API probe');
    await cardLocator(page, again.id).locator('[data-action="remove"]').click();
    const folderConfirm = await waitDialog(page, 'Remove “Nimbus API probe”?');
    assertEqual(folderConfirm.message, 'Its settings and data in this profile are removed too. The folder on your computer isn’t touched.', 'the folder wording');
    await page.locator('dialog[open] .btn-danger').click();
    await waitToast(page, '“Nimbus API probe” removed');
    assert(fs.existsSync(path.join(probeCopy, 'manifest.json')) && fs.existsSync(path.join(probeCopy, 'worker.js')), 'the user\'s folder is untouched');
    await diskWhen('default', (list) => list.length === 2, 'two items');
  });

  /* ======================================================================
   * 9. Across a restart
   * ==================================================================== */
  let goneDir = '';
  await step('extensions: after a restart they are loaded again before the first tab; "off" stays off; a folder that vanished shows an error and does not hold up the window', async () => {
    // a third extension whose folder will be gone, and Packed switched off
    goneDir = copyFixture('dnr-block', 'will-vanish');
    const gone = await addExtension(page, 'folder', goneDir, 'DNR blocker');
    ids.gone = gone.id;
    await cardLocator(page, ids.packed).locator('.switch').click();
    await waitToast(page, '“Packed” turned off');
    await diskWhen('default', (list) => list.length === 3 && list.find((item) => item.id === ids.packed).enabled === false, 'Packed off, three items');
    // restore the session, with a web page as the only tab
    await ui.evaluate(() => window.nimbus.settings.set({ startup: 'restore' }));
    await d.go(base + '/restored');
    await closeOtherTabs();
    await sleep(700);
    await stop();
    fs.rmSync(goneDir, { recursive: true, force: true });
    const stderrBefore = problems.length;
    const startedAt = Date.now();
    await start();
    assert(Date.now() - startedAt < 20000, 'the window opened although one extension cannot be loaded');
    const guest = await d.waitForActive(base + '/restored');
    assertEqual((await dataOf(guest)).nimbusExt, 'hello2', 'the content script ran on the restored tab, without any reload');
    assertEqual((await dataOf(guest)).nimbusPacked, undefined, 'the extension that was switched off stayed off');
    assertEqual((await toolbar()).actions.map((action) => action.name).join(), 'Hello', 'the toolbar shows the loaded, pinned extension');
    page = await extPage();
    const list = await cards(page);
    assertEqual(JSON.stringify(list.map((card) => card.name + ':' + card.status + ':' + card.on)), JSON.stringify(['Hello:loaded:true', 'Packed:disabled:false', 'DNR blocker:error:true']), 'the cards after the restart, in the order they were added');
    const lost = list[2];
    assertEqual(lost.error, 'This extension couldn’t be loaded.The folder ' + goneDir + ' no longer exists.', 'the vanished folder is reported on its card');
    assertEqual(lost.version, '1.0.0', 'name and version come from the list while it cannot be read');
    await session.drainMainErrors();
    assertEqual(JSON.stringify(problems.slice(stderrBefore)), '[]', 'starting with a missing extension printed nothing');
    // switching Packed back on works after the restart, and its data is still there
    await cardLocator(page, ids.packed).locator('.switch').click();
    await waitToast(page, '“Packed” turned on');
    const opened = await openPopupOf('Packed');
    await waitFor(async () => (await opened.page.locator('#count').textContent()) === 'Clicked 2 times', 'the stored count after the restart');
    await d.key('Escape');
    await popupClosed();
    assertEqual(JSON.stringify(await page.evaluate((id) => window.nimbusPage.extensions.remove(id), ids.gone)), JSON.stringify({ ok: true }), 'the broken one can be removed');
    await ui.evaluate(() => window.nimbus.settings.set({ startup: 'newtab' }));
    await diskWhen('default', (items) => items.length === 2 && items.every((item) => item.enabled), 'two enabled items');
  });

  await step('extensions: without a debugger on the popup, Chromium\'s preferred size reaches the browser UI and sizes the popup (app started without Playwright)', async () => {
    await stop();
    const child = spawn(require(path.join(ROOT, 'node_modules', 'electron')), [ROOT, '--no-sandbox', '--user-data-dir=' + userDataDir, '--force-device-scale-factor=1', '--remote-debugging-port=0'], {
      env: Object.assign({}, process.env, { LANG: 'en_GB.UTF-8', LC_ALL: 'en_GB.UTF-8', TZ: 'Europe/London' }),
      stdio: ['ignore', 'ignore', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    const exited = new Promise((resolve) => child.on('exit', resolve));
    let connection = null;
    try {
      const wsUrl = await waitFor(() => {
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
        return match ? match[1] : null;
      }, 'the DevTools address of the plain app', { timeout: 20000 });
      connection = cdp(wsUrl);
      await connection.ready;
      // attach to the browser UI only: the popup's guest stays free of any debugger
      const target = await waitFor(async () => {
        const { targetInfos } = await connection.send('Target.getTargets');
        return targetInfos.find((info) => info.type === 'page' && /renderer\/index\.html$/.test(info.url)) || null;
      }, 'the browser UI target', { timeout: 20000 });
      const { sessionId } = await connection.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      const evaluate = async (expression) => {
        const answer = await connection.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
        if (answer.exceptionDetails) throw new Error('evaluation failed: ' + JSON.stringify(answer.exceptionDetails.exception || answer.exceptionDetails.text));
        return answer.result.value;
      };
      await waitFor(() => evaluate('!!(window.NB && window.NB.extensions && document.querySelector(\'.ext-action[aria-label="Hello"]\'))'), 'the Hello button in the plain app', { timeout: 20000 });
      await evaluate('window.__sizes = []; window.nimbus.extensions.onPopupSize(function (size) { window.__sizes.push(size); }); document.querySelector(\'.ext-action[aria-label="Hello"]\').click(); true');
      const reported = await waitFor(async () => {
        const sizes = await evaluate('window.__sizes');
        return sizes.length ? sizes : null;
      }, 'main to forward the popup\'s preferred size', { timeout: 8000 });
      const last = reported[reported.length - 1];
      assertEqual(last.width + 'x' + last.height, '300x180', 'the size Chromium reported for the popup page');
      const body = await waitFor(async () => {
        const size = await evaluate('(function () { var body = document.querySelector(".ext-popup-body"); if (!body) return null; var rect = body.getBoundingClientRect(); return { width: Math.round(rect.width), height: Math.round(rect.height), id: document.querySelector(".ext-popup webview").getWebContentsId() }; })()');
        return size && size.width === 300 && size.height === 180 ? size : null;
      }, 'the popup body to be 300 × 180', { timeout: 3000 });
      assertEqual(last.webContentsId, body.id, 'the report was for the popup\'s own web contents');
      const { targetInfos } = await connection.send('Target.getTargets');
      const popupTarget = targetInfos.find((info) => /popup\.html$/.test(info.url));
      assert(popupTarget && popupTarget.attached === false, 'no debugger was attached to the popup', popupTarget);
      await connection.send('Browser.close').catch(() => {});
    } catch (err) {
      err.message += '; the app\'s stderr: ' + JSON.stringify(stderr.split('\n').filter((line) => line.trim()).slice(-6));
      throw err;
    } finally {
      if (connection) connection.close();
      const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
      await exited;
      clearTimeout(timer);
    }
    const lines = stderr.split('\n').filter((line) => line.trim() && !/^\[\d+:\d+\/\d+\.\d+:(ERROR|WARNING|INFO|VERBOSE\d*|FATAL):/.test(line) && !/^DevTools listening on /.test(line));
    assertEqual(JSON.stringify(lines), '[]', 'the plain app printed nothing of its own to stderr');
  });

  /* ======================================================================
   * 10. Profiles: isolation and cloning
   * ==================================================================== */
  await step('extensions: a second profile has none of the first profile\'s extensions — not listed, not loaded, its pages do not open', async () => {
    await start();
    const profilesGuest = await (async () => { await ui.evaluate(() => window.NB.commands.run('open-profiles')); return d.waitForActive('nimbus://profiles/'); })();
    const created = await profilesGuest.evaluate(() => window.nimbusPage.profiles.create({ name: 'Second', accent: 'sky', glyph: 'briefcase' }));
    assertEqual(created.ok, true, 'the second profile');
    ids.second = created.profile.id;
    const second = await d.windowOf('Second');
    const secondPage = await extPage(second);
    assertEqual((await cards(secondPage)).length, 0, 'the second profile lists no extensions');
    assert(/No extensions yet/.test(await secondPage.evaluate(() => document.getElementById('state').textContent)), 'its page shows the empty state');
    assertEqual((await toolbar(second)).hidden, true, 'its toolbar has no extension area');
    assertEqual(JSON.stringify(await second.evaluate(() => window.nimbus.extensions.list())), '[]', 'main lists none for its window');
    assertEqual(await app.evaluate(({ session }, id) => session.fromPartition('persist:nimbus-' + id).extensions.getAllExtensions().map((loaded) => loaded.name).join(), ids.second), GUARD_NAME, 'nothing is loaded in its session (but Nimbus\'s own request guard)');
    assert(!fs.existsSync(listFile(ids.second)), 'and it has no extensions.json');
    const guest = await visit(base + '/second-profile', second);
    await sleep(300);
    assertEqual((await dataOf(guest)).nimbusExt, undefined, 'the first profile\'s content script does not run there');
    // ids of the first profile mean nothing in the second
    for (const call of ['setEnabled', 'reload', 'remove', 'openOptions']) {
      assertEqual((await secondPage.evaluate((input) => window.nimbusPage.extensions[input.call](input.id, false), { call, id: ids.hello })).error, 'not-found', call + ' with the other profile\'s id');
    }
    assertEqual(JSON.stringify(await second.evaluate((id) => window.nimbus.extensions.setPinned(id, false), ids.hello)), JSON.stringify({ ok: false, error: 'not-found' }), 'setPinned from the other profile\'s window');
    assertEqual(diskItems('default').find((item) => item.id === ids.hello).pinned, true, 'the first profile\'s item is untouched');
    // its extension pages do not load in the other profile: typed, or as a new tab
    const optionsUrl = 'chrome-extension://' + ids.hello + '/options.html';
    await d.omnibox(optionsUrl, { page: second });
    await sleep(900);
    assertEqual(JSON.stringify(await typedOutcome(second)), JSON.stringify({ url: base + '/second-profile', loading: false, guests: 0 }), 'typing the other profile\'s extension page address loads nothing');
    await second.evaluate((url) => window.NB.tabs.create({ url, activate: true }), optionsUrl);
    await waitFor(async () => {
      const tab = await d.activeTab(second);
      return tab && tab.loaded && !tab.loading;
    }, 'the new tab to settle');
    assertEqual(await (await d.activeGuest(second)).evaluate(() => location.href), 'about:blank', 'a new tab aimed at it stays blank');
    // an extension added to the second profile stays there
    const own = await addExtension(await extPage(second), 'folder', copyFixture('mv2-webrequest', 'second-own'), 'MV2 request blocker');
    ids.secondOwn = own.id;
    await diskWhen(ids.second, (list) => list.length === 1, 'one item in the second profile');
    assertEqual(diskItems('default').some((item) => item.name === 'MV2 request blocker'), false, 'the first profile did not get it');
    assertEqual(await app.evaluate(({ session }, id) => !!session.fromPartition('persist:nimbus').extensions.getExtension(id), own.id), false, 'it is not loaded in the first profile\'s session');
    assertEqual((await cards(await extPage())).map((card) => card.name).join(), 'Hello,Packed', 'the first profile\'s page did not change');
  });

  await step('extensions: cloning with "Extensions" brings the same extensions (same ids, loaded, data kept); without it the clone has none', async () => {
    const second = await d.windowOf('Second');
    const profilesGuest = await (async () => { await second.evaluate(() => window.NB.commands.run('open-profiles')); return d.waitForActive('nimbus://profiles/', second); })();
    const sourceItems = diskItems('default');
    const cloneDefault = async (name, withExtensions) => {
      const started = await profilesGuest.evaluate((input) => window.nimbusPage.profiles.clone('default', {
        name: input.name, accent: 'moss', closeWindows: true,
        copy: { settings: true, bookmarks: true, history: false, siteData: false, passwords: false, extensions: input.withExtensions }
      }), { name, withExtensions });
      assertEqual(started.ok, true, 'the clone "' + name + '" starts');
      const list = await waitFor(async () => {
        const now = await profilesGuest.evaluate(() => window.nimbusPage.profiles.list());
        return !now.job && now.profiles.some((profile) => profile.name === name) ? now : null;
      }, 'the clone "' + name + '" to finish', { timeout: 40000 });
      return list.profiles.find((profile) => profile.name === name).id;
    };
    ids.withExt = await cloneDefault('With extensions', true);
    ids.withoutExt = await cloneDefault('Without extensions', false);
    // on disk
    assertEqual(JSON.stringify(diskItems(ids.withExt)), JSON.stringify(sourceItems), 'ticked: the list is copied, ids and relative directories included');
    const packedItem = sourceItems.find((item) => item.id === ids.packed);
    assertEqual(fs.readFileSync(path.join(profileDir(ids.withExt), packedItem.dir, 'manifest.json'), 'utf8'), fs.readFileSync(path.join(profileDir('default'), packedItem.dir, 'manifest.json'), 'utf8'), 'the installed copy came along');
    assert(!fs.existsSync(listFile(ids.withoutExt)) && !fs.existsSync(path.join(profileDir(ids.withoutExt), 'extensions')), 'unticked: no list and no installed copies');
    assertEqual(JSON.stringify(diskItems('default')), JSON.stringify(sourceItems), 'the source is unchanged');
    // the clone with extensions: loaded on first open, same ids, stored data kept
    assertEqual((await profilesGuest.evaluate((id) => window.nimbusPage.profiles.open(id), ids.withExt)).ok, true, 'open the clone');
    const cloneUi = await d.windowOf('With extensions');
    const clonePage = await extPage(cloneUi);
    assertEqual(JSON.stringify((await cards(clonePage)).map((card) => card.id + ':' + card.name + ':' + card.status)), JSON.stringify([ids.hello + ':Hello:loaded', ids.packed + ':Packed:loaded']), 'the clone has the same extensions, loaded');
    assertEqual((await toolbar(cloneUi)).actions.map((action) => action.name).join(), 'Hello,Packed', 'with their toolbar buttons');
    assertEqual(await app.evaluate(({ session }, input) => session.fromPartition('persist:nimbus-' + input.profile).extensions.getAllExtensions().filter((loaded) => loaded.name !== input.guard).map((loaded) => loaded.id).sort().join(), { profile: ids.withExt, guard: GUARD_NAME }), [ids.hello, ids.packed].sort().join(), 'loaded in the clone\'s own session');
    const cloneGuest = await visit(base + '/in-clone', cloneUi);
    assertEqual((await dataOf(cloneGuest)).nimbusExt + '/' + (await dataOf(cloneGuest)).nimbusPacked, 'hello2/yes', 'both content scripts run in the clone');
    const opened = await openPopupOf('Packed', cloneUi);
    await waitFor(async () => (await opened.page.locator('#count').textContent()) === 'Clicked 2 times', 'the installed extension\'s stored count in the clone');
    // and it is a copy: counting in the clone does not change the source
    await opened.page.locator('#count').click();
    await waitFor(async () => (await opened.page.locator('#count').textContent()) === 'Clicked 3 times', 'the clone\'s own count');
    await d.key('Escape', cloneUi);
    await popupClosed(cloneUi);
    // removing it in the clone leaves the source's copy alone
    assertEqual(JSON.stringify(await clonePage.evaluate((id) => window.nimbusPage.extensions.remove(id), ids.packed)), JSON.stringify({ ok: true }), 'remove Packed in the clone');
    await waitFor(() => !fs.existsSync(path.join(profileDir(ids.withExt), packedItem.dir)), 'the clone\'s copy to be deleted');
    assert(fs.existsSync(path.join(profileDir('default'), packedItem.dir, 'manifest.json')), 'the source\'s copy is still there');
    await cloneUi.evaluate(() => { window.nimbus.win.close(); }).catch(() => {});
    await waitFor(() => d.uiPages().length === 1, 'the clone\'s window to close');
    // the clone without extensions
    assertEqual((await profilesGuest.evaluate((id) => window.nimbusPage.profiles.open(id), ids.withoutExt)).ok, true, 'open the other clone');
    const bareUi = await d.windowOf('Without extensions');
    assertEqual((await cards(await extPage(bareUi))).length, 0, 'the clone made without extensions lists none');
    assertEqual((await toolbar(bareUi)).hidden, true, 'and has no toolbar area');
    const bareGuest = await visit(base + '/in-bare-clone', bareUi);
    await sleep(300);
    assertEqual((await dataOf(bareGuest)).nimbusExt, undefined, 'no content script runs there');
    await bareUi.evaluate(() => { window.nimbus.win.close(); }).catch(() => {});
    await waitFor(() => d.uiPages().length === 1, 'its window to close');
    // the source works again after the clone (its extensions were unloaded for the copy)
    assertEqual((await profilesGuest.evaluate(() => window.nimbusPage.profiles.open('default'))).ok, true, 'reopen the source');
    const sourceUi = await d.windowOf('Personal');
    await waitFor(async () => (await toolbar(sourceUi)).actions.map((action) => action.name).join() === 'Hello,Packed', 'the source\'s extensions to be loaded again');
    const sourceGuest = await visit(base + '/source-again', sourceUi);
    assertEqual((await dataOf(sourceGuest)).nimbusExt + '/' + (await dataOf(sourceGuest)).nimbusPacked, 'hello2/yes', 'its content scripts run again');
    const sourcePopup = await openPopupOf('Packed', sourceUi);
    await waitFor(async () => (await sourcePopup.page.locator('#count').textContent()) === 'Clicked 2 times', 'the source\'s own count, untouched by the clone');
    await d.key('Escape', sourceUi);
    await popupClosed(sourceUi);
    await session.drainMainErrors();
  });

  await step('extensions: quitting with a popup open and an install dialog pending leaves no stray files and prints nothing', async () => {
    const sourceUi = await d.windowOf('Personal');
    const sourcePage = await extPage(sourceUi);
    await pickWith(sourcePage, 'file', zipFile);
    await waitDialog(sourcePage, 'Add “Zipped”?');
    assert(installedDirs('default').some((name) => /^\.staging-/.test(name)), 'files are staged while the dialog is open');
    const stderrBefore = problems.length;
    await stop();
    assertEqual(JSON.stringify(problems.slice(stderrBefore)), '[]', 'quitting printed nothing');
    // the staging directory is swept when the profile is next used
    await start();
    await waitFor(() => !installedDirs('default').some((name) => /^\.staging-/.test(name)), 'the staging directory to be removed at the next start');
    assertEqual(diskItems('default').length, 2, 'the pending install was not added');
    await stop();
  });

  await stop();
  await site.close();
}

module.exports = { unitChecks, run };
